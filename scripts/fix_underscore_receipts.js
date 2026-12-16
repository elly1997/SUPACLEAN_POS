require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query(`
    UPDATE orders
    SET receipt_number = regexp_replace(receipt_number, '_', '-', 'g')
    WHERE receipt_number LIKE '%\\_%'
      AND receipt_number ~* '^[A-Za-z0-9]{2,10}\\s'
    RETURNING id, receipt_number
  `);
  console.log('underscore fixed', r.rowCount);
  console.log(r.rows.slice(0, 20));

  const left = await c.query(`
    SELECT b.code, COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
    GROUP BY b.code
    ORDER BY n DESC
  `);
  console.log('still noncanonical by branch', left.rows);

  const bare = await c.query(`
    SELECT COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
  `);
  console.log('bare (no branch prefix at all)', bare.rows[0]);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
