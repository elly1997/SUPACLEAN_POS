import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../hooks/useToast';
import {
  getBankAccounts,
  createBankAccount,
  updateBankAccount,
  deleteBankAccount,
  getBankingLedgerAll,
  getBankAccountLedger,
  transferBankAccount,
  withdrawBankAccount,
  creditBankAccount,
  getBranches,
} from '../api/api';
import Loader from '../components/Loader';
import { Button, EmptyState, PageHeader, StatusBadge, SurfaceCard } from '../components/ui';
import { getBusinessTodayYmd } from '../utils/businessDate';
import './AdminBanking.css';

const emptyAccountForm = {
  name: '',
  account_number: '',
  account_type: 'bank',
  branch_id: '',
  opening_balance: '0',
  notes: '',
  is_active: true,
};

const emptyMoveForm = {
  kind: 'transfer', // transfer | withdraw | credit
  from_account_id: '',
  to_account_id: '',
  account_id: '',
  amount: '',
  entry_date: getBusinessTodayYmd(),
  reference_number: '',
  description: '',
};

const fmt = (n) => `TSh ${Number(n || 0).toLocaleString()}`;

const AdminBanking = () => {
  const { isAdmin } = useAuth();
  const { showToast, ToastContainer } = useToast();
  const [accounts, setAccounts] = useState([]);
  const [branches, setBranches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterType, setFilterType] = useState('all');
  const [filterBranch, setFilterBranch] = useState('all');
  const [showForm, setShowForm] = useState(false);
  const [editingAccount, setEditingAccount] = useState(null);
  const [form, setForm] = useState(emptyAccountForm);
  const [showMove, setShowMove] = useState(false);
  const [moveForm, setMoveForm] = useState(emptyMoveForm);
  const [saving, setSaving] = useState(false);
  const [statementAccountId, setStatementAccountId] = useState('all');
  const [statementStart, setStatementStart] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().slice(0, 10);
  });
  const [statementEnd, setStatementEnd] = useState(() => getBusinessTodayYmd());
  const [downloadingStatement, setDownloadingStatement] = useState(false);

  const loadAccounts = useCallback(async () => {
    try {
      setLoading(true);
      const params = {};
      if (filterType !== 'all') params.account_type = filterType;
      if (filterBranch !== 'all') params.branch_id = filterBranch;
      const accRes = await getBankAccounts(params);
      setAccounts(accRes.data || []);
    } catch (err) {
      showToast('Error loading banking data: ' + (err.response?.data?.error || err.message), 'error');
      setAccounts([]);
    } finally {
      setLoading(false);
    }
  }, [filterType, filterBranch, showToast]);

  useEffect(() => {
    if (!isAdmin) {
      showToast('Access denied. Admin privileges required.', 'error');
      return;
    }
    getBranches()
      .then((res) => setBranches(Array.isArray(res.data) ? res.data : []))
      .catch(() => setBranches([]));
  }, [isAdmin, showToast]);

  useEffect(() => {
    if (!isAdmin) return;
    loadAccounts();
  }, [isAdmin, loadAccounts]);

  const totals = useMemo(() => {
    const bank = accounts.filter((a) => a.account_type !== 'mpesa');
    const mpesa = accounts.filter((a) => a.account_type === 'mpesa');
    return {
      bankBalance: bank.reduce((s, a) => s + Number(a.balance || 0), 0),
      mpesaBalance: mpesa.reduce((s, a) => s + Number(a.balance || 0), 0),
      bankCount: bank.length,
      mpesaCount: mpesa.length,
    };
  }, [accounts]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) {
      showToast('Account name is required', 'error');
      return;
    }
    if (form.account_type === 'mpesa' && !form.branch_id) {
      showToast('M-Pesa accounts must be linked to a branch', 'error');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        account_number: form.account_number.trim() || null,
        account_type: form.account_type,
        branch_id: form.branch_id || null,
        opening_balance: Number(form.opening_balance) || 0,
        notes: form.notes.trim() || null,
        is_active: form.is_active,
      };
      if (editingAccount) {
        await updateBankAccount(editingAccount.id, payload);
        showToast('Account updated', 'success');
      } else {
        await createBankAccount(payload);
        showToast('Account added', 'success');
      }
      setShowForm(false);
      setEditingAccount(null);
      setForm(emptyAccountForm);
      loadAccounts();
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'Error saving', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleEdit = (account) => {
    setEditingAccount(account);
    setForm({
      name: account.name || '',
      account_number: account.account_number || '',
      account_type: account.account_type === 'mpesa' ? 'mpesa' : 'bank',
      branch_id: account.branch_id != null ? String(account.branch_id) : '',
      opening_balance: String(account.opening_balance ?? 0),
      notes: account.notes || '',
      is_active: account.is_active !== false && account.is_active !== 0,
    });
    setShowForm(true);
  };

  const handleDelete = async (account) => {
    if (!window.confirm(`Delete "${account.name}"? Only allowed if unused — otherwise deactivate.`)) return;
    try {
      await deleteBankAccount(account.id);
      showToast('Account deleted', 'success');
      loadAccounts();
      if (editingAccount && editingAccount.id === account.id) {
        setShowForm(false);
        setEditingAccount(null);
        setForm(emptyAccountForm);
      }
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'Error deleting', 'error');
    }
  };

  const handleMoveSubmit = async (e) => {
    e.preventDefault();
    const amount = Number(moveForm.amount);
    if (!(amount > 0)) {
      showToast('Enter a valid amount', 'error');
      return;
    }
    setSaving(true);
    try {
      if (moveForm.kind === 'transfer') {
        await transferBankAccount({
          from_account_id: Number(moveForm.from_account_id),
          to_account_id: Number(moveForm.to_account_id),
          amount,
          entry_date: moveForm.entry_date,
          reference_number: moveForm.reference_number || null,
          description: moveForm.description || null,
        });
        showToast('Transfer recorded', 'success');
      } else if (moveForm.kind === 'withdraw') {
        await withdrawBankAccount({
          account_id: Number(moveForm.account_id),
          amount,
          entry_date: moveForm.entry_date,
          reference_number: moveForm.reference_number || null,
          description: moveForm.description || null,
        });
        showToast('Withdrawal recorded (wallet → cash)', 'success');
      } else {
        await creditBankAccount({
          account_id: Number(moveForm.account_id),
          amount,
          entry_date: moveForm.entry_date,
          reference_number: moveForm.reference_number || null,
          description: moveForm.description || null,
        });
        showToast('Wallet credit recorded', 'success');
      }
      setShowMove(false);
      setMoveForm({ ...emptyMoveForm, entry_date: getBusinessTodayYmd() });
      loadAccounts();
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'Error recording movement', 'error');
    } finally {
      setSaving(false);
    }
  };

  const csvEscape = (v) => {
    const s = v == null ? '' : String(v);
    if (s.includes('"') || s.includes(',') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const downloadStatement = async () => {
    if (statementStart && statementEnd && statementStart > statementEnd) {
      showToast('Start date must be on or before end date', 'error');
      return;
    }
    setDownloadingStatement(true);
    try {
      const params = {
        start_date: statementStart || undefined,
        end_date: statementEnd || undefined,
        limit: 5000,
      };
      if (filterBranch !== 'all') params.branch_id = filterBranch;

      let rows = [];
      if (statementAccountId !== 'all') {
        const res = await getBankAccountLedger(statementAccountId, params);
        rows = Array.isArray(res.data) ? res.data : [];
      } else {
        const res = await getBankingLedgerAll(params);
        rows = Array.isArray(res.data) ? res.data : [];
      }

      if (!rows.length) {
        showToast('No movements in this date range', 'info');
        return;
      }

      const header = [
        'Date',
        'Account',
        'Account type',
        'Branch',
        'Entry type',
        'Direction',
        'Amount',
        'Counterparty',
        'Reference',
        'Description',
      ];
      const lines = [
        header.map(csvEscape).join(','),
        ...rows.map((row) =>
          [
            String(row.entry_date || '').slice(0, 10),
            row.account_name || '',
            row.account_type || '',
            row.branch_name || 'Company-wide',
            String(row.entry_type || '').replace(/_/g, ' '),
            row.direction === 'in' ? 'In' : 'Out',
            Number(row.amount || 0),
            row.counterparty_name || '',
            row.reference_number || '',
            row.description || '',
          ]
            .map(csvEscape)
            .join(',')
        ),
      ];
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const accountLabel =
        statementAccountId === 'all'
          ? 'all-accounts'
          : String(
              accounts.find((acc) => String(acc.id) === String(statementAccountId))?.name ||
                `account-${statementAccountId}`
            )
              .replace(/[^\w\-]+/g, '_')
              .slice(0, 40);
      a.href = url;
      a.download = `banking-statement-${accountLabel}-${statementStart || 'start'}-to-${statementEnd || 'end'}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Statement downloaded (${rows.length} row${rows.length === 1 ? '' : 's'})`, 'success');
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'Could not download statement', 'error');
    } finally {
      setDownloadingStatement(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="admin-banking">
        <EmptyState
          title="Access denied"
          description="Admin privileges are required to manage banking."
        />
      </div>
    );
  }

  return (
    <div className="admin-banking">
      <ToastContainer />
      <PageHeader
        title="Banking"
        subtitle="Company bank accounts and per-branch M-Pesa wallets. Expenses paid from these accounts feed monthly profit; transfers and withdrawals keep balances accurate."
        actions={(
          <div className="banking-header-actions">
            <Button
              variant="secondary"
              onClick={() => {
                setMoveForm({ ...emptyMoveForm, entry_date: getBusinessTodayYmd() });
                setShowMove(true);
              }}
            >
              Transfer / Withdraw
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setEditingAccount(null);
                setForm(emptyAccountForm);
                setShowForm(true);
              }}
            >
              + Add Account
            </Button>
          </div>
        )}
      />

      <div className="banking-kpi-row">
        <div className="banking-kpi">
          <span className="banking-kpi-label">Bank balance</span>
          <strong>{fmt(totals.bankBalance)}</strong>
          <span className="banking-kpi-sub">{totals.bankCount} account(s)</span>
        </div>
        <div className="banking-kpi">
          <span className="banking-kpi-label">M-Pesa balance</span>
          <strong>{fmt(totals.mpesaBalance)}</strong>
          <span className="banking-kpi-sub">{totals.mpesaCount} wallet(s)</span>
        </div>
      </div>

      <div className="banking-filters">
        <label>
          Type
          <select value={filterType} onChange={(e) => setFilterType(e.target.value)}>
            <option value="all">All</option>
            <option value="bank">Bank</option>
            <option value="mpesa">M-Pesa</option>
          </select>
        </label>
        <label>
          Branch
          <select value={filterBranch} onChange={(e) => setFilterBranch(e.target.value)}>
            <option value="all">All branches</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
        </label>
      </div>

      {showForm && (
        <SurfaceCard className="banking-form-card" title={editingAccount ? 'Edit Account' : 'New Account'}>
          <form onSubmit={handleSubmit}>
            <div className="form-group">
              <label>Type *</label>
              <select
                value={form.account_type}
                onChange={(e) => setForm({ ...form, account_type: e.target.value })}
              >
                <option value="bank">Bank account</option>
                <option value="mpesa">M-Pesa / mobile money</option>
              </select>
            </div>
            <div className="form-group">
              <label>Name *</label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={form.account_type === 'mpesa' ? 'e.g. Ngusero M-Pesa' : 'e.g. CRDB Main'}
                required
              />
            </div>
            <div className="form-group">
              <label>{form.account_type === 'mpesa' ? 'Phone / Till / Paybill' : 'Account number'} (optional)</label>
              <input
                type="text"
                value={form.account_number}
                onChange={(e) => setForm({ ...form, account_number: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Branch {form.account_type === 'mpesa' ? '*' : '(optional — leave blank for company-wide)'}</label>
              <select
                value={form.branch_id}
                onChange={(e) => setForm({ ...form, branch_id: e.target.value })}
                required={form.account_type === 'mpesa'}
              >
                <option value="">Company-wide / none</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div className="form-group">
              <label>Opening balance (TSh)</label>
              <input
                type="number"
                step="0.01"
                value={form.opening_balance}
                onChange={(e) => setForm({ ...form, opening_balance: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Notes</label>
              <input
                type="text"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </div>
            {editingAccount && (
              <div className="form-group checkbox-group">
                <label>
                  <input
                    type="checkbox"
                    checked={form.is_active}
                    onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
                  />
                  {' '}Active (show in expense / deposit dropdowns)
                </label>
              </div>
            )}
            <div className="form-actions">
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Saving…' : editingAccount ? 'Update' : 'Add'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setShowForm(false);
                  setEditingAccount(null);
                  setForm(emptyAccountForm);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        </SurfaceCard>
      )}

      {showMove && (
        <SurfaceCard className="banking-form-card" title="Record movement">
          <form onSubmit={handleMoveSubmit}>
            <div className="form-group">
              <label>Movement type</label>
              <select
                value={moveForm.kind}
                onChange={(e) => setMoveForm({ ...moveForm, kind: e.target.value })}
              >
                <option value="transfer">Transfer between accounts</option>
                <option value="withdraw">Withdraw to cash</option>
                <option value="credit">Credit wallet (collection / top-up)</option>
              </select>
            </div>
            {moveForm.kind === 'transfer' ? (
              <>
                <div className="form-group">
                  <label>From *</label>
                  <select
                    value={moveForm.from_account_id}
                    onChange={(e) => setMoveForm({ ...moveForm, from_account_id: e.target.value })}
                    required
                  >
                    <option value="">Select…</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.account_type === 'mpesa' ? 'M-Pesa' : 'Bank'} · {a.name}
                        {a.branch_name ? ` (${a.branch_name})` : ''} · {fmt(a.balance)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-group">
                  <label>To *</label>
                  <select
                    value={moveForm.to_account_id}
                    onChange={(e) => setMoveForm({ ...moveForm, to_account_id: e.target.value })}
                    required
                  >
                    <option value="">Select…</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.account_type === 'mpesa' ? 'M-Pesa' : 'Bank'} · {a.name}
                        {a.branch_name ? ` (${a.branch_name})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              <div className="form-group">
                <label>Account *</label>
                <select
                  value={moveForm.account_id}
                  onChange={(e) => setMoveForm({ ...moveForm, account_id: e.target.value })}
                  required
                >
                  <option value="">Select…</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.account_type === 'mpesa' ? 'M-Pesa' : 'Bank'} · {a.name}
                      {a.branch_name ? ` (${a.branch_name})` : ''} · {fmt(a.balance)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="form-group">
              <label>Amount (TSh) *</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={moveForm.amount}
                onChange={(e) => setMoveForm({ ...moveForm, amount: e.target.value })}
                required
              />
            </div>
            <div className="form-group">
              <label>Date *</label>
              <input
                type="date"
                value={moveForm.entry_date}
                onChange={(e) => setMoveForm({ ...moveForm, entry_date: e.target.value })}
                required
              />
            </div>
            <div className="form-group">
              <label>Reference</label>
              <input
                type="text"
                value={moveForm.reference_number}
                onChange={(e) => setMoveForm({ ...moveForm, reference_number: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Description</label>
              <input
                type="text"
                value={moveForm.description}
                onChange={(e) => setMoveForm({ ...moveForm, description: e.target.value })}
              />
            </div>
            <p className="banking-move-hint">
              {moveForm.kind === 'withdraw'
                ? 'Withdrawals reduce the wallet only (not recorded as a company expense). Record cash-in separately in Cash Management if needed.'
                : moveForm.kind === 'transfer'
                  ? 'Transfers move money between wallets. Company expenses paid from bank/M-Pesa are recorded on the Expenses page and hit monthly profit.'
                  : 'Use credit for M-Pesa collections or top-ups recorded onto the branch wallet.'}
            </p>
            <div className="form-actions">
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save movement'}
              </Button>
              <Button variant="secondary" onClick={() => setShowMove(false)}>Cancel</Button>
            </div>
          </form>
        </SurfaceCard>
      )}

      <SurfaceCard className="banking-list-card" title="Accounts & balances">
        {loading ? (
          <Loader message="Loading…" fullPage={false} />
        ) : accounts.length === 0 ? (
          <EmptyState
            title="No accounts yet"
            description="Add a company bank account or a branch M-Pesa wallet to start tracking balances."
          />
        ) : (
          <ul className="bank-accounts-list">
            {accounts.map((acc) => (
              <li key={acc.id} className={acc.is_active === false || acc.is_active === 0 ? 'inactive' : ''}>
                <div className="account-info">
                  <strong>
                    <StatusBadge tone={acc.account_type === 'mpesa' ? 'info' : 'success'}>
                      {acc.account_type === 'mpesa' ? 'M-Pesa' : 'Bank'}
                    </StatusBadge>{' '}
                    {acc.name}
                  </strong>
                  {acc.account_number && <span className="account-number">{acc.account_number}</span>}
                  <span className="account-meta">
                    {acc.branch_name || 'Company-wide'}
                    {(acc.is_active === false || acc.is_active === 0) && ' · Inactive'}
                  </span>
                  <span className="account-balance">{fmt(acc.balance)}</span>
                </div>
                <div className="account-actions">
                  <Button size="sm" variant="secondary" onClick={() => handleEdit(acc)}>Edit</Button>
                  <Button size="sm" variant="danger" onClick={() => handleDelete(acc)}>Delete</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SurfaceCard>

      <SurfaceCard className="banking-list-card" title="Download statement">
        <p className="banking-statement-hint">
          Export ledger movements as CSV for a date range. Uses the branch filter above when set.
        </p>
        <div className="banking-statement-form">
          <label>
            Account
            <select
              value={statementAccountId}
              onChange={(e) => setStatementAccountId(e.target.value)}
            >
              <option value="all">All accounts (current filters)</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.account_type === 'mpesa' ? 'M-Pesa' : 'Bank'} · {acc.name}
                  {acc.branch_name ? ` · ${acc.branch_name}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            From
            <input
              type="date"
              value={statementStart}
              max={statementEnd || undefined}
              onChange={(e) => setStatementStart(e.target.value)}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={statementEnd}
              min={statementStart || undefined}
              max={getBusinessTodayYmd()}
              onChange={(e) => setStatementEnd(e.target.value)}
            />
          </label>
          <div className="banking-statement-actions">
            <Button
              variant="primary"
              onClick={downloadStatement}
              disabled={downloadingStatement}
            >
              {downloadingStatement ? 'Preparing…' : 'Download CSV'}
            </Button>
          </div>
        </div>
      </SurfaceCard>
    </div>
  );
};

export default AdminBanking;
