import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getBranchFeatures, getBranches } from '../api/api';
import { useToast } from '../hooks/useToast';
import { useAuth } from '../contexts/AuthContext';
import { monthRange, recentMonths } from './reports/shared';
import OverviewReport from './reports/OverviewReport';
import PerformanceReport from './reports/PerformanceReport';
import StockReport from './reports/StockReport';
import CreditReport from './reports/CreditReport';
import ExpenseReport from './reports/ExpenseReport';
import BankingReport from './reports/BankingReport';
import SalesReport from './reports/SalesReport';
import ServicesReport from './reports/ServicesReport';
import LoyaltyReport from './reports/LoyaltyReport';
import ClosingsReport from './reports/ClosingsReport';
import './Reports.css';
import './reports/insights.css';

const isFeatureEnabled = (value) => value === true || value === 1 || value === '1' || value === 't';

/** Page shell: tabs, branch scope, and the month and dates the sections share. */
const Reports = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast, ToastContainer } = useToast();
  const { branch, user, hasPermission, selectedBranchId } = useAuth();
  const [bankDepositsEnabled, setBankDepositsEnabled] = useState(false);
  const [branchesList, setBranchesList] = useState([]);
  const pageRef = useRef(null);

  const isAdmin = user?.role === 'admin';
  const canSeeExpenses = hasPermission('canManageExpenses');
  const canSeeBanking = hasPermission('canManageCash') && (isAdmin || bankDepositsEnabled);

  // Sections by month share one month, and sections by date share one range, so moving
  // from the overview to a detail page keeps the period being looked at.
  const [month, setMonthOnly] = useState(() => recentMonths(1)[0]);
  const [range, setRange] = useState(() => monthRange(month));
  const setMonth = (next) => {
    setMonthOnly(next);
    setRange(monthRange(next));
  };

  useEffect(() => {
    if (isAdmin) return undefined;
    const branchId = user?.branchId ?? branch?.id;
    if (user?.role !== 'manager' || !branchId) {
      setBankDepositsEnabled(false);
      return undefined;
    }
    let cancelled = false;
    getBranchFeatures(branchId)
      .then((res) => {
        if (cancelled) return;
        setBankDepositsEnabled((res.data || []).some((f) => f.feature_key === 'bank_deposits' && isFeatureEnabled(f.is_enabled)));
      })
      .catch((error) => {
        console.error('Error loading report branch features:', error);
        if (cancelled) return;
        setBankDepositsEnabled(false);
        showToast('Could not check whether this branch can see bank deposits, so they are hidden.', 'error');
      });
    return () => { cancelled = true; };
  }, [isAdmin, user?.role, user?.branchId, branch?.id, showToast]);

  useEffect(() => {
    if (!isAdmin) return;
    getBranches()
      .then((r) => setBranchesList(Array.isArray(r.data) ? r.data : []))
      .catch(() => setBranchesList([]));
  }, [isAdmin]);

  const scopeLabel = useMemo(() => {
    if (selectedBranchId == null && isAdmin) return 'All branches';
    const name = branchesList.find((b) => b.id === selectedBranchId)?.name;
    return name || branch?.name || (selectedBranchId != null ? `Branch #${selectedBranchId}` : 'Current branch');
  }, [selectedBranchId, isAdmin, branchesList, branch?.name]);

  const tabs = [
    { key: 'overview', label: 'Overview' },
    isAdmin && { key: 'performance', label: 'Performance' },
    { key: 'stock', label: 'Stock' },
    { key: 'credit', label: 'Customer credit' },
    canSeeExpenses && { key: 'expenses', label: 'Expenses' },
    canSeeBanking && { key: 'banking', label: 'Banking' },
    { key: 'sales', label: 'Sales' },
    { key: 'services', label: 'Items & services' },
    { key: 'customers', label: 'Loyalty' },
    { key: 'closings', label: 'Daily closings' },
  ].filter(Boolean);
  const canOpen = (key) => tabs.some((t) => t.key === key);
  const requestedTab = searchParams.get('tab');
  const activeTab = canOpen(requestedTab) ? requestedTab : 'overview';

  const openTab = (tab) => {
    setSearchParams({ tab });
    pageRef.current?.scrollIntoView({ block: 'start' });
  };

  const byMonth = { month, onMonthChange: setMonth, scopeLabel };
  const byDate = { range, onRangeChange: setRange, scopeLabel };

  return (
    <div className="reports-page" ref={pageRef}>
      <ToastContainer />
      <header className="reports-dashboard-header">
        <div className="reports-dashboard-header-inner">
          <div>
            <h1 className="reports-dashboard-title">Reports &amp; analytics</h1>
            <p className="reports-dashboard-sub">Start with the overview, then open a section for the detail.</p>
          </div>
          <div
            className="reports-scope-chip"
            title={isAdmin ? 'Change branch in the sidebar to adjust report scope.' : 'Report data is limited to your assigned branch.'}
          >
            <span className="reports-scope-chip-label">Scope</span>
            <span className="reports-scope-chip-value">{scopeLabel}</span>
          </div>
        </div>
      </header>

      <div className="reports-tabs-wrap reports-tabs-modern">
        <nav className="reports-tabs" aria-label="Report sections">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className={`tab-btn ${activeTab === tab.key ? 'active' : ''}`}
              aria-current={activeTab === tab.key ? 'page' : undefined}
              onClick={() => openTab(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </div>

      {/* Remounting per branch clears the old branch's figures and filters. */}
      <React.Fragment key={String(selectedBranchId ?? 'all')}>
        {activeTab === 'overview' && <OverviewReport {...byMonth} onOpen={openTab} canOpen={canOpen} showToast={showToast} />}
        {activeTab === 'performance' && <PerformanceReport {...byMonth} />}
        {activeTab === 'stock' && <StockReport scopeLabel={scopeLabel} />}
        {activeTab === 'credit' && <CreditReport {...byMonth} />}
        {activeTab === 'expenses' && <ExpenseReport {...byMonth} isAdmin={isAdmin} showToast={showToast} />}
        {activeTab === 'banking' && <BankingReport {...byDate} />}
        {activeTab === 'sales' && <SalesReport {...byDate} />}
        {activeTab === 'services' && <ServicesReport {...byDate} />}
        {activeTab === 'customers' && <LoyaltyReport {...byMonth} />}
        {activeTab === 'closings' && <ClosingsReport scopeLabel={scopeLabel} withDeposits={canSeeBanking} isAdmin={isAdmin} showToast={showToast} />}
      </React.Fragment>
    </div>
  );
};

export default Reports;
