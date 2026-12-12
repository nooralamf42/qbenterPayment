import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { connectToDatabase } from '@/app/lib/mongodb';
import { findAllpayOrderByReference, getAllpayPayment, formatAllpayCardLabel } from '@/app/lib/allpay';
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
    // 'succeeded' is what the live API returns for a paid order; their SDK's types say
    // 'completed', which never appears. Both accepted so a contract change cannot silently
    // strand a real payment at Pending.
    // Compared as a string: 'completed' is not in the union, but accepting it costs nothing
    // and guards against their contract moving back towards what the SDK describes.
    if (order.status !== 'succeeded' && (order.status as string) !== 'completed') {
      return NextResponse.json({ status: 'pending', allpayStatus: order.status });
    }

    // Card details are on the payment, not the order.
    const paymentId = order.payment_id || order.payment?.id;
    const payment = paymentId ? (await getAllpayPayment(paymentId)).data : undefined;

    const amountPaid =
      typeof order.amount?.amount_minor === 'number'
        ? order.amount.amount_minor / 100
        : Number(record.amountUSD);

    // Conditional, for the same reason as the webhook: this path and the callback race, and
    // only the call that actually flips the row may send the alert.
    const claim = await db.collection('admindata').updateOne(
      { _id: new ObjectId(localOrderId), status: { $ne: 'Completed' } },
      {
        $set: {
          status: 'Completed',
          fsOrderReference: `ALLPAY-${order.id}`,
          fsOrderId: order.id,
          allpayPaymentId: paymentId,
          gateway: record.paymentGateway || 'AllPay',
          paidAt: new Date(),
          amountUSD: amountPaid,
          cardType: payment?.card_brand ?? undefined,
          cardLast4: payment?.card_last4 ?? undefined,
          paymentMethodLabel: formatAllpayCardLabel(payment?.card_brand, payment?.card_last4),
          updatedAt: new Date(),
        },
      },
    );

    if (claim.modifiedCount === 0) {
      return NextResponse.json({ status: 'already_synced' });
    }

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
      trigger: 'allpay-sync',
      orderId: localOrderId,
    });

    return NextResponse.json({ status: 'synced', localOrderId });
  } catch (err: any) {
    console.error('[AllPay Sync] Error:', err);
    return NextResponse.json({ error: 'Internal server error', message: err.message }, { status: 500 });
  }
}
