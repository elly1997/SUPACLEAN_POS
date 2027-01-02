import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  createPayrollEmployee,
  getMonthlyPayroll,
  getPayrollEmployees,
  getPayrollHistory,
  getSavedMonthlyPayroll,
  getSalaryAdvances,
  getBankAccounts,
  getBranchFeatures,
  reopenPayrollMonth,
  saveMonthlyPayroll,
  updatePayrollEmployee
} from '../api/api';
import { sendBankPayment } from '../utils/bankPayment';
import { useToast } from '../hooks/useToast';
import { useAuth } from '../contexts/AuthContext';
import useHorizontalScrollRegion from '../hooks/useHorizontalScrollRegion';
import AppIcon from '../components/AppIcon';
import './Payroll.css';

const monthNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const formatPayrollMonthLabel = (monthKey) => {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey))) return monthKey || '—';
  const [y, m] = String(monthKey).split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString('en-GB', { month: 'long', year: 'numeric' });
};

const moneyTzs = (n) => `TSh ${Number(n || 0).toLocaleString()}`;

const formatSlipDate = (value) => {
  if (!value) return '—';
  const raw = String(value);
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** Net still on the books while the period is open (matches API when present). */
const outstandingNetForHistoryRow = (h) => {
  if (h == null) return 0;
  if (h.outstanding_net_pay != null && Number.isFinite(Number(h.outstanding_net_pay))) {
    return Number(h.outstanding_net_pay);
  }
  return String(h.payroll_status) === 'Open' ? Number(h.total_net_salary || 0) : 0;
};

const sumPayrollLines = (lines) => {
  const list = lines || [];
  let totalGross = 0;
  let totalNet = 0;
  for (const line of list) {
    totalGross += Number(line.gross_salary || 0) + Number(line.allowances || 0) + Number(line.bonuses || 0);
    totalNet += Number(line.net_salary || 0);
  }
  return { employee_count: list.length, total_gross: totalGross, total_net: totalNet };
};

/** What the bank file sends: whole shillings, and nothing for anyone owed zero or less. */
const sumBankPay = (lines) => lines.reduce((sum, l) => sum + Math.max(0, Math.round(Number(l.net_salary || 0))), 0);

const todayYmd = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const estimateMonthlyPAYE = (x) => {
  const income = Math.max(0, Number(x || 0));
  // Tanzania monthly resident employment PAYE bands.
  if (income <= 270000) return 0;
  if (income <= 520000) return (income - 270000) * 0.08;
  if (income <= 760000) return 20000 + (income - 520000) * 0.2;
  if (income <= 1000000) return 68000 + (income - 760000) * 0.25;
  return 128000 + (income - 1000000) * 0.3;
};

const clampRate = (v, fallback = 10) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, n));
};

/** Head-office SWIFT codes used on the TCB internet-banking salary file. */
const TZ_BANKS = [
  { name: 'Absa', swift: 'BARCTZTZ' },
  { name: 'Access Bank', swift: 'FMBZTZTX' },
  { name: 'Akiba', swift: 'AKCOTZTZ' },
  { name: 'Amana', swift: 'AMNNTZTZ' },
  { name: 'Azania', swift: 'AZANTZTZ' },
  { name: 'Bank of Africa', swift: 'EUAFTZTZ' },
  { name: 'Bank of Baroda', swift: 'BARBTZTZ' },
  { name: 'Bank of India', swift: 'BKIDTZTZ' },
  { name: 'Canara', swift: 'CNRBTZTZ' },
  { name: 'China Dasheng', swift: 'CDSHTZTZ' },
  { name: 'Citibank', swift: 'CITITZTZ' },
  { name: 'CRDB', swift: 'CORUTZTZ' },
  { name: 'DCB', swift: 'DASUTZTZ' },
  { name: 'DTB', swift: 'DTKETZTZ' },
  { name: 'Ecobank', swift: 'ECOCTZTZ' },
  { name: 'Equity', swift: 'EQBLTZTZ' },
  { name: 'Exim', swift: 'EXTNTZTZ' },
  { name: 'FINCA', swift: 'FNMITZTZ' },
  { name: 'FNB', swift: 'FIRNTZTX' },
  { name: 'GTBank', swift: 'GTBITZTZ' },
  { name: 'Habib African', swift: 'HABLTZTZ' },
  { name: 'I&M', swift: 'IMBLTZTZ' },
  { name: 'KCB', swift: 'KCBLTZTZ' },
  { name: 'Kilimanjaro Co-op', swift: 'KLMJTZTZ' },
  { name: 'Letshego', swift: 'ADVBTZTZ' },
  { name: 'Maendeleo', swift: 'MBTLTZTZ' },
  { name: 'Mkombozi', swift: 'MKCBTZTZ' },
  { name: 'Mucoba', swift: 'MUOBTZTZ' },
  { name: 'Mwalimu', swift: 'MWCOTZTZ' },
  { name: 'Mwanga Hakika', swift: 'MWCBTZTZ' },
  { name: 'NBC', swift: 'NLCBTZTX' },
  { name: 'NCBA', swift: 'CBAFTZTZ' },
  { name: 'NMB', swift: 'NMIBTZTZ' },
  { name: 'PBZ', swift: 'PBZATZTZ' },
  { name: 'Stanbic', swift: 'SBICTZTX' },
  { name: 'Standard Chartered', swift: 'SCBLTZTX' },
  { name: 'TCB', swift: 'TAPBTZTZ' },
  { name: 'TIB', swift: 'TAINTZTZ' },
  { name: 'UBA', swift: 'UNAFTZTZ' }
];

const emptyEmployeeForm = () => ({
  full_name: '',
  employee_code: '',
  phone: '',
  account_number: '',
  bank_name: '',
  bank_swift: '',
  bank_other: false,
  gross_salary: '',
  default_allowances: '',
  default_bonuses: '',
  default_other_deductions: '',
  nssf_enabled: true,
  nssf_employee_rate: '10',
  nssf_employer_rate: '10',
  paye_enabled: true
});

const bankChoiceValue = (record) => {
  const swift = String(record?.bank_swift || '').trim().toUpperCase();
  if (TZ_BANKS.some((b) => b.swift === swift)) return swift;
  if (record?.bank_other) return 'other';
  if (String(record?.bank_name || '').trim() || swift) return 'other';
  return '';
};

const applyBankChoice = (current, value) => {
  if (!value) return { ...current, bank_other: false, bank_name: '', bank_swift: '' };
  if (value === 'other') {
    if (bankChoiceValue(current) === 'other') return { ...current, bank_other: true };
    return { ...current, bank_other: true, bank_name: '', bank_swift: '' };
  }
  const bank = TZ_BANKS.find((b) => b.swift === value);
  return { ...current, bank_other: false, bank_name: bank?.name || '', bank_swift: value };
};

const csvCell = (value) => {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
};

const isSwiftCode = (value) => /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(String(value || '').trim().toUpperCase());

function BankFields({ record, onRecord }) {
  const choice = bankChoiceValue(record);
  return (
    <>
      <label className="payroll-field">
        <span>Bank name</span>
        <select value={choice} onChange={(e) => onRecord(applyBankChoice(record, e.target.value))}>
          <option value="">Select bank</option>
          {TZ_BANKS.map((bank) => (
            <option key={bank.swift} value={bank.swift}>{bank.name}</option>
          ))}
          <option value="other">Other bank</option>
        </select>
      </label>
      {choice === 'other' && (
        <>
          <label className="payroll-field">
            <span>Other bank name</span>
            <input
              type="text"
              value={record.bank_name || ''}
              onChange={(e) => onRecord({ ...record, bank_name: e.target.value, bank_other: true })}
            />
          </label>
          <label className="payroll-field">
            <span>SWIFT / BIC</span>
            <input
              type="text"
              value={record.bank_swift || ''}
              onChange={(e) => onRecord({ ...record, bank_swift: e.target.value.toUpperCase(), bank_other: true })}
            />
          </label>
        </>
      )}
    </>
  );
}

const isFeatureEnabled = (value) => value === true || value === 1 || value === '1' || value === 't';

const Payroll = () => {
  const { hasPermission, isAdmin, user, branch } = useAuth();
  const { showToast, ToastContainer } = useToast();
  const canManagePayroll = hasPermission('canManagePayroll');
  const canRecordAdvances = hasPermission('canRecordSalaryAdvances');
  const [payrollFeatureEnabled, setPayrollFeatureEnabled] = useState(isAdmin ? true : null);
  const [activeStep, setActiveStep] = useState(canManagePayroll ? 'payrun' : 'staff');
  const [monthKey, setMonthKey] = useState(monthNow());
  const [employees, setEmployees] = useState([]);
  const [advances, setAdvances] = useState([]);
  const [payroll, setPayroll] = useState([]);
  const [payrollHistory, setPayrollHistory] = useState([]);
  const [hasSavedSnapshot, setHasSavedSnapshot] = useState(false);
  const [selectedEmployeeStatement, setSelectedEmployeeStatement] = useState('');
  const [slipEmployeeId, setSlipEmployeeId] = useState('');
  const [staffSearch, setStaffSearch] = useState('');
  const [editingStaffId, setEditingStaffId] = useState(null);
  const [staffDraft, setStaffDraft] = useState({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [savingStaff, setSavingStaff] = useState(false);
  const [periodStatus, setPeriodStatus] = useState('open');
  const [completedOn, setCompletedOn] = useState('');
  const [markCompleted, setMarkCompleted] = useState(false);
  const [periodPayment, setPeriodPayment] = useState(null);
  const [bankAccounts, setBankAccounts] = useState([]);
  const [payAccountId, setPayAccountId] = useState('');
  const tableScrollHandlers = useHorizontalScrollRegion();
  const payrollPanHandlers = {
    onPointerDown: tableScrollHandlers.onPointerDown,
    onPointerMove: tableScrollHandlers.onPointerMove,
    onPointerUp: tableScrollHandlers.onPointerUp,
    onPointerCancel: tableScrollHandlers.onPointerCancel,
    onPointerLeave: tableScrollHandlers.onPointerLeave,
    onKeyDown: tableScrollHandlers.onKeyDown
  };
  const verificationWrapRef = useRef(null);

  const [employeeForm, setEmployeeForm] = useState(emptyEmployeeForm);

  const recomputeLine = (line) => {
    const gross = Number(line.gross_salary || 0);
    const allowances = Number(line.allowances || 0);
    const bonuses = Number(line.bonuses || 0);
    const advancesAmt = Number(line.salary_advances || 0);
    const other = Number(line.other_deductions || 0);
    const nssfEnabled = line.nssf_enabled !== false;
    const payeEnabled = line.paye_enabled !== false;
    const nssfEmployeeRate = clampRate(line.nssf_employee_rate, 10);
    const nssfEmployerRate = clampRate(line.nssf_employer_rate, 10);
    const nssfEmployeeAmount = nssfEnabled ? (gross * nssfEmployeeRate) / 100 : 0;
    const nssfEmployerAmount = nssfEnabled ? (gross * nssfEmployerRate) / 100 : 0;
    const taxableIncome = Math.max(0, gross + allowances + bonuses - nssfEmployeeAmount);
    const paye = payeEnabled ? estimateMonthlyPAYE(taxableIncome) : 0;
    const total = nssfEmployeeAmount + paye + advancesAmt + other;
    return {
      ...line,
      nssf_employee_rate: nssfEmployeeRate,
      nssf_employer_rate: nssfEmployerRate,
      nssf_amount: nssfEmployeeAmount,
      employer_nssf_amount: nssfEmployerAmount,
      taxable_income: taxableIncome,
      paye_estimate: paye,
      total_deductions: total,
      net_salary: gross + allowances + bonuses - total,
      total_employer_cost: gross + allowances + bonuses + nssfEmployerAmount
    };
  };

  const load = useCallback(async () => {
    if (!payrollFeatureEnabled || (!canManagePayroll && !canRecordAdvances)) return;
    setLoading(true);
    try {
      const calls = [];
      if (canManagePayroll) calls.push(getPayrollEmployees(), getMonthlyPayroll(monthKey), getPayrollHistory({ limit: 48 }));
      if (canRecordAdvances) calls.push(getSalaryAdvances({ month: monthKey }));
      const results = await Promise.all(calls);
      let idx = 0;
      if (canManagePayroll) {
        setEmployees(results[idx++].data || []);
        const monthlyRes = results[idx++];
        const monthlyData = monthlyRes.data || {};
        setPayroll((monthlyData.lines || []).map((line) => ({ ...line })));
        setHasSavedSnapshot(!!monthlyData.has_saved_snapshot);
        const p = monthlyData.period;
        setPeriodStatus(p?.status === 'closed' ? 'closed' : 'open');
        setCompletedOn(p?.completed_on ? String(p.completed_on).slice(0, 10) : '');
        setPeriodPayment(p?.payment || null);
        setMarkCompleted(false);
        const h = results[idx++].data || [];
        setPayrollHistory(h);
      }
      if (canRecordAdvances) {
        setAdvances(results[idx++].data || []);
      }
    } catch (err) {
      showToast(`Error loading payroll: ${err.response?.data?.error || err.message}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [monthKey, canManagePayroll, canRecordAdvances, payrollFeatureEnabled, showToast]);

  useEffect(() => {
    if (isAdmin) {
      setPayrollFeatureEnabled(true);
      return;
    }
    const branchId = user?.branchId ?? branch?.id;
    if (!branchId) {
      setPayrollFeatureEnabled(false);
      return;
    }
    let cancelled = false;
    getBranchFeatures(branchId)
      .then((res) => {
        if (cancelled) return;
        const enabled = (res.data || []).some(
          (f) => f.feature_key === 'payroll' && isFeatureEnabled(f.is_enabled)
        );
        setPayrollFeatureEnabled(enabled);
      })
      .catch(() => {
        if (!cancelled) setPayrollFeatureEnabled(false);
      });
    return () => { cancelled = true; };
  }, [isAdmin, user?.branchId, branch?.id]);

  useEffect(() => {
    load();
  }, [load]);

  // Balances are read when the month is about to be closed, so they are up to date.
  useEffect(() => {
    if (!markCompleted) return;
    getBankAccounts({ account_type: 'bank', active_only: '1' })
      .then((res) => {
        const rows = res.data || [];
        setBankAccounts(rows);
        if (rows.length === 1) setPayAccountId(String(rows[0].id));
      })
      .catch((err) => showToast(`Bank accounts could not be loaded: ${err.response?.data?.error || err.message}`, 'error'));
  }, [markCompleted, showToast]);

  const employeeOptions = useMemo(() => employees.map((e) => ({ id: e.id, name: e.full_name })), [employees]);
  const filteredEmployees = useMemo(() => {
    const q = String(staffSearch || '').trim().toLowerCase();
    if (!q) return employees;
    return employees.filter((e) => {
      const fullName = String(e.full_name || '').toLowerCase();
      const code = String(e.employee_code || '').toLowerCase();
      const phone = String(e.phone || '').toLowerCase();
      const account = String(e.account_number || '').toLowerCase();
      const bank = String(e.bank_name || '').toLowerCase();
      return fullName.includes(q) || code.includes(q) || phone.includes(q) || account.includes(q) || bank.includes(q);
    });
  }, [employees, staffSearch]);
  const totalEmployees = employees.filter((e) => e.is_active !== false).length;
  const payrollTotals = useMemo(() => sumPayrollLines(payroll), [payroll]);
  const savedHistoryEntry = useMemo(
    () => payrollHistory.find((h) => h.month_key === monthKey) || null,
    [payrollHistory, monthKey]
  );
  const totalsMatchSaved = savedHistoryEntry
    ? Math.abs(Number(savedHistoryEntry.total_net_salary || 0) - payrollTotals.total_net) < 1
      && Math.abs(Number(savedHistoryEntry.total_gross_compensation || 0) - payrollTotals.total_gross) < 1
      && Number(savedHistoryEntry.processed_employees || 0) === payrollTotals.employee_count
    : !hasSavedSnapshot;
  const bankPayTotal = useMemo(() => sumBankPay(payroll), [payroll]);
  const payAccount = bankAccounts.find((a) => String(a.id) === payAccountId) || null;
  const paidBeforeOpening = payAccount && completedOn && completedOn < String(payAccount.opening_balance_date).slice(0, 10);
  const advancesTotal = advances.reduce((sum, a) => sum + Number(a.amount || 0), 0);
  const slipLine = useMemo(
    () => payroll.find((row) => String(row.employee_id) === String(slipEmployeeId)) || null,
    [payroll, slipEmployeeId]
  );
  const slipAdvances = useMemo(
    () => advances.filter((row) => String(row.employee_id) === String(slipEmployeeId)),
    [advances, slipEmployeeId]
  );

  useEffect(() => {
    if (!slipEmployeeId) return;
    if (!payroll.some((row) => String(row.employee_id) === String(slipEmployeeId))) {
      setSlipEmployeeId('');
    }
  }, [payroll, slipEmployeeId]);

  const submitEmployee = async (e) => {
    e.preventDefault();
    try {
      const swift = String(employeeForm.bank_swift || '').replace(/\s+/g, '').toUpperCase();
      if (swift && !isSwiftCode(swift)) {
        showToast('Bank SWIFT code should be 8 or 11 characters', 'error');
        return;
      }
      const form = { ...employeeForm };
      delete form.bank_other;
      await createPayrollEmployee({
        ...form,
        tin_number: employeeForm.employee_code || null,
        account_number: String(employeeForm.account_number || '').replace(/\s+/g, ''),
        bank_name: String(employeeForm.bank_name || '').trim(),
        bank_swift: swift,
        gross_salary: Number(employeeForm.gross_salary || 0),
        default_allowances: Number(employeeForm.default_allowances || 0),
        default_bonuses: Number(employeeForm.default_bonuses || 0),
        default_other_deductions: Number(employeeForm.default_other_deductions || 0),
        nssf_employee_rate: clampRate(employeeForm.nssf_employee_rate, 10),
        nssf_employer_rate: clampRate(employeeForm.nssf_employer_rate, 10)
      });
      showToast('Employee added', 'success');
      setEmployeeForm(emptyEmployeeForm());
      load();
    } catch (err) {
      showToast(`Error adding employee: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const startEditStaff = (emp) => {
    setEditingStaffId(emp.id);
    setStaffDraft({
      full_name: emp.full_name || '',
      employee_code: emp.employee_code || '',
      phone: emp.phone || '',
      account_number: emp.account_number || '',
      bank_name: emp.bank_name || '',
      bank_swift: emp.bank_swift || '',
      bank_other: false,
      gross_salary: Number(emp.gross_salary || 0),
      is_active: !!emp.is_active
    });
    window.requestAnimationFrame(() => {
      document.getElementById(`staff-card-${emp.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const cancelEditStaff = () => {
    setEditingStaffId(null);
    setStaffDraft({});
  };

  const saveEditStaff = async () => {
    if (!editingStaffId) return;
    setSavingStaff(true);
    try {
      const swift = String(staffDraft.bank_swift || '').replace(/\s+/g, '').toUpperCase();
      if (swift && !isSwiftCode(swift)) {
        showToast('Bank SWIFT code should be 8 or 11 characters', 'error');
        setSavingStaff(false);
        return;
      }
      const draft = { ...staffDraft };
      delete draft.bank_other;
      await updatePayrollEmployee(editingStaffId, {
        ...draft,
        employee_code: String(staffDraft.employee_code || '').trim() || null,
        tin_number: String(staffDraft.employee_code || '').trim() || null,
        account_number: String(staffDraft.account_number || '').replace(/\s+/g, ''),
        bank_name: String(staffDraft.bank_name || '').trim(),
        bank_swift: swift
      });
      showToast('Staff details updated', 'success');
      cancelEditStaff();
      load();
    } catch (err) {
      showToast(`Error updating staff: ${err.response?.data?.error || err.message}`, 'error');
    } finally {
      setSavingStaff(false);
    }
  };

  const savePayroll = async () => {
    if (periodStatus === 'closed') return;
    if (markCompleted && !completedOn) {
      showToast('Choose the payroll completion date before saving as closed', 'error');
      return;
    }
    if (markCompleted && bankPayTotal > 0 && !payAccount) {
      showToast('Choose the bank account that paid the salaries', 'error');
      return;
    }
    setSaving(true);
    try {
      const res = await sendBankPayment((extra) => saveMonthlyPayroll({
        month_key: monthKey,
        lines: payroll,
        mark_closed: markCompleted,
        completed_on: markCompleted ? completedOn : undefined,
        bank_account_id: markCompleted ? Number(payAccountId) || null : undefined,
        ...extra
      }));
      if (!res) return;
      const paid = res.data?.payment;
      if (paid?.changes_balance) {
        showToast(`Payroll closed. ${moneyTzs(paid.amount)} was taken from ${paid.account_name}, which now has ${moneyTzs(paid.balance_after)}.`, 'success');
      } else if (paid) {
        showToast(`Payroll closed and recorded as paid from ${paid.account_name}. Its opening balance already covers this date, so the balance did not change.`, 'success');
      } else {
        showToast(markCompleted ? 'Payroll saved and marked closed' : 'Monthly payroll saved', 'success');
      }
      setMarkCompleted(false);
      load();
    } catch (err) {
      showToast(`Error saving payroll: ${err.response?.data?.error || err.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const reopenPayroll = async () => {
    if (periodStatus !== 'closed') return;
    const refund = periodPayment ? ` The ${moneyTzs(periodPayment.amount)} payment from ${periodPayment.account_name} will be cancelled until you close the month again.` : '';
    if (!window.confirm(`Reopen this payroll month? You can edit figures again; saving will update the stored payroll.${refund}`)) return;
    setReopening(true);
    try {
      const { data } = await reopenPayrollMonth(monthKey);
      showToast(
        data?.returned?.changes_balance
          ? `Payroll month reopened. ${moneyTzs(data.returned.amount)} was put back into ${data.returned.account_name}.`
          : 'Payroll month reopened',
        'success'
      );
      load();
    } catch (err) {
      showToast(`Error reopening: ${err.response?.data?.error || err.message}`, 'error');
    } finally {
      setReopening(false);
    }
  };

  const downloadFile = (filename, content, mime = 'text/plain;charset=utf-8') => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const actionLoadLines = async () => {
    const res = await getSavedMonthlyPayroll(monthKey);
    const saved = res?.data?.lines || [];
    if (saved.length) return saved;
    return payroll;
  };

  const handleSalaryStatement = async () => {
    try {
      const lines = await actionLoadLines();
      if (!lines.length) return showToast('No saved payroll lines for selected month', 'error');
      const totalNet = lines.reduce((s, r) => s + Number(r.net_salary || 0), 0);
      const totalPaye = lines.reduce((s, r) => s + Number(r.paye_amount || 0), 0);
      const text = [
        `SUPACLEAN Payroll Statement (${monthKey})`,
        `Employees: ${lines.length}`,
        `Total Net: TSh ${totalNet.toLocaleString()}`,
        `Total PAYE: TSh ${totalPaye.toLocaleString()}`,
        '',
        ...lines.map((r) => `${r.full_name} | Gross ${Number(r.gross_salary || 0).toLocaleString()} | Net ${Number(r.net_salary || 0).toLocaleString()}`)
      ].join('\n');
      downloadFile(`payroll-statement-${monthKey}.txt`, text);
      showToast('Salary statement exported', 'success');
    } catch (err) {
      showToast(`Error generating statement: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const handleBankTransfer = async () => {
    try {
      const lines = await actionLoadLines();
      if (!lines.length) return showToast('No saved payroll lines for selected month', 'error');
      const payable = lines.filter((r) => Number(r.net_salary || 0) > 0);
      if (!payable.length) return showToast('No net pay to transfer for this month', 'error');
      const header = [
        'ACCOUNT_HOLDER_NAME',
        'ACCOUNT_NUMBER',
        'AMOUNT',
        'CURRENCY',
        'BENEFICIARY_REFERENCE',
        'BENEFICIARY_BANK_SWIFT',
        'PRIORITY'
      ];
      const missing = [];
      const rows = payable.map((r, index) => {
        const account = String(r.account_number || '').replace(/\s+/g, '');
        const swift = String(r.bank_swift || '').trim().toUpperCase();
        if (!account || !swift) missing.push(r.full_name || 'Unnamed');
        return [
          String(r.full_name || '').trim().toUpperCase(),
          account,
          String(Math.round(Number(r.net_salary || 0))),
          'TZS',
          'salary',
          swift,
          String(index + 1)
        ].map(csvCell).join(',');
      });
      const csv = [header.join(','), ...rows].join('\r\n');
      downloadFile(`TCB-payroll-${monthKey}.csv`, csv, 'text/csv;charset=utf-8');
      if (missing.length) {
        showToast(`File downloaded. Add account number and bank for: ${missing.join(', ')}`, 'error');
      } else {
        showToast('Bank transfer file generated', 'success');
      }
    } catch (err) {
      showToast(`Error generating transfer: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const handlePayslips = async () => {
    try {
      const lines = await actionLoadLines();
      if (!lines.length) return showToast('No saved payroll lines for selected month', 'error');
      const slips = lines.map((r) => ([
        '--- PAYSLIP ---',
        `Month: ${monthKey}`,
        `Employee: ${r.full_name}`,
        `Gross: TSh ${Number(r.gross_salary || 0).toLocaleString()}`,
        `Allowances: TSh ${Number(r.allowances || 0).toLocaleString()}`,
        `Bonuses: TSh ${Number(r.bonuses || 0).toLocaleString()}`,
        `Employee NSSF: TSh ${Number(r.nssf_amount || 0).toLocaleString()}`,
        `Employer NSSF: TSh ${Number(r.employer_nssf_amount || 0).toLocaleString()}`,
        `PAYE: TSh ${Number(r.paye_amount || r.paye_estimate || 0).toLocaleString()}`,
        `Advances: TSh ${Number(r.salary_advances || 0).toLocaleString()}`,
        `Other Deductions: TSh ${Number(r.other_deductions || 0).toLocaleString()}`,
        `Net Salary: TSh ${Number(r.net_salary || 0).toLocaleString()}`,
        ''
      ].join('\n'))).join('\n');
      downloadFile(`payslips-${monthKey}.txt`, slips);
      showToast('Payslips exported', 'success');
    } catch (err) {
      showToast(`Error generating payslips: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const handlePayrollSpreadsheet = async () => {
    try {
      const lines = await actionLoadLines();
      if (!lines.length) return showToast('No saved payroll lines for selected month', 'error');
      const month = monthKey;
      const ExcelJS = (await import(/* webpackChunkName: "lib-exceljs" */ 'exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Payroll');
      sheet.addRow([
        'Employee',
        'Employee Code',
        'Gross Salary',
        'Allowances',
        'Bonuses',
        'Employee NSSF',
        'Employer NSSF',
        'PAYE',
        'Salary Advances',
        'Other Deductions',
        'Net Salary',
        'Employer Total Cost'
      ]);
      lines.forEach((r) => {
        sheet.addRow([
          r.full_name || '',
          r.employee_code || '',
          Number(r.gross_salary || 0),
          Number(r.allowances || 0),
          Number(r.bonuses || 0),
          Number(r.nssf_amount || 0),
          Number(r.employer_nssf_amount || 0),
          Number(r.paye_amount || r.paye_estimate || 0),
          Number(r.salary_advances || 0),
          Number(r.other_deductions || 0),
          Number(r.net_salary || 0),
          Number(r.total_employer_cost || 0)
        ]);
      });
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `payroll-spreadsheet-${month}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Payroll spreadsheet exported (Excel)', 'success');
    } catch (err) {
      showToast(`Error exporting spreadsheet: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const handleEmployeeStatement = async () => {
    try {
      if (!selectedEmployeeStatement) {
        showToast('Select an employee first', 'error');
        return;
      }
      const lines = await actionLoadLines();
      if (!lines.length) return showToast('No saved payroll lines for selected month', 'error');
      const line = lines.find((r) => String(r.employee_id) === String(selectedEmployeeStatement));
      if (!line) return showToast('No payroll line for selected employee in this month', 'error');
      const month = monthKey;
      const employeeAdvances = advances.filter(
        (a) => String(a.employee_id) === String(selectedEmployeeStatement)
      );
      const text = [
        `SUPACLEAN Employee Salary Statement (${month})`,
        `Employee: ${line.full_name}`,
        `Employee Code: ${line.employee_code || '-'}`,
        '',
        `Gross Salary: TSh ${Number(line.gross_salary || 0).toLocaleString()}`,
        `Allowances: TSh ${Number(line.allowances || 0).toLocaleString()}`,
        `Bonuses: TSh ${Number(line.bonuses || 0).toLocaleString()}`,
        `Employee NSSF: TSh ${Number(line.nssf_amount || 0).toLocaleString()}`,
        `Employer NSSF: TSh ${Number(line.employer_nssf_amount || 0).toLocaleString()}`,
        `PAYE: TSh ${Number(line.paye_amount || line.paye_estimate || 0).toLocaleString()}`,
        `Salary Advances: TSh ${Number(line.salary_advances || 0).toLocaleString()}`,
        `Other Deductions: TSh ${Number(line.other_deductions || 0).toLocaleString()}`,
        `Net Salary: TSh ${Number(line.net_salary || 0).toLocaleString()}`,
        '',
        'Advances Detail:',
        ...(employeeAdvances.length
          ? employeeAdvances.map((a) => `- ${a.advance_date}: TSh ${Number(a.amount || 0).toLocaleString()}${a.notes ? ` (${a.notes})` : ''}`)
          : ['- No advances recorded for this month'])
      ].join('\n');
      const safeName = String(line.full_name || 'employee').replace(/\s+/g, '-').toLowerCase();
      downloadFile(`salary-statement-${safeName}-${month}.txt`, text);
      showToast('Employee statement exported', 'success');
    } catch (err) {
      showToast(`Error generating employee statement: ${err.response?.data?.error || err.message}`, 'error');
    }
  };

  const printSalarySlip = () => {
    if (!slipLine) {
      showToast('Select an employee first', 'error');
      return;
    }
    const monthLabel = formatPayrollMonthLabel(monthKey);
    const branchName = branch?.name || 'SUPACLEAN';
    const rows = [
      ['Gross salary', Number(slipLine.gross_salary || 0)],
      ['Allowances', Number(slipLine.allowances || 0)],
      ['Bonuses', Number(slipLine.bonuses || 0)],
      ['Employee NSSF', Number(slipLine.nssf_amount || 0)],
      ['PAYE', Number(slipLine.paye_amount || slipLine.paye_estimate || 0)],
      ['Other deductions', Number(slipLine.other_deductions || 0)],
      ['Salary advances', Number(slipLine.salary_advances || 0)]
    ];
    const advanceRows = slipAdvances.map((item) => (
      `<tr><td>${escapeHtml(formatSlipDate(item.advance_date))}</td><td>${escapeHtml(item.notes || 'Advance')}</td><td style="text-align:right">${escapeHtml(moneyTzs(item.amount))}</td></tr>`
    )).join('');
    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Salary slip — ${escapeHtml(slipLine.full_name)} — ${escapeHtml(monthLabel)}</title>
  <style>
    body { font-family: Calibri, Arial, sans-serif; color: #111; margin: 24px; }
    h1 { font-size: 22px; margin: 0 0 4px; }
    .muted { color: #444; margin: 0 0 16px; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 8px 0; border-bottom: 1px solid #ddd; }
    .net td { font-size: 18px; font-weight: 700; border-bottom: none; padding-top: 14px; }
    h2 { font-size: 14px; margin: 18px 0 6px; }
    @media print { body { margin: 12mm; } }
  </style>
</head>
<body>
  <h1>SUPACLEAN</h1>
  <p class="muted">${escapeHtml(branchName)} · Salary slip · ${escapeHtml(monthLabel)}</p>
  <p><strong>${escapeHtml(slipLine.full_name)}</strong><br/>${escapeHtml(slipLine.employee_code || '')}</p>
  <table>
    ${rows.map(([label, amount]) => `<tr><td>${escapeHtml(label)}</td><td style="text-align:right">${escapeHtml(moneyTzs(amount))}</td></tr>`).join('')}
    <tr class="net"><td>Net salary</td><td style="text-align:right">${escapeHtml(moneyTzs(slipLine.net_salary))}</td></tr>
  </table>
  <h2>Advances this month</h2>
  ${advanceRows
    ? `<table>${advanceRows}</table>`
    : '<p class="muted">No advances recorded for this employee.</p>'}
</body>
</html>`;
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      showToast('Allow pop-ups to print the salary slip', 'error');
      return;
    }
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    printWindow.focus();
    window.setTimeout(() => {
      printWindow.print();
    }, 200);
  };

  const exportStaffDirectory = () => {
    if (!employees.length) {
      showToast('No staff to export', 'error');
      return;
    }
    const csv = [
      'Full Name,Employee Code,Phone,Gross Salary,Account Number,Bank Name,Bank SWIFT,Status',
      ...employees.map((e) => [
        csvCell(e.full_name || ''),
        csvCell(e.employee_code || ''),
        csvCell(e.phone || ''),
        Number(e.gross_salary || 0).toFixed(2),
        csvCell(String(e.account_number || '').replace(/\s+/g, '')),
        csvCell(e.bank_name || ''),
        csvCell(e.bank_swift || ''),
        e.is_active ? 'Active' : 'Inactive'
      ].join(','))
    ].join('\r\n');
    downloadFile(`staff-directory-${monthKey}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Staff directory exported', 'success');
  };

  const updateLineField = (employeeId, key, value, numeric = true) => {
    setPayroll((prev) =>
      prev.map((row) => {
        if (row.employee_id !== employeeId) return row;
        const next = { ...row, [key]: numeric ? Number(value || 0) : value };
        return recomputeLine(next);
      })
    );
  };

  const stopDragBubbling = (e) => e.stopPropagation();

  const scrollVerificationX = (delta) => {
    const el = verificationWrapRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  if (payrollFeatureEnabled === null) {
    return <div className="page-card"><h2>Payroll</h2><p>Loading…</p></div>;
  }

  if (!payrollFeatureEnabled) {
    return (
      <div className="page-card">
        <h2>Payroll</h2>
        <p>Payroll is not enabled for your branch. Ask an administrator to enable it under Admin → Branches → Privileges.</p>
      </div>
    );
  }

  if (!canManagePayroll && !canRecordAdvances) {
    return <div className="page-card"><h2>Payroll</h2><p>You do not have payroll access.</p></div>;
  }

  return (
    <div className="payroll-page">
      <ToastContainer />
      <div className="payroll-header">
        <div className="payroll-header-text">
          <h1>Payroll</h1>
          <p className="subtitle">Staff, monthly pay run, and saved salary statements</p>
        </div>
        <div className="payroll-header-controls">
          <label className="payroll-control-label">
            Pay period
            <input className="payroll-month-input" type="month" value={monthKey} onChange={(e) => setMonthKey(e.target.value)} />
          </label>
          {canManagePayroll && payrollHistory.length > 0 && (
            <label className="payroll-control-label">
              Saved statement
              <select
                className="payroll-saved-select"
                value={monthKey}
                onChange={(e) => {
                  setMonthKey(e.target.value);
                  setActiveStep('statements');
                }}
              >
                {payrollHistory.map((h) => (
                  <option key={h.month_key} value={h.month_key}>
                    {formatPayrollMonthLabel(h.month_key)} — {h.payroll_status}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      <div className="payroll-kpi-grid">
        <div className="payroll-kpi-card payroll-kpi-card--employees">
          <span className="payroll-kpi-label">Total employees</span>
          <span className="payroll-kpi-value">{payrollTotals.employee_count || totalEmployees}</span>
          <span className="payroll-kpi-hint">{formatPayrollMonthLabel(monthKey)}</span>
        </div>
        <div className="payroll-kpi-card payroll-kpi-card--gross">
          <span className="payroll-kpi-label">Total gross pay</span>
          <span className="payroll-kpi-value">{moneyTzs(payrollTotals.total_gross)}</span>
          <span className="payroll-kpi-hint">Gross + allowances + bonuses</span>
        </div>
        <div className="payroll-kpi-card payroll-kpi-card--net">
          <span className="payroll-kpi-label">Total net pay</span>
          <span className="payroll-kpi-value">{moneyTzs(payrollTotals.total_net)}</span>
          <span className="payroll-kpi-hint">After NSSF, PAYE &amp; deductions</span>
        </div>
        <div className="payroll-kpi-card payroll-kpi-card--status">
          <span className="payroll-kpi-label">Period status</span>
          <span className="payroll-kpi-value payroll-kpi-status">
            <span className={`payroll-badge ${periodStatus === 'closed' ? 'closed' : 'open'}`}>
              {loading ? '…' : periodStatus === 'closed' ? 'Closed' : 'Open'}
            </span>
          </span>
          <span className="payroll-kpi-hint">
            {periodStatus === 'closed' && completedOn ? `Completed ${completedOn}` : hasSavedSnapshot ? 'Saved snapshot on file' : 'Draft — save to keep figures'}
          </span>
        </div>
      </div>

      {canManagePayroll && savedHistoryEntry && !totalsMatchSaved && (
        <div className="payroll-sync-banner" role="status">
          Figures on screen differ from the last saved statement for this month. Save payroll to update the stored statement.
        </div>
      )}

      <div className="payroll-steps">
        <button type="button" className={`payroll-step ${activeStep === 'staff' ? 'active' : ''}`} onClick={() => setActiveStep('staff')}>
          Staff directory
        </button>
        {canManagePayroll && (
          <>
            <button type="button" className={`payroll-step ${activeStep === 'payrun' ? 'active' : ''}`} onClick={() => setActiveStep('payrun')}>
              Monthly pay run
            </button>
            <button type="button" className={`payroll-step ${activeStep === 'statements' ? 'active' : ''}`} onClick={() => setActiveStep('statements')}>
              Saved statements
            </button>
          </>
        )}
      </div>

      {canManagePayroll && activeStep === 'staff' && (
        <div className="payroll-card">
          <h3>Add Employee</h3>
          <form onSubmit={submitEmployee} className="payroll-form-grid">
            <input required placeholder="Full name" value={employeeForm.full_name} onChange={(e) => setEmployeeForm({ ...employeeForm, full_name: e.target.value })} />
            <input placeholder="Employee code" value={employeeForm.employee_code} onChange={(e) => setEmployeeForm({ ...employeeForm, employee_code: e.target.value })} />
            <input placeholder="Phone" value={employeeForm.phone} onChange={(e) => setEmployeeForm({ ...employeeForm, phone: e.target.value })} />
            <input type="number" required placeholder="Gross salary" value={employeeForm.gross_salary} onChange={(e) => setEmployeeForm({ ...employeeForm, gross_salary: e.target.value })} inputMode="numeric" />
            <input type="number" placeholder="Allowances" value={employeeForm.default_allowances} onChange={(e) => setEmployeeForm({ ...employeeForm, default_allowances: e.target.value })} inputMode="numeric" />
            <input type="number" placeholder="Bonuses" value={employeeForm.default_bonuses} onChange={(e) => setEmployeeForm({ ...employeeForm, default_bonuses: e.target.value })} inputMode="numeric" />
            <input type="number" placeholder="Other deductions" value={employeeForm.default_other_deductions} onChange={(e) => setEmployeeForm({ ...employeeForm, default_other_deductions: e.target.value })} inputMode="numeric" />
            <div className="payroll-toggle-wrap">
              <label><input type="checkbox" checked={employeeForm.nssf_enabled} onMouseDown={stopDragBubbling} onClick={stopDragBubbling} onChange={(e) => setEmployeeForm({ ...employeeForm, nssf_enabled: e.target.checked })} /> NSSF</label>
              <input type="number" min="0" max="100" step="0.01" placeholder="NSSF employee %" value={employeeForm.nssf_employee_rate} onChange={(e) => setEmployeeForm({ ...employeeForm, nssf_employee_rate: e.target.value })} inputMode="decimal" />
              <input type="number" min="0" max="100" step="0.01" placeholder="NSSF employer %" value={employeeForm.nssf_employer_rate} onChange={(e) => setEmployeeForm({ ...employeeForm, nssf_employer_rate: e.target.value })} inputMode="decimal" />
              <label><input type="checkbox" checked={employeeForm.paye_enabled} onMouseDown={stopDragBubbling} onClick={stopDragBubbling} onChange={(e) => setEmployeeForm({ ...employeeForm, paye_enabled: e.target.checked })} /> PAYE</label>
            </div>
            <div className="payroll-form-footer">
              <button type="submit" className="payroll-action-btn payroll-submit-btn">Add Employee</button>
            </div>
          </form>
        </div>
      )}

      {canManagePayroll && activeStep === 'staff' && (
        <div className="payroll-card">
          <div className="payroll-card-head">
            <h3>All Staff Directory</h3>
            <div className="payroll-staff-controls">
              <input
                className="payroll-search-input"
                type="search"
                placeholder="Search name / code / phone / account"
                value={staffSearch}
                onChange={(e) => setStaffSearch(e.target.value)}
                aria-label="Search staff"
              />
              <button type="button" className="payroll-action-btn transfer" onClick={exportStaffDirectory}>
                Export Staff CSV
              </button>
              <span className="payroll-count-chip">{filteredEmployees.length} staff</span>
            </div>
          </div>
          <div className="staff-directory">
            {filteredEmployees.map((emp) => {
              const isEditing = editingStaffId === emp.id;
              return (
                <article
                  id={`staff-card-${emp.id}`}
                  key={emp.id}
                  className={`staff-card${isEditing ? ' is-editing' : ''}${emp.is_active ? '' : ' is-inactive'}`}
                >
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        saveEditStaff();
                      }}
                    >
                      <div className="staff-edit-grid">
                        <label className="payroll-field">
                          <span>Full name</span>
                          <input
                            type="text"
                            required
                            value={staffDraft.full_name || ''}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, full_name: e.target.value }))}
                          />
                        </label>
                        <label className="payroll-field">
                          <span>Employee code</span>
                          <input
                            type="text"
                            value={staffDraft.employee_code || ''}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, employee_code: e.target.value }))}
                          />
                        </label>
                        <label className="payroll-field">
                          <span>Phone</span>
                          <input
                            type="text"
                            value={staffDraft.phone || ''}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, phone: e.target.value }))}
                          />
                        </label>
                        <label className="payroll-field">
                          <span>Gross salary</span>
                          <input
                            type="number"
                            min="0"
                            required
                            value={staffDraft.gross_salary ?? 0}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, gross_salary: Number(e.target.value || 0) }))}
                          />
                        </label>
                        <label className="payroll-field">
                          <span>Account number</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={staffDraft.account_number || ''}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, account_number: e.target.value }))}
                          />
                        </label>
                        <BankFields record={staffDraft} onRecord={setStaffDraft} />
                        <label className="payroll-field">
                          <span>Status</span>
                          <select
                            value={staffDraft.is_active ? 'active' : 'inactive'}
                            onChange={(e) => setStaffDraft((prev) => ({ ...prev, is_active: e.target.value === 'active' }))}
                          >
                            <option value="active">Active</option>
                            <option value="inactive">Inactive</option>
                          </select>
                        </label>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="staff-card-top">
                        <div>
                          <h4 className="staff-card-name">{emp.full_name}</h4>
                          <p className="staff-card-sub">{emp.employee_code || 'No employee code'}</p>
                        </div>
                        <span className={`payroll-badge ${emp.is_active ? 'open' : 'closed'}`}>
                          {emp.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </div>
                      <dl className="staff-meta">
                        <div>
                          <dt>Phone</dt>
                          <dd>{emp.phone || '—'}</dd>
                        </div>
                        <div>
                          <dt>Gross salary</dt>
                          <dd>{Number(emp.gross_salary || 0).toLocaleString()}</dd>
                        </div>
                        <div>
                          <dt>Account number</dt>
                          <dd>{emp.account_number || '—'}</dd>
                        </div>
                        <div>
                          <dt>Bank</dt>
                          <dd>{emp.bank_name || '—'}</dd>
                        </div>
                      </dl>
                      <div className="staff-card-actions">
                        <button type="button" className="btn-secondary" onClick={() => startEditStaff(emp)}>Edit</button>
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </div>
          {editingStaffId && (
            <div className="staff-edit-dock">
              <span>Save changes for {staffDraft.full_name || 'this employee'}</span>
              <div className="staff-card-actions">
                <button type="button" className="btn-primary" disabled={savingStaff} onClick={saveEditStaff}>
                  {savingStaff ? 'Saving...' : 'Save'}
                </button>
                <button type="button" className="btn-secondary" onClick={cancelEditStaff}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}

      {canManagePayroll && activeStep === 'payrun' && (
        <div className="payroll-card">
          <div className="payroll-card-head">
            <h3>Monthly pay run — {formatPayrollMonthLabel(monthKey)}</h3>
            <div className="verification-head-actions">
              <button
                type="button"
                className="btn-secondary btn-small payroll-scroll-btn"
                onClick={() => scrollVerificationX(-320)}
                title="Scroll left"
              >
                <><AppIcon icon={ChevronLeft} size={15} /> Left</>
              </button>
              <button
                type="button"
                className="btn-secondary btn-small payroll-scroll-btn"
                onClick={() => scrollVerificationX(320)}
                title="Scroll right"
              >
                Right <AppIcon icon={ChevronRight} size={15} />
              </button>
              {periodStatus === 'closed' ? (
                <button type="button" className="btn-secondary" onClick={reopenPayroll} disabled={reopening || loading}>
                  {reopening ? 'Reopening…' : 'Reopen payroll'}
                </button>
              ) : (
                <button className="btn-primary" onClick={savePayroll} disabled={saving || loading}>
                  {saving ? 'Saving…' : markCompleted ? 'Save & close payroll' : 'Save payroll'}
                </button>
              )}
            </div>
          </div>
          {periodStatus === 'closed' && (
            <div className="payroll-period-banner">
              This month is closed and figures are frozen from the last save.
              {periodPayment ? ` ${moneyTzs(periodPayment.amount)} was paid from ${periodPayment.account_name}.` : ''} Reopen above to change amounts.
            </div>
          )}
          {periodStatus === 'open' && (
            <div className="payroll-close-row">
              <label className="payroll-mark-complete">
                <input
                  type="checkbox"
                  checked={markCompleted}
                  onMouseDown={stopDragBubbling}
                  onClick={stopDragBubbling}
                  onChange={(e) => {
                    const v = e.target.checked;
                    setMarkCompleted(v);
                    if (v && !completedOn) setCompletedOn(todayYmd());
                  }}
                />
                Salaries are paid: close this month
              </label>
              {markCompleted && (
                <>
                  <label className="payroll-inline-date">
                    Date paid
                    <input type="date" max={todayYmd()} value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} />
                  </label>
                  <label className="payroll-inline-date">
                    Paid from
                    <select value={payAccountId} onChange={(e) => setPayAccountId(e.target.value)}>
                      <option value="">Select bank account…</option>
                      {bankAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {moneyTzs(a.balance)}</option>)}
                    </select>
                  </label>
                  <p className={`payroll-close-summary${payAccount && !paidBeforeOpening && payAccount.balance < bankPayTotal ? ' is-warning' : ''}`} role="status">
                    Net pay of {moneyTzs(bankPayTotal)} will be recorded as paid from the bank.
                    {payAccount && (paidBeforeOpening
                      ? ` This date is before the opening balance of ${payAccount.name}, so its balance will not change.`
                      : ` ${payAccount.name} will have ${moneyTzs(payAccount.balance - bankPayTotal)} left.`)}
                    {advancesTotal > 0 && ` Advances of ${moneyTzs(advancesTotal)} were already paid in cash and are not included.`}
                  </p>
                </>
              )}
            </div>
          )}
          <div className="payroll-note">
            Edit amounts below, then save. Saved figures reload exactly for this month until you change them again.
            PAYE uses Tanzania monthly bands after employee NSSF.
          </div>
          <div className="payroll-run-totals" aria-live="polite">
            <span>{payrollTotals.employee_count} employees</span>
            <span>Gross {moneyTzs(payrollTotals.total_gross)}</span>
            <span>Net {moneyTzs(payrollTotals.total_net)}</span>
            <span>Advances {moneyTzs(advancesTotal)}</span>
          </div>
          <div
            className="payroll-table-wrap verification-wrap interactive-scroll-region"
            ref={verificationWrapRef}
            tabIndex={0}
            role="region"
            aria-label="Monthly payroll table"
            {...payrollPanHandlers}
          >
            <table className="payroll-table payroll-table--verification payroll-table--compact">
              <thead>
                <tr>
                  <th>Employee</th>
                  <th className="num">Gross</th>
                  <th className="num">Bonus</th>
                  <th>NSSF On</th>
                  <th className="num">Emp NSSF</th>
                  <th className="num">Er NSSF</th>
                  <th className="num">Taxable</th>
                  <th>PAYE On</th>
                  <th className="num">PAYE Est.</th>
                  <th className="num">Advances</th>
                  <th className="num">Other Ded.</th>
                  <th className="num">Net</th>
                  <th className="num">Employer Cost</th>
                </tr>
              </thead>
              <tbody>
                {payroll.map((r) => (
                  <tr key={r.employee_id}>
                    <td>{r.full_name}</td>
                    <td data-label="Gross" className="num"><input type="number" disabled={periodStatus === 'closed'} value={r.gross_salary || 0} onChange={(e) => updateLineField(r.employee_id, 'gross_salary', e.target.value)} /></td>
                    <td data-label="Bonus" className="num"><input type="number" disabled={periodStatus === 'closed'} value={r.bonuses || 0} onChange={(e) => updateLineField(r.employee_id, 'bonuses', e.target.value)} /></td>
                    <td data-label="NSSF on"><input type="checkbox" disabled={periodStatus === 'closed'} checked={r.nssf_enabled !== false} onMouseDown={stopDragBubbling} onClick={stopDragBubbling} onChange={(e) => updateLineField(r.employee_id, 'nssf_enabled', e.target.checked, false)} /></td>
                    <td data-label="Staff NSSF" className="num">{Number(r.nssf_amount || 0).toLocaleString()}</td>
                    <td data-label="Employer NSSF" className="num">{Number(r.employer_nssf_amount || 0).toLocaleString()}</td>
                    <td data-label="Taxable" className="num">{Number(r.taxable_income || 0).toLocaleString()}</td>
                    <td data-label="PAYE on"><input type="checkbox" disabled={periodStatus === 'closed'} checked={r.paye_enabled !== false} onMouseDown={stopDragBubbling} onClick={stopDragBubbling} onChange={(e) => updateLineField(r.employee_id, 'paye_enabled', e.target.checked, false)} /></td>
                    <td data-label="PAYE" className="num">{Number(r.paye_estimate || 0).toLocaleString()}</td>
                    <td data-label="Advances" className="num">{Number(r.salary_advances || 0).toLocaleString()}</td>
                    <td data-label="Other ded." className="num"><input type="number" disabled={periodStatus === 'closed'} value={r.other_deductions || 0} onChange={(e) => updateLineField(r.employee_id, 'other_deductions', e.target.value)} /></td>
                    <td data-label="Net pay" className="num"><strong>{Number(r.net_salary || 0).toLocaleString()}</strong></td>
                    <td data-label="Employer cost" className="num"><strong>{Number(r.total_employer_cost || 0).toLocaleString()}</strong></td>
                  </tr>
                ))}
                {payroll.length === 0 && <tr><td colSpan={13}>{loading ? 'Loading payroll rows...' : 'No payroll rows'}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {canManagePayroll && activeStep === 'statements' && (
        <div className="payroll-card">
          <div className="payroll-card-head">
            <h3>Saved salary statements</h3>
            <p className="payroll-card-subtitle">
              Viewing <strong>{formatPayrollMonthLabel(monthKey)}</strong> — totals match the cards above when saved.
            </p>
          </div>

          <div className="payroll-statements-grid" role="list" aria-label="Saved payroll months">
            {payrollHistory.map((h) => {
              const selected = monthKey === h.month_key;
              const gross = Number(h.total_gross_compensation ?? 0);
              const totalNet = Number(h.total_net_salary || 0);
              const empCount = Number(h.processed_employees || 0);
              return (
                <button
                  key={h.month_key}
                  type="button"
                  role="listitem"
                  className={`payroll-statement-card ${selected ? 'is-selected' : ''}`}
                  onClick={() => setMonthKey(h.month_key)}
                >
                  <div className="payroll-statement-card-top">
                    <span className="payroll-statement-month">{formatPayrollMonthLabel(h.month_key)}</span>
                    <span className={`payroll-badge ${String(h.payroll_status).toLowerCase()}`}>{h.payroll_status}</span>
                  </div>
                  <div className="payroll-statement-stats">
                    <div>
                      <span className="stat-label">Employees</span>
                      <span className="stat-value">{empCount}</span>
                    </div>
                    <div>
                      <span className="stat-label">Gross</span>
                      <span className="stat-value">{moneyTzs(gross)}</span>
                    </div>
                    <div>
                      <span className="stat-label">Net</span>
                      <span className="stat-value">{moneyTzs(totalNet)}</span>
                    </div>
                  </div>
                  {h.completed_on && (
                    <span className="payroll-statement-meta">Completed {h.completed_on}</span>
                  )}
                  {String(h.payroll_status) === 'Open' && outstandingNetForHistoryRow(h) > 0 && (
                    <span className="payroll-statement-meta payroll-statement-meta--warn">
                      Outstanding net: {moneyTzs(outstandingNetForHistoryRow(h))}
                    </span>
                  )}
                </button>
              );
            })}
            {payrollHistory.length === 0 && (
              <p className="payroll-history-empty">
                No saved payroll yet. Enter figures under Monthly pay run and click Save payroll.
              </p>
            )}
          </div>

          <div className="payroll-export-section">
            <h4>Export for {formatPayrollMonthLabel(monthKey)}</h4>
            <div className="payroll-action-bar">
              <button type="button" className="payroll-action-btn statement" onClick={handleSalaryStatement}>Salary statement</button>
              <button type="button" className="payroll-action-btn transfer" onClick={handleBankTransfer}>Bank transfer CSV</button>
              <button type="button" className="payroll-action-btn slips" onClick={handlePayslips}>Payslips</button>
              <button type="button" className="payroll-action-btn transfer" onClick={handlePayrollSpreadsheet}>Excel spreadsheet</button>
            </div>
            <div className="employee-statement-controls">
              <select value={selectedEmployeeStatement} onChange={(e) => setSelectedEmployeeStatement(e.target.value)}>
                <option value="">Select employee for individual statement…</option>
                {employeeOptions.map((emp) => (
                  <option key={emp.id} value={emp.id}>{emp.name}</option>
                ))}
              </select>
              <button type="button" className="payroll-action-btn statement" onClick={handleEmployeeStatement}>Export employee statement</button>
            </div>
          </div>
        </div>
      )}

      {canManagePayroll && (activeStep === 'payrun' || activeStep === 'statements') && (
        <div className="payroll-card">
          <div className="payroll-card-head">
            <h3>Salary slip — {formatPayrollMonthLabel(monthKey)}</h3>
          </div>
          <p className="payroll-note">Select one employee to preview and print their slip for this month.</p>
          <div className="slip-controls">
            <label className="payroll-field slip-employee-field">
              <span>Employee</span>
              <select value={slipEmployeeId} onChange={(e) => setSlipEmployeeId(e.target.value)}>
                <option value="">Select employee</option>
                {payroll.map((row) => (
                  <option key={row.employee_id} value={row.employee_id}>{row.full_name}</option>
                ))}
              </select>
            </label>
            <button type="button" className="btn-primary" disabled={!slipLine} onClick={printSalarySlip}>
              Print slip
            </button>
          </div>
          {!payroll.length && (
            <p className="payroll-history-empty">No payroll figures for this month yet.</p>
          )}
          {slipLine && (
            <article className="salary-slip-sheet" aria-label={`Salary slip for ${slipLine.full_name}`}>
              <header className="salary-slip-head">
                <div>
                  <p className="salary-slip-brand">SUPACLEAN</p>
                  <p className="salary-slip-meta">{branch?.name || 'Branch'} · {formatPayrollMonthLabel(monthKey)}</p>
                </div>
                <div className="salary-slip-person">
                  <strong>{slipLine.full_name}</strong>
                  <span>{slipLine.employee_code || 'No employee code'}</span>
                </div>
              </header>
              <dl className="salary-slip-lines">
                <div><dt>Gross salary</dt><dd>{moneyTzs(slipLine.gross_salary)}</dd></div>
                <div><dt>Allowances</dt><dd>{moneyTzs(slipLine.allowances)}</dd></div>
                <div><dt>Bonuses</dt><dd>{moneyTzs(slipLine.bonuses)}</dd></div>
                <div><dt>Employee NSSF</dt><dd>{moneyTzs(slipLine.nssf_amount)}</dd></div>
                <div><dt>PAYE</dt><dd>{moneyTzs(slipLine.paye_amount || slipLine.paye_estimate)}</dd></div>
                <div><dt>Other deductions</dt><dd>{moneyTzs(slipLine.other_deductions)}</dd></div>
                <div><dt>Salary advances</dt><dd>{moneyTzs(slipLine.salary_advances)}</dd></div>
                <div className="salary-slip-net"><dt>Net salary</dt><dd>{moneyTzs(slipLine.net_salary)}</dd></div>
              </dl>
              <div className="salary-slip-advances">
                <h4>Advances this month</h4>
                {slipAdvances.length === 0 && <p>No advances recorded for this employee.</p>}
                {slipAdvances.length > 0 && (
                  <ul>
                    {slipAdvances.map((item) => (
                      <li key={item.id}>
                        <span>{formatSlipDate(item.advance_date)}</span>
                        <span>{item.notes || 'Advance'}</span>
                        <strong>{moneyTzs(item.amount)}</strong>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </article>
          )}
        </div>
      )}
    </div>
  );
};

export default Payroll;
