const moment = require('moment');
const QRCode = require('qrcode');
const db = require('../database/query');

/**
 * Parse receipt strings such as "UH 1-17-6-26", "UH 1-17-6", "1-17-6-26", "1-17-6", or legacy "15-15-03 (26)".
 */
function parseReceiptNumber(receiptNumber) {
  const raw = String(receiptNumber || '').trim();
  const parenYearMatch = raw.match(/\s*\((\d{2})\)\s*$/);
  const strippedYear = raw.replace(/\s*\(\d{2}\)\s*$/, '').trim();

  // Trailing seq-day-month — works for bare, spaced, glued ("MN1-17-6"), and mangled ("MN MN MN1-17-6")
  const tail = strippedYear.match(/(\d+)-(\d{1,2})-(\d{1,2})(?:-(\d{2,4}))?$/);
  if (!tail) {
    return { prefix: null, sequence: null, day: null, month: null, year: null, core: strippedYear };
  }

  const sequence = parseInt(tail[1], 10);
  const day = parseInt(tail[2], 10);
  const month = parseInt(tail[3], 10);
  const yearStr = tail[4] || (parenYearMatch ? parenYearMatch[1] : null);
  const year2 = yearStr ? String(yearStr).slice(-2) : null;
  const coreBase = `${tail[1]}-${tail[2]}-${tail[3]}`;
  const core = year2 ? `${coreBase}-${year2}` : coreBase;

  const before = strippedYear.slice(0, strippedYear.length - tail[0].length);
  const letterCodes = before.match(/[A-Za-z]{2,10}/g);
  const prefix = letterCodes && letterCodes.length ? letterCodes[letterCodes.length - 1].toUpperCase() : null;

  return {
    prefix,
    sequence,
    day,
    month,
    year: year2 ? parseInt(year2, 10) : null,
    core,
  };
}

function formatYear2(year) {
  if (year == null || year === '') return null;
  const s = String(year).trim();
  if (/^\d{4}$/.test(s)) return s.slice(-2);
  if (/^\d{2}$/.test(s)) return s;
  const n = parseInt(s, 10);
  if (Number.isFinite(n) && n >= 0) return String(n % 100).padStart(2, '0');
  return null;
}

function buildPrefixedReceiptNumber(prefix, sequence, day, month) {
  const p = String(prefix || '').trim().toUpperCase();
  const seq = Number(sequence);
  const d = parseInt(day, 10);
  const m = parseInt(month, 10);
  if (!p || !Number.isFinite(seq) || seq < 1) return '';
  return `${p} ${seq}-${d}-${m}`;
}

async function getBranchReceiptPrefix(branchId) {
  if (branchId == null || branchId === '') return null;
  try {
    const row = await db.get('SELECT code, name FROM branches WHERE id = ?', [branchId]);
    if (!row) return null;
    const code = String(row.code || '').trim();
    if (code) return code.toUpperCase();
    const letters = String(row.name || '').replace(/[^A-Za-z]/g, '');
    return (letters.slice(0, 2) || 'BR').toUpperCase();
  } catch (e) {
    console.warn('getBranchReceiptPrefix:', e.message);
    return null;
  }
}

/**
 * Max sequence already used for this branch on this calendar day only.
 * Do NOT scan historical LIKE %-DD-MM patterns — old/misdated receipts
 * (e.g. UH 31-17-12 on a March order) must not inflate today's counter.
 */
async function getMaxReceiptSequenceFromOrders(branchId, prefix, day, month, dateStr, queryClient = null) {
  const runner = queryClient || db;
  const targetDay = parseInt(day, 10);
  const targetMonth = parseInt(month, 10);
  let rows;
  if (branchId != null) {
    const result = queryClient
      ? await queryClient.query(
          `SELECT receipt_number FROM orders
           WHERE branch_id = $1
             AND COALESCE(is_voided, FALSE) = FALSE
             AND DATE(order_date) = $2::date`,
          [branchId, dateStr]
        )
      : await runner.all(
          `SELECT receipt_number FROM orders
           WHERE branch_id = ?
             AND COALESCE(is_voided, FALSE) = FALSE
             AND DATE(order_date) = ?`,
          [branchId, dateStr]
        );
    rows = queryClient ? result.rows : result;
  } else {
    const result = queryClient
      ? await queryClient.query(
          `SELECT receipt_number FROM orders
           WHERE branch_id IS NULL
             AND COALESCE(is_voided, FALSE) = FALSE
             AND DATE(order_date) = $1::date`,
          [dateStr]
        )
      : await runner.all(
          `SELECT receipt_number FROM orders
           WHERE branch_id IS NULL
             AND COALESCE(is_voided, FALSE) = FALSE
             AND DATE(order_date) = ?`,
          [dateStr]
        );
    rows = queryClient ? result.rows : result;
  }
  let maxSeq = 0;
  for (const row of rows || []) {
    const p = parseReceiptNumber(row.receipt_number);
    if (prefix) {
      if (p.prefix && p.prefix !== prefix) continue;
    }
    // Count any seq-day-month on this order_date; prefer matching DD-MM when present
    if (!Number.isFinite(p.sequence)) continue;
    if (p.day != null && p.month != null) {
      if (p.day === targetDay && p.month === targetMonth) {
        maxSeq = Math.max(maxSeq, p.sequence);
      }
    } else {
      maxSeq = Math.max(maxSeq, p.sequence);
    }
  }
  return maxSeq;
}

/**
 * Collision check for auto-allocation: same branch + same calendar day only.
 * Historical tickets that reuse DD-MM on another order_date must not block today's sequence.
 */
async function findExistingReceiptOwnerOnBranchDate(
  receiptNumber,
  branchId,
  dateStr,
  queryClient = null
) {
  const cleaned = String(receiptNumber || '').trim();
  if (!cleaned) return { exists: false };
  if (branchId == null || branchId === '') {
    if (queryClient) {
      const res = await queryClient.query(
        `SELECT receipt_number, customer_id, branch_id
         FROM orders
         WHERE branch_id IS NULL
           AND COALESCE(is_voided, FALSE) = FALSE
           AND DATE(order_date) = $1::date
           AND UPPER(TRIM(receipt_number)) = UPPER($2)
         ORDER BY id ASC
         LIMIT 1`,
        [dateStr, cleaned]
      );
      const row = res.rows[0];
      return row ? { exists: true, ...row } : { exists: false };
    }
    const row = await db.get(
      `SELECT receipt_number, customer_id, branch_id
       FROM orders
       WHERE branch_id IS NULL
         AND COALESCE(is_voided, FALSE) = FALSE
         AND DATE(order_date) = ?
         AND UPPER(TRIM(receipt_number)) = UPPER(?)
       ORDER BY id ASC
       LIMIT 1`,
      [dateStr, cleaned]
    );
    return row ? { exists: true, ...row } : { exists: false };
  }

  const prefix = await getBranchReceiptPrefix(branchId);
  const variants = receiptLookupVariants(cleaned, prefix).map((v) => v.toUpperCase());
  if (!variants.length) return { exists: false };

  if (queryClient) {
    const ph = variants.map((_, i) => `$${i + 3}`).join(', ');
    const res = await queryClient.query(
      `SELECT receipt_number, customer_id, branch_id
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND DATE(order_date) = $2::date
         AND UPPER(TRIM(receipt_number)) IN (${ph})
       ORDER BY id ASC
       LIMIT 1`,
      [Number(branchId), dateStr, ...variants]
    );
    const row = res.rows[0];
    return row ? { exists: true, ...row } : { exists: false };
  }

  const ph = variants.map(() => '?').join(', ');
  const row = await db.get(
    `SELECT receipt_number, customer_id, branch_id
     FROM orders
     WHERE branch_id = ?
       AND COALESCE(is_voided, FALSE) = FALSE
       AND DATE(order_date) = ?
       AND UPPER(TRIM(receipt_number)) IN (${ph})
     ORDER BY id ASC
     LIMIT 1`,
    [Number(branchId), dateStr, ...variants]
  );
  return row ? { exists: true, ...row } : { exists: false };
}

/**
 * Check whether a receipt_number already exists on an active (non-voided) order.
 * Voided receipts do not block reuse of the same ID.
 * Returns { exists, customer_id, branch_id, receipt_number } or { exists: false }.
 */
async function findExistingReceiptOwner(receiptNumber, queryClient = null) {
  const cleaned = String(receiptNumber || '').trim();
  if (!cleaned) return { exists: false };
  if (queryClient) {
    const res = await queryClient.query(
      `SELECT receipt_number, customer_id, branch_id
       FROM orders
       WHERE UPPER(TRIM(receipt_number)) = UPPER($1)
         AND COALESCE(is_voided, FALSE) = FALSE
       ORDER BY id ASC
       LIMIT 1`,
      [cleaned]
    );
    const row = res.rows[0];
    return row ? { exists: true, ...row } : { exists: false };
  }
  const row = await db.get(
    `SELECT receipt_number, customer_id, branch_id
     FROM orders
     WHERE UPPER(TRIM(receipt_number)) = UPPER(?)
       AND COALESCE(is_voided, FALSE) = FALSE
     ORDER BY id ASC
     LIMIT 1`,
    [cleaned]
  );
  return row ? { exists: true, ...row } : { exists: false };
}

/**
 * Atomically allocate the next receipt sequence for a branch and calendar day.
 * Sequences are independent per branch and reset each calendar day (start at 1).
 * Collision checks are scoped to the same branch + same order date so historical
 * misdated IDs (same DD-MM on another day) cannot steal today's numbers.
 * @param {import('pg').PoolClient} [txClient] When provided, runs inside caller's transaction.
 */
async function allocateBranchReceiptSequence(branchId, prefix, day, month, dateStr, txClient = null) {
  const bid = branchId != null ? Number(branchId) : 0;

  const allocate = async (client) => {
    await client.query(
      `INSERT INTO branch_receipt_sequences (branch_id, seq_date, last_seq)
       VALUES ($1, $2::date, 0)
       ON CONFLICT (branch_id, seq_date) DO NOTHING`,
      [bid, dateStr]
    );
    const locked = await client.query(
      `SELECT last_seq FROM branch_receipt_sequences
       WHERE branch_id = $1 AND seq_date = $2::date
       FOR UPDATE`,
      [bid, dateStr]
    );
    let current = Number(locked.rows[0]?.last_seq || 0);
    // Floor against same-day orders so we never reuse a number already on today's tickets.
    // (Stale high last_seq from the old history-wide seed must be reset in DB separately.)
    const maxFromOrders = await getMaxReceiptSequenceFromOrders(
      branchId,
      prefix,
      day,
      month,
      dateStr,
      client
    );
    current = Math.max(current, maxFromOrders);
    let nextSeq = current + 1;
    // Same branch + same calendar day only — other days/branches keep their own sequences
    for (let attempt = 0; attempt < 500; attempt++) {
      const candidate =
        prefix && branchId != null
          ? buildPrefixedReceiptNumber(prefix, nextSeq, day, month)
          : `${nextSeq}-${parseInt(day, 10)}-${parseInt(month, 10)}`;
      const existing = await findExistingReceiptOwnerOnBranchDate(
        candidate,
        branchId,
        dateStr,
        client
      );
      if (!existing.exists) break;
      nextSeq += 1;
    }
    await client.query(
      `UPDATE branch_receipt_sequences
       SET last_seq = $1, updated_at = CURRENT_TIMESTAMP
       WHERE branch_id = $2 AND seq_date = $3::date`,
      [nextSeq, bid, dateStr]
    );
    return nextSeq;
  };

  if (txClient) {
    return allocate(txClient);
  }

  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    const nextSeq = await allocate(client);
    await client.query('COMMIT');
    return nextSeq;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** @deprecated Use allocateBranchReceiptSequence */
async function nextBranchReceiptSequence(branchId, prefix, day, month, dateStr) {
  return allocateBranchReceiptSequence(branchId, prefix, day, month, dateStr);
}

/**
 * Attach branch prefix to manual / import ids like "1-17-6" → "UH 1-17-6".
 * If the manager already typed the branch code ("UH 1-17-6"), keep it (must match branch).
 * Pass `prefix` when already loaded to avoid a DB hit per row.
 */
async function normalizeReceiptNumberForBranch(receiptId, branchId, prefixOverride) {
  const raw = String(receiptId || '')
    .replace(/_/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return { ok: false, error: 'Receipt id is empty' };
  const prefix = String(
    prefixOverride !== undefined ? prefixOverride : await getBranchReceiptPrefix(branchId) || ''
  )
    .trim()
    .toUpperCase();
  const parsed = parseReceiptNumber(raw);
  if (!parsed.core || !/^\d+-\d{1,2}-\d{1,2}(-\d{2})?$/.test(parsed.core)) {
    return { ok: false, error: `Invalid receipt format: ${raw}` };
  }
  if (!prefix) {
    // No branch code configured — store core only (legacy)
    return { ok: true, receiptNumber: parsed.core, core: parsed.core, prefix: null };
  }
  if (parsed.prefix) {
    if (parsed.prefix !== prefix) {
      return {
        ok: false,
        error: `Receipt prefix "${parsed.prefix}" does not match this branch code "${prefix}". Use "${prefix} …" or enter the number without a prefix.`,
      };
    }
    const receiptNumber = buildPrefixedReceiptNumber(
      parsed.prefix,
      parsed.sequence,
      parsed.day,
      parsed.month
    );
    return { ok: true, receiptNumber, core: parsed.core, prefix };
  }
  // Manager typed bare id — write branch code automatically
  const receiptNumber = buildPrefixedReceiptNumber(prefix, parsed.sequence, parsed.day, parsed.month);
  return { ok: true, receiptNumber, core: parsed.core, prefix, auto_prefixed: true };
}

/** Variants to match legacy bare ids and prefixed ids for one branch. */
function receiptLookupVariants(receiptId, branchPrefix) {
  const raw = String(receiptId || '').replace(/\s+/g, ' ').trim();
  const parsed = parseReceiptNumber(raw);
  const prefix = String(branchPrefix || '').trim().toUpperCase();
  const set = new Set();
  if (raw) set.add(raw);
  if (parsed.core) set.add(parsed.core);
  if (parsed.prefix && parsed.sequence != null) {
    set.add(buildPrefixedReceiptNumber(parsed.prefix, parsed.sequence, parsed.day, parsed.month));
  }
  if (prefix && parsed.sequence != null && parsed.day != null && parsed.month != null) {
    set.add(buildPrefixedReceiptNumber(prefix, parsed.sequence, parsed.day, parsed.month));
  }
  return [...set].filter(Boolean);
}

/**
 * Duplicate check for a normalized receipt at a branch.
 * Treats bare "7-28-11" and "KN 7-28-11" as the same id within that branch.
 */
async function findExistingReceiptOwnerInBranch(receiptNumber, branchId, queryClient = null) {
  const cleaned = String(receiptNumber || '').trim();
  if (!cleaned) return { exists: false };
  if (branchId == null || branchId === '') {
    return findExistingReceiptOwner(cleaned, queryClient);
  }
  const prefix = await getBranchReceiptPrefix(branchId);
  const variants = receiptLookupVariants(cleaned, prefix).map((v) => v.toUpperCase());
  if (!variants.length) return { exists: false };

  if (queryClient) {
    const ph = variants.map((_, i) => `$${i + 2}`).join(', ');
    const res = await queryClient.query(
      `SELECT receipt_number, customer_id, branch_id
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND UPPER(TRIM(receipt_number)) IN (${ph})
       ORDER BY id ASC
       LIMIT 1`,
      [Number(branchId), ...variants]
    );
    const row = res.rows[0];
    return row ? { exists: true, ...row } : { exists: false };
  }

  const ph = variants.map(() => '?').join(', ');
  const row = await db.get(
    `SELECT receipt_number, customer_id, branch_id
     FROM orders
     WHERE branch_id = ?
       AND COALESCE(is_voided, FALSE) = FALSE
       AND UPPER(TRIM(receipt_number)) IN (${ph})
     ORDER BY id ASC
     LIMIT 1`,
    [Number(branchId), ...variants]
  );
  return row ? { exists: true, ...row } : { exists: false };
}

// Generate unique receipt number: {prefix }?{sequence}-{DD}-{MM} (per branch when branchId set).
async function generateReceiptNumberAsync(targetDate = new Date(), branchId = null, retryCount = 0) {
  const today = new Date(targetDate);
  if (Number.isNaN(today.getTime())) {
    throw new Error('Invalid date provided for receipt generation');
  }
  const day = String(today.getDate()).padStart(2, '0');
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const dateStr = moment(today).format('YYYY-MM-DD');

  try {
    const prefix = branchId != null ? await getBranchReceiptPrefix(branchId) : null;

    if (prefix && branchId != null) {
      const sequence = await allocateBranchReceiptSequence(branchId, prefix, day, month, dateStr);
      return buildPrefixedReceiptNumber(prefix, sequence, day, month);
    }

    const sequence = await allocateBranchReceiptSequence(null, null, day, month, dateStr);
    return `${sequence}-${day}-${month}`;
  } catch (err) {
    console.error('Error generating receipt number:', err);
    if (retryCount < 3) {
      return generateReceiptNumberAsync(today, branchId, retryCount + 1);
    }
    const timestampSeq = Date.now() % 100000;
    const prefix = branchId != null ? await getBranchReceiptPrefix(branchId) : null;
    const core = `${timestampSeq}-${day}-${month}`;
    return prefix ? `${prefix} ${core}` : core;
  }
}

function generateReceiptNumber(callback, retryCount = 0) {
  generateReceiptNumberAsync(undefined, null, retryCount)
    .then((receiptNumber) => callback(null, receiptNumber))
    .catch((err) => callback(err, null));
}

async function generateReceiptNumberPromise(targetDate = new Date(), branchId = null) {
  return generateReceiptNumberAsync(targetDate, branchId);
}

function generateReceiptNumberFallback(callback, day, month, year, dateStr, receiptPattern, retryCount = 0) {
  generateReceiptNumberAsync()
    .then((receiptNumber) => callback(null, receiptNumber))
    .catch(() => {
      const timestampSeq = Date.now() % 100000;
      const d = String(new Date().getDate()).padStart(2, '0');
      const m = String(new Date().getMonth() + 1).padStart(2, '0');
      callback(null, `${timestampSeq}-${d}-${m}`);
    });
}

function generateReceiptNumberSync() {
  const today = new Date();
  const day = String(today.getDate()).padStart(2, '0');
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const sequence = Date.now() % 10000;
  return `${sequence}-${day}-${month}`;
}

/**
 * Customer-facing receipt label. Uses stored prefix when present; otherwise optional branchPrefix.
 */
function formatCustomerReceiptId(receiptNumber, itemCount = null, branchPrefix = null) {
  let base = String(receiptNumber || '')
    .replace(/\s*\(\d{2}\)\s*$/, '')
    .trim();
  const alreadyPrefixed = /^[A-Za-z0-9]{2,10}\s+\d/.test(base);
  if (!alreadyPrefixed && branchPrefix) {
    const p = String(branchPrefix).trim().toUpperCase();
    if (p) base = `${p} ${base}`;
  }
  const count = Number.parseInt(itemCount, 10);
  if (!Number.isFinite(count) || count <= 0) return base || String(receiptNumber || '');
  return `${base} (${count})`;
}

function formatBranchReceiptLine(order) {
  const name = order?.branch_name;
  const prefix = order?.branch_code;
  if (name && prefix) return `Branch: ${name} (${prefix})\n`;
  if (name) return `Branch: ${name}\n`;
  if (prefix) return `Branch ID: ${prefix}\n`;
  if (order?.branch_id) return `Branch ID: ${order.branch_id}\n`;
  return '';
}

async function calculateTotal(service, quantity = 1, weight = 0, deliveryType = 'standard', expressMultiplier = 0) {
  let baseTotal = (service.base_price || 0) * quantity;
  if (service.price_per_item > 0) {
    baseTotal += service.price_per_item * quantity;
  }
  if (service.price_per_kg > 0 && weight > 0) {
    baseTotal += service.price_per_kg * weight;
  }
  if (deliveryType !== 'standard' && expressMultiplier > 0) {
    return baseTotal * expressMultiplier;
  }
  return baseTotal;
}

function calculateTotalSync(service, quantity = 1, weight = 0, deliveryType = 'standard', expressMultiplier = 0) {
  let baseTotal = (service.base_price || 0) * quantity;
  if (service.price_per_item > 0) {
    baseTotal += service.price_per_item * quantity;
  }
  if (service.price_per_kg > 0 && weight > 0) {
    baseTotal += service.price_per_kg * weight;
  }
  if (deliveryType !== 'standard' && expressMultiplier > 0) {
    return baseTotal * expressMultiplier;
  }
  return baseTotal;
}

async function generateReceiptQRCode(order, customer, service) {
  try {
    const qrData = {
      receiptNumber: order.receipt_number,
      date: moment(order.order_date).format('DD/MM/YYYY HH:mm'),
      customer: customer.name,
      phone: customer.phone,
      service: service.name,
      quantity: order.quantity,
      color: order.color || '',
      amount: order.total_amount,
      status: order.status,
      estimatedCollection: order.estimated_collection_date
        ? moment(order.estimated_collection_date).format('DD/MM/YYYY HH:mm')
        : '',
      branch: order.branch_name || null,
      branchPrefix: order.branch_code || null,
    };
    const qrString = JSON.stringify(qrData);
    const qrCodeDataURL = await QRCode.toDataURL(qrString, {
      width: 200,
      margin: 2,
      color: { dark: '#000000', light: '#FFFFFF' },
    });
    return qrCodeDataURL;
  } catch (error) {
    console.error('Error generating QR code:', error);
    return null;
  }
}

async function formatReceiptAsync(order, customer, service) {
  const estimatedCollectionDate = order.estimated_collection_date
    ? `Est. Collection: ${moment(order.estimated_collection_date).format('DD/MM/YYYY HH:mm')}\n`
    : '';
  const itemName = order.garment_type || service.name;
  let cleanNotes = order.special_instructions || '';
  if (cleanNotes) {
    cleanNotes = cleanNotes.replace(/Item ID:\s*\d+/gi, '').trim();
    cleanNotes = cleanNotes.replace(/^[\s|]*|[\s|]*$/g, '').trim();
  }
  const totalAmount = parseFloat(order.total_amount) || 0;
  const qrCodeDataURL = await generateReceiptQRCode(order, customer, service);
  const branchLine = formatBranchReceiptLine(order);
  const branchLocation = order.branch_name ? `${order.branch_name}, Tanzania` : 'Arusha, Tanzania';
  const displayReceiptNo = formatCustomerReceiptId(
    order.receipt_number,
    null,
    order.branch_code
  );
  const receipt = {
    text: `
═══════════════════════════════════
         SUPACLEAN
   Laundry & Dry Cleaning
   ${branchLocation}
═══════════════════════════════════

Receipt No: ${displayReceiptNo}
${branchLine}Date: ${moment(order.order_date).format('DD/MM/YYYY HH:mm')}
${estimatedCollectionDate}
Customer: ${customer.name}
Phone: ${customer.phone}
───────────────────────────────────
${itemName} x${order.quantity}
${order.color ? `Color: ${order.color}\n` : ''}
───────────────────────────────────
Total: TSh ${totalAmount.toLocaleString()}
${order.payment_status === 'not_paid' ? 'Status: NOT PAID' : order.payment_status === 'paid_full' ? `Status: PAID (${(order.payment_method || 'cash').toUpperCase()})` : `Status: ADVANCE (${(order.payment_method || 'cash').toUpperCase()})\nPaid: TSh ${(order.paid_amount || 0).toLocaleString()}\nBalance: TSh ${(totalAmount - (order.paid_amount || 0)).toLocaleString()}`}
───────────────────────────────────

═══════════════════════════════════
`,
    qrCode: qrCodeDataURL,
  };
  return receipt;
}

function formatReceipt(order, customer, service) {
  const estimatedCollectionDate = order.estimated_collection_date
    ? `Est. Collection: ${moment(order.estimated_collection_date).format('DD/MM/YYYY HH:mm')}\n`
    : '';
  const itemName = order.garment_type || service.name;
  let cleanNotes = order.special_instructions || '';
  if (cleanNotes) {
    cleanNotes = cleanNotes.replace(/Item ID:\s*\d+/gi, '').trim();
    cleanNotes = cleanNotes.replace(/^[\s|]*|[\s|]*$/g, '').trim();
  }
  const totalAmount = parseFloat(order.total_amount) || 0;
  const branchLine = formatBranchReceiptLine(order);
  const displayReceiptNo = formatCustomerReceiptId(
    order.receipt_number,
    null,
    order.branch_code
  );
  const receipt = `
═══════════════════════════════════
         SUPACLEAN
   Laundry & Dry Cleaning
   ${order.branch_name ? order.branch_name + ', Tanzania' : 'Arusha, Tanzania'}
═══════════════════════════════════

Receipt No: ${displayReceiptNo}
${branchLine}Date: ${moment(order.order_date).format('DD/MM/YYYY HH:mm')}
${estimatedCollectionDate}
Customer: ${customer.name}
Phone: ${customer.phone}
───────────────────────────────────
${itemName} x${order.quantity}
${order.color ? `Color: ${order.color}\n` : ''}
───────────────────────────────────
Total: TSh ${totalAmount.toLocaleString()}
${order.payment_status === 'not_paid' ? 'Status: NOT PAID' : order.payment_status === 'paid_full' ? `Status: PAID (${(order.payment_method || 'cash').toUpperCase()})` : `Status: ADVANCE (${(order.payment_method || 'cash').toUpperCase()})\nPaid: TSh ${(order.paid_amount || 0).toLocaleString()}\nBalance: TSh ${(totalAmount - (order.paid_amount || 0)).toLocaleString()}`}
───────────────────────────────────

═══════════════════════════════════
`;
  return receipt;
}

module.exports = {
  generateReceiptNumber,
  generateReceiptNumberAsync,
  generateReceiptNumberPromise,
  calculateTotal: calculateTotalSync,
  calculateTotalAsync: calculateTotal,
  formatReceipt,
  formatReceiptAsync,
  generateReceiptQRCode,
  formatCustomerReceiptId,
  parseReceiptNumber,
  getBranchReceiptPrefix,
  buildPrefixedReceiptNumber,
  normalizeReceiptNumberForBranch,
  receiptLookupVariants,
  formatBranchReceiptLine,
  allocateBranchReceiptSequence,
  findExistingReceiptOwner,
  findExistingReceiptOwnerInBranch,
  findExistingReceiptOwnerOnBranchDate,
};
