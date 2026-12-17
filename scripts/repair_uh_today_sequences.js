/**
 * Repair UH 17 Dec 2026: auto IDs jumped to 32/33 because an old UH 31-17-12
 * (order dated March) inflated the counter. Renumber today's 32→1, 33→2 and
 * reset all branches' sequence counters for today to same-day max only.
 */
require('dotenv').config();
const { Client } = require('pg');

const TODAY = process.env.REPAIR_DATE || '2026-12-17';

function parseSeq(receipt) {
  const m = String(receipt || '').match(/(\d+)-(\d{1,2})-(\d{1,2})(?:-\d{2,4})?$/);
  return m ? parseInt(m[1], 10) : null;
}

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  await c.query('BEGIN');

  try {
    // Renumber UH 32 → 1 and UH 33 → 2 for today's orders only
    const renames = [
      { from: 'UH 32-17-12', to: 'UH 1-17-12' },
      { from: 'UH 33-17-12', to: 'UH 2-17-12' },
    ];
    for (const { from, to } of renames) {
      // Ensure target not already used today by a different ticket
      const clash = await c.query(
        `SELECT id, receipt_number FROM orders
         WHERE branch_id = 8
           AND COALESCE(is_voided, FALSE) = FALSE
           AND DATE(order_date) = $1::date
           AND UPPER(TRIM(receipt_number)) = UPPER($2)
           AND UPPER(TRIM(receipt_number)) <> UPPER($3)`,
        [TODAY, to, from]
      );
      if (clash.rowCount > 0) {
        throw new Error(`Cannot rename ${from} → ${to}: target already used today`);
      }
      const upd = await c.query(
        `UPDATE orders
         SET receipt_number = $1
         WHERE branch_id = 8
           AND COALESCE(is_voided, FALSE) = FALSE
           AND DATE(order_date) = $2::date
           AND UPPER(TRIM(receipt_number)) = UPPER($3)
         RETURNING id, receipt_number`,
        [to, TODAY, from]
      );
      console.log(`renamed ${from} → ${to}`, upd.rowCount, upd.rows.map((r) => r.id));
    }

    // Reset every branch counter for today to max sequence among today's orders
    const branches = await c.query(
      `SELECT id, code FROM branches WHERE COALESCE(is_active, TRUE) = TRUE`
    );
    for (const b of branches.rows) {
      const rows = await c.query(
        `SELECT DISTINCT receipt_number FROM orders
         WHERE branch_id = $1
           AND COALESCE(is_voided, FALSE) = FALSE
           AND DATE(order_date) = $2::date`,
        [b.id, TODAY]
      );
      let maxSeq = 0;
      for (const row of rows.rows) {
        const seq = parseSeq(row.receipt_number);
        if (Number.isFinite(seq)) maxSeq = Math.max(maxSeq, seq);
      }
      await c.query(
        `INSERT INTO branch_receipt_sequences (branch_id, seq_date, last_seq)
         VALUES ($1, $2::date, $3)
         ON CONFLICT (branch_id, seq_date)
         DO UPDATE SET last_seq = EXCLUDED.last_seq, updated_at = CURRENT_TIMESTAMP`,
        [b.id, TODAY, maxSeq]
      );
      console.log(`counter ${b.code} last_seq=${maxSeq}`);
    }

    await c.query('COMMIT');
    console.log('OK repair complete');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
