import { NextResponse } from 'next/server';
import { connectToDatabase } from '@/app/lib/mongodb';
import { createAllpayOrder } from '@/app/lib/allpay';

/** Starts an AllPayPayz checkout: records the order locally, creates the matching order on
 *  AllPay, and hands back the hosted payment form's URL for the browser to redirect to.
 *
 *  Mirrors /api/shopify/checkout — the local record is written FIRST so its Mongo id can be the
 *  `merchant_reference`. That reference is what ties the callback back to this row; without it
 *  a completed payment could never be matched to a customer. */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const {
      amountUSD, email, firstName, lastName, phone, planDetails,
      address, city, state, zipCode, country, companyName, ein,
      clientSignatureBase64, agreedToTerms,
    } = body;

    if (amountUSD === undefined || amountUSD === null || isNaN(Number(amountUSD))) {
      return NextResponse.json({ error: 'amountUSD is required' }, { status: 400 });
    }

    const forwarded = req.headers.get('x-forwarded-for');
    const ipAddress = forwarded ? forwarded.split(',')[0].trim() : req.headers.get('x-real-ip') || 'Unknown';
    const userAgent = req.headers.get('user-agent') || '';
    const deviceType = /mobile|android|iphone|ipad/i.test(userAgent) ? 'Mobile' : 'Desktop';
    const browserMatch = userAgent.match(/(chrome|firefox|safari|edge|opera)[\/\s][\d.]+/i);
    const browser = browserMatch ? browserMatch[0] : userAgent.substring(0, 60) || 'Unknown';

    const { db } = await connectToDatabase();

    const result = await db.collection('admindata').insertOne({
      firstName, lastName, email, phone, companyName, ein,
      address, city, state, zipCode, country,
      amountUSD, planDetails,
      status: 'Pending',
      agreedToTerms: agreedToTerms === 'true' || agreedToTerms === true,
      clientSignatureBase64,
      agreedTimestamp: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      paymentGateway: 'AllPay',
      ipAddress,
      deviceType,
      browser,
    });

    const localOrderId = result.insertedId.toString();
    const customerName = `${firstName || ''} ${lastName || ''}`.trim();

    const origin = process.env.NEXT_PUBLIC_BASE_URL?.replace(/\/$/, '') || new URL(req.url).origin;

    const order = await createAllpayOrder({
      merchantReference: localOrderId,
      amountUSD: Number(amountUSD),
      description: planDetails || 'QuickBooks Enterprise',
      customer: {
        ...(customerName ? { name: customerName } : {}),
        ...(email ? { email } : {}),
        ...(phone ? { phone } : {}),
        country: country || 'US',
      },
      urls: {
        success: `${origin}/payment-success?gateway=allpay&orderId=${localOrderId}`,
        error: `${origin}/payment-success?gateway=allpay&orderId=${localOrderId}&status=failed`,
        back: `${origin}/order-summary`,
        callback: `${origin}/api/allpay/webhook`,
      },
    });

    if (!order.ok || !order.data) {
      console.error('[AllPay Checkout] Order creation failed:', order.error, order.requestId);
      await db.collection('admindata').updateOne(
        { _id: result.insertedId },
        { $set: { status: 'Failed', failureReason: order.error, updatedAt: new Date() } },
      );
      return NextResponse.json({ error: order.error || 'AllPay order creation failed' }, { status: 502 });
    }

    if (!order.data.checkout_url) {
      console.error('[AllPay Checkout] No checkout_url on order:', order.data.id, order.requestId);
      return NextResponse.json({ error: 'AllPay did not return a checkout URL' }, { status: 502 });
    }

    await db.collection('admindata').updateOne(
      { _id: result.insertedId },
      { $set: { allpayOrderId: order.data.id, updatedAt: new Date() } },
    );

    return NextResponse.json({ redirectUrl: order.data.checkout_url, localOrderId });
  } catch (error: any) {
    console.error('AllPay Checkout Error:', error);
    return NextResponse.json({ error: 'Internal Server Error', details: error.message }, { status: 500 });
  }
}
