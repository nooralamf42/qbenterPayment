import { NextRequest, NextResponse } from 'next/server';
import { recordLinkView } from '@/app/lib/emailLog';

/** Matches makeLinkRef(). Checked before touching the database so junk never reaches a query. */
const LINK_REF = /^[0-9a-z]{12}$/;

/** Called by the payment page (useLinkViewBeacon) when a customer opens it from an email link
 *  carrying `?r=<ref>`. Public on purpose — the customer isn't signed in — so it reveals
 *  nothing: the same 204 whether or not the ref matched a send, and no data comes back. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as { r?: unknown } | null;
    const ref = typeof body?.r === 'string' ? body.r : '';
    if (LINK_REF.test(ref)) {
      await recordLinkView(ref, req.headers.get('user-agent') || undefined);
    }
  } catch (err) {
    console.error('[Link View] Failed:', err);
  }
  return new NextResponse(null, { status: 204 });
}
