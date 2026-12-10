import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { connectToDatabase } from '@/app/lib/mongodb';
import { findAllpayOrderByReference, formatAllpayCardLabel } from '@/app/lib/allpay';
import { sendPaymentNotificationEmail } from '@/app/lib/paymentNotification';

/** Asks AllPay directly whether an order was paid, instead of waiting for the callback.
 *
 *  Called from /payment-success when the customer lands back on the site. The callback is the
 *  primary path and needs no browser, but it can be late, and it cannot reach localhost at all
 *  during development — this closes both gaps. Idempotent: a row already Completed is left
 *  alone, so the two paths cannot double-report or double-notify. */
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

    const result = await findAllpayOrderByReference(localOrderId);
    if (!result.ok || !result.data) {
      return NextResponse.json({ status: 'pending', message: result.error || 'Could not reach AllPay' });
    }

    const order = result.data;
    if (order.status !== 'completed') {
      return NextResponse.json({ status: 'pending', allpayStatus: order.status });
    }

    const amountPaid =
      typeof order.amount?.amount_minor === 'number'
        ? order.amount.amount_minor / 100
        : Number(record.amountUSD);

    await db.collection('admindata').updateOne(
      { _id: new ObjectId(localOrderId) },
      {
        $set: {
          status: 'Completed',
          fsOrderReference: `ALLPAY-${order.id}`,
          fsOrderId: order.id,
          allpayPaymentId: order.payment?.id,
          gateway: record.paymentGateway || 'AllPay',
          paidAt: new Date(),
          amountUSD: amountPaid,
          cardType: order.payment?.card_brand ?? undefined,
          cardLast4: order.payment?.card_last4 ?? undefined,
          paymentMethodLabel: formatAllpayCardLabel(
            order.payment?.card_brand,
            order.payment?.card_last4,
          ),
          updatedAt: new Date(),
        },
      },
    );

    await sendPaymentNotificationEmail({
      gatewayLabel: 'AllPay',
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
      transactionId: order.id,
      transactionIdLabel: 'AllPay order',
    });

    return NextResponse.json({ status: 'synced', localOrderId });
  } catch (err: any) {
    console.error('[AllPay Sync] Error:', err);
    return NextResponse.json({ error: 'Internal server error', message: err.message }, { status: 500 });
  }
}
