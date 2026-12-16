require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  // Collapse accidental double hyphens: MN 13-19--10 → MN 13-19-10
  const dbl = await c.query(`
    UPDATE orders
    SET receipt_number = regexp_replace(receipt_number, '-+', '-', 'g')
    WHERE receipt_number LIKE '%--%'
    RETURNING id, receipt_number
  `);
  console.log('double-hyphen fixed', dbl.rowCount, dbl.rows);

  // Strip stray backticks
  const tick = await c.query(`
    UPDATE orders
    SET receipt_number = replace(receipt_number, '\`', '')
    WHERE receipt_number LIKE '%\`%'
    RETURNING id, receipt_number
  `);
  console.log('backtick fixed', tick.rowCount, tick.rows);

  // Strip trailing -S on otherwise numeric MN receipts → leave as CODE a-b (still legacy)
  // Prefer: MN 5-11-S → MN 5-11-0 when third segment is only S
  const sfix = await c.query(`
    UPDATE orders
    SET receipt_number = regexp_replace(receipt_number, '-S$', '-0', 'i')
    WHERE receipt_number ~* '^[A-Za-z0-9]{2,10}\\s+\\d+-\\d+-S$'
    RETURNING id, receipt_number
  `);
  console.log('trailing -S → -0', sfix.rowCount);

  const left = await c.query(`
    SELECT b.code, COUNT(*)::int AS n
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
    GROUP BY b.code
    ORDER BY n DESC
  `);
  console.log('still noncanonical', left.rows);

  const sample = await c.query(`
    SELECT b.code, o.id, o.receipt_number
    FROM orders o
    JOIN branches b ON b.id = o.branch_id
    WHERE COALESCE(o.is_voided, FALSE) = FALSE
      AND o.receipt_number !~* ('^' || TRIM(b.code) || '\\s+\\d+-\\d{1,2}-\\d{1,2}$')
    ORDER BY b.code, o.id
  `);
  console.log(sample.rows);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
