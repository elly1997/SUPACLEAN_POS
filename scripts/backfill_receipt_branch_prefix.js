/**
 * Prefix bare receipt_numbers with branch code (e.g. 7-28-11 → KN 7-28-11).
 * Skips rows that would collide with an existing prefixed id at the same branch
 * for a different customer.
 */
require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const before = await c.query(`
    SELECT COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
  `);
  console.log('Bare receipts to consider:', before.rows[0].n);

  const result = await c.query(`
    WITH candidates AS (
      SELECT o.id,
             o.customer_id,
             o.branch_id,
             o.receipt_number AS old_receipt,
             (UPPER(TRIM(b.code)) || ' ' || TRIM(regexp_replace(o.receipt_number, '\\s*\\(\\d{2}\\)\\s*$', ''))) AS new_receipt
      FROM orders o
      JOIN branches b ON b.id = o.branch_id
      WHERE COALESCE(o.is_voided, FALSE) = FALSE
        AND b.code IS NOT NULL AND TRIM(b.code) <> ''
        AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    ),
    safe AS (
      SELECT c.*
      FROM candidates c
      WHERE NOT EXISTS (
        SELECT 1
        FROM orders x
        WHERE x.branch_id = c.branch_id
          AND COALESCE(x.is_voided, FALSE) = FALSE
          AND x.id <> c.id
          AND UPPER(TRIM(x.receipt_number)) = UPPER(c.new_receipt)
          AND x.customer_id IS DISTINCT FROM c.customer_id
      )
    )
    UPDATE orders o
    SET receipt_number = s.new_receipt
    FROM safe s
    WHERE o.id = s.id
    RETURNING o.id, s.old_receipt, s.new_receipt
  `);

  console.log('Updated:', result.rowCount);
  console.log('Samples:', result.rows.slice(0, 12));

  const remaining = await c.query(`
    SELECT COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
  `);
  console.log('Bare remaining (collisions skipped):', remaining.rows[0].n);

  // Queen / UH check
  const check = await c.query(`
    SELECT id, receipt_number, branch_id, customer_id, total_amount, paid_amount
    FROM orders
    WHERE receipt_number ILIKE '%7-28-11%'
      AND COALESCE(is_voided, FALSE) = FALSE
    ORDER BY branch_id, id
  `);
  console.log('7-28-11 family after backfill:', check.rows);

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
