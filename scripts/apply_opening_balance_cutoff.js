/**
 * Set opening_balance_date = 2026-12-15 on all accounts and purge earlier ledger rows.
 */
require('dotenv').config();
process.chdir(require('path').join(__dirname, '..'));

const db = require('../server/database/query');
const { ensure } = require('../server/database/ensureBankingSchema');
const { purgeLedgerBeforeOpeningDate, listAccountsWithBalances } = require('../server/utils/bankingLedger');

(async () => {
  await ensure();
  // Business cutover: all seeded openings are as of 15 Dec 2026
  await db.run(`UPDATE bank_accounts SET opening_balance_date = DATE '2026-12-15'`, []);

  const purged = await purgeLedgerBeforeOpeningDate();
  console.log('Purged ledger rows before opening dates:', purged);

  const accounts = await listAccountsWithBalances({});
  console.log(
    'Balances after cutoff:',
    accounts.map((a) => ({
      name: a.name,
      opening: a.opening_balance,
      as_of: a.opening_balance_date,
      inflow: a.inflow,
      outflow: a.outflow,
      balance: a.balance,
    }))
  );
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
