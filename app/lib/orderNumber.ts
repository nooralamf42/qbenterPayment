/** The order number shown to people, in place of the store's own sequential one.
 *
 *  Shopify numbers orders #1001, #1002, ... — which tells anyone who sees one roughly how many
 *  orders the business has taken. The displayed number is eight random digits followed by the
 *  store's own number, e.g. 48213907-1005: it no longer reads as a small running count, and
 *  the real order is still findable in Shopify by the part after the dash.
 *
 *  Generated ONCE per order and stored on the record as `orderNumber`, like the security pin.
 *  It must never be regenerated on display — an alert, a receipt and a resend of that receipt
 *  all have to show the same number, or the customer is holding a number nobody can trace. */

/** Eight random digits, never starting with 0 so it always reads as eight digits. */
function randomEightDigits(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  // 10,000,000 .. 99,999,999. Modulo bias over a 32-bit source is ~2%, irrelevant for a
  // display number whose uniqueness comes from the store number after it, not from this.
  return String(10_000_000 + (bytes[0] % 90_000_000));
}

/** The store's own number with its decoration removed: "#1005" → "1005",
 *  "SHOPIFY-#1005" → "1005". Undefined when there is no store number to carry.
 *
 *  Only a `#`-prefixed number counts. Trailing digits alone are not enough: AllPay's order ids
 *  are UUIDs, many of which end in digits ("…db9bebf64888"), and carrying that fragment would
 *  produce a number that looks traceable but leads nowhere. */
export function storeOrderNumber(source?: string | null): string | undefined {
  if (!source) return undefined;
  return String(source).match(/#(\d+)\s*$/)?.[1];
}

/** A new display number. With a store number, `48213907-1005`; without one (a gateway that
 *  has no short sequential number), just the eight digits. */
export function makeOrderNumber(storeNumber?: string | null): string {
  const tail = storeOrderNumber(storeNumber);
  return tail ? `${randomEightDigits()}-${tail}` : randomEightDigits();
}

interface OrderRecord {
  _id: unknown;
  orderNumber?: string;
  fsOrderReference?: string;
}

/** Returns the record's display number, creating and saving one if it has none — so an order
 *  completed before display numbers existed gets one the first time it is needed, and keeps it.
 *  The write is conditional on the field still being absent: two simultaneous first uses would
 *  otherwise each save a different number and the second would silently replace the first. */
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
