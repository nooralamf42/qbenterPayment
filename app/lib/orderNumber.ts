/** The order number shown to people: in the payment alert, on receipts, and in the admin.
 *
 *  It is Shopify's own order number, exactly as Shopify shows it to the customer. The store's
 *  order ID format uses the prefix below, so new orders are named #73061006, #73061007, ...
 *  rather than #1006 — and because ours is the same string, the number in our alert, our
 *  receipt and Shopify's own confirmation email always match.
 *
 *  Orders placed before the prefix was set keep their original names (Shopify does not rename
 *  existing orders), so those still show as e.g. #1005 — matching what Shopify has for them.
 *
 *  Stored once per order on the record as `orderNumber`, like the security pin, so every
 *  email about an order shows the same number. */

/** Must match Settings → General → Order ID → Prefix in the Shopify admin. Only used for
 *  orders that have no Shopify number of their own (AllPay). */
export const ORDER_NUMBER_PREFIX = '#7306';

/** Shopify's order name pulled out of whatever carries it: "#73061006" stays as it is, and
 *  "SHOPIFY-#1005" (how a record stores it) becomes "#1005". Undefined when there is none.
 *
 *  Only a `#`-prefixed number counts. Trailing digits alone are not enough: AllPay's order ids
 *  are UUIDs, many of which end in digits ("…db9bebf64888"), and treating that fragment as an
 *  order number would produce one that looks traceable but leads nowhere. */
export function storeOrderNumber(source?: string | null): string | undefined {
  if (!source) return undefined;
  const digits = String(source).match(/#(\d+)\s*$/)?.[1];
  return digits ? `#${digits}` : undefined;
}

/** Six random digits, never starting with 0. */
function randomSixDigits(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(100_000 + (bytes[0] % 900_000));
}

/** The number to show for an order. With a Shopify number, that number unchanged. Without
 *  one — AllPay has no short sequential number — the store prefix and six random digits,
 *  e.g. #7306482913, so it reads like the others. Six, not four: Shopify's own numbers are
 *  the prefix plus a four-digit counter, and a four-digit random tail could collide with a
 *  real Shopify order; ten digits cannot until the store has taken 100,000 orders. */
export function makeOrderNumber(storeName?: string | null): string {
  return storeOrderNumber(storeName) ?? `${ORDER_NUMBER_PREFIX}${randomSixDigits()}`;
}

interface OrderRecord {
  _id: unknown;
  orderNumber?: string;
  fsOrderReference?: string;
}

/** Returns the record's order number, creating and saving one if it has none — so an order
 *  completed before order numbers were stored gets one the first time it is needed, and keeps
 *  it. The write is conditional on the field still being absent: two simultaneous first uses
 *  would otherwise each save a number and the second would silently replace the first. */
export async function ensureOrderNumber(
  // Typed loosely so this file does not pull in the mongodb types.
  collection: {
    updateOne: (f: object, u: object) => Promise<{ modifiedCount: number }>;
    findOne: (f: object) => Promise<{ orderNumber?: string } | null>;
  },
  record: OrderRecord,
): Promise<string> {
  if (record.orderNumber) return record.orderNumber;

  const candidate = makeOrderNumber(record.fsOrderReference);
  const res = await collection.updateOne(
    { _id: record._id, orderNumber: { $exists: false } },
    { $set: { orderNumber: candidate } },
  );
  if (res.modifiedCount === 1) return candidate;

  // Someone else saved one first: use theirs, so both callers show the same number.
  const fresh = await collection.findOne({ _id: record._id });
  return fresh?.orderNumber || candidate;
}
