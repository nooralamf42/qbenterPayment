import { redirect } from 'next/navigation';

/** Matches makeLinkRef() in app/lib/emailLog.ts. */
const LINK_REF = /^[0-9a-z]{12}$/;

export default async function PayRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ r?: string | string[] }>;
}) {
  const { id } = await params;
  const { r } = await searchParams;
  // `r` is the per-email reference a reminder adds to its link. It is passed on to the
  // payment page, which reports the view once it has loaded (useLinkViewBeacon). Nothing is
  // recorded here: this redirect is exactly what mail scanners hit when they pre-open links.
  const ref = typeof r === 'string' && LINK_REF.test(r) ? `&r=${r}` : '';
  redirect(`/login?token=${id}${ref}`);
}
