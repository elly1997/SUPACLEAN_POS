const db = require('../database/query');

/** Monthly income target: the branch's own target if it has one, otherwise the business target. */
async function fetchMonthlyTarget(branchId) {
  const keys = branchId != null
    ? [`reports_monthly_target_branch_${branchId}`, 'reports_monthly_target']
    : ['reports_monthly_target'];
  for (const key of keys) {
    const row = await db.get('SELECT setting_value FROM settings WHERE setting_key = $1', [key]);
    const val = parseFloat(row?.setting_value);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

module.exports = { fetchMonthlyTarget };
