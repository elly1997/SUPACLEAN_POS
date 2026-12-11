const axios = require('axios');
const db = require('../database/db');
const { formatCustomerReceiptId, getBranchReceiptPrefix } = require('./receipt');
const { computeDedupeKey, hasRecentDuplicate, hasRecentIdenticalMessage, hasRecentCategorySms, categoryForType, withLock } = require('./smsDedupe');

// SMS notification service
// This is a template - you'll need to integrate with a Tanzanian SMS provider
// Common providers: Africa's Talking, Twilio (Tanzania), SMS Gateway API

let smsSendingEnabledCache = { value: true, fetchedAtMs: 0 };

async function dbGetAsync(sql, params = []) {
  // PostgreSQL adapter: returns a Promise.
  const ret = db.get(sql, params);
  if (ret && typeof ret.then === 'function') return ret;

  // SQLite adapter: callback style.
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

async function isGlobalSmsSendingEnabled() {
  const now = Date.now();
  // Reduce DB reads during loops (e.g. sending reminders).
  if (now - smsSendingEnabledCache.fetchedAtMs < 5000) return smsSendingEnabledCache.value;

  try {
    const row = await dbGetAsync('SELECT setting_value FROM settings WHERE setting_key = ?', ['sms_sending_enabled']);
    const raw = row?.setting_value;
    const enabled =
      raw == null
        ? true
        : !['false', '0', 'disabled', 'disable', 'off'].includes(String(raw).toLowerCase().trim());
    smsSendingEnabledCache = { value: enabled, fetchedAtMs: now };
    return enabled;
  } catch (err) {
    // Fail open: if the settings table lookup fails, don't accidentally stop SMS.
    console.error('SMS global switch lookup failed:', err?.message || err);
    return true;
  }
}

async function sendSMS(phone, message, options = {}) {
  const { customerId, orderId, notificationType = 'ready' } = options;

  const dedupeKey = computeDedupeKey({
    ...options,
    customerId,
    notificationType
  });

  // Remove any non-numeric characters and ensure it starts with country code
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.startsWith('255') 
    ? `+${cleanPhone}` 
    : `+255${cleanPhone.slice(-9)}`;

  // ONE SMS AT A TIME per recipient: the duplicate check and the claim (pending row) happen
  // inside a per-phone lock, so parallel requests (e.g. several lines of one receipt marked
  // ready at once, double clicks, two devices) cannot all pass the check and each send.
  const claim = await withLock(`sms:${formattedPhone}`, async () => {
    // 24-hour cap: one reminder-type SMS and one receipt-type SMS per customer per 24h.
    // One-click manual reminders for a single receipt bypass the cap (per-receipt duplicate check still applies).
    if (!options.bypassCategoryLimit && (await hasRecentCategorySms(db, { customerId, notificationType }))) {
      console.log(
        `SMS:  SMS skipped (24h limit): customer ${customerId} already received a ${categoryForType(notificationType)} SMS in the last 24h`
      );
      return {
        skip: {
          success: true,
          skippedDuplicate: true,
          rateLimited24h: true,
          message: `SMS skipped — customer already received a ${categoryForType(notificationType)} SMS in the last 24 hours`
        }
      };
    }

    if (dedupeKey && customerId) {
      const dup = await hasRecentDuplicate(db, {
        customerId,
        notificationType,
        dedupeKey
      });
      if (dup) {
        console.log(
          `SMS:  SMS skipped (duplicate within window): customer ${customerId} type ${notificationType} key ${dedupeKey}`
        );
        return {
          skip: {
            success: true,
            skippedDuplicate: true,
            message: 'SMS skipped — already sent recently for this receipt/customer and type'
          }
        };
      }
    }

    // Safety net for any caller without a dedupe key: never send the identical text to the
    // same phone twice within a short window.
    if (await hasRecentIdenticalMessage(db, { recipient: formattedPhone, message })) {
      console.log(`SMS:  SMS skipped (identical message to ${formattedPhone} sent moments ago)`);
      return {
        skip: {
          success: true,
          skippedDuplicate: true,
          message: 'SMS skipped — identical message was just sent to this number'
        }
      };
    }

    const globallyEnabled = await isGlobalSmsSendingEnabled();
    if (!globallyEnabled) {
      // Track the deliberate suppression (helps admin debugging).
      let suppressedNotificationId = null;
      if (customerId) {
        try {
          const insertResult = await db.run(
            `INSERT INTO notifications (customer_id, order_id, notification_type, channel, recipient, message, status, dedupe_key)
             VALUES (?, ?, ?, 'sms', ?, ?, 'disabled', ?)`,
            [customerId, orderId || null, notificationType, formattedPhone, message, dedupeKey || null]
          );
          suppressedNotificationId = insertResult?.row?.id ?? insertResult?.lastID ?? null;
        } catch (insertErr) {
          console.error('SMS (suppressed): failed to create notification record:', insertErr.message);
        }
      }
      return {
        skip: {
          success: true,
          smsSuppressed: true,
          skippedDisabled: true,
          message: 'SMS suppressed (globally disabled)',
          notificationId: suppressedNotificationId,
        }
      };
    }

    // Claim: record a 'pending' notification BEFORE calling the carrier. Other requests that
    // arrive meanwhile see this row (see hasRecentDuplicate) and skip.
    let pendingId = null;
    if (customerId) {
      try {
        const insertResult = await db.run(
          `INSERT INTO notifications (customer_id, order_id, notification_type, channel, recipient, message, status, dedupe_key)
           VALUES (?, ?, ?, 'sms', ?, ?, 'pending', ?)`,
          [customerId, orderId || null, notificationType, formattedPhone, message, dedupeKey || null]
        );
        pendingId = insertResult?.row?.id ?? insertResult?.lastID ?? null;
      } catch (insertErr) {
        // Unique violation: another request or server instance already claimed this exact
        // message for this number (see uq_notifications_marketing_once). Do not send.
        if (insertErr && insertErr.code === '23505') {
          console.log(`SMS:  SMS skipped (already claimed by another request): ${formattedPhone} key ${dedupeKey}`);
          return {
            skip: {
              success: true,
              skippedDuplicate: true,
              message: 'SMS skipped — this message was already sent or is being sent to this number'
            }
          };
        }
        console.error('SMS: failed to create notification record:', insertErr.message);
      }
    }
    return { notificationId: pendingId };
  });

  if (claim.skip) return claim.skip;
  const notificationId = claim.notificationId;

  try {
    const provider = (process.env.SMS_PROVIDER || 'africastalking').toLowerCase();
    const apiKey = process.env.SMS_API_KEY || process.env.TWILIO_AUTH_TOKEN;

    // If no SMS provider configured, just log (for development)
    if (!apiKey) {
      console.log(`SMS:  SMS (not sent - no API key): ${formattedPhone}`);
      console.log(`Message: ${message}`);
      if (notificationId) {
        db.run(
          `UPDATE notifications SET status = 'logged', sent_at = CURRENT_TIMESTAMP, error_message = 'No API key configured' WHERE id = ?`,
          [notificationId]
        );
      }
      return { success: true, message: 'SMS logged (no API key configured)', notificationId };
    }

    // ----- Twilio -----
    if (provider === 'twilio') {
      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      const fromNumber = process.env.TWILIO_PHONE_NUMBER;
      if (!accountSid || !authToken || !fromNumber) {
        throw new Error('Twilio requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER in .env');
      }
      try {
        const response = await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
          new URLSearchParams({
            To: formattedPhone,
            From: fromNumber,
            Body: message
          }),
          {
            auth: { username: accountSid, password: authToken },
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
          }
        );
        if (response.data && response.data.sid) {
          if (notificationId) {
            db.run(
              `UPDATE notifications SET status = 'sent', sent_at = CURRENT_TIMESTAMP WHERE id = ?`,
              [notificationId]
            );
          }
          return { success: true, message: 'SMS sent successfully', notificationId, provider: 'twilio' };
        }
        throw new Error('Twilio returned no message SID');
      } catch (apiError) {
        const errMsg = apiError.response?.data?.message || apiError.message;
        console.error('Twilio SMS error:', errMsg);
        if (notificationId) {
          db.run(
            `UPDATE notifications SET status = 'failed', error_message = ? WHERE id = ?`,
            [errMsg, notificationId]
          );
        }
        return { success: false, error: errMsg, notificationId };
      }
    }

    // ----- Africa's Talking (default) -----
    const smsConfig = {
      apiKey: process.env.SMS_API_KEY,
      apiUrl: process.env.SMS_API_URL || 'https://api.africastalking.com/version1/messaging',
      username: process.env.SMS_USERNAME,
    };
    if (!smsConfig.username) {
      console.warn('SMS:  SMS: SMS_USERNAME is not set. Set it in .env (e.g. "sandbox" for testing or your Africa\'s Talking app username for production).');
    }
    if (smsConfig.apiKey && smsConfig.username) {
      try {
        const response = await axios.post(
          smsConfig.apiUrl,
          new URLSearchParams({
            username: smsConfig.username,
            message: message,
            to: formattedPhone,
            from: process.env.SMS_SENDER_ID || 'SUPACLEAN'
          }),
          {
            headers: {
              'apiKey': smsConfig.apiKey,
              'Content-Type': 'application/x-www-form-urlencoded',
              'Accept': 'application/json'
            }
          }
        );
        if (response.data && response.data.SMSMessageData) {
          const recipients = response.data.SMSMessageData.Recipients || [];
          const first = recipients[0];
          const success = recipients.length > 0 && (first.status === 'Success' || first.statusCode === 101 || first.statusCode === 102);
          if (success) {
            if (notificationId) {
              db.run(
                `UPDATE notifications SET status = 'sent', sent_at = CURRENT_TIMESTAMP WHERE id = ?`,
                [notificationId]
              );
            }
            return { success: true, message: 'SMS sent successfully', notificationId, provider: 'africas_talking' };
          }
          const apiErrMsg = first?.status || first?.message || response.data.SMSMessageData.Message || 'SMS API returned error status';
          console.error('SMS:  Africa\'s Talking SMS error:', apiErrMsg, 'Response:', JSON.stringify(response.data));
          throw new Error(apiErrMsg);
        }
        console.error('SMS:  Africa\'s Talking unexpected response:', JSON.stringify(response.data));
        throw new Error('Unexpected response from SMS API');
      } catch (apiError) {
        const errData = apiError.response?.data;
        const errMsg = errData?.message || errData?.SMSMessageData?.Message || apiError.message;
        console.error('SMS:  Africa\'s Talking SMS failed:', errMsg, errData ? 'Data: ' + JSON.stringify(errData) : '');
        if (notificationId) {
          db.run(
            `UPDATE notifications SET status = 'failed', error_message = ? WHERE id = ?`,
            [String(errMsg).slice(0, 255), notificationId]
          );
        }
        throw apiError;
      }
    }

    if (notificationId) {
      db.run(
        `UPDATE notifications SET status = 'logged', sent_at = CURRENT_TIMESTAMP, error_message = 'No API key configured' WHERE id = ?`,
        [notificationId]
      );
    }
    return { success: true, message: 'SMS logged (no API key configured)', notificationId, logged: true };
  } catch (error) {
    console.error('Error sending SMS:', error);
    
    // Update notification status with error
    if (notificationId) {
      db.run(
        `UPDATE notifications SET status = 'failed', error_message = ? WHERE id = ?`,
        [error.message, notificationId]
      );
    }
    
    return { success: false, error: error.message, notificationId };
  }
}

/** Delivery numbers shown in ready SMS (English and Swahili) */
const DELIVERY_PHONE_1 = '0713370421';
const DELIVERY_PHONE_2 = '0752757635';

/** Include Swahili translation in same SMS (set SMS_INCLUDE_SWAHILI=false to disable) */
function includeSwahili() {
  return process.env.SMS_INCLUDE_SWAHILI !== 'false';
}

function generateReadyNotification(receiptNumber, customerName, estimatedDate = null, payment = {}) {
  const name = String(customerName || 'Mteja').trim();
  const receipt = String(receiptNumber || '').trim();
  const totalAmount = Number(payment.totalAmount ?? 0);
  const paidAmount = Number(payment.paidAmount ?? 0);
  const balanceDue = Number(payment.balanceDue ?? Math.max(0, totalAmount - paidAmount));
  const amountText = Math.max(0, Math.round((Number.isFinite(totalAmount) ? totalAmount : 0) * 100) / 100).toLocaleString();
  const paidText = Math.max(0, Math.round((Number.isFinite(paidAmount) ? paidAmount : 0) * 100) / 100).toLocaleString();
  const balanceText = Math.max(0, Math.round((Number.isFinite(balanceDue) ? balanceDue : 0) * 100) / 100).toLocaleString();

  if (Math.max(0, balanceDue) <= 0) {
    return `Habari ${name}, oda yako ${receipt} imepokelewa Tsh. ${amountText} PAID. Karibu sana`;
  }
  return `Habari ${name} oda yako ${receipt} imepokelewa, Advance ${paidText} Salio ${balanceText} Tshs. Karibu sana`;
}

function generateOrderConfirmation(receiptNumber, customerName, totalAmount, estimatedDate = null) {
  let message = `Habari ${customerName}, thank you for your order! Receipt: ${receiptNumber}. Amount: TSh ${totalAmount.toLocaleString()}`;
  if (estimatedDate) {
    const date = new Date(estimatedDate);
    const dateStr = date.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
    message += `. Est. ready: ${dateStr}`;
  }
  return message;
}

/**
 * Format payment_status for display in SMS (English)
 */
function formatPaymentStatusForSms(status) {
  const map = {
    paid_full: 'Paid',
    not_paid: 'Not Paid',
    advance: 'Advance',
    credit: 'Credit'
  };
  return map[status] || (status || 'Not Paid');
}

/**
 * Format payment_status for Swahili SMS
 */
function formatPaymentStatusForSmsSwahili(status) {
  const map = {
    paid_full: 'Imelipwa',
    not_paid: 'Haijalipwa',
    advance: 'Mapema',
    credit: 'Mkopo'
  };
  return map[status] || (status || 'Haijalipwa');
}

/**
 * Terms & Conditions URL for SMS (set TERMS_AND_CONDITIONS_URL in .env for full URL, e.g. https://yoursite.com/terms)
 */
function getTermsAndConditionsUrl() {
  return process.env.TERMS_AND_CONDITIONS_URL || '';
}

/** Keep the historical setting key so existing SMS preferences remain effective. */
const SMS_POINTS_SETTING_KEY = 'sms_show_tokens';
let smsPointsEnabledCache = { value: true, fetchedAtMs: 0 };

async function isSmsPointsEnabled() {
  const now = Date.now();
  if (now - smsPointsEnabledCache.fetchedAtMs < 5000) return smsPointsEnabledCache.value;
  try {
    const row = await dbGetAsync('SELECT setting_value FROM settings WHERE setting_key = ?', [SMS_POINTS_SETTING_KEY]);
    const raw = row?.setting_value;
    const enabled =
      raw == null
        ? true
        : !['false', '0', 'disabled', 'disable', 'off'].includes(String(raw).toLowerCase().trim());
    smsPointsEnabledCache = { value: enabled, fetchedAtMs: now };
    return enabled;
  } catch (err) {
    // Fail open: default behaviour is to show the loyalty point balance.
    console.error('SMS loyalty-points toggle lookup failed:', err?.message || err);
    return true;
  }
}

/**
 * Current loyalty point balance for a customer (0 if no wallet yet).
 * Returns null when the toggle is off or the lookup fails, so the SMS simply omits the segment.
 */
async function getLoyaltyPointsForSms(customerId) {
  if (!customerId) return null;
  if (!(await isSmsPointsEnabled())) return null;
  try {
    const row = await dbGetAsync('SELECT COALESCE(current_points, 0) AS points FROM loyalty_points WHERE customer_id = ?', [
      customerId
    ]);
    return Math.max(0, Math.floor(Number(row?.points) || 0));
  } catch (err) {
    console.error('SMS loyalty-points lookup failed:', err?.message || err);
    return null;
  }
}

/** Compact SMS point segment, e.g. "Points (12)". Empty when the balance is invalid. */
function formatPointsSmsSegment(points) {
  if (points === null || points === undefined || points === '') return '';
  const n = Number(points);
  if (!Number.isFinite(n)) return '';
  return `Points (${Math.max(0, Math.floor(n))})`;
}

/**
 * Join head + tail within maxLen. The tail (points segment, sign-off) is always kept;
 * only the head is shortened with "..." if needed.
 */
function fitSmsHeadAndTail(head, tail, maxLen) {
  const h = String(head || '').replace(/\s+/g, ' ').trim();
  const t = String(tail || '').replace(/\s+/g, ' ').trim();
  const full = t ? `${h} ${t}` : h;
  if (full.length <= maxLen) return full;
  const room = maxLen - (t ? t.length + 1 : 0) - 3;
  return `${h.slice(0, Math.max(0, room)).trimEnd()}...${t ? ` ${t}` : ''}`;
}

/** One SMS segment (GSM-7). Longer messages are billed as multi-part. */
const SMS_SINGLE_SEGMENT_MAX = 160;

/**
 * Make a customer name safe for GSM-7 SMS: drop accents (José → Jose), keep letters, digits, space, . ' -.
 * Falls back to `fallback` when nothing usable is left.
 */
function toSmsSafeName(name, fallback) {
  const cleaned = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 .'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

/** First word of a name ("Humphrey Simba" → "Humphrey"). */
function firstNameOf(name) {
  return String(name || '').trim().split(' ')[0] || String(name || '');
}

/**
 * Build a message with the full name; if it would exceed one SMS segment, rebuild with
 * the first name only. `makeParts(name)` returns { head, tail } and the tail is always kept.
 */
function composeSmsWithNameFallback(makeParts, fullName, maxLen = SMS_SINGLE_SEGMENT_MAX) {
  let parts = makeParts(fullName);
  const joinedLen = (p) => `${p.head} ${p.tail}`.replace(/\s+/g, ' ').trim().length;
  if (joinedLen(parts) > maxLen) {
    const first = firstNameOf(fullName);
    if (first && first !== fullName) {
      parts = makeParts(first);
    }
  }
  return fitSmsHeadAndTail(parts.head, parts.tail, maxLen);
}

/**
 * Order receipt SMS – sent once after printing receipt. Detailed but brief; includes T&C link.
 *
 * @param {string} receiptNumber - Customer-facing receipt ID, e.g. "UH 1-25-11"
 * @param {string} customerName
 * @param {string|number} customerId
 * @param {string} itemsDescription - e.g. "2x Wash & Fold (Blue); 1x Iron (Shirts)"
 * @param {number} totalAmount - Total in TSh
 * @param {string} paymentStatus - paid_full, not_paid, advance, credit
 * @param {string} [estimatedDate] - Optional estimated collection date for SMS
 * @param {number|null} [points] - Customer's current points balance; null omits the segment
 */
function generateOrderReceiptSms(receiptNumber, customerName, customerId, itemsDescription, totalAmount, paymentStatus, estimatedDate = null, points = null) {
  const amountStr = typeof totalAmount === 'number' ? totalAmount.toLocaleString() : String(totalAmount);
  const statusStr = formatPaymentStatusForSms(paymentStatus);
  const safeReceipt = String(receiptNumber || '').replace(/\s+/g, ' ').trim();
  const pointsPart = formatPointsSmsSegment(points);
  const makeParts = (name) => ({
    head: `Habari ${name}, receipt ${safeReceipt}, TSh ${amountStr}, ${statusStr}.`,
    tail: pointsPart ? `${pointsPart}. Thank you.` : 'Thank you.'
  });
  return composeSmsWithNameFallback(makeParts, toSmsSafeName(customerName, 'Customer'));
}

const PREFIXED_RECEIPT_RE = /^[A-Za-z0-9]{2,10}\s+\d/;

/**
 * Customer-facing receipt ID for ANY SMS/WhatsApp text: always carries the branch code
 * (e.g. "KN 5-20-11"). Older receipts were stored without the prefix ("5-20-11"), so the branch is
 * resolved from whatever context is available and added. Already-prefixed numbers are left as is.
 *
 * @param {string} receiptNumber - stored receipt number (prefixed or legacy)
 * @param {{ branchId?: number|string|null, branchCode?: string|null, orderId?: number|string|null, customerId?: number|string|null }} [ctx]
 */
/** Strip trailing -YY year suffix for SMS so messages stay short (e.g. "WP 3-8-12-26" -> "WP 3-8-12"). */
function stripYearSuffixForSms(label) {
  return String(label || '').replace(/^((?:[A-Za-z0-9]{2,10}\s+)?\d+-\d{1,2}-\d{1,2})-\d{2,4}$/, '$1');
}

async function getCustomerReceiptLabel(receiptNumber, ctx = {}) {
  const raw = String(receiptNumber || '').trim();
  if (!raw) return raw;

  // Strips the legacy " (YY)" suffix and "-YY" year suffix for SMS; keeps branch prefix.
  const cleaned = stripYearSuffixForSms(formatCustomerReceiptId(raw, null, null));
  if (PREFIXED_RECEIPT_RE.test(cleaned)) return cleaned;

  let prefix = ctx.branchCode ? String(ctx.branchCode).trim().toUpperCase() : '';
  if (!prefix) {
    try {
      let branchId = ctx.branchId != null && ctx.branchId !== '' ? ctx.branchId : null;
      if (branchId == null && ctx.orderId != null) {
        const row = await dbGetAsync('SELECT branch_id FROM orders WHERE id = ?', [ctx.orderId]);
        branchId = row?.branch_id ?? null;
      }
      if (branchId == null && ctx.customerId != null) {
        const row = await dbGetAsync(
          `SELECT branch_id FROM orders
           WHERE customer_id = ? AND UPPER(TRIM(receipt_number)) = UPPER(?) AND branch_id IS NOT NULL
           LIMIT 1`,
          [ctx.customerId, raw]
        );
        branchId = row?.branch_id ?? null;
      }
      if (branchId != null) {
        prefix = (await getBranchReceiptPrefix(branchId)) || '';
      }
    } catch (err) {
      console.error('SMS receipt label lookup failed:', err?.message || err);
    }
  }
  return stripYearSuffixForSms(formatCustomerReceiptId(raw, null, prefix || null));
}

/** Max storage days policy (SMS + business rule reference). */
const MAX_STORAGE_DAYS = 45;

/** Full calendar days from `from` to `to` (UTC date parts). */
function calendarDaysUtc(from, to) {
  const a = new Date(from);
  const b = new Date(to);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  const a0 = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const b0 = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate());
  return Math.max(0, Math.floor((b0 - a0) / 86400000));
}

/** Full calendar days past estimated collection (0 if none or not yet due). Same logic as collection reminders. */
function daysOverdueFromEstimated(estimatedDate) {
  if (!estimatedDate) return 0;
  const now = new Date();
  const due = new Date(estimatedDate);
  if (Number.isNaN(due.getTime()) || due >= now) return 0;
  return calendarDaysUtc(due, now);
}

/**
 * Collection reminder SMS (Swahili).
 *
 * @param {string} receiptNumber
 * @param {string} customerName
 * @param {number} daysOverdue - Days after estimated_collection_date (due = received + 3 days)
 * @param {number} balanceDue
 * @param {number|null} [points] - Customer's current points balance; null omits the segment
 */
function generateCollectionReminder(receiptNumber, customerName, daysOverdue = 0, balanceDue = 0, points = null) {
  const overdueDays = Number.isFinite(Number(daysOverdue)) ? Math.max(0, Number(daysOverdue)) : 0;
  const safeBalance = Number.isFinite(Number(balanceDue)) ? Math.max(0, Number(balanceDue)) : 0;
  const balanceText = Number(safeBalance).toLocaleString();
  const safeReceipt = String(receiptNumber || '').replace(/\s+/g, ' ').trim();
  const pointsPart = formatPointsSmsSegment(points);
  const tail = pointsPart ? `${pointsPart}. Karibu sana.` : 'Karibu sana.';
  const makeParts = (name) => ({
    head: `Habari ${name}, oda yako tayari kuchukuliwa. Risiti: ${safeReceipt}. Siku za kuchelewa: ${overdueDays}. Salio: TSh ${balanceText}.`,
    tail
  });
  return composeSmsWithNameFallback(makeParts, toSmsSafeName(customerName, 'Mteja'));
}

/**
 * Invoice / payment notice reminder for monthly billing
 */
function generateInvoiceReminder(invoiceNumber, companyName, amountDue, dueDate, daysOverdue = 0) {
  const amountStr = typeof amountDue === 'number' ? amountDue.toLocaleString() : String(amountDue);
  let message = `SUPACLEAN: Hello ${companyName}, payment reminder for Invoice ${invoiceNumber}. Amount due: TSh ${amountStr}. Due date: ${dueDate}`;
  if (daysOverdue > 0) {
    message += `. This invoice is ${daysOverdue} day${daysOverdue > 1 ? 's' : ''} overdue. Please arrange payment.`;
  } else {
    message += `. Please pay by due date. Thank you.`;
  }
  return message;
}

/**
 * Short payment notice (fits better in SMS character limits)
 */
function generatePaymentNoticeShort(invoiceNumber, companyName, amountDue, daysOverdue = 0) {
  const amountStr = typeof amountDue === 'number' ? amountDue.toLocaleString() : String(amountDue);
  if (daysOverdue > 0) {
    return `SUPACLEAN: Invoice ${invoiceNumber} (${companyName}) is overdue. Balance: TSh ${amountStr}. Please pay.`;
  }
  return `SUPACLEAN: Invoice ${invoiceNumber} (${companyName}) - TSh ${amountStr} due. Please pay on time.`;
}

module.exports = {
  sendSMS,
  generateReadyNotification,
  getCustomerReceiptLabel,
  generateOrderConfirmation,
  generateCollectionReminder,
  MAX_STORAGE_DAYS,
  calendarDaysUtc,
  daysOverdueFromEstimated,
  generateInvoiceReminder,
  generatePaymentNoticeShort,
  generateOrderReceiptSms,
  getLoyaltyPointsForSms,
  formatPointsSmsSegment,
  getTokensForSms: getLoyaltyPointsForSms,
  formatTokensSmsSegment: formatPointsSmsSegment,
  getTermsAndConditionsUrl,
  formatPaymentStatusForSms,
  formatPaymentStatusForSmsSwahili
};
