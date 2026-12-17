require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();

  const today = new Date();
  // Africa/Dar roughly UTC+3 — use local calendar date string from env or today
  const dateStr = process.env.AUDIT_DATE || today.toISOString().slice(0, 10);
  // Prefer Tanzania business date if server is UTC morning
  const tzDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Dar_es_Salaam',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  console.log({ isoDate: dateStr, africaDate: tzDate });

  const branches = await c.query(
    `SELECT id, code, name FROM branches WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY code`
  );
  console.log('branches', branches.rows);

  const seqs = await c.query(
    `SELECT s.branch_id, b.code, s.seq_date::text, s.last_seq, s.updated_at
     FROM branch_receipt_sequences s
     LEFT JOIN branches b ON b.id = s.branch_id
     WHERE s.seq_date IN ($1::date, $2::date)
     ORDER BY b.code, s.seq_date`,
    [tzDate, dateStr]
  );
  console.log('sequence counters for today', seqs.rows);

  for (const b of branches.rows) {
    const day = Number(String(tzDate).slice(8, 10));
    const month = Number(String(tzDate).slice(5, 7));
    const like1 = `%-${day}-${month}`;
    const like2 = `${b.code} %-${day}-${month}`;

    const ordersToday = await c.query(
      `SELECT COUNT(DISTINCT receipt_number)::int AS receipts,
              MIN(receipt_number) AS min_r,
              MAX(receipt_number) AS max_r
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND DATE(order_date) = $2::date`,
      [b.id, tzDate]
    );

    const matchingPattern = await c.query(
      `SELECT receipt_number, order_date::text, id
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND (
           DATE(order_date) = $2::date
           OR receipt_number LIKE $3
           OR receipt_number LIKE $4
         )
       ORDER BY id DESC
       LIMIT 40`,
      [b.id, tzDate, like1, `% ${like1.replace('%-', '')}`]
    );

    // Parse max seq for day-month among branch orders
    const allForParse = await c.query(
      `SELECT DISTINCT receipt_number
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND (
           DATE(order_date) = $2::date
           OR receipt_number LIKE $3
           OR receipt_number ILIKE $4
         )`,
      [b.id, tzDate, `%-${day}-${month}`, `${b.code} %-${day}-${month}`]
    );

    let maxSeq = 0;
    const samples = [];
    for (const row of allForParse.rows) {
      const m = String(row.receipt_number).match(/(\d+)-(\d{1,2})-(\d{1,2})(?:\s|$)/);
      if (!m) continue;
      const seq = parseInt(m[1], 10);
      const d = parseInt(m[2], 10);
      const mo = parseInt(m[3], 10);
      if (d === day && mo === month) {
        if (seq > maxSeq) {
          maxSeq = seq;
          samples.unshift(row.receipt_number);
        } else if (samples.length < 5) {
          samples.push(row.receipt_number);
        }
      }
    }

    console.log('\n===', b.code, b.id, '===');
    console.log('orders with order_date today', ordersToday.rows[0]);
    console.log('max parsed seq for', `${day}-${month}`, '=', maxSeq);
    console.log('high samples', samples.slice(0, 8));
    console.log(
      'recent matching rows',
      matchingPattern.rows.slice(0, 15).map((r) => ({
        id: r.id,
        r: r.receipt_number,
        d: r.order_date,
      }))
    );
  }

  // Specifically UH 17-12
  const uh = branches.rows.find((b) => b.code === 'UH');
  if (uh) {
    const uhAll = await c.query(
      `SELECT id, receipt_number, order_date::text, created_at::text
       FROM orders
       WHERE branch_id = $1
         AND COALESCE(is_voided, FALSE) = FALSE
         AND receipt_number ~* 'UH\\s+\\d+-17-12'
       ORDER BY id`,
      [uh.id]
    );
    console.log('\nAll UH *-17-12 receipts', uhAll.rowCount, uhAll.rows);
  }

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
