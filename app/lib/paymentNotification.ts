import { sendViaResend } from '@/app/lib/resend';
import { logEmailSent, type EmailTrigger } from '@/app/lib/emailLog';

/** The internal "New Successful Payment" alert sent to the business's own inbox on every
 *  completed payment — distinct from the customer-facing receipt, which is sent manually
 *  from the admin dashboard. Originally only wired up for Authorize.net; this is the shared
 *  version every gateway's webhook calls, so a gateway can't go live without also alerting
 *  the business the way Authorize.net already did.
 *
 *  Calls the Resend adapter directly rather than the switchable sendEmail() dispatcher, so
 *  this internal alert never silently follows whatever the admin panel's provider toggle is
 *  set to, and so it skips the recipient MX pre-check — the destination is our own inbox,
 *  which is known good. The same reasoning as in the sister project, where this notification
 *  has outlived three provider switches. */

export interface PaymentNotificationParams {
  /** Shown in the email heading, e.g. "New Successful Payment (Stripe)". */
  gatewayLabel: string;
  customerName: string;
  email?: string;
  phone?: string;
  companyName?: string;
  address?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  country?: string;
  planDetails?: string;
  amountUSD: number;
  /** e.g. Authorize.net transaction id, Stripe PaymentIntent id, Shopify order id. */
  transactionId: string;
  transactionIdLabel?: string;
  /** Which path raised the alert, recorded on the log row so a missing alert can be traced
   *  back to the webhook or sync that should have sent it. */
  trigger?: EmailTrigger;
  /** Our own order id, so the log row can be tied to the transaction it announces. */
  orderId?: string;
}

function row(label: string, value?: string | number): string {
  if (value === undefined || value === null || value === '') return '';
  return `<tr><td style="padding:8px;border-bottom:1px solid #eee;"><strong>${label}:</strong></td><td style="padding:8px;border-bottom:1px solid #eee;">${value}</td></tr>`;
}

export async function sendPaymentNotificationEmail(params: PaymentNotificationParams): Promise<void> {
  const {
    gatewayLabel, customerName, email, phone, companyName,
    address, city, state, zipCode, country, planDetails,
    amountUSD, transactionId, transactionIdLabel = 'Transaction ID',
    trigger = 'system', orderId,
  } = params;

  const addressLine = [address, [city, state, zipCode].filter(Boolean).join(', '), country]
    .filter(Boolean)
    .join(', ');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #333;">
      <h2 style="color: #2ca01c;">New Successful Payment (${gatewayLabel})</h2>
      <table style="width: 100%; border-collapse: collapse; margin-top: 20px;">
        ${row('Customer', customerName)}
        ${row('Email', email)}
        ${row('Phone', phone)}
        ${row('Company', companyName)}
        ${row('Address', addressLine)}
        ${row('Plan', planDetails)}
        <tr><td style="padding:8px;border-bottom:1px solid #eee;"><strong>Amount:</strong></td><td style="padding:8px;border-bottom:1px solid #eee;color:#2ca01c;font-weight:bold;">$${amountUSD} USD</td></tr>
        <tr><td style="padding:8px;border-bottom:1px solid #eee;"><strong>${transactionIdLabel}:</strong></td><td style="padding:8px;border-bottom:1px solid #eee;font-family:monospace;">${transactionId}</td></tr>
      </table>
    </div>
  `;

  // Where the alert goes is an env var, not a constant: this is a different business from the
  // sister project, and silently inheriting that project's inbox would send this project's
  // payment details to the wrong people. With it unset the alert is skipped and says so,
  // rather than guessing a recipient.
  const alertTo = process.env.PAYMENT_ALERT_EMAIL?.trim();
  if (!alertTo) {
    console.warn(
      `[PaymentNotification] PAYMENT_ALERT_EMAIL is not set — no alert sent for ${gatewayLabel} ${transactionId}.`
    );
    return;
  }

  const subject = `New Successful Payment: $${amountUSD} from ${customerName}`;

  // Logged like every other send. This alert used to bypass the log entirely, so the one email
  // that proves a payment was announced to the business was the only one with no record — and
  // its Resend delivery webhooks arrived with no row to attach to ("No log row for ...").
  const logBase = {
    type: 'notification' as const,
    toEmail: alertTo,
    customerName,
    orderId,
    planDetails,
    amountUSD,
    subject,
    trigger,
  };

  try {
    const { data, error } = await sendViaResend({
      from: 'QuickBooks Solutions <notifications@quickbooks-solutions.com>',
      to: alertTo,
      subject,
      html,
    });
    if (error) {
      console.error(`[PaymentNotification] Email rejected (${gatewayLabel}):`, error.message);
      await logEmailSent({
        ...logBase,
        provider: 'resend',
        deliveryStatus: 'rejected',
        deliveryDetail: error.message,
      });
      return;
    }
    await logEmailSent({
      ...logBase,
      provider: 'resend',
      providerMessageId: data?.id,
      html,
    });
  } catch (err: any) {
    console.error(`[PaymentNotification] Email error (${gatewayLabel}):`, err);
    // Still logged: an alert that threw is exactly the one worth finding later.
    await logEmailSent({
      ...logBase,
      provider: 'resend',
      deliveryStatus: 'failed',
      deliveryDetail: err?.message || String(err),
    });
  }
}
