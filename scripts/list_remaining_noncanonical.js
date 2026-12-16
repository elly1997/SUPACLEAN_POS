require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query(`
    SELECT b.code, o.id, o.receipt_number, o.order_date::text AS order_date
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
    ORDER BY b.code, o.id
  `);
  console.log(JSON.stringify(r.rows, null, 2));
  console.log('total', r.rowCount);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
