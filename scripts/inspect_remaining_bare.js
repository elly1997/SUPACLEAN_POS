require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const rows = await c.query(`
    SELECT o.id, o.receipt_number, o.branch_id, b.code, o.customer_id,
           length(o.receipt_number) AS len,
           encode(convert_to(o.receipt_number, 'UTF8'), 'hex') AS hex
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    ORDER BY b.code, o.receipt_number
    LIMIT 40
  `);
  console.log(rows.rows);

  const formats = await c.query(`
    SELECT
      CASE
        WHEN o.receipt_number ~ '^\\d+-\\d+-\\d+$' THEN 'seq-d-m'
        WHEN o.receipt_number ~ '^\\d+-\\d+-\\d+\\s*\\(\\d{2}\\)$' THEN 'seq-d-m (yy)'
        WHEN o.receipt_number ~ '^[A-Za-z]' THEN 'starts_letter'
        ELSE 'other'
      END AS kind,
      COUNT(*)::int AS n,
      MIN(o.receipt_number) AS sample
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND b.code IS NOT NULL AND TRIM(b.code) <> ''
      AND o.receipt_number !~* '^[A-Za-z0-9]{2,10}\\s+\\d'
    GROUP BY 1
    ORDER BY n DESC
  `);
  console.log('FORMATS', formats.rows);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
