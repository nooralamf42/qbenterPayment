/**
 * Domain warm-up sender.
 *
 *   node scripts/warmup-email.mjs a@example.com b@example.com
 *   node scripts/warmup-email.mjs --dry-run a@example.com
 *
 * Sends short, plain, conversational mail — no template, no logo, no footer. That is the point:
 * warming a fresh sending domain with branded transactional-looking mail is what gets it filtered.
 * Each message goes as both text/plain and a minimal HTML part, the way an ordinary mail client
 * sends.
 *
 * Deliberately NOT routed through app/lib/emailSender.ts. These are not customer emails and
 * should not appear in the Email Logs table next to real receipts, and they intentionally skip
 * the branded templates that funnel applies.
 *
 * Reads RESEND_API_KEY from .env (gitignored). Sending domain must be verified in Resend.
 */
import fs from 'node:fs';
import path from 'node:path';

const FROM = 'Noor Alam <notifications@quickbooks-solutions.com>';
const REPLY_TO = 'contact@qbenterprise.us';

/** Gap between sends. A burst of simultaneous mail from a fresh domain reads worse to receiving
 *  servers than the same messages spread out. */
const GAP_MS = 20_000;

/** Varied bodies on purpose: identical text to several addresses in one run is itself a spam
 *  signal, which would work against the warm-up. Picked round-robin. */
const BODIES = [
  { subject: 'Quick hello', text: `Hi,\n\nJust checking in — how are things going on your end? Nothing urgent from me,\nI wanted to see if this reaches you alright.\n\nLet me know if anything needs looking at.\n\nThanks,\nNoor` },
  { subject: 'How are things?', text: `Hello,\n\nHope your week is going well. No particular news here — just dropping a line\nto see how everything is tracking on your side.\n\nHappy to catch up whenever suits.\n\nBest,\nNoor` },
  { subject: 'Checking in', text: `Hi there,\n\nThought I would send a quick note. How is everything going? Nothing needed\nfrom you, just keeping in touch.\n\nGive me a shout if anything comes up.\n\nCheers,\nNoor` },
  { subject: 'Touching base', text: `Hi,\n\nNothing pressing — just saying hello and seeing how things are going.\nLet me know if there is anything you want me to look at.\n\nAll the best,\nNoor` },
];

function readEnv() {
  const file = path.join(process.cwd(), '.env');
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')];
      })
  );
}

const asHtml = (text) =>
  '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222">' +
  text.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('') +
  '</div>';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const recipients = args.filter((a) => !a.startsWith('--'));

if (recipients.length === 0) {
  console.error('Usage: node scripts/warmup-email.mjs [--dry-run] <email> [email ...]');
  process.exit(1);
}

const bad = recipients.filter((r) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r));
if (bad.length) {
  console.error('Not valid email addresses:', bad.join(', '));
  process.exit(1);
}

const key = process.env.RESEND_API_KEY || readEnv().RESEND_API_KEY;
if (!key && !dryRun) {
  console.error('RESEND_API_KEY not found in the environment or .env');
  process.exit(1);
}

for (const [i, to] of recipients.entries()) {
  const body = BODIES[i % BODIES.length];

  if (dryRun) {
    console.log(`would send  ${to.padEnd(30)} "${body.subject}"`);
    continue;
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: FROM,
      to: [to],
      reply_to: REPLY_TO,
      subject: body.subject,
      text: body.text,
      html: asHtml(body.text),
    }),
  });

  const json = await res.json().catch(() => null);
  console.log(
    `${res.ok ? 'sent   ' : 'FAILED '} ${to.padEnd(30)} ${res.status}  ${res.ok ? json?.id : json?.message || ''}`
  );

  if (i < recipients.length - 1) await new Promise((r) => setTimeout(r, GAP_MS));
}
