import { NextRequest, NextResponse } from 'next/server';
import { sendEmail } from '@/app/lib/emailSender';
import { renderPaymentReceiptEmailHtml, renderPaymentFailedEmailHtml, renderRefundEmailHtml, renderFeedbackEmailHtml, renderQueryEmailHtml, getReminderEmailBranding } from '@/app/lib/emailTemplates';
import { logEmailSent, makeLinkRef, tagPaymentLink, type EmailLogEntry } from '@/app/lib/emailLog';
import { normalizeSecurityPin } from '@/app/lib/securityPin';
import { isAdminAuthorized } from '@/app/lib/adminAuth';

// NOTE: app/lib/surveyEmailTemplate.ts (an earlier draft that copied Intuit's own "How
// did we do?" survey email verbatim — including their real spoof@intuit.com report
// address, their legal-notice links, and their copyright footer) is intentionally not
// imported here. Sending that from this domain would impersonate Intuit's own support
// org, not just use QuickBooks branding like the rest of this app does. Use
// renderFeedbackEmailHtml below instead — same idea (NPS request, survey link), but
// honestly from us.

export async function POST(req: NextRequest) {
  try {
    if (!isAdminAuthorized(req)) {
      return NextResponse.json({ error: 'Unauthorized access' }, { status: 401 });
    }

    const body = await req.json();
    const { type, toEmail, customerName, companyName, orderId, planDetails, paymentMethodLabel, licenseNumber, productNumber, numUsers, contractYears } = body;

    if (!toEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
      return NextResponse.json({ error: 'A valid recipient email is required' }, { status: 400 });
    }
    if (type !== 'success' && type !== 'failed' && type !== 'refund' && type !== 'survey' && type !== 'query') {
      return NextResponse.json({ error: 'type must be "success", "failed", "refund", "survey", or "query"' }, { status: 400 });
    }

    const name = (customerName || '').trim() || 'there';
    const fallbackOrderId = orderId || `MANUAL-${Date.now().toString(36).toUpperCase()}`;

    if (type === 'success') {
      const { amountUSD, paidAt, dueDate, securityPin } = body;
      if (amountUSD === undefined || amountUSD === null || isNaN(Number(amountUSD))) {
        return NextResponse.json({ error: 'amountUSD is required' }, { status: 400 });
      }
      // Marked required on the Send form too, but re-checked here: the form is not the only
      // thing that can POST to this route, and a receipt without its pin row is a silent miss.
      const pin = normalizeSecurityPin(securityPin);
      if (!pin) {
        return NextResponse.json({ error: 'A security pin of up to 4 digits is required' }, { status: 400 });
      }

      //   from: 'QuickBooks Enterprise <notifications@quickbooks-solutions.com>',
      //   // notifications@ has no mailbox and no receiving MX — without this, a customer
      //   // reply either bounces or silently vanishes. billing@ is the one that's monitored.
      //   replyTo: 'billing@quickbooks-solutions.com',
      //   to: toEmail,
      //   subject: 'We received your QuickBooks Enterprise payment!',
      //   html: renderPaymentReceiptEmailHtml({ ... }),
      const receiptData = {
        customerName: name,
        toEmail,
        companyName,
        orderId: fallbackOrderId,
        paidAt: paidAt ? new Date(paidAt) : new Date(),
        amountUSD: Number(amountUSD),
        paymentMethodLabel: paymentMethodLabel || 'Card on file',
        planDetails,
        licenseNumber: licenseNumber || undefined,
        productNumber: productNumber || undefined,
        numUsers: numUsers !== undefined && numUsers !== null && numUsers !== '' ? Number(numUsers) : undefined,
        contractYears: contractYears !== undefined && contractYears !== null && contractYears !== '' ? Number(contractYears) : undefined,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        securityPin: pin,
      };
      const { data, error, provider, html } = await sendEmail({
        from: 'Intuit QuickBooks <notifications@quickbooks-solutions.com>',
        replyTo: 'billing@quickbooks-solutions.com',
        to: toEmail,
        subject: 'We received your QuickBooks Enterprise payment!',
        html: renderPaymentReceiptEmailHtml(receiptData),
      });

      // The provider's error is checked before reporting success — a rejected send used to
      // return { success: true } and leave the admin believing the email went out.
      const logBase: EmailLogEntry = {
        type: 'receipt',
        toEmail,
        customerName: name,
        orderId: fallbackOrderId,
        planDetails,
        amountUSD: Number(amountUSD),
        subject: 'We received your QuickBooks Enterprise payment!',
        trigger: 'admin-manual',
      };

      if (error) {
        // Logged before returning: a rejected send is exactly what an admin needs to find
        // in Email Logs later, and returning first left no row at all.
        await logEmailSent({
          ...logBase,
          provider,
          deliveryStatus: 'rejected',
          deliveryDetail: error.message,
        });
        return NextResponse.json({ error: error.message || 'Email provider rejected the send' }, { status: 502 });
      }

      await logEmailSent({ ...logBase, providerMessageId: data?.id, provider, html });
      // No internal payment-notification alert here on purpose — that's reserved for real
      // payment events (the gateway webhooks). A manual/admin-triggered receipt send isn't
      // a new payment, so it shouldn't re-notify the business as if one just happened.
    } else if (type === 'refund') {
      const { refundAmountUSD, refundedAt, reason } = body;
      if (refundAmountUSD === undefined || refundAmountUSD === null || isNaN(Number(refundAmountUSD))) {
        return NextResponse.json({ error: 'refundAmountUSD is required' }, { status: 400 });
      }

      const refundData = {
        customerName: name,
        toEmail,
        companyName,
        orderId: fallbackOrderId,
        refundedAt: refundedAt ? new Date(refundedAt) : new Date(),
        refundAmountUSD: Number(refundAmountUSD),
        paymentMethodLabel: paymentMethodLabel || 'Card on file',
        planDetails,
        reason: reason || undefined,
      };
      const { data, error, provider, html } = await sendEmail({
        from: 'Intuit QuickBooks <notifications@quickbooks-solutions.com>',
        replyTo: 'billing@quickbooks-solutions.com',
        to: toEmail,
        subject: 'Your QuickBooks Enterprise refund has been processed',
        html: renderRefundEmailHtml(refundData),
      });

      const logBase: EmailLogEntry = {
        type: 'refund',
        toEmail,
        customerName: name,
        orderId: fallbackOrderId,
        planDetails,
        amountUSD: Number(refundAmountUSD),
        subject: 'Your QuickBooks Enterprise refund has been processed',
        trigger: 'admin-manual',
      };

      if (error) {
        // Logged before returning: a rejected send is exactly what an admin needs to find
        // in Email Logs later, and returning first left no row at all.
        await logEmailSent({
          ...logBase,
          provider,
          deliveryStatus: 'rejected',
          deliveryDetail: error.message,
        });
        return NextResponse.json({ error: error.message || 'Email provider rejected the send' }, { status: 502 });
      }

      await logEmailSent({ ...logBase, providerMessageId: data?.id, provider, html });
    } else if (type === 'failed') {
      const { amountDueUSD, cancellationDate, updateUrl, dueDate } = body;
      if (amountDueUSD === undefined || amountDueUSD === null || isNaN(Number(amountDueUSD))) {
        return NextResponse.json({ error: 'amountDueUSD is required' }, { status: 400 });
      }
      if (!cancellationDate || !dueDate) {
        return NextResponse.json({ error: 'cancellationDate and dueDate are required' }, { status: 400 });
      }

      //   from: 'QuickBooks Enterprise <notifications@quickbooks-solutions.com>',
      //   // notifications@ has no mailbox and no receiving MX — without this, a customer
      //   // reply either bounces or silently vanishes. billing@ is the one that's monitored.
      //   replyTo: 'billing@quickbooks-solutions.com',
      //   to: toEmail,
      //   subject: 'Action needed: update your QuickBooks Enterprise payment method',
      //   html: renderPaymentFailedEmailHtml({ ... }),
      // Payroll reminders get a different subject/sender (Intuit-run subscription framing)
      // than every other reminder — see getReminderEmailBranding(). Receipts are unaffected.
      const branding = getReminderEmailBranding(planDetails);
      // A reference unique to this send rides on the payment link, so a visit to the payment
      // page can be matched to this email in Email Logs. Only our own /invoice/ links are tagged.
      const linkRef = makeLinkRef();
      const trackedUpdateUrl = tagPaymentLink(updateUrl || undefined, linkRef);
      const reminderData = {
        customerName: name,
        toEmail,
        companyName,
        orderId: fallbackOrderId,
        amountDueUSD: Number(amountDueUSD),
        paymentMethodLabel: paymentMethodLabel || 'the payment method on file',
        cancellationDate: new Date(cancellationDate),
        dueDate: new Date(dueDate),
        planDetails,
        numUsers: numUsers !== undefined && numUsers !== null && numUsers !== '' ? Number(numUsers) : undefined,
        contractYears: contractYears !== undefined && contractYears !== null && contractYears !== '' ? Number(contractYears) : undefined,
        updateUrl: trackedUpdateUrl,
      };
      const { data, error, provider, html } = await sendEmail({
        from: branding.from,
        replyTo: 'billing@quickbooks-solutions.com',
        to: toEmail,
        subject: branding.subject,
        html: renderPaymentFailedEmailHtml(reminderData),
      });

      const logBase: EmailLogEntry = {
        type: 'reminder',
        toEmail,
        customerName: name,
        orderId: fallbackOrderId,
        planDetails,
        amountUSD: Number(amountDueUSD),
        subject: branding.subject,
        trigger: 'admin-manual',
        // Only when the link was actually tagged — a reference with no link behind it can
        // never be viewed, and would just be noise on the row.
        ...(trackedUpdateUrl && trackedUpdateUrl !== updateUrl ? { linkRef } : {}),
      };

      if (error) {
        // Logged before returning: a rejected send is exactly what an admin needs to find
        // in Email Logs later, and returning first left no row at all.
        await logEmailSent({
          ...logBase,
          provider,
          deliveryStatus: 'rejected',
          deliveryDetail: error.message,
        });
        return NextResponse.json({ error: error.message || 'Email provider rejected the send' }, { status: 502 });
      }

      await logEmailSent({ ...logBase, providerMessageId: data?.id, provider, html });
    } else if (type === 'survey') {
      const surveyData = {
        customerName: name === 'there' ? '' : name,
        toEmail,
        companyName: companyName || undefined,
      };
      const { data, error, provider, html } = await sendEmail({
        from: 'QuickBooks Enterprise <notifications@quickbooks-solutions.com>',
        replyTo: 'billing@quickbooks-solutions.com',
        to: toEmail,
        subject: 'We would like your feedback',
        html: renderFeedbackEmailHtml(surveyData),
      });

      const logBase: EmailLogEntry = {
        type: 'survey',
        toEmail,
        customerName: name,
        orderId: fallbackOrderId,
        planDetails,
        amountUSD: 0,
        subject: 'We would like your feedback',
        trigger: 'admin-manual',
      };

      if (error) {
        // Logged before returning: a rejected send is exactly what an admin needs to find
        // in Email Logs later, and returning first left no row at all.
        await logEmailSent({
          ...logBase,
          provider,
          deliveryStatus: 'rejected',
          deliveryDetail: error.message,
        });
        return NextResponse.json({ error: error.message || 'Email provider rejected the send' }, { status: 502 });
      }

      await logEmailSent({ ...logBase, providerMessageId: data?.id, provider, html });
    } else if (type === 'query') {
      const { subject, bodyText } = body;
      if (!subject || !String(subject).trim()) {
        return NextResponse.json({ error: 'A subject/title is required' }, { status: 400 });
      }
      if (!bodyText || !String(bodyText).trim()) {
        return NextResponse.json({ error: 'Message body is required' }, { status: 400 });
      }

      const queryData = {
        customerName: name === 'there' ? '' : name,
        toEmail,
        companyName: companyName || undefined,
        subject: String(subject).trim(),
        bodyText: String(bodyText),
      };
      const { data, error, provider, html } = await sendEmail({
        from: 'QuickBooks Enterprise <notifications@quickbooks-solutions.com>',
        replyTo: 'billing@quickbooks-solutions.com',
        to: toEmail,
        subject: String(subject).trim(),
        html: renderQueryEmailHtml(queryData),
      });

      const logBase: EmailLogEntry = {
        type: 'query',
        messageBody: String(bodyText),
        toEmail,
        customerName: name,
        orderId: fallbackOrderId,
        // A query email isn't about a plan. The admin form has no product picker for this type,
        // but its hidden Product state defaults to Silver, which used to get saved here and show
        // "QuickBooks Enterprise Silver Edition" on every query row in Email Logs. Never log one.
        planDetails: undefined,
        amountUSD: 0,
        subject: String(subject).trim(),
        trigger: 'admin-manual',
      };

      if (error) {
        // Logged before returning: a rejected send is exactly what an admin needs to find
        // in Email Logs later, and returning first left no row at all.
        await logEmailSent({
          ...logBase,
          provider,
          deliveryStatus: 'rejected',
          deliveryDetail: error.message,
        });
        return NextResponse.json({ error: error.message || 'Email provider rejected the send' }, { status: 502 });
      }

      await logEmailSent({ ...logBase, providerMessageId: data?.id, provider, html });
    }

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('[Send Custom Email] Error:', err);
    return NextResponse.json({ error: 'Internal server error', message: err.message }, { status: 500 });
  }
}
