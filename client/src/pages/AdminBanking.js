import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../hooks/useToast';
import {
  getBankAccounts,
  createBankAccount,
  updateBankAccount,
  deleteBankAccount,
  getBankingStatement,
  transferBankAccount,
  withdrawBankAccount,
  creditBankAccount,
  syncBankCollections,
  getBranches,
} from '../api/api';
import { Button, EmptyState, PageHeader, StatusBadge, SurfaceCard } from '../components/ui';
import { useBusinessDay } from '../contexts/BusinessDayContext';
import { getBusinessTodayYmd } from '../utils/businessDate';
import BankExpenses from './BankExpenses';
import './AdminBanking.css';

const BANKING_OPENING_CUTOFF = '2026-12-15';

const emptyAccountForm = {
  name: '',
  account_number: '',
  account_type: 'bank',
  branch_id: '',
  opening_balance: '0',
  opening_balance_date: BANKING_OPENING_CUTOFF,
  notes: '',
  is_active: true,
};

const emptyMoveForm = {
  kind: 'transfer',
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
  const { workingDate } = useBusinessDay();
  const { showToast, ToastContainer } = useToast();
  const [aligning, setAligning] = useState(false);
  const [allAccounts, setAllAccounts] = useState([]);
  const [branches, setBranches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterBranch, setFilterBranch] = useState('all');
  const [workspace, setWorkspace] = useState('accounts'); // accounts | move | export
  const [showForm, setShowForm] = useState(false);
  const [editingAccount, setEditingAccount] = useState(null);
  const [form, setForm] = useState(emptyAccountForm);
  const [moveForm, setMoveForm] = useState(emptyMoveForm);
  const [saving, setSaving] = useState(false);
  const [statementAccountId, setStatementAccountId] = useState('all');
  const [statementStart, setStatementStart] = useState(BANKING_OPENING_CUTOFF);
  const [statementEnd, setStatementEnd] = useState(() => getBusinessTodayYmd());
  const [downloadingStatement, setDownloadingStatement] = useState(false);
  /** Ignore backdrop dismiss until the open gesture finishes (prevents instant collapse). */
  const backdropDismissReadyRef = useRef(false);
  const backdropGuardTimerRef = useRef(null);

  const syncDate = workingDate || getBusinessTodayYmd();

  const repairWalletCollections = useCallback(
    async ({ quiet = false, daysBack = 7 } = {}) => {
      const res = await syncBankCollections({
        date: syncDate,
        days_back: daysBack,
        ...(filterBranch !== 'all' ? { branch_id: Number(filterBranch) } : {}),
      });
      const results = Array.isArray(res.data?.results) ? res.data.results : [];
      const topped = results.reduce(
        (s, r) =>
          s +
          (Array.isArray(r.alignments)
            ? r.alignments.reduce((a, x) => a + Number(x.topped_up || 0), 0)
            : 0),
        0
      );
      const warnCount = results.reduce(
        (s, r) => s + (Array.isArray(r.warnings) ? r.warnings.length : 0),
        0
      );
      if (!quiet) {
        if (topped > 0) {
          showToast(
            `Wallets aligned for last ${daysBack + 1} day(s) — topped up TSh ${topped.toLocaleString()}`,
            'success'
          );
        } else if (warnCount > 0) {
          const sample = results.find((r) => r.warnings?.length)?.warnings?.[0];
          showToast(sample || 'Some branches could not align (check M-Pesa wallet assignment)', 'warning');
        } else {
          showToast(`Wallets already match digital sales through ${syncDate}`, 'info');
        }
      }
      return res.data;
    },
    [syncDate, filterBranch, showToast]
  );

  const loadAccounts = useCallback(async () => {
    try {
      setLoading(true);
      // Repair gaps (e.g. M-Pesa sales 84k vs wallet 58k) before reading balances
      try {
        await repairWalletCollections({ quiet: true });
      } catch (syncErr) {
        console.warn('[banking] collection sync:', syncErr.response?.data?.error || syncErr.message);
      }
      // One request; branch filter is applied client-side (avoids double fetch + layout thrash)
      const res = await getBankAccounts({});
      setAllAccounts(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      showToast('Error loading banking data: ' + (err.response?.data?.error || err.message), 'error');
      setAllAccounts([]);
    } finally {
      setLoading(false);
    }
  }, [showToast, repairWalletCollections]);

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

  const accounts = useMemo(() => {
    if (filterBranch === 'all') return allAccounts;
    return allAccounts.filter(
      (a) => a.branch_id == null || String(a.branch_id) === String(filterBranch)
    );
  }, [allAccounts, filterBranch]);

  const accountTypeLabel = (type) => (type === 'mpesa' ? 'M-Pesa' : 'Bank');

  const accountTypeTone = (type) => (type === 'mpesa' ? 'info' : 'success');

  const { bankAccounts, mpesaAccounts, totals } = useMemo(() => {
    const bank = accounts.filter((a) => a.account_type !== 'mpesa');
    const mpesa = accounts.filter((a) => a.account_type === 'mpesa');
    return {
      bankAccounts: bank,
      mpesaAccounts: mpesa,
      totals: {
        bankBalance: bank.reduce((s, a) => s + Number(a.balance || 0), 0),
        mpesaBalance: mpesa.reduce((s, a) => s + Number(a.balance || 0), 0),
        bankCount: bank.length,
        mpesaCount: mpesa.length,
        totalBalance: accounts.reduce((s, a) => s + Number(a.balance || 0), 0),
      },
    };
  }, [accounts]);

  const moveAccountOptions = allAccounts;
  const moveSource = allAccounts.find(
    (a) => String(a.id) === String(moveForm.kind === 'transfer' ? moveForm.from_account_id : moveForm.account_id)
  );

  const closeAccountForm = useCallback(() => {
    if (backdropGuardTimerRef.current) {
      clearTimeout(backdropGuardTimerRef.current);
      backdropGuardTimerRef.current = null;
    }
    backdropDismissReadyRef.current = false;
    setShowForm(false);
    setEditingAccount(null);
    setForm(emptyAccountForm);
  }, []);

  const openAccountForm = useCallback((account = null, defaults = null) => {
    if (account) {
      setEditingAccount(account);
      setForm({
        name: account.name || '',
        account_number: account.account_number || '',
        account_type: account.account_type === 'mpesa' ? 'mpesa' : 'bank',
        branch_id: account.branch_id != null ? String(account.branch_id) : '',
        opening_balance: String(account.opening_balance ?? 0),
        opening_balance_date:
          String(account.opening_balance_date || '').slice(0, 10) || BANKING_OPENING_CUTOFF,
        notes: account.notes || '',
        is_active: account.is_active !== false && account.is_active !== 0,
      });
    } else {
      setEditingAccount(null);
      setForm(
        defaults
          ? { ...emptyAccountForm, opening_balance_date: getBusinessTodayYmd(), ...defaults }
          : { ...emptyAccountForm, opening_balance_date: getBusinessTodayYmd() }
      );
    }
    setWorkspace('accounts');
    setShowForm(true);
    // Opening click/tap must not also dismiss the backdrop
    backdropDismissReadyRef.current = false;
    if (backdropGuardTimerRef.current) clearTimeout(backdropGuardTimerRef.current);
    backdropGuardTimerRef.current = setTimeout(() => {
      backdropDismissReadyRef.current = true;
      backdropGuardTimerRef.current = null;
    }, 400);
  }, []);

  useEffect(() => {
    return () => {
      if (backdropGuardTimerRef.current) clearTimeout(backdropGuardTimerRef.current);
    };
  }, []);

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
      if (!form.opening_balance_date) {
        showToast('Opening balance date is required', 'error');
        setSaving(false);
        return;
      }
      const payload = {
        name: form.name.trim(),
        account_number: form.account_number.trim() || null,
        account_type: form.account_type,
        branch_id: form.branch_id || null,
        opening_balance: Number(form.opening_balance) || 0,
        opening_balance_date: form.opening_balance_date,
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
      closeAccountForm();
      loadAccounts();
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'Error saving', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleEdit = (account) => {
    openAccountForm(account);
  };

  const handleDelete = async (account) => {
    if (!window.confirm(`Delete "${account.name}"? Only allowed if unused — otherwise deactivate.`)) return;
    try {
      await deleteBankAccount(account.id);
      showToast('Account deleted', 'success');
      loadAccounts();
      if (editingAccount && editingAccount.id === account.id) closeAccountForm();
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
        showToast('Manual credit recorded', 'success');
      }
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
        start_date: statementStart || BANKING_OPENING_CUTOFF,
        end_date: statementEnd || undefined,
      };
      if (filterBranch !== 'all') params.branch_id = filterBranch;
      if (statementAccountId !== 'all') params.account_id = statementAccountId;

      const res = await getBankingStatement(params);
      const statements = Array.isArray(res.data?.statements) ? res.data.statements : [];
      const rows = statements.flatMap((stmt) => stmt.rows || []);

      if (!rows.length) {
        showToast('No movements in this date range (from each account opening date onward)', 'info');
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
        'Balance',
        'Counterparty',
        'Reference',
        'Description',
      ];
      const lines = [
        header.map(csvEscape).join(','),
        ...rows.map((row) => {
          const entryType = String(row.entry_type || '').replace(/_/g, ' ');
          const isOpenClose = entryType === 'month open' || entryType === 'month close';
          return [
            String(row.entry_date || '').slice(0, 10),
            row.account_name || '',
            row.account_type || '',
            row.branch_name || 'Company-wide',
            entryType,
            isOpenClose ? '' : row.direction === 'in' ? 'In' : 'Out',
            isOpenClose ? '' : Number(row.amount || 0),
            Number(row.balance || 0),
            row.counterparty_name || '',
            row.reference_number || '',
            row.description || '',
          ]
            .map(csvEscape)
            .join(',');
        }),
      ];
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const accountLabel =
        statementAccountId === 'all'
          ? 'all-accounts'
          : String(
              moveAccountOptions.find((acc) => String(acc.id) === String(statementAccountId))?.name ||
                `account-${statementAccountId}`
            )
              .replace(/[^\w-]+/g, '_')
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

  const renderAccountRow = (acc) => (
    <li
      key={acc.id}
      className={`banking-account-row${acc.is_active === false || acc.is_active === 0 ? ' is-inactive' : ''}`}
    >
      <div className="banking-account-main">
        <div className="banking-account-title">
          <StatusBadge tone={accountTypeTone(acc.account_type)}>
            {accountTypeLabel(acc.account_type)}
          </StatusBadge>
          <strong>{acc.name}</strong>
        </div>
        <div className="banking-account-meta">
          {acc.account_number ? <span>{acc.account_number}</span> : null}
          <span>{acc.branch_name || 'Company-wide'}</span>
          <span>
            Open {fmt(acc.opening_balance)} as of{' '}
            {String(acc.opening_balance_date || BANKING_OPENING_CUTOFF).slice(0, 10)}
          </span>
          {(acc.is_active === false || acc.is_active === 0) && <span>Inactive</span>}
        </div>
      </div>
      <div className="banking-account-side">
        <span className="banking-account-balance">{fmt(acc.balance)}</span>
        <div className="banking-account-actions">
          <Button size="sm" variant="secondary" onClick={() => handleEdit(acc)}>
            Edit
          </Button>
          <Button size="sm" variant="danger" onClick={() => handleDelete(acc)}>
            Delete
          </Button>
        </div>
      </div>
    </li>
  );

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
        subtitle="Company banks and each branch’s M-Pesa wallet. Customer mobile money and cash deposits update these balances automatically."
        actions={(
          <div className="banking-header-actions">
            <Button
              variant="secondary"
              disabled={aligning || loading}
              onClick={async () => {
                setAligning(true);
                try {
                  await repairWalletCollections({ quiet: false });
                  const res = await getBankAccounts({});
                  setAllAccounts(Array.isArray(res.data) ? res.data : []);
                } catch (err) {
                  showToast(
                    err.response?.data?.error || err.message || 'Could not align wallets',
                    'error'
                  );
                } finally {
                  setAligning(false);
                }
              }}
            >
              {aligning ? 'Aligning…' : 'Align wallets to sales'}
            </Button>
            <Button variant="primary" onClick={() => openAccountForm()}>
              + Add account
            </Button>
          </div>
        )}
      />

      <div className="banking-kpi-row">
        <div className="banking-kpi">
          <span className="banking-kpi-label">Total</span>
          <strong>{fmt(totals.totalBalance)}</strong>
          <span className="banking-kpi-sub">All wallets in view</span>
        </div>
        <div className="banking-kpi banking-kpi--bank">
          <span className="banking-kpi-label">Company banks</span>
          <strong>{fmt(totals.bankBalance)}</strong>
          <span className="banking-kpi-sub">{totals.bankCount} account(s)</span>
        </div>
        <div className="banking-kpi banking-kpi--mpesa">
          <span className="banking-kpi-label">Branch M-Pesa</span>
          <strong>{fmt(totals.mpesaBalance)}</strong>
          <span className="banking-kpi-sub">{totals.mpesaCount} wallet(s)</span>
        </div>
      </div>

      <div className="banking-toolbar">
        <label className="banking-branch-filter">
          Branch view
          <select value={filterBranch} onChange={(e) => setFilterBranch(e.target.value)}>
            <option value="all">All branches</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
        </label>
        <nav className="banking-tabs" aria-label="Banking sections">
          <button
            type="button"
            className={`banking-tab${workspace === 'accounts' ? ' is-active' : ''}`}
            onClick={() => setWorkspace('accounts')}
          >
            Accounts
          </button>
          <button
            type="button"
            className={`banking-tab${workspace === 'move' ? ' is-active' : ''}`}
            onClick={() => setWorkspace('move')}
          >
            Move money
          </button>
          <button
            type="button"
            className={`banking-tab${workspace === 'export' ? ' is-active' : ''}`}
            onClick={() => setWorkspace('export')}
          >
            Statements
          </button>
        </nav>
      </div>

      {showForm &&
        createPortal(
          <div
            className="banking-modal-backdrop"
            role="presentation"
            onPointerDown={(e) => {
              // Only the dimmed overlay — never the dialog — and only after open gesture ends
              if (e.target !== e.currentTarget) return;
              if (!backdropDismissReadyRef.current) return;
              closeAccountForm();
            }}
          >
            <div
              className="banking-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="banking-account-form-title"
              onPointerDown={(e) => e.stopPropagation()}
            >
            <div className="banking-modal-header">
              <h2 id="banking-account-form-title">
                {editingAccount ? 'Edit account' : 'New account'}
              </h2>
              <button type="button" className="banking-modal-close" onClick={closeAccountForm} aria-label="Close">
                ×
              </button>
            </div>
            <form onSubmit={handleSubmit} className="banking-modal-body">
              <div className="banking-form-grid">
                <div className="form-group">
                  <label>Type *</label>
                  <select
                    value={form.account_type}
                    onChange={(e) => setForm({ ...form, account_type: e.target.value })}
                  >
                    <option value="bank">Company bank account</option>
                    <option value="mpesa">Branch M-Pesa / mobile money</option>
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
                  <label>
                    {form.account_type === 'mpesa' ? 'Phone / Till / Paybill' : 'Account number'} (optional)
                  </label>
                  <input
                    type="text"
                    value={form.account_number}
                    onChange={(e) => setForm({ ...form, account_number: e.target.value })}
                  />
                </div>
                <div className="form-group">
                  <label>
                    Branch {form.account_type === 'mpesa' ? '*' : '(optional — blank = company-wide)'}
                  </label>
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
                  <label>Opening balance as of *</label>
                  <input
                    type="date"
                    value={form.opening_balance_date || ''}
                    max={getBusinessTodayYmd()}
                    onChange={(e) => setForm({ ...form, opening_balance_date: e.target.value })}
                    required
                  />
                  <p className="banking-form-hint" style={{ marginTop: 6 }}>
                    Ledger movements before this date are ignored — only this opening plus later transactions count.
                  </p>
                </div>
                <div className="form-group">
                  <label>Notes</label>
                  <input
                    type="text"
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  />
                </div>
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
              <p className="banking-form-hint">
                {form.account_type === 'mpesa'
                  ? 'Customer mobile money paid at this branch credits this wallet automatically (and again verified on reconcile).'
                  : 'Cash deposits that select this bank credit it automatically. Bank-transfer sales also credit the company bank on payment/reconcile.'}
              </p>
              <div className="form-actions">
                <Button type="submit" variant="primary" disabled={saving}>
                  {saving ? 'Saving…' : editingAccount ? 'Update' : 'Add account'}
                </Button>
                <Button type="button" variant="secondary" onClick={closeAccountForm}>
                  Cancel
                </Button>
              </div>
            </form>
            </div>
          </div>,
          document.body
        )}

      {workspace === 'accounts' && (
        <div className={`banking-accounts-workspace${loading ? ' is-loading' : ''}`}>
          {loading ? (
            <div className="banking-loading" role="status" aria-live="polite">
              <span className="banking-loading-dot" aria-hidden="true" />
              <span>Loading accounts…</span>
            </div>
          ) : (
            <div className="banking-split">
              <SurfaceCard
                className="banking-list-card"
                title="Company bank accounts"
                actions={(
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => openAccountForm(null, { account_type: 'bank' })}
                  >
                    + Bank
                  </Button>
                )}
              >
                <p className="banking-section-blurb">
                  Shared company banks. Cash deposits credit the bank you pick; bank-transfer sales credit the company bank on payment/reconcile.
                </p>
                {bankAccounts.length === 0 ? (
                  <EmptyState
                    title="No bank accounts"
                    description="Add a company bank account to receive cash deposits from branches."
                  />
                ) : (
                  <ul className="banking-account-list">{bankAccounts.map(renderAccountRow)}</ul>
                )}
              </SurfaceCard>

              <SurfaceCard
                className="banking-list-card"
                title="Branch M-Pesa wallets"
                actions={(
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      openAccountForm(null, {
                        account_type: 'mpesa',
                        branch_id: filterBranch !== 'all' ? String(filterBranch) : '',
                      })
                    }
                  >
                    + M-Pesa
                  </Button>
                )}
              >
                <p className="banking-section-blurb">
                  One wallet per branch. Customer mobile money and M-Pesa expenses use that branch’s wallet only.
                </p>
                {mpesaAccounts.length === 0 ? (
                  <EmptyState
                    title="No M-Pesa wallets"
                    description="Assign an M-Pesa account to each branch so collections and expenses post correctly."
                  />
                ) : (
                  <ul className="banking-account-list">{mpesaAccounts.map(renderAccountRow)}</ul>
                )}
              </SurfaceCard>
            </div>
          )}
        </div>
      )}

      {workspace === 'move' && (
        <SurfaceCard className="banking-list-card" title="Move money">
          <p className="banking-section-blurb">
            Use this for transfers (e.g. M-Pesa → bank), expenses paid from the bank, cash withdrawals from a wallet, or a rare manual top-up.
            Day-to-day customer payments and cash deposits already update balances on their own.
          </p>
          <div className="form-group banking-move-action">
            <label htmlFor="move-action">Action</label>
            <select
              id="move-action"
              value={moveForm.kind}
              onChange={(e) => setMoveForm({ ...moveForm, kind: e.target.value })}
            >
              <option value="transfer">Transfer between accounts</option>
              <option value="expense">Pay an expense from the bank</option>
              <option value="withdraw">Withdraw to cash</option>
              <option value="credit">Manual credit / top-up</option>
            </select>
          </div>
          {moveForm.kind === 'expense' ? (
            <BankExpenses accounts={allAccounts} branches={branches} onChanged={loadAccounts} showToast={showToast} />
          ) : (
          <form onSubmit={handleMoveSubmit} className="banking-move-form">
            <div className="banking-form-grid">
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
                      {moveAccountOptions.map((a) => (
                        <option key={a.id} value={a.id}>
                          {accountTypeLabel(a.account_type)} · {a.name}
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
                      {moveAccountOptions.map((a) => (
                        <option key={a.id} value={a.id}>
                          {accountTypeLabel(a.account_type)} · {a.name}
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
                    {moveAccountOptions.map((a) => (
                      <option key={a.id} value={a.id}>
                        {accountTypeLabel(a.account_type)} · {a.name}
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
            </div>
            {moveSource && <p className="banking-form-hint" role="status">{moveSource.name} has {fmt(moveSource.balance)}.</p>}
            <p className="banking-form-hint">
              {moveForm.kind === 'withdraw'
                ? 'Withdrawals lower the wallet only — they are not company expenses. Record physical cash in Cash Management if needed.'
                : moveForm.kind === 'transfer'
                  ? 'Moves money between wallets (e.g. branch M-Pesa into a company bank). To pay a cost from the bank, change the action to Pay an expense.'
                  : 'Manual credit for corrections or top-ups. Prefer automatic collection posting for normal customer M-Pesa.'}
            </p>
            <div className="form-actions">
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save movement'}
              </Button>
            </div>
          </form>
          )}
        </SurfaceCard>
      )}

      {workspace === 'export' && (
        <SurfaceCard className="banking-list-card" title="Download statement">
          <p className="banking-section-blurb">
            CSV from each account’s opening balance date onward, with monthly opening/closing rows and a running balance. Pre-opening history is excluded.
          </p>
          <div className="banking-statement-form">
            <label>
              Account
              <select
                value={statementAccountId}
                onChange={(e) => setStatementAccountId(e.target.value)}
              >
                <option value="all">All accounts in view</option>
                {moveAccountOptions
                  .filter((acc) =>
                    filterBranch === 'all'
                      ? true
                      : acc.branch_id == null || String(acc.branch_id) === String(filterBranch)
                  )
                  .map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {accountTypeLabel(acc.account_type)} · {acc.name}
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
      )}
    </div>
  );
};

export default AdminBanking;
