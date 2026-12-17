require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const r = await c.query(`
    SELECT id, receipt_number, order_date::text AS order_date, branch_id,
           COALESCE(is_voided, FALSE) AS voided
    FROM orders
    WHERE branch_id = 8
      AND receipt_number ~* '^[A-Za-z]*\\s*\\d+-17-12(\\s|$)'
    ORDER BY
      CASE WHEN receipt_number ~* 'UH\\s+(\\d+)-17-12'
           THEN (regexp_match(receipt_number, 'UH\\s+(\\d+)-17-12'))[1]::int
           ELSE 0 END,
      id
  `);
  console.log('UH *-17-12 count', r.rowCount);
  console.log(JSON.stringify(r.rows, null, 2));

  // Gaps 1..33: which exist?
  const seqs = new Set();
  for (const row of r.rows) {
    if (row.voided) continue;
    const m = String(row.receipt_number).match(/UH\s+(\d+)-17-12/i);
    if (m) seqs.add(Number(m[1]));
  }
  const missing = [];
  const present = [];
  for (let i = 1; i <= 40; i++) {
    if (seqs.has(i)) present.push(i);
    else missing.push(i);
  }
  console.log('present 1-40', present);
  console.log('missing 1-40', missing);

  // All branches: historical same DD-MM blocking today
  const block = await c.query(`
    SELECT b.code, COUNT(*)::int AS n,
           MAX(
             CASE WHEN o.receipt_number ~ '(\\d+)-17-12'
                  THEN (regexp_match(o.receipt_number, '(\\d+)-17-12'))[1]::int
                  ELSE 0 END
           ) AS max_seq
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number ~ '\\d+-17-12'
      AND DATE(o.order_date) <> DATE '2026-12-17'
    GROUP BY b.code
    ORDER BY b.code
  `);
  console.log('historical *-17-12 not from today', block.rows);

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
