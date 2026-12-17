require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query(`
    SELECT id, receipt_number, order_date::text
    FROM orders
    WHERE branch_id = 8
      AND COALESCE(is_voided, FALSE) = FALSE
      AND DATE(order_date) = DATE '2026-12-17'
    ORDER BY id
  `);
  console.log(r.rows);
  const seq = await c.query(
    `SELECT last_seq FROM branch_receipt_sequences WHERE branch_id=8 AND seq_date=DATE '2026-12-17'`
  );
  console.log('counter', seq.rows);

  // Simulate next allocate max
  const { parseReceiptNumber } = require('../server/utils/receipt');
  let maxSeq = 0;
  for (const row of r.rows) {
    const p = parseReceiptNumber(row.receipt_number);
    console.log('parse', row.receipt_number, p);
    if (p.day === 17 && p.month === 12 && Number.isFinite(p.sequence)) {
      maxSeq = Math.max(maxSeq, p.sequence);
    }
  }
  console.log('same-day max for 17-12', maxSeq);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
