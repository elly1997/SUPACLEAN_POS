require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query(`
    SELECT o.id, o.receipt_number, b.code, o.customer_id
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
    ORDER BY b.code, o.id
  `);
  console.log('count', r.rows.length);
  console.log(r.rows);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
