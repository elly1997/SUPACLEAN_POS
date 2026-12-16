/**
 * Finish remaining bare receipts that collide with an existing prefixed id.
 * Same customer+bare id share one new unique PREFIX seq-day-month.
 */
require('dotenv').config();
const { Client } = require('pg');

function parseCore(receipt) {
  const raw = String(receipt || '')
    .replace(/\s*\(\d{2}\)\s*$/, '')
    .trim();
  const m = raw.match(/^(\d+)-(\d{1,2})-(\d{1,2})(?:-(\d{2,4}))?$/);
  if (!m) return null;
  return {
    sequence: parseInt(m[1], 10),
    day: parseInt(m[2], 10),
    month: parseInt(m[3], 10),
    core: `${m[1]}-${m[2]}-${m[3]}`,
  };
}

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const bare = await c.query(`
    SELECT o.id, o.receipt_number, o.branch_id, o.customer_id, UPPER(TRIM(b.code)) AS code
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    ORDER BY o.branch_id, o.receipt_number, o.customer_id, o.id
  `);

  // Group: branch + bare receipt + customer
  const groups = new Map();
  for (const row of bare.rows) {
    const key = `${row.branch_id}::${String(row.receipt_number).trim().toUpperCase()}::${row.customer_id}`;
    if (!groups.has(key)) groups.set(key, { ...row, ids: [] });
    groups.get(key).ids.push(row.id);
  }

  let updated = 0;
  let failed = 0;
  const samples = [];

  for (const g of groups.values()) {
    const parsed = parseCore(g.receipt_number);
    if (!parsed) {
      failed += 1;
      continue;
    }

    let candidate = `${g.code} ${parsed.sequence}-${parsed.day}-${parsed.month}`;

    const clash = await c.query(
      `SELECT 1 FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND id <> ALL($2::int[])
         AND UPPER(TRIM(receipt_number)) = UPPER($3)
       LIMIT 1`,
      [g.branch_id, g.ids, candidate]
    );

    if (clash.rows[0]) {
      // Take max sequence for this branch/day/month among prefixed receipts
      const maxRow = await c.query(
        `SELECT receipt_number FROM orders
         WHERE branch_id = $1
           AND COALESCE(is_voided, FALSE) = FALSE
           AND receipt_number ~* ('^' || $2 || '\\s+\\d+-') 
           AND (
             receipt_number LIKE ('%-' || $3 || '-' || $4)
             OR receipt_number LIKE ('%-' || lpad($3::text, 2, '0') || '-' || lpad($4::text, 2, '0'))
           )`,
        [g.branch_id, g.code, String(parsed.day), String(parsed.month)]
      );
      let maxSeq = parsed.sequence;
      for (const r of maxRow.rows) {
        const m = String(r.receipt_number).match(/^[A-Za-z0-9]+\s+(\d+)-(\d{1,2})-(\d{1,2})/);
        if (m && parseInt(m[2], 10) === parsed.day && parseInt(m[3], 10) === parsed.month) {
          maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
        }
      }
      let next = maxSeq + 1;
      for (let i = 0; i < 200; i += 1) {
        candidate = `${g.code} ${next}-${parsed.day}-${parsed.month}`;
        const again = await c.query(
          `SELECT 1 FROM orders
           WHERE branch_id = $1
             AND COALESCE(is_voided, FALSE) = FALSE
             AND UPPER(TRIM(receipt_number)) = UPPER($2)
           LIMIT 1`,
          [g.branch_id, candidate]
        );
        if (!again.rows[0]) break;
        next += 1;
      }
    }

    await c.query(`UPDATE orders SET receipt_number = $1 WHERE id = ANY($2::int[])`, [
      candidate,
      g.ids,
    ]);
    updated += g.ids.length;
    if (samples.length < 20) {
      samples.push({
        branch: g.code,
        from: g.receipt_number,
        to: candidate,
        lines: g.ids.length,
        customer_id: g.customer_id,
      });
    }
  }

  const remaining = await c.query(`
    SELECT b.name, b.code, COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    GROUP BY b.name, b.code
    ORDER BY n DESC
  `);

  console.log({ updated, failed, samples, remaining: remaining.rows });
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
