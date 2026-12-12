import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { connectToDatabase } from '@/app/lib/mongodb';
import { verifyAllpayCallback, getAllpayPayment, formatAllpayCardLabel, unwrapAllpayCallback } from '@/app/lib/allpay';
import { sendPaymentNotificationEmail } from '@/app/lib/paymentNotification';

/** AllPayPayz callbacks. Set as `urls.callback` on every order we create, so there is nothing
 *  to configure in their dashboard.
 *
 *  Signature: `Callback-Signature: t=<unix>,v1=<hex>` over `<t>.<raw body>` with the secret key.
 *  Verified before the body is parsed — see verifyAllpayCallback.
 *
 *  AllPay cannot reach localhost, so this only ever fires against the deployed site. */

/** Terminal states we act on. Taken from AllPay's OpenAPI spec and confirmed against staging —
 *  NOT from their SDK's types, which name an `order.completed` that the API never sends.
 *  Both order.succeeded and payment.succeeded mean paid; AllPay may send either or both for one
 *  purchase, so the handler is idempotent rather than assuming which arrives. */
const PAID_EVENTS = new Set(['order.succeeded', 'payment.succeeded']);
const FAILED_EVENTS = new Set(['order.failed', 'order.expired', 'payment.failed']);
const CANCELLED_EVENTS = new Set(['payment.cancelled', 'order.cancelled']);

export async function POST(req: NextRequest) {
  try {
    // Must verify against the exact bytes received, so read the raw body before parsing.
    const rawBody = await req.text();
    const signature = req.headers.get('callback-signature');

    const check = await verifyAllpayCallback(rawBody, signature);
    if (!check.valid) {
      console.error('[AllPay Webhook] Rejected:', check.reason);
      // 401 rather than 200: a genuine delivery we cannot verify should be retried, not
      // silently swallowed. Only a configuration fault produces this.
      return NextResponse.json({ error: check.reason }, { status: 401 });
    }

    // The event arrives wrapped: { ok: true, event: { type, resource, ... } }. Reading the top
    // level as the event leaves type and resource undefined, which looks exactly like an
    // unrecognised delivery and loses the payment.
    const event = unwrapAllpayCallback(JSON.parse(rawBody));
    if (!event) {
      console.warn('[AllPay Webhook] Unrecognised callback body shape');
      return NextResponse.json({ ok: true, ignored: 'unrecognised body' });
    }

    const reference = event.resource?.merchant_reference;

    if (!reference || !ObjectId.isValid(reference)) {
      console.warn('[AllPay Webhook] No usable merchant_reference on', event.type, reference);
      // 200: the reference belongs to something this app did not create, and retrying can
      // never fix that.
      return NextResponse.json({ ok: true, ignored: 'unknown merchant_reference' });
    }

    const { db } = await connectToDatabase();
    const record = await db.collection('admindata').findOne({ _id: new ObjectId(reference) });

    if (!record) {
      console.warn('[AllPay Webhook] No admindata row for', reference);
      return NextResponse.json({ ok: true, ignored: 'no matching record' });
    }

    if (PAID_EVENTS.has(event.type)) {
      if (record.status === 'Completed') {
        return NextResponse.json({ ok: true, alreadyCompleted: true });
      }

      // What AllPay says was actually taken, not what we asked for. Minor units.
      const amountPaid =
        typeof event.resource?.amount?.amount_minor === 'number'
          ? event.resource.amount.amount_minor / 100
          : Number(record.amountUSD);

      // Card details live on the payment, not the order, so fetch it when we have an id.
      const paymentId = event.resource.payment_id || event.resource.payment?.id;
      const payment = paymentId ? (await getAllpayPayment(paymentId)).data : undefined;

      // Conditional on the row not already being Completed, and the alert is sent only if this
      // call is the one that changed it. The status check above is a read-then-write: the
      // callback and the customer landing on /payment-success race each other, and AllPay
      // retries callbacks, so without this both paths can pass that check and the business
      // gets two "New Successful Payment" alerts for one payment.
      const claim = await db.collection('admindata').updateOne(
        { _id: new ObjectId(reference), status: { $ne: 'Completed' } },
        {
          $set: {
            status: 'Completed',
            fsOrderReference: `ALLPAY-${event.resource.id}`,
            fsOrderId: event.resource.id,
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
        console.log('[AllPay Webhook] Already completed by another path, no alert:', reference);
        return NextResponse.json({ ok: true, alreadyCompleted: true });
      }

      console.log('[AllPay Webhook] Order marked Completed:', reference);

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
        transactionId: event.resource.id,
        transactionIdLabel: 'AllPay order',
        trigger: 'allpay-webhook',
        orderId: reference,
      });

      return NextResponse.json({ ok: true, status: 'Completed' });
    }

    if (FAILED_EVENTS.has(event.type) || CANCELLED_EVENTS.has(event.type)) {
      // Recorded rather than left at Pending, so the admin list distinguishes "customer walked
      // away" from "still in progress". Never downgrades a Completed row: a refund event would
      // otherwise wipe the record of a payment that genuinely happened.
      if (record.status === 'Completed') {
        return NextResponse.json({ ok: true, ignored: 'already completed' });
      }

      // A customer who backs out of the hosted page still produces order.failed — AllPay sends
      // no order.cancelled at all. Going by event type alone files every cancellation as a
      // failed card, so the admin list would show declines to chase that were really customers
      // changing their mind.
      //
      // The distinction lives on the PAYMENT, and has to be fetched. payment_status is on the
      // REST order but not on the webhook's own resource, which carries only payment_id — so
      // reading it off the event yields undefined and quietly files everything as Failed.
      // Confirmed on staging: cardholder "refused" gives a payment of status "failed",
      // "cancelled" gives status "cancelled", and both arrive as order.failed.
      const failedPaymentId = event.resource.payment_id || event.resource.payment?.id;
      const failedPayment = failedPaymentId
        ? (await getAllpayPayment(failedPaymentId)).data
        : undefined;
      const paymentStatus = failedPayment?.status;
      const cancelled = CANCELLED_EVENTS.has(event.type) || paymentStatus === 'cancelled';

      await db.collection('admindata').updateOne(
        { _id: new ObjectId(reference) },
        {
          $set: {
            status: cancelled ? 'Cancelled' : 'Failed',
            failureReason: failedPayment?.status_reason || paymentStatus || event.type,
            allpayPaymentId: failedPaymentId,
            updatedAt: new Date(),
          },
        },
      );

      console.log(
        `[AllPay Webhook] ${event.type} (${paymentStatus ?? 'no payment status'}) recorded as`,
        cancelled ? 'Cancelled' : 'Failed',
        'for',
        reference,
      );
      return NextResponse.json({ ok: true, status: event.type });
    }

    // Refunds and the payout/p2p families are acknowledged but not acted on — this app does not
    // issue them, and a non-2xx would make AllPay retry an event that can never be handled.
    return NextResponse.json({ ok: true, ignored: event.type });
  } catch (err: any) {
    console.error('[AllPay Webhook] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
