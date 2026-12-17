require('dotenv').config();
// Quick dry-run of max+1 without writing — uses same helper as production
const {
  getBranchReceiptPrefix,
  parseReceiptNumber,
} = require('../server/utils/receipt');
const db = require('../server/database/query');

(async () => {
  const dateStr = '2026-12-17';
  const branches = await db.all(
    `SELECT id, code FROM branches WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY code`
  );
  for (const b of branches.rows || branches) {
    const prefix = await getBranchReceiptPrefix(b.id);
    const rows = await db.all(
      `SELECT receipt_number FROM orders
       WHERE branch_id = ?
         AND COALESCE(is_voided, FALSE) = FALSE
         AND DATE(order_date) = ?`,
      [b.id, dateStr]
    );
    const list = rows.rows || rows || [];
    let maxSeq = 0;
    for (const row of list) {
      const p = parseReceiptNumber(row.receipt_number);
      if (prefix && p.prefix && p.prefix !== prefix) continue;
      if (p.day === 17 && p.month === 12 && Number.isFinite(p.sequence)) {
        maxSeq = Math.max(maxSeq, p.sequence);
      }
    }
    const counter = await db.get(
      `SELECT last_seq FROM branch_receipt_sequences WHERE branch_id = ? AND seq_date = ?`,
      [b.id, dateStr]
    );
    const last = Number(counter?.last_seq || 0);
    const next = Math.max(last, maxSeq) + 1;
    console.log(
      `${b.code}: todayMax=${maxSeq} counter=${last} → next would be ${prefix} ${next}-17-12`
    );
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
