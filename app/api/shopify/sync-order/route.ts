import { NextRequest, NextResponse } from 'next/server';
import { connectToDatabase } from '@/app/lib/mongodb';
import { ObjectId } from 'mongodb';
import { findOrderByLocalOrderId, formatCardLabel } from '@/app/lib/shopify';
import { sendPaymentNotificationEmail } from '@/app/lib/paymentNotification';
import { makeOrderNumber } from '@/app/lib/orderNumber';

export async function POST(req: NextRequest) {
  try {
    const { localOrderId } = await req.json();

    if (!localOrderId || !ObjectId.isValid(localOrderId)) {
      return NextResponse.json({ error: 'Missing or invalid localOrderId' }, { status: 400 });
    }

    const { db } = await connectToDatabase();
    const record = await db.collection('admindata').findOne({ _id: new ObjectId(localOrderId) });

    if (!record) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    if (record.status === 'Completed') {
      return NextResponse.json({ status: 'already_synced' });
    }

    const result = await findOrderByLocalOrderId(localOrderId);
    if (!result.ok) {
      return NextResponse.json({ status: 'pending', message: 'Could not reach Shopify' });
    }

    const order = result.data?.orders.edges[0]?.node;
    if (!order || order.displayFinancialStatus !== 'PAID') {
      return NextResponse.json({ status: 'pending', message: 'Order not paid yet' });
    }

    const cardTransaction = order.transactions.find(
      (t) => (t.kind === 'SALE' || t.kind === 'CAPTURE') && t.status === 'SUCCESS' && t.paymentDetails
    );
    const paymentMethodLabel = formatCardLabel(cardTransaction?.paymentDetails?.company, cardTransaction?.paymentDetails?.number);

    const amountPaid = Number(order.totalPriceSet.presentmentMoney.amount);
    const orderNumber = record.orderNumber || makeOrderNumber(order.name);

    // Conditional, so this path and the webhook cannot both claim the same payment.
    const claim = await db.collection('admindata').updateOne(
      { _id: new ObjectId(localOrderId), status: { $ne: 'Completed' } },
      {
        $set: {
          status: 'Completed',
          orderNumber,
          fsOrderReference: `SHOPIFY-${order.name}`,
          fsOrderId: order.id,
          gateway: 'Shopify',
          paidAt: new Date(),
          // presentmentMoney, not shopMoney: the shop's base currency is AUD while the
          // customer is charged in USD, so shopMoney here would record the converted
          // AUD figure as if it were dollars paid.
          amountUSD: amountPaid,
          cardType: cardTransaction?.paymentDetails?.company,
          cardLast4: cardTransaction?.paymentDetails?.number?.match(/(\d{4})\s*$/)?.[1],
          paymentMethodLabel,
          updatedAt: new Date(),
        }
      }
    );

    if (claim.modifiedCount === 0) {
      return NextResponse.json({ status: 'already_synced' });
    }

    // This path sent no alert at all, so a Shopify payment whose webhook never arrived was
    // recorded as Completed with the business never told — the AllPay sync path has always
    // alerted, and the one gateway actually taking money did not. Safe to add now that the
    // claim above guarantees only one path can get here per payment.
    await sendPaymentNotificationEmail({
      gatewayLabel: 'Shopify',
      customerName: `${record.firstName || ''} ${record.lastName || ''}`.trim() || 'Unknown',
      email: record.email,
      phone: record.phone,
      companyName: record.companyName,
      address: record.address,
      city: record.city,
      state: record.state,
      zipCode: record.zipCode,
      country: record.country,
      planDetails: record.planDetails,
      amountUSD: amountPaid,
      transactionId: orderNumber,
      transactionIdLabel: 'Order',
      trigger: 'shopify-sync',
      orderId: localOrderId,
    });

    return NextResponse.json({ status: 'synced', localOrderId });
  } catch (error: any) {
    console.error('[Shopify Sync Order Error]', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
