require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const byBranch = await c.query(`
    SELECT b.id, b.name, b.code,
           COUNT(*)::int AS bare_count
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND (
        b.code IS NULL OR TRIM(b.code) = ''
        OR o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
      )
    GROUP BY b.id, b.name, b.code
    ORDER BY bare_count DESC
  `);
  console.log('BARE BY BRANCH', byBranch.rows);

  const noCode = await c.query(`
    SELECT id, name, code FROM branches
    WHERE code IS NULL OR TRIM(code) = ''
    ORDER BY id
  `);
  console.log('BRANCHES WITHOUT CODE', noCode.rows);

  const collisions = await c.query(`
    WITH candidates AS (
      SELECT o.id, o.customer_id, o.branch_id, o.receipt_number AS old_receipt,
             (UPPER(TRIM(b.code)) || ' ' || TRIM(regexp_replace(o.receipt_number, '\\s*\\(\\d{2}\\)\\s*$', ''))) AS new_receipt,
             b.code
      FROM orders o
      JOIN branches b ON b.id = o.branch_id
      WHERE COALESCE(o.is_voided, FALSE) = FALSE
        AND b.code IS NOT NULL AND TRIM(b.code) <> ''
        AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    )
    SELECT c.branch_id, c.code, c.old_receipt, c.new_receipt, c.customer_id AS bare_customer,
           x.id AS clash_id, x.customer_id AS clash_customer, x.receipt_number AS clash_receipt
    FROM candidates c
    JOIN orders x ON x.branch_id = c.branch_id
      AND COALESCE(x.is_voided, FALSE) = FALSE
      AND x.id <> c.id
      AND UPPER(TRIM(x.receipt_number)) = UPPER(c.new_receipt)
      AND x.customer_id IS DISTINCT FROM c.customer_id
    ORDER BY c.branch_id, c.old_receipt
    LIMIT 40
  `);
  console.log('COLLISION SAMPLES', collisions.rows);

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
