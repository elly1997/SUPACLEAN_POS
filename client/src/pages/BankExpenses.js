import React, { useCallback, useEffect, useState } from 'react';
import { createBankExpenseCategory, deleteExpense, getBankExpenses, payBankExpense } from '../api/api';
import { Button } from '../components/ui';
import { getBusinessTodayYmd } from '../utils/businessDate';
import { sendBankPayment } from '../utils/bankPayment';

const fmt = (n) => `TSh ${Number(n || 0).toLocaleString()}`;
const COMPANY = 'company';
const emptyForm = () => ({
  account_id: '', branch_id: '', category: '', amount: '', date: getBusinessTodayYmd(), reference_number: '', description: '',
});

/** Banking → Move money → Pay an expense: costs paid straight from a company bank account. */
export default function BankExpenses({ accounts, branches, onChanged, showToast }) {
  const [form, setForm] = useState(emptyForm);
  const [data, setData] = useState({ payments: [], categories: [] });
  const [status, setStatus] = useState('loading');
  const [busy, setBusy] = useState(false);
  const [addingCategory, setAddingCategory] = useState(false);
  const [newCategory, setNewCategory] = useState('');
  const [savingCategory, setSavingCategory] = useState(false);

  const load = useCallback(() => getBankExpenses()
    .then((res) => {
      setData({ payments: res.data?.payments || [], categories: res.data?.categories || [] });
      setStatus('ready');
    })
    .catch(() => setStatus('error')), []);
  useEffect(() => { load(); }, [load]);

  const open = accounts.filter((a) => a.account_type !== 'mpesa' && a.is_active !== false && a.is_active !== 0);
  const accountId = form.account_id || (open.length === 1 ? String(open[0].id) : '');
  const account = open.find((a) => String(a.id) === accountId);
  const amount = Number(form.amount) || 0;
  const beforeOpening = account && form.date && form.date < String(account.opening_balance_date).slice(0, 10);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const refresh = () => {
    load();
    onChanged();
  };

  const addCategory = async () => {
    const raw = newCategory.trim().replace(/\s+/g, ' ');
    if (!raw) {
      showToast('Enter a category name', 'warning');
      return;
    }
    const existing = data.categories.find((c) => c.toLowerCase() === raw.toLowerCase());
    if (existing) {
      setForm((f) => ({ ...f, category: existing }));
      setNewCategory('');
      setAddingCategory(false);
      showToast('That category is already on the list.', 'info');
      return;
    }
    const forBranch = form.branch_id && form.branch_id !== COMPANY;
    setSavingCategory(true);
    try {
      const res = await createBankExpenseCategory({
        name: raw,
        branch_id: forBranch ? Number(form.branch_id) : null,
      });
      const name = res.data?.name || raw;
      setData((d) => ({
        ...d,
        categories: d.categories.some((c) => c.toLowerCase() === name.toLowerCase())
          ? d.categories
          : [...d.categories, name].sort((a, b) => a.localeCompare(b)),
      }));
      setForm((f) => ({ ...f, category: name }));
      setNewCategory('');
      setAddingCategory(false);
      const branchName = branches.find((b) => String(b.id) === String(form.branch_id))?.name;
      showToast(
        res.data?.already
          ? 'That category is already on the list.'
          : forBranch
            ? `Category added for ${branchName || 'that branch'}.`
            : 'Category added for every branch.',
        'success'
      );
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'The category could not be added', 'error');
    } finally {
      setSavingCategory(false);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const res = await sendBankPayment((extra) => payBankExpense({
        ...form,
        ...extra,
        account_id: Number(accountId),
        branch_id: form.branch_id === COMPANY ? null : Number(form.branch_id),
        amount,
      }));
      if (!res) return;
      if (res.data.duplicate_suppressed) showToast('This payment was already saved. It was not added twice.', 'info');
      else if (res.data.changes_balance) showToast(`Payment saved. ${res.data.account_name} now has ${fmt(res.data.balance_after)}.`, 'success');
      else showToast('Payment saved. The balance did not change because the opening balance already covers this date.', 'info');
      setForm({ ...emptyForm(), account_id: accountId });
      refresh();
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'The payment could not be saved', 'error');
    } finally {
      setBusy(false);
    }
  };

  const undo = async (p) => {
    if (!window.confirm(`Undo this ${p.category} payment of ${fmt(p.amount)}? The money goes back to ${p.account_name}.`)) return;
    setBusy(true);
    try {
      await deleteExpense(p.id, { void_reason: 'Undone from Banking' });
      showToast('Payment undone', 'success');
      refresh();
    } catch (err) {
      showToast(err.response?.data?.error || err.message || 'The payment could not be undone', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form onSubmit={submit} className="banking-move-form">
        <div className="banking-form-grid">
          <div className="form-group banking-form-wide">
            <label htmlFor="pay-account">Paid from *</label>
            <select id="pay-account" value={accountId} onChange={set('account_id')} required>
              <option value="">Select…</option>
              {open.map((a) => <option key={a.id} value={a.id}>{a.name} · {fmt(a.balance)}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label htmlFor="pay-branch">Paid for *</label>
            <select id="pay-branch" value={form.branch_id} onChange={set('branch_id')} required>
              <option value="">Select…</option>
              <option value={COMPANY}>Whole company</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label htmlFor="pay-category">Category *</label>
            <select
              id="pay-category"
              value={form.category}
              onChange={(e) => {
                if (e.target.value === '__new__') {
                  setAddingCategory(true);
                  return;
                }
                set('category')(e);
              }}
              required
            >
              <option value="">Select…</option>
              {data.categories.map((c) => <option key={c} value={c}>{c}</option>)}
              <option value="__new__">+ Add a category…</option>
            </select>
            <div className="banking-add-category">
              {!addingCategory ? (
                <button type="button" className="banking-add-category-toggle" onClick={() => setAddingCategory(true)}>
                  + Add category
                </button>
              ) : (
                <div className="banking-add-category-row">
                  <input
                    type="text"
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addCategory();
                      }
                    }}
                    placeholder="New category name"
                    maxLength={120}
                    aria-label="New expense category name"
                    autoFocus
                  />
                  <Button type="button" size="sm" variant="secondary" disabled={savingCategory} onClick={addCategory}>
                    {savingCategory ? 'Saving…' : 'Save'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={savingCategory}
                    onClick={() => { setAddingCategory(false); setNewCategory(''); }}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          </div>
          <div className="form-group">
            <label htmlFor="pay-amount">Amount (TSh) *</label>
            <input id="pay-amount" type="number" inputMode="decimal" min="0.01" step="0.01" value={form.amount} onChange={set('amount')} required />
          </div>
          <div className="form-group">
            <label htmlFor="pay-date">Date paid *</label>
            <input id="pay-date" type="date" max={getBusinessTodayYmd()} value={form.date} onChange={set('date')} required />
          </div>
          <div className="form-group">
            <label htmlFor="pay-reference">Bank reference</label>
            <input id="pay-reference" type="text" value={form.reference_number} onChange={set('reference_number')} />
          </div>
          <div className="form-group">
            <label htmlFor="pay-description">Description</label>
            <input id="pay-description" type="text" value={form.description} onChange={set('description')} placeholder="e.g. January to March rent" />
          </div>
        </div>
        {account && (
          <p className={`banking-form-hint${!beforeOpening && account.balance < amount ? ' is-warning' : ''}`} role="status">
            {beforeOpening
              ? `This date is before the opening balance of ${account.name}, so its balance will not change.`
              : `${account.name} has ${fmt(account.balance)}${amount > 0 ? ` and will have ${fmt(account.balance - amount)} after this payment` : ''}.`}
          </p>
        )}
        <p className="banking-form-hint">
          The amount leaves the account and counts as an expense. Payroll is recorded when you close the month under Payroll,
          and salary advances are paid in cash under Expenses.
        </p>
        <div className="form-actions">
          <Button type="submit" variant="primary" disabled={busy || status !== 'ready'}>{busy ? 'Saving…' : 'Save payment'}</Button>
        </div>
      </form>

      <section className="banking-pay-latest">
        <h3>Latest bank payments</h3>
        {status === 'loading' && <p className="banking-section-blurb">Loading payments…</p>}
        {status === 'error' && (
          <p className="banking-section-blurb" role="alert">
            The payments could not be loaded. <Button size="sm" onClick={load}>Try again</Button>
          </p>
        )}
        {status === 'ready' && data.payments.length === 0 && <p className="banking-section-blurb">No expenses have been paid from a bank account yet.</p>}
        {data.payments.length > 0 && (
          <div className="banking-pay-table" tabIndex={0} role="region" aria-label="Latest bank payments">
            <table>
              <thead>
                <tr>
                  <th scope="col">Date</th><th scope="col">Payment</th><th scope="col">Paid for</th><th scope="col">Account</th>
                  <th scope="col" className="num">Amount</th><th scope="col" aria-label="Undo" />
                </tr>
              </thead>
              <tbody>
                {data.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{String(p.date).slice(0, 10)}</td>
                    <td>
                      <strong>{p.category}</strong>
                      <small>{[p.description, p.reference_number && `Ref ${p.reference_number}`, p.created_by && `by ${p.created_by}`].filter(Boolean).join(' · ')}</small>
                    </td>
                    <td>{p.branch_name || 'Whole company'}</td>
                    <td>{p.account_name}</td>
                    <td className="num">{fmt(p.amount)}</td>
                    <td>
                      {p.is_payroll
                        ? <small>Reopen under Payroll</small>
                        : <Button size="sm" variant="secondary" disabled={busy} onClick={() => undo(p)}>Undo</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
