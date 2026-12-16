/**
 * Repair mangled receipts like "MN MN MN1-17-6" → "MN 1-17-6" for all branches.
 * On collision with another customer, allocate next free sequence for that day/month.
 */
require('dotenv').config();
process.chdir(require('path').join(__dirname, '..'));
const db = require('../server/database/query');
const {
  parseReceiptNumber,
  buildPrefixedReceiptNumber,
  getBranchReceiptPrefix,
} = require('../server/utils/receipt');

(async () => {
  const rows = await db.all(
    `SELECT o.id, o.receipt_number, o.branch_id, o.customer_id, UPPER(TRIM(b.code)) AS code
     FROM orders o
     JOIN branches b ON b.id = o.branch_id
     WHERE COALESCE(o.is_voided, FALSE) = FALSE
       AND o.branch_id IS NOT NULL
       AND b.code IS NOT NULL AND TRIM(b.code) <> ''
       AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
     ORDER BY o.branch_id, o.id`,
    []
  );
  console.log('Non-canonical receipts to repair:', (rows || []).length);

  let repaired = 0;
  let skipped = 0;
  const samples = [];

  // Group by id for unique updates; process one row at a time but reuse max-seq cache
  const maxSeqCache = new Map(); // `${branchId}:${day}:${month}` → maxSeq

  async function nextFree(branchId, prefix, day, month, preferSeq) {
    const key = `${branchId}:${day}:${month}`;
    if (!maxSeqCache.has(key)) {
      const existing = await db.all(
        `SELECT receipt_number FROM orders
         WHERE branch_id = ?
           AND COALESCE(is_voided, FALSE) = FALSE`,
        [branchId]
      );
      let max = 0;
      for (const r of existing || []) {
        const p = parseReceiptNumber(r.receipt_number);
        if (p.day === day && p.month === month && Number.isFinite(p.sequence)) {
          max = Math.max(max, p.sequence);
        }
      }
      maxSeqCache.set(key, max);
    }
    let seq = Math.max(preferSeq || 1, maxSeqCache.get(key) + 1);
    for (let i = 0; i < 300; i += 1) {
      const candidate = buildPrefixedReceiptNumber(prefix, seq, day, month);
      const clash = await db.get(
        `SELECT id, customer_id FROM orders
         WHERE branch_id = ?
           AND COALESCE(is_voided, FALSE) = FALSE
           AND UPPER(TRIM(receipt_number)) = UPPER(?)
         LIMIT 1`,
        [branchId, candidate]
      );
      if (!clash) {
        maxSeqCache.set(key, seq);
        return candidate;
      }
      seq += 1;
    }
    return null;
  }

  for (const row of rows || []) {
    const prefix = String(row.code || (await getBranchReceiptPrefix(row.branch_id)) || '')
      .trim()
      .toUpperCase();
    if (!prefix) {
      skipped += 1;
      continue;
    }
    const parsed = parseReceiptNumber(row.receipt_number);
    if (!parsed.core || !Number.isFinite(parsed.sequence)) {
      skipped += 1;
      continue;
    }

    let desired = buildPrefixedReceiptNumber(prefix, parsed.sequence, parsed.day, parsed.month);
    const current = String(row.receipt_number || '').replace(/\s+/g, ' ').trim();
    if (current.toUpperCase() === desired.toUpperCase()) continue;

    // Needs repair if not already canonical PREFIX seq-d-m
    const canonical = new RegExp(`^${prefix}\\s+\\d+-\\d{1,2}-\\d{1,2}$`, 'i');
    if (canonical.test(current) && current.toUpperCase() === desired.toUpperCase()) continue;
    if (canonical.test(current)) continue; // already clean enough

    const clash = await db.get(
      `SELECT id, customer_id FROM orders
       WHERE branch_id = ?
         AND COALESCE(is_voided, FALSE) = FALSE
         AND id <> ?
         AND UPPER(TRIM(receipt_number)) = UPPER(?)
       LIMIT 1`,
      [row.branch_id, row.id, desired]
    );

    if (clash && Number(clash.customer_id) !== Number(row.customer_id)) {
      desired = await nextFree(row.branch_id, prefix, parsed.day, parsed.month, parsed.sequence);
      if (!desired) {
        skipped += 1;
        continue;
      }
    }

    if (current.toUpperCase() === String(desired).toUpperCase()) continue;

    await db.run(`UPDATE orders SET receipt_number = ? WHERE id = ?`, [desired, row.id]);
    repaired += 1;
    if (samples.length < 15) samples.push({ id: row.id, from: current, to: desired });
  }

  const bad = await db.all(
    `SELECT b.code, COUNT(*)::int AS n
     FROM orders o
     JOIN branches b ON b.id = o.branch_id
     WHERE COALESCE(o.is_voided, FALSE) = FALSE
       AND o.receipt_number !~* ('^' || b.code || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
     GROUP BY b.code
     ORDER BY n DESC`,
    []
  );

  console.log({ repaired, skipped, samples, still_noncanonical: bad });
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
