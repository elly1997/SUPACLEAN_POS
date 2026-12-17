require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query(`
    WITH parsed AS (
      SELECT o.id, b.code, o.receipt_number, o.order_date::date AS od,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[1]::int AS seq,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[2]::int AS rday,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[3]::int AS rmonth
      FROM orders o
      JOIN branches b ON b.id = o.branch_id
      WHERE COALESCE(o.is_voided, FALSE) = FALSE
        AND o.receipt_number ~ '\\d+-\\d{1,2}-\\d{1,2}$'
    )
    SELECT code, id, receipt_number, od::text,
           seq, rday, rmonth,
           EXTRACT(DAY FROM od)::int AS oday,
           EXTRACT(MONTH FROM od)::int AS omonth
    FROM parsed
    WHERE rday IS NOT NULL
      AND (rday <> EXTRACT(DAY FROM od)::int OR rmonth <> EXTRACT(MONTH FROM od)::int)
    ORDER BY code, rmonth, rday, seq
    LIMIT 200
  `);
  console.log('mismatches', r.rowCount);
  console.log(r.rows.slice(0, 50));

  const byDay = await c.query(`
    WITH parsed AS (
      SELECT b.code, o.receipt_number, o.order_date::date AS od,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[1]::int AS seq,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[2]::int AS rday,
             (regexp_match(o.receipt_number, '(\\d+)-(\\d{1,2})-(\\d{1,2})$'))[3]::int AS rmonth
      FROM orders o
      JOIN branches b ON b.id = o.branch_id
      WHERE COALESCE(o.is_voided, FALSE) = FALSE
        AND o.receipt_number ~ '^[A-Za-z0-9]{2,10}\\s+\\d+-\\d{1,2}-\\d{1,2}$'
    )
    SELECT code, rday, rmonth, COUNT(*)::int AS n, MAX(seq) AS max_seq
    FROM parsed
    WHERE rday IS NOT NULL
      AND (rday <> EXTRACT(DAY FROM od)::int OR rmonth <> EXTRACT(MONTH FROM od)::int)
    GROUP BY code, rday, rmonth
    HAVING MAX(seq) > 5
    ORDER BY max_seq DESC
    LIMIT 40
  `);
  console.log('high-seq mismatch patterns (can inflate future days)', byDay.rows);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
