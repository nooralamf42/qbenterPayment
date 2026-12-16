import { connectToDatabase } from '@/app/lib/mongodb';

/** What the provider last told us about this message.
 *  `accepted` is the state every send starts in: the provider took the message and returned
 *  an id, but nothing is known about delivery yet. Bounces typically land seconds later, so
 *  `accepted` must never be presented to an admin as "delivered". */
export type DeliveryStatus =
  | 'accepted'
  | 'sent'
  | 'delivered'
  | 'delayed'
  | 'bounced'
  | 'complained'
  | 'rejected'
  | 'failed';

export type EmailType =
  | 'receipt'
  | 'reminder'
  | 'refund'
  | 'survey'
  | 'query'
  /** The internal "New Successful Payment" alert to our own inbox, not a customer email. */
  | 'notification'
  | 'other';

export type EmailTrigger =
  | 'admin-manual'
  | 'admin-order'
  | 'shopify-webhook'
  | 'shopify-sync'
  | 'allpay-webhook'
  | 'allpay-sync'
  | 'system';

export interface EmailLogEntry {
  /** What kind of email this was. */
  type: EmailType;
  toEmail: string;
  customerName?: string;
  orderId?: string;
  planDetails?: string;
  amountUSD?: number;
  subject: string;
  /** Full message text for free-form 'query' emails, so the log shows what was actually
   *  said, not just the subject line. */
  messageBody?: string;
  /** The exact HTML of the email as sent, so the log can show the real message. Large
   *  (~18 KB), so list queries must exclude it. */
  html?: string;
  /** Where the send was initiated from, for auditing. */
  trigger: EmailTrigger;
  /** The provider's message id. The join key for delivery webhooks — without it a log row
   *  can never be reconciled against what actually happened to the message. */
  providerMessageId?: string;
  /** Which provider providerMessageId belongs to. Only Resend sends today, but the field is
   *  recorded per row so historical rows stay interpretable if another is added. */
  provider?: string;
  /** Set when the send was rejected outright, so the row records the failure rather than
   *  being silently absent from the log. */
  deliveryStatus?: DeliveryStatus;
  /** Human-readable reason for a non-delivery, straight from the provider. */
  deliveryDetail?: string;
  /** Random reference added to this email's payment link (`?r=`), so a visit to the payment
   *  page can be traced back to this exact send. The link itself carries only plan and amount,
   *  which every customer on the same plan shares. */
  linkRef?: string;
}

/** Records that an email was sent, for audit purposes.
 *  Never throws — a logging failure must not block or fail a send. */
export async function logEmailSent(entry: EmailLogEntry): Promise<void> {
  try {
    const { db } = await connectToDatabase();
    await db.collection('emailLogs').insertOne({
      ...entry,
      deliveryStatus: entry.deliveryStatus ?? 'accepted',
      sentAt: new Date(),
      statusUpdatedAt: new Date(),
    });
  } catch (err) {
    console.error('[EmailLog] Failed to record sent email:', err);
  }
}

/** How far along a message is. Resend does not deliver events in order — "email.delivered"
 *  regularly lands before "email.sent" — so a status may only ever move to a higher rank.
 *  Without this a late "sent" overwrote "delivered" and the log showed SENT forever.
 *  Delayed sits below delivered: a delay notice that arrives after delivery is stale. The
 *  terminal failures share the top rank, so a complaint can still follow a delivery. */
const STATUS_RANK: Record<DeliveryStatus, number> = {
  accepted: 0,
  sent: 1,
  delayed: 2,
  delivered: 3,
  bounced: 4,
  complained: 4,
  rejected: 4,
  failed: 4,
};

/** Statuses a row may be in for `status` to replace it. */
function statusesBelow(status: DeliveryStatus): DeliveryStatus[] {
  const rank = STATUS_RANK[status];
  return (Object.keys(STATUS_RANK) as DeliveryStatus[]).filter((s) => STATUS_RANK[s] < rank);
}

/** - `updated`: the row moved forward to `status`.
 *  - `stale`: the row exists but is already at or past `status`, so the event was ignored.
 *  - `missing`: no row has this id (yet), e.g. the event beat the log insert.
 *  - `error`: the database could not be reached. */
export type DeliveryUpdateResult = 'updated' | 'stale' | 'missing' | 'error';

/** Applies a delivery event to the matching log row, only ever moving its status forward.
 *  Never throws — a webhook that 500s gets retried, and a logging failure is not worth a
 *  retry storm. */
export async function updateDeliveryStatus(
  providerMessageId: string,
  status: DeliveryStatus,
  detail?: string,
): Promise<DeliveryUpdateResult> {
  try {
    const { db } = await connectToDatabase();
    const logs = db.collection('emailLogs');
    // One conditional update, so two events racing each other cannot both win.
    const res = await logs.updateOne(
      {
        providerMessageId,
        $or: [{ deliveryStatus: { $in: statusesBelow(status) } }, { deliveryStatus: { $exists: false } }],
      },
      {
        $set: {
          deliveryStatus: status,
          ...(detail ? { deliveryDetail: detail } : {}),
          statusUpdatedAt: new Date(),
        },
      },
    );
    if (res.matchedCount > 0) return 'updated';
    const exists = await logs.findOne({ providerMessageId }, { projection: { _id: 1 } });
    return exists ? 'stale' : 'missing';
  } catch (err) {
    console.error('[EmailLog] Failed to update delivery status:', err);
    return 'error';
  }
}

/** Records an open or click event. Kept separate from deliveryStatus — engagement doesn't
 *  replace a terminal delivery state, it is additional information on top of it (a delivered
 *  email can later be opened, then clicked). Only the FIRST occurrence's timestamp is kept;
 *  every occurrence increments a count. Uses a pipeline update so "set only if absent" can be
 *  expressed without a read-then-write race. */
export async function recordEngagement(
  providerMessageId: string,
  kind: 'opened' | 'clicked',
  linkUrl?: string,
): Promise<boolean> {
  // Explicit map, not string interpolation — "opened" + "Count" naively gives "openedCount",
  // but the admin table uses "openCount"/"clickCount".
  const atField = kind === 'opened' ? 'openedAt' : 'clickedAt';
  const countField = kind === 'opened' ? 'openCount' : 'clickCount';
  try {
    const { db } = await connectToDatabase();
    const res = await db.collection('emailLogs').updateOne(
      { providerMessageId },
      [
        {
          $set: {
            [atField]: { $ifNull: [`$${atField}`, new Date()] },
            [countField]: { $add: [{ $ifNull: [`$${countField}`, 0] }, 1] },
            ...(linkUrl ? { lastClickedUrl: linkUrl } : {}),
          },
        },
      ],
    );
    return res.matchedCount > 0;
  } catch (err) {
    console.error(`[EmailLog] Failed to record ${kind} event:`, err);
    return false;
  }
}

/** Creates the indexes the admin search and table rely on. Safe to call repeatedly —
 *  createIndex is a no-op when the index already exists with the same spec. */
export async function ensureEmailLogIndexes(): Promise<void> {
  try {
    const { db } = await connectToDatabase();
    const col = db.collection('emailLogs');
    await Promise.all([
      col.createIndex({ toEmail: 1 }),
      col.createIndex({ sentAt: -1 }),
      col.createIndex({ providerMessageId: 1 }, { sparse: true }),
      col.createIndex({ provider: 1, deliveryStatus: 1 }, { sparse: true }),
      col.createIndex({ trigger: 1, sentAt: -1 }),
      col.createIndex({ type: 1, toEmail: 1, sentAt: -1 }),
    ]);
  } catch (err) {
    console.error('[EmailLog] Failed to ensure indexes:', err);
  }
}

/** A fresh reference for one email's payment link. 12 base-36 characters from the CSPRNG:
 *  random, so it reveals nothing about the customer, and long enough that guessing another
 *  email's reference is impractical. */
export function makeLinkRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

/** Adds `r=<ref>` to a payment link, but only to our own `/invoice/` links. Anything else
 *  (a mailto fallback, an external URL) is returned untouched, so the link a customer hovers
 *  over is never changed beyond a query parameter on our own domain. */
export function tagPaymentLink(url: string | undefined, ref: string): string | undefined {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith('/invoice/')) return url;
    parsed.searchParams.set('r', ref);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Records that the payment page was opened from the email holding `linkRef`. Called by the
 *  page once it has rendered in a browser, not when the link is fetched, so mail-security
 *  scanners that pre-open every link mostly don't count. The user agent of the latest view is
 *  kept so any scanner that does run the page can be spotted. Never throws. */
export async function recordLinkView(linkRef: string, userAgent?: string): Promise<boolean> {
  try {
    const { db } = await connectToDatabase();
    const now = new Date();
    const res = await db.collection('emailLogs').updateOne({ linkRef }, [
      {
        $set: {
          firstViewedAt: { $ifNull: ['$firstViewedAt', now] },
          lastViewedAt: now,
          viewCount: { $add: [{ $ifNull: ['$viewCount', 0] }, 1] },
          lastViewUserAgent: (userAgent || '').slice(0, 300),
        },
      },
    ]);
    return res.matchedCount > 0;
  } catch (err) {
    console.error('[EmailLog] Failed to record link view:', err);
    return false;
  }
}
