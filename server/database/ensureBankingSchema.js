/**
 * Banking schema: company/branch bank + M-Pesa accounts and a ledger for balances.
 * Run at server startup so Admin → Banking and expense/deposit posts work without manual SQL.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

if (!process.env.DATABASE_URL) return;

const db = require('./query');

async function ensure() {
  try {
    await db.run(
      `CREATE TABLE IF NOT EXISTS bank_accounts (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        account_number TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`,
      []
    );

    await db.run(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'bank'`, []);
    await db.run(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id)`, []);
    await db.run(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0`, []);
    await db.run(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS notes TEXT`, []);
    // Cutoff: ledger before this date is ignored (opening balance already includes history up to this day).
    await db.run(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS opening_balance_date DATE`, []);
    await db.run(
      `UPDATE bank_accounts
       SET opening_balance_date = DATE '2026-12-15'
       WHERE opening_balance_date IS NULL`,
      []
    );
    await db.run(
      `UPDATE bank_accounts
       SET account_type = 'bank'
       WHERE account_type IS NULL OR TRIM(account_type) = ''`,
      []
    );
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_bank_accounts_branch_type
       ON bank_accounts (branch_id, account_type)`,
      []
    );

    await db.run('ALTER TABLE bank_deposits ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id)', []);
    await db.run('ALTER TABLE bank_deposits ADD COLUMN IF NOT EXISTS bank_account_id INTEGER REFERENCES bank_accounts(id)', []);
    await db.run('CREATE INDEX IF NOT EXISTS idx_bank_deposits_bank_account_id ON bank_deposits(bank_account_id)', []);
    await db.run('CREATE INDEX IF NOT EXISTS idx_bank_deposits_branch_id ON bank_deposits(branch_id)', []);

    await db.run('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS bank_account_id INTEGER', []);
    await db.run('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS deposit_reference_number TEXT', []);
    await db.run('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS bank_deposit_id INTEGER', []);

    await db.run(
      `CREATE TABLE IF NOT EXISTS banking_ledger (
        id SERIAL PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
        branch_id INTEGER REFERENCES branches(id),
        entry_date DATE NOT NULL,
        entry_type TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        counterparty_account_id INTEGER REFERENCES bank_accounts(id),
        expense_id INTEGER,
        bank_deposit_id INTEGER,
        reference_number TEXT,
        description TEXT,
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`,
      []
    );
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_banking_ledger_account_date
       ON banking_ledger (account_id, entry_date)`,
      []
    );
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_banking_ledger_expense
       ON banking_ledger (expense_id)`,
      []
    );
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_banking_ledger_deposit
       ON banking_ledger (bank_deposit_id)`,
      []
    );
    await db.run(`ALTER TABLE banking_ledger ADD COLUMN IF NOT EXISTS transaction_id INTEGER`, []);
    await db.run(`ALTER TABLE banking_ledger ADD COLUMN IF NOT EXISTS order_id INTEGER`, []);
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_banking_ledger_transaction
       ON banking_ledger (transaction_id)`,
      []
    );
    await db.run(
      `CREATE INDEX IF NOT EXISTS idx_banking_ledger_order
       ON banking_ledger (order_id)`,
      []
    );

    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS opening_cash_declared NUMERIC(14,2)', []);
    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS opening_variance NUMERIC(14,2) NOT NULL DEFAULT 0', []);
    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS opening_session_by TEXT', []);
    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS opening_session_at TIMESTAMP', []);
    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS reconciled_closing_balance NUMERIC(14,2)', []);
    await db.run(
      `UPDATE daily_cash_summaries
       SET reconciled_closing_balance = closing_balance
       WHERE COALESCE(is_reconciled, FALSE) = TRUE
         AND reconciled_closing_balance IS NULL`,
      []
    );
    await db.run('ALTER TABLE daily_cash_summaries ADD COLUMN IF NOT EXISTS credit_sales NUMERIC(14,2) NOT NULL DEFAULT 0', []);
    await db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_cash_summaries_date_branch
       ON daily_cash_summaries (date, branch_id)`,
      []
    );
    console.log('OK:  Banking schema (accounts + ledger) ready');
  } catch (err) {
    console.error('ERROR:  Banking schema migration error:', err.message);
  }
}

if (require.main === module || process.env.SCHEMA_ENSURE_CONTROLLED !== '1') {
  ensure();
}

module.exports = { ensure };
