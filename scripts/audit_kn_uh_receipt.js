require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const receipts = await c.query(
    `SELECT o.id, o.receipt_number, o.branch_id, b.name AS branch, b.code AS branch_code,
            o.customer_id, cu.name AS customer, cu.phone,
            o.order_date, o.estimated_collection_date,
            o.total_amount, o.paid_amount, o.payment_status, o.payment_method,
            o.status, o.is_voided
     FROM orders o
     LEFT JOIN branches b ON b.id = o.branch_id
     LEFT JOIN customers cu ON cu.id = o.customer_id
     WHERE o.receipt_number ILIKE '%7-28-11%'
        OR o.receipt_number ILIKE 'KN 7-28-11%'
        OR o.receipt_number ILIKE 'UH 7-28-11%'
     ORDER BY o.order_date, o.id`
  );
  console.log('ORDERS matching 7-28-11:\n', receipts.rows);

  // Same customer "Queen" / phone
  const queen = await c.query(
    `SELECT id, name, phone, branch_id FROM customers
     WHERE phone ILIKE '%679077385%' OR name ILIKE 'Queen%'
     ORDER BY id DESC LIMIT 20`
  );
  console.log('\nCUSTOMERS:\n', queen.rows);

  if (queen.rows[0]) {
    const oid = queen.rows.map((r) => r.id);
    const orders = await c.query(
      `SELECT o.id, o.receipt_number, o.branch_id, b.name AS branch,
              o.order_date, o.total_amount, o.paid_amount, o.payment_status, o.status
       FROM orders o
       LEFT JOIN branches b ON b.id = o.branch_id
       WHERE o.customer_id = ANY($1::int[])
         AND COALESCE(o.is_voided, FALSE) = FALSE
       ORDER BY o.order_date DESC, o.id DESC
       LIMIT 30`,
      [oid]
    );
    console.log('\nQUEEN ORDERS:\n', orders.rows);
  }

  // How UI groups: same receipt base?
  const grouped = await c.query(
    `SELECT receipt_number, COUNT(*) n, array_agg(id ORDER BY id) ids,
            array_agg(branch_id ORDER BY id) branches
     FROM orders
     WHERE receipt_number ~* '(KN|UH)\\s*7-28-11'
        OR receipt_number ILIKE '%7-28-11%'
     GROUP BY receipt_number`
  );
  console.log('\nGROUP BY receipt_number:\n', grouped.rows);

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
