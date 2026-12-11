/** AllPayPayz (allpaypayz.com) API v4 client.
 *
 *  A thin fetch wrapper rather than their `@allpaypayz/sdk` npm package, for the same reasons
 *  app/lib/resend.ts is hand-written: this runs on Cloudflare Workers where a small bundle and
 *  no Node-only dependencies matter, their SDK is alpha (v0.1.0, "breaking changes possible
 *  before 1.0"), and the surface we need is four calls. The request/response shapes below are
 *  taken from github.com/allpaypayz/allpaypayz-sdk-ts and verified against the live staging API.
 *
 *  Flow (the integration style AllPay themselves recommend): create an order, redirect the
 *  customer to the `checkout_url` it returns, and confirm from the callback. Structurally the
 *  same as the Shopify draft-order flow in app/lib/shopify.ts.
 *
 *  Docs: https://cabinet.allpaypayz.com/doc/v4/
 */

/** Read per call, never at module scope — process.env is not reliably populated at import time
 *  on Workers, so a module-level read can capture undefined on a cold isolate. */
function apiKey(): string | undefined {
  return process.env.ALLPAY_API_KEY?.trim();
}

/** The key that signs inbound callbacks. AllPay call this the "secret key"; their SDK calls it
 *  the sign key. Separate from the API key above. */
function signKey(): string | undefined {
  return process.env.ALLPAY_SECRET_KEY?.trim();
}

/** Staging and production are different hosts, and the demo API key is rejected outright by
 *  production (`auth.required` / AUTH_APIKEY_FAILED). Defaults to staging on purpose: going
 *  live is then a deliberate env change rather than something that happens by forgetting. */
function baseUrl(): string {
  return (process.env.ALLPAY_BASE_URL?.trim() || 'https://staging-api4.allpaypayz.com').replace(/\/$/, '');
}

export interface AllpayMoney {
  /** Minor units — 23.00 USD is 2300. */
  amount_minor: number;
  currency: string;
}

export interface AllpayCustomer {
  name?: string;
  email?: string;
  phone?: string;
  /** Two-letter country code. */
  country?: string;
}

export interface AllpayUrls {
  success?: string;
  error?: string;
  back?: string;
  callback?: string;
}

/** Verified against the live staging API and their OpenAPI spec — NOT the SDK's types, which
 *  claim 'completed'. A paid order comes back as 'succeeded'; the events are order.succeeded /
 *  order.failed / order.expired, with no order.completed at all. */
export type AllpayOrderStatus =
  | 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export type AllpayPaymentStatus =
  | 'requires_action' | 'processing' | 'succeeded'
  | 'failed' | 'cancelled' | 'refunded' | 'partially_refunded';

export interface AllpayOrder {
  id: string;
  merchant_reference: string;
  status: AllpayOrderStatus;
  amount: AllpayMoney;
  /** Flat on the order, despite the SDK describing a nested `payment` object. Card details are
   *  NOT here — fetch the payment with getAllpayPayment() for those. */
  payment_status?: AllpayPaymentStatus;
  payment_id?: string;
  /** Kept for callbacks that may carry the nested shape the SDK describes. */
  payment?: {
    id?: string;
    status?: AllpayPaymentStatus;
    status_reason?: string | null;
    card_brand?: string | null;
    card_last4?: string | null;
  };
  /** Where to send the customer. Absent means AllPay accepted the order but gave us nowhere
   *  to redirect, which is a failure from our point of view. */
  checkout_url?: string;
  created_at: string;
  updated_at: string;
}

export interface AllpayResult<T> {
  ok: boolean;
  data?: T;
  /** Human-readable reason, already flattened out of AllPay's error envelope. */
  error?: string;
  /** AllPay's own request id — quote it to their support when something is wrong. */
  requestId?: string;
}

interface AllpayEnvelope<T> {
  ok: boolean;
  data?: T;
  error?: { type: string; code: string; message: string; trace_id?: string };
  request_id?: string;
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; idempotencyKey?: string } = {},
): Promise<AllpayResult<T>> {
  const key = apiKey();
  if (!key) return { ok: false, error: 'ALLPAY_API_KEY is not configured' };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    // AllPay dedupe POSTs on this header: the same key replayed returns the original response
    // rather than creating a second order. Matters because a customer double-clicking Pay, or
    // our own retry, must not raise two orders for one purchase.
    headers['Idempotency-Key'] = options.idempotencyKey ?? crypto.randomUUID();
  }

  try {
    const res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    const json = (await res.json().catch(() => null)) as AllpayEnvelope<T> | null;

    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        error: json?.error?.message || json?.error?.code || `AllPay returned HTTP ${res.status}`,
        requestId: json?.request_id,
      };
    }

    return { ok: true, data: json.data, requestId: json.request_id };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Could not reach AllPay' };
  }
}

export interface CreateAllpayOrderParams {
  /** Our own order id. Unique per terminal — a repeat raises 409 conflict.duplicate_reference,
   *  so pass the Mongo record id, never something like an email or a plan name. */
  merchantReference: string;
  amountUSD: number;
  description?: string;
  customer?: AllpayCustomer;
  urls?: AllpayUrls;
  /** How long the hosted checkout stays valid, in seconds. Defaults to ALLPAY_CHECKOUT_LIFETIME_SECONDS. */
  lifetimeSeconds?: number;
}

/** How long a hosted checkout stays open when nothing else is specified.
 *
 *  This MUST be sent. AllPay's spec documents `lifetime_seconds` as "default 600, minimum 600",
 *  but omitting it makes the order come back with `lifetime_seconds: 0` and `expires_at` equal to
 *  `created_at` — born expired. The customer then has only the few seconds before the sweeper
 *  runs, and a slower one is sent to a dead page with their money untaken. An hour is well
 *  inside the documented maximum (680400, about 7.9 days) and leaves room for a customer who
 *  starts the checkout and finishes it after a distraction. */
const DEFAULT_CHECKOUT_LIFETIME_SECONDS = 3600;

function checkoutLifetimeSeconds(): number {
  const raw = Number(process.env.ALLPAY_CHECKOUT_LIFETIME_SECONDS);
  // Below their stated minimum the order is useless, so an unusable override is ignored
  // rather than honoured into another batch of dead-on-arrival checkouts.
  if (Number.isFinite(raw) && raw >= 600 && raw <= 680400) return Math.floor(raw);
  return DEFAULT_CHECKOUT_LIFETIME_SECONDS;
}

/** Creates an order and returns it, including the `checkout_url` to redirect the customer to. */
export async function createAllpayOrder(
  params: CreateAllpayOrderParams,
): Promise<AllpayResult<AllpayOrder>> {
  return request<AllpayOrder>('POST', '/v4/orders', {
    // Minor units, so round rather than truncate: 23.1 * 100 is 2309.999... in binary float.
    body: {
      merchant_reference: params.merchantReference,
      amount: { amount_minor: Math.round(params.amountUSD * 100), currency: 'USD' },
      ...(params.description ? { description: params.description } : {}),
      ...(params.customer ? { customer: params.customer } : {}),
      ...(params.urls ? { urls: params.urls } : {}),
      lifetime_seconds: params.lifetimeSeconds ?? checkoutLifetimeSeconds(),
    },
    // Tie idempotency to our own reference, so a retry of the same checkout is recognised even
    // across process restarts, where a random key would not be.
    idempotencyKey: `order-${params.merchantReference}`,
  });
}

export interface AllpayPayment {
  id: string;
  status: AllpayPaymentStatus;
  status_reason?: string | null;
  card_brand?: string | null;
  card_last4?: string | null;
  gateway_transaction_id?: string;
}

/** Fetches a payment, which is where the card details live — the order carries only
 *  payment_id. Used after a success so the admin row shows the card, like Shopify's does. */
export async function getAllpayPayment(id: string): Promise<AllpayResult<AllpayPayment>> {
  return request<AllpayPayment>('GET', `/v4/payments/${encodeURIComponent(id)}`);
}

/** Looks an order up by the reference we gave it. The reconciliation path when a callback is
 *  late or never arrives — the equivalent of /api/shopify/sync-order. */
export async function findAllpayOrderByReference(
  merchantReference: string,
): Promise<AllpayResult<AllpayOrder>> {
  return request<AllpayOrder>(
    'GET',
    `/v4/orders?merchant_reference=${encodeURIComponent(merchantReference)}`,
  );
}

/** Taken from their OpenAPI spec. Note there is no order.completed or order.cancelled. */
export type AllpayEventType =
  | 'order.pending' | 'order.succeeded' | 'order.failed' | 'order.expired'
  | 'payment.pending' | 'payment.processing' | 'payment.requires_action'
  | 'payment.succeeded' | 'payment.failed' | 'payment.cancelled'
  | 'payment.refunded' | 'payment.partially_refunded'
  | 'refund.pending' | 'refund.succeeded' | 'refund.failed';

export interface AllpayWebhookEvent {
  /** Delivery id. Retries reuse it, so it is what to dedupe on. */
  id?: string;
  type: AllpayEventType;
  resource: AllpayOrder & Record<string, unknown>;
  created_at?: string;
  version?: string;
  occurred_at?: string;
}

/** What AllPay actually POSTs to `urls.callback`: the event WRAPPED in an envelope, the same
 *  `{ ok, ... }` shape their REST responses use. Getting this wrong is silent — the handler
 *  reads undefined off the top level and drops a real payment as unrecognised. */
export interface AllpayCallbackEnvelope {
  ok: boolean;
  event: AllpayWebhookEvent;
}

/** Pulls the event out of a parsed callback body, tolerating a bare event as well as the
 *  documented envelope, so a delivery is never dropped over which of the two we are sent. */
export function unwrapAllpayCallback(parsed: unknown): AllpayWebhookEvent | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const body = parsed as Partial<AllpayCallbackEnvelope> & Partial<AllpayWebhookEvent>;
  if (body.event && typeof body.event === 'object') return body.event as AllpayWebhookEvent;
  if (typeof body.type === 'string') return body as AllpayWebhookEvent;
  return undefined;
}

/** Reject deliveries older than this, to blunt replay. Matches AllPay's own SDK default. */
const TOLERANCE_SECONDS = 300;

/** Verifies the `Callback-Signature` header, which looks like `t=<unix>,v1=<hex>`:
 *  HMAC-SHA256 of `<t>.<raw body>` keyed with the sign key, compared in constant time.
 *
 *  Must be given the EXACT bytes received — parse the body only after this returns true, since
 *  re-serialising JSON changes whitespace and key order and would never match.
 *
 *  Uses Web Crypto rather than node:crypto so it runs unchanged on Workers. */
export async function verifyAllpayCallback(
  rawBody: string,
  signatureHeader: string | null,
): Promise<{ valid: boolean; reason?: string }> {
  const secret = signKey();
  if (!secret) return { valid: false, reason: 'ALLPAY_SECRET_KEY is not configured' };
  if (!signatureHeader) return { valid: false, reason: 'Missing Callback-Signature header' };

  const parts = Object.fromEntries(
    signatureHeader.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  ) as { t?: string; v1?: string };

  if (!parts.t || !parts.v1) return { valid: false, reason: 'Malformed Callback-Signature' };

  const ts = Number(parts.t);
  if (!Number.isFinite(ts)) return { valid: false, reason: 'Malformed signature timestamp' };
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > TOLERANCE_SECONDS) {
    return { valid: false, reason: 'Signature timestamp outside tolerance' };
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${parts.t}.${rawBody}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');

  // Constant-time compare — a length check first, since the loop below assumes equal lengths.
  const given = parts.v1.toLowerCase();
  if (given.length !== expected.length) return { valid: false, reason: 'Invalid signature' };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);

  return diff === 0 ? { valid: true } : { valid: false, reason: 'Invalid signature' };
}

/** "Visa ending in 4242" from AllPay's card fields, matching formatCardLabel() in shopify.ts so
 *  both gateways render identically in the admin list and on receipts. */
export function formatAllpayCardLabel(brand?: string | null, last4?: string | null): string {
  if (!last4) return 'Card on file';
  return `${brand || 'Card'} ending in ${last4}`;
}
