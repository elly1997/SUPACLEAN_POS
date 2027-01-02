import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Building2, LockKeyhole, Pencil, Plus, Save, Settings2, UsersRound } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../hooks/useToast';
import {
  getBranches, createBranch, updateBranch,
  getUsers, createUser, updateUser, deleteUser, deleteUserPermanent, resetUserPassword,
  getBranchFeatures, updateBranchFeatures,
  getSettings, updateSetting,
  checkServerConnection,
  clearAllCustomerData,
  downloadAuditExport,
} from '../api/api';
import Loader from '../components/Loader';
import AppIcon from '../components/AppIcon';
import { clearBrandSettingsCache } from '../utils/brandSettings';
import './AdminBranches.css';

/** Close a modal only when the pointer press and release both happen on the backdrop.
 *  Autofill dropdowns and scroll-into-view can fire a click on the overlay after a
 *  mousedown inside the form — that must not dismiss the create-user screen. */
const overlayDismissProps = (onClose) => ({
  onMouseDown: (e) => {
    e.currentTarget.dataset.overlayDown = e.target === e.currentTarget ? '1' : '0';
  },
  onClick: (e) => {
    const startedOnOverlay = e.currentTarget.dataset.overlayDown === '1';
    e.currentTarget.dataset.overlayDown = '0';
    if (startedOnOverlay && e.target === e.currentTarget) onClose();
  },
});

const AdminBranches = () => {
  const { isAdmin } = useAuth();
  const { showToast, ToastContainer } = useToast();
  const [branches, setBranches] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('branches'); // 'branches' | 'users' | 'settings'
  const [managerWhatsapp, setManagerWhatsapp] = useState('');
  const [managerWhatsappSaving, setManagerWhatsappSaving] = useState(false);
  const [businessName, setBusinessName] = useState('SUPACLEAN');
  const [businessTagline, setBusinessTagline] = useState('Laundry & Dry Cleaning');
  const [receiptFooter, setReceiptFooter] = useState('Thank you for your business!');
  const [brandSaving, setBrandSaving] = useState(false);
  const [auditStart, setAuditStart] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().slice(0, 10);
  });
  const [auditEnd, setAuditEnd] = useState(() => new Date().toISOString().slice(0, 10));
  const [auditExporting, setAuditExporting] = useState(false);
  const [tempPasswordReveal, setTempPasswordReveal] = useState(null);
  const initialLoadDoneRef = useRef(false);
  
  // Branch form state
  const [showBranchForm, setShowBranchForm] = useState(false);
  const [editingBranch, setEditingBranch] = useState(null);
  const [branchForm, setBranchForm] = useState({
    name: '',
    code: '',
    branch_type: 'collection',
    address: '',
    phone: '',
    manager_name: '',
    is_active: true
  });

  // User form state
  const [showUserForm, setShowUserForm] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [userForm, setUserForm] = useState({
    username: '',
    password: '',
    full_name: '',
    role: 'manager',
    branch_id: '',
    is_active: true,
    invite: true,
  });

  // Branch features/privileges state
  const [showFeaturesModal, setShowFeaturesModal] = useState(false);
  const [editingBranchFeatures, setEditingBranchFeatures] = useState(null);
  const [branchFeatures, setBranchFeatures] = useState([]);
  // Clear all customer data (test reset)
  const [showClearDataModal, setShowClearDataModal] = useState(false);
  const [clearDataConfirm, setClearDataConfirm] = useState('');
  const [clearDataLoading, setClearDataLoading] = useState(false);
  
  // Available features list
  const availableFeatures = [
    { key: 'new_order', label: 'New Order', description: 'Create new orders' },
    { key: 'order_processing', label: 'Order Processing', description: 'Process and update order status' },
    { key: 'collection', label: 'Collection', description: 'Collect completed orders' },
    { key: 'customers', label: 'Customer Management', description: 'Manage customer database' },
    { key: 'price_list_view', label: 'Price List View', description: 'View prices (read-only)' },
    { key: 'cash_management', label: 'Cash Management', description: 'Manage daily cash and payments' },
    { key: 'expenses', label: 'Expenses', description: 'Record and manage expenses' },
    { key: 'bank_expenses', label: 'Pay Expenses from Bank', description: 'Let this branch\'s manager record expenses paid from a bank account. Needs Expenses switched on too' },
    { key: 'reports_basic', label: 'Basic Reports', description: 'View sales and transaction reports' },
    { key: 'bank_deposits', label: 'Bank Deposits', description: 'Record bank deposits' },
    { key: 'service_management', label: 'Service Management', description: 'Manage services and items' },
    { key: 'cleaning_services', label: 'Cleaning Services', description: 'Quotations, invoices, payments and expenses for cleaning (independent from laundry)' },
    { key: 'payroll', label: 'Payroll', description: 'Staff payroll, salary advances, payslips and payroll reports' }
  ];

  const isFeatureEnabled = (value) => value === true || value === 1 || value === '1' || value === 't';

  useEffect(() => {
    if (!isAdmin) {
      showToast('Access denied. Admin privileges required.', 'error');
      return;
    }
    
    // Check server connection first
    checkServerConnection().then(result => {
      if (!result.connected) {
        showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      }
    });
    
    loadData();
    // Do not depend on showToast: a new identity would re-run loadData, swap in the
    // full-page loader, and unmount an open create-user form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  const loadData = async () => {
    try {
      // After the first load, refresh in place so an open modal is not unmounted.
      if (!initialLoadDoneRef.current) {
        setLoading(true);
      }
      
      // Check server connection first
      const connectionCheck = await checkServerConnection();
      if (!connectionCheck.connected) {
        showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
        setLoading(false);
        return;
      }
      
      const [branchesRes, usersRes, settingsRes] = await Promise.all([
        getBranches(),
        getUsers(),
        getSettings().catch(() => ({ data: {} }))
      ]);
      setBranches(branchesRes.data || []);
      setUsers(usersRes.data || []);
      const settings = settingsRes.data || {};
      setManagerWhatsapp(settings.manager_whatsapp_number?.value || '');
      setBusinessName(settings.business_name?.value || 'SUPACLEAN');
      setBusinessTagline(settings.business_tagline?.value || 'Laundry & Dry Cleaning');
      setReceiptFooter(settings.receipt_footer?.value || 'Thank you for your business!');
    } catch (error) {
      console.error('Error loading data:', error);
      const errorMsg = error.response?.data?.error || error.message || 'Unknown error';
      
      // Better error messages
      if (errorMsg.includes('ECONNREFUSED') || errorMsg.includes('Network Error')) {
        showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      } else {
        showToast('Error loading data: ' + errorMsg, 'error');
      }
    } finally {
      setLoading(false);
      initialLoadDoneRef.current = true;
    }
  };

  // Branch handlers
  const handleCreateBranch = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    
    // Check server connection
    const connectionCheck = await checkServerConnection();
    if (!connectionCheck.connected) {
      showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      return;
    }
    
    try {
      await createBranch(branchForm);
      showToast('Branch created successfully', 'success');
      setShowBranchForm(false);
      resetBranchForm();
      loadData();
    } catch (error) {
      const errorMsg = error.response?.data?.error || error.message || 'Unknown error';
      
      if (errorMsg.includes('ECONNREFUSED') || errorMsg.includes('Network Error')) {
        showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      } else {
        showToast('Error creating branch: ' + errorMsg, 'error');
      }
      console.error('Create branch error:', error);
    }
  };

  const handleUpdateBranch = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    
    // Check server connection
    const connectionCheck = await checkServerConnection();
    if (!connectionCheck.connected) {
      showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      return;
    }
    
    try {
      await updateBranch(editingBranch.id, branchForm);
      showToast('Branch updated successfully', 'success');
      setShowBranchForm(false);
      setEditingBranch(null);
      resetBranchForm();
      loadData();
    } catch (error) {
      const errorMsg = error.response?.data?.error || error.message || 'Unknown error';
      
      if (errorMsg.includes('ECONNREFUSED') || errorMsg.includes('Network Error')) {
        showToast('Cannot connect to server. Please ensure the server is running on port 5000.', 'error');
      } else {
        showToast('Error updating branch: ' + errorMsg, 'error');
      }
      console.error('Update branch error:', error);
    }
  };

  const handleEditBranch = (branch) => {
    setEditingBranch(branch);
    setBranchForm({
      name: branch.name || '',
      code: branch.code || '',
      branch_type: branch.branch_type || 'collection',
      address: branch.address || '',
      phone: branch.phone || '',
      manager_name: branch.manager_name || '',
      is_active: branch.is_active !== undefined ? branch.is_active : true
    });
    setShowBranchForm(true);
  };

  const resetBranchForm = () => {
    setBranchForm({
      name: '',
      code: '',
      branch_type: 'collection',
      address: '',
      phone: '',
      manager_name: '',
      is_active: true
    });
    setEditingBranch(null);
  };

  // User handlers
  const handleCreateUser = async (e) => {
    e.preventDefault();
    if (!String(userForm.username || '').trim() || !String(userForm.full_name || '').trim()) {
      showToast('Username and full name are required', 'error');
      return;
    }
    if (userForm.role !== 'admin' && !userForm.branch_id) {
      showToast('Please select a branch', 'error');
      return;
    }
    if (!userForm.password) {
      showToast('Password is required for new users', 'error');
      return;
    }
    if (String(userForm.password).length < 8) {
      showToast('Password must be at least 8 characters', 'error');
      return;
    }
    try {
      await createUser({
        ...userForm,
        branch_id: userForm.branch_id || null,
        invite: !!userForm.invite,
        must_change_password: !!userForm.invite,
      });
      showToast(
        userForm.invite
          ? 'User invited. They must change the temporary password on first login.'
          : 'User created successfully',
        'success'
      );
      setShowUserForm(false);
      resetUserForm();
      loadData();
    } catch (error) {
      showToast('Error creating user: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const handleResetPassword = async (user) => {
    if (!window.confirm(`Reset password for ${user.username}? They will be signed out and must change password on next login.`)) {
      return;
    }
    try {
      const res = await resetUserPassword(user.id);
      const temp = res.data?.temporary_password;
      setTempPasswordReveal({ username: user.username, password: temp });
      showToast('Password reset. Copy the temporary password now.', 'success');
    } catch (error) {
      showToast('Error: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const handleAuditExport = async () => {
    setAuditExporting(true);
    try {
      const res = await downloadAuditExport({ start_date: auditStart, end_date: auditEnd, format: 'csv' });
      const blob = new Blob([res.data], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-export-${auditStart}-to-${auditEnd}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Audit CSV downloaded', 'success');
    } catch (error) {
      showToast('Export failed: ' + (error.response?.data?.error || error.message), 'error');
    } finally {
      setAuditExporting(false);
    }
  };

  const handleUpdateUser = async (e) => {
    e.preventDefault();
    try {
      const updateData = { ...userForm };
      if (!updateData.password) {
        delete updateData.password; // Don't update password if empty
      }
      await updateUser(editingUser.id, updateData);
      showToast('User updated successfully', 'success');
      setShowUserForm(false);
      setEditingUser(null);
      resetUserForm();
      loadData();
    } catch (error) {
      showToast('Error updating user: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const handleEditUser = (user) => {
    setEditingUser(user);
    setUserForm({
      username: user.username || '',
      password: '', // Don't show password
      full_name: user.full_name || '',
      role: user.role || 'manager',
      branch_id: user.branch_id || '',
      is_active: user.is_active !== undefined ? user.is_active : true,
      invite: false,
    });
    setShowUserForm(true);
  };

  const handleDeactivateUser = async (userId) => {
    if (!window.confirm('Are you sure you want to deactivate this user? They will no longer be able to log in.')) {
      return;
    }
    try {
      await deleteUser(userId);
      showToast('User deactivated successfully', 'success');
      loadData();
    } catch (error) {
      showToast('Error deactivating user: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const handleDeleteUserPermanent = async (userId, username) => {
    if (!window.confirm(`Permanently delete user "${username}"? This cannot be undone. Their record will be removed.`)) {
      return;
    }
    try {
      await deleteUserPermanent(userId);
      showToast('User permanently deleted', 'success');
      loadData();
    } catch (error) {
      showToast('Error deleting user: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const resetUserForm = () => {
    setUserForm({
      username: '',
      password: '',
      full_name: '',
      role: 'manager',
      branch_id: '',
      is_active: true,
      invite: true,
    });
    setEditingUser(null);
  };

  const closeUserForm = () => {
    setShowUserForm(false);
    resetUserForm();
  };

  useEffect(() => {
    if (!showUserForm) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') closeUserForm();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // closeUserForm is stable enough for this mount/unmount of the listener
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showUserForm]);

  // Branch features/privileges handlers
  const handleManageFeatures = async (branch) => {
    try {
      setEditingBranchFeatures(branch);
      const res = await getBranchFeatures(branch.id);
      const features = res.data || [];
      
      // Create a map of all features with their enabled status
      const featuresMap = {};
      features.forEach(f => {
        featuresMap[f.feature_key] = isFeatureEnabled(f.is_enabled);
      });
      
      // Merge with available features to ensure all are shown
      const mergedFeatures = availableFeatures.map(af => ({
        feature_key: af.key,
        is_enabled: featuresMap[af.key] !== undefined ? featuresMap[af.key] : false
      }));
      
      setBranchFeatures(mergedFeatures);
      setShowFeaturesModal(true);
    } catch (error) {
      showToast('Error loading branch features: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  const handleToggleFeature = (featureKey) => {
    setBranchFeatures(prev => prev.map(f => 
      f.feature_key === featureKey 
        ? { ...f, is_enabled: !f.is_enabled }
        : f
    ));
  };

  const handleSaveFeatures = async (e) => {
    e.preventDefault();
    try {
      await updateBranchFeatures(editingBranchFeatures.id, branchFeatures);
      showToast('Branch privileges updated successfully', 'success');
      setShowFeaturesModal(false);
      setEditingBranchFeatures(null);
      setBranchFeatures([]);
    } catch (error) {
      showToast('Error updating branch features: ' + (error.response?.data?.error || error.message), 'error');
    }
  };

  if (!isAdmin) {
    return (
      <div className="admin-branches">
        <div className="access-denied">
          <h2>Access Denied</h2>
          <p>You need administrator privileges to access this page.</p>
        </div>
      </div>
    );
  }

  if (loading && !showUserForm && !showBranchForm) {
    return (
      <div className="admin-branches">
        <Loader message="Loading…" fullPage />
      </div>
    );
  }

  return (
    <div className="admin-branches">
      <ToastContainer />
      <div className="admin-header">
        <h1>Admin Dashboard</h1>
        <p>Manage branches and users</p>
      </div>

      <div className="admin-tabs">
        <button 
          className={activeTab === 'branches' ? 'active' : ''}
          onClick={() => setActiveTab('branches')}
        >
          <AppIcon icon={Building2} size={16} /> Branches ({branches.length})
        </button>
        <button 
          className={activeTab === 'users' ? 'active' : ''}
          onClick={() => setActiveTab('users')}
        >
          <AppIcon icon={UsersRound} size={16} /> Users ({users.length})
        </button>
        <button 
          className={activeTab === 'settings' ? 'active' : ''}
          onClick={() => setActiveTab('settings')}
        >
          <AppIcon icon={Settings2} size={16} /> Settings
        </button>
      </div>

      {activeTab === 'branches' && (
        <div className="branches-section">
          <div className="section-header">
            <h2>Branches</h2>
            <button 
              className="btn-primary"
              onClick={() => {
                resetBranchForm();
                setShowBranchForm(true);
              }}
            >
              <><AppIcon icon={Plus} size={16} /> Add branch</>
            </button>
          </div>

          {showBranchForm && (
            <div className="modal-overlay" onClick={(e) => {
              if (e.target === e.currentTarget) {
                setShowBranchForm(false);
                resetBranchForm();
              }
            }}>
              <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                  <h3><AppIcon icon={editingBranch ? Pencil : Plus} size={17} /> {editingBranch ? 'Edit branch' : 'Create new branch'}</h3>
                  {editingBranch && (
                    <div className="modal-subtitle">{editingBranch.name}</div>
                  )}
                </div>
                <form onSubmit={editingBranch ? handleUpdateBranch : handleCreateBranch}>
                  <div className="form-group">
                    <label>Name *</label>
                    <input
                      type="text"
                      value={branchForm.name}
                      onChange={(e) => setBranchForm({ ...branchForm, name: e.target.value })}
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label>Code *</label>
                    <input
                      type="text"
                      value={branchForm.code}
                      onChange={(e) => setBranchForm({ ...branchForm, code: e.target.value.toUpperCase() })}
                      required
                      placeholder="e.g., UH, MN, GR"
                    />
                    <small className="form-hint">Used on receipts as the branch prefix (e.g. UH 1-17-6). Each branch has its own daily sequence.</small>
                  </div>
                  <div className="form-group">
                    <label>Type *</label>
                    <select
                      value={branchForm.branch_type}
                      onChange={(e) => setBranchForm({ ...branchForm, branch_type: e.target.value })}
                      required
                    >
                      <option value="collection">Collection Unit</option>
                      <option value="workshop">Workshop</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Address</label>
                    <input
                      type="text"
                      value={branchForm.address}
                      onChange={(e) => setBranchForm({ ...branchForm, address: e.target.value })}
                    />
                  </div>
                  <div className="form-group">
                    <label>Phone</label>
                    <input
                      type="text"
                      value={branchForm.phone}
                      onChange={(e) => setBranchForm({ ...branchForm, phone: e.target.value })}
                    />
                  </div>
                  <div className="form-group">
                    <label>Manager Name</label>
                    <input
                      type="text"
                      value={branchForm.manager_name}
                      onChange={(e) => setBranchForm({ ...branchForm, manager_name: e.target.value })}
                    />
                  </div>
                  <div className="form-group">
                    <label>
                      <input
                        type="checkbox"
                        checked={branchForm.is_active}
                        onChange={(e) => setBranchForm({ ...branchForm, is_active: e.target.checked })}
                      />
                      {' '}Active
                    </label>
                  </div>
                  <div className="form-actions">
                    <button 
                      type="button" 
                      className="btn-secondary"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setShowBranchForm(false);
                        resetBranchForm();
                      }}
                    >
                      Cancel
                    </button>
                    <button type="submit" className="btn-primary">
                      {editingBranch ? 'Update Branch' : 'Create Branch'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          <div className="branches-table">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Code</th>
                  <th>Type</th>
                  <th>Manager</th>
                  <th>Address</th>
                  <th>Phone</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {branches.map(branch => (
                  <tr key={branch.id}>
                    <td><strong>{branch.name}</strong></td>
                    <td>{branch.code}</td>
                    <td>
                      <span className={`branch-badge ${branch.branch_type}`}>
                        {branch.branch_type === 'collection' ? 'Collection' : 'Workshop'}
                      </span>
                    </td>
                    <td>{branch.manager_name || '—'}</td>
                    <td>{branch.address || '—'}</td>
                    <td>{branch.phone || '—'}</td>
                    <td>
                      <span className={branch.is_active ? 'status-active' : 'status-inactive'}>
                        {branch.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td>
                      <div className="branch-actions-inline">
                        <button
                          type="button"
                          className="btn-edit-small"
                          onClick={() => handleEditBranch(branch)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn-secondary btn-small-inline"
                          onClick={() => handleManageFeatures(branch)}
                          title="Manage Branch Privileges"
                        >
                          <><AppIcon icon={LockKeyhole} size={15} /> Privileges</>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'users' && (
        <div className="users-section">
          <div className="branch-logins-card">
            <h3>Branch logins (credentials)</h3>
            <p className="branch-logins-desc">Usernames used to log in per branch. Passwords are not shown for security.</p>
            <div className="branch-logins-list">
              {branches.filter(b => b.is_active !== false).map(branch => {
                const branchUsers = users.filter(u => u.branch_id === branch.id && u.is_active !== false);
                return (
                  <div key={branch.id} className="branch-logins-item">
                    <strong>{branch.name}</strong> ({branch.code})
                    <span className="logins">
                      {branchUsers.length === 0
                        ? ' — No users assigned'
                        : branchUsers.map(u => `${u.username} (${u.role})`).join(', ')}
                    </span>
                  </div>
                );
              })}
              {branches.filter(b => b.is_active !== false).length === 0 && (
                <p className="empty-logins">No active branches. Add a branch first.</p>
              )}
            </div>
          </div>
          <div className="section-header">
            <h2>Users</h2>
            <button 
              className="btn-primary"
              onClick={() => {
                resetUserForm();
                setShowUserForm(true);
              }}
            >
              <><AppIcon icon={Plus} size={16} /> Add user</>
            </button>
          </div>

          <div className="users-table">
            <table>
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Full Name</th>
                  <th>Role</th>
                  <th>Branch</th>
                  <th>Status</th>
                  <th>Last Login</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map(user => (
                  <tr key={user.id}>
                    <td>{user.username}</td>
                    <td>{user.full_name}</td>
                    <td>
                      <span className={`role-badge ${user.role}`}>
                        {user.role}
                      </span>
                    </td>
                    <td>{user.branch_name ? `${user.branch_code} - ${user.branch_name}` : 'N/A (Admin)'}</td>
                    <td>
                      <span className={user.is_active ? 'status-active' : 'status-inactive'}>
                        {user.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td>{user.last_login ? new Date(user.last_login).toLocaleDateString() : 'Never'}</td>
                    <td>
                      <button 
                        className="btn-edit-small"
                        onClick={() => handleEditUser(user)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn-edit-small"
                        onClick={() => handleResetPassword(user)}
                        title="Generate temporary password"
                      >
                        Reset pwd
                      </button>
                      {user.is_active ? (
                        <button 
                          className="btn-delete-small"
                          onClick={() => handleDeactivateUser(user.id)}
                        >
                          Deactivate
                        </button>
                      ) : (
                        <button 
                          className="btn-delete-small"
                          onClick={() => handleDeleteUserPermanent(user.id, user.username || user.full_name)}
                          title="Permanently remove this user"
                        >
                          Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'settings' && (
        <div className="admin-settings-section">
          <h2>Admin settings</h2>
          <div className="settings-card">
            <h3>Business branding (white-label)</h3>
            <p className="settings-description">
              Shown on thermal receipts and daily closing WhatsApp reports. Leave blank fields to keep defaults.
            </p>
            <div className="form-group">
              <label>Business name</label>
              <input type="text" value={businessName} onChange={(e) => setBusinessName(e.target.value)} placeholder="SUPACLEAN" />
            </div>
            <div className="form-group">
              <label>Tagline</label>
              <input type="text" value={businessTagline} onChange={(e) => setBusinessTagline(e.target.value)} placeholder="Laundry & Dry Cleaning" />
            </div>
            <div className="form-group">
              <label>Receipt footer line</label>
              <input type="text" value={receiptFooter} onChange={(e) => setReceiptFooter(e.target.value)} placeholder="Thank you for your business!" />
            </div>
            <button
              type="button"
              className="btn-primary"
              disabled={brandSaving}
              onClick={async () => {
                setBrandSaving(true);
                try {
                  await Promise.all([
                    updateSetting('business_name', { value: businessName.trim() || 'SUPACLEAN', description: 'Business name on receipts and reports' }),
                    updateSetting('business_tagline', { value: businessTagline.trim() || 'Laundry & Dry Cleaning', description: 'Tagline under brand on receipts' }),
                    updateSetting('receipt_footer', { value: receiptFooter.trim() || 'Thank you for your business!', description: 'Footer line on printed receipts' }),
                  ]);
                  clearBrandSettingsCache();
                  showToast('Branding saved', 'success');
                } catch (e) {
                  showToast('Error saving branding: ' + (e.response?.data?.error || e.message), 'error');
                } finally {
                  setBrandSaving(false);
                }
              }}
            >
              {brandSaving ? 'Saving…' : 'Save branding'}
            </button>
          </div>
          <div className="settings-card">
            <h3>Daily Closing Report – Director WhatsApp</h3>
            <p className="settings-description">
              When a branch reconciles the day, a short cashflow summary is sent here via WhatsApp (opening, sales, M-Pesa, expenses, bank deposits, closing cash).
            </p>
            <div className="form-group">
              <label>Director WhatsApp number</label>
              <input
                type="text"
                value={managerWhatsapp}
                onChange={(e) => setManagerWhatsapp(e.target.value)}
                placeholder="+2557XXXXXXXX"
              />
            </div>
            <button
              type="button"
              className="btn-primary"
              disabled={managerWhatsappSaving}
              onClick={async () => {
                setManagerWhatsappSaving(true);
                try {
                  await updateSetting('manager_whatsapp_number', {
                    value: managerWhatsapp.trim(),
                    description: 'Director WhatsApp number – receives Daily Closing Report when a branch reconciles the day'
                  });
                  showToast('Director WhatsApp number saved', 'success');
                } catch (e) {
                  showToast('Error saving: ' + (e.response?.data?.error || e.message), 'error');
                } finally {
                  setManagerWhatsappSaving(false);
                }
              }}
            >
              {managerWhatsappSaving ? 'Saving...' : 'Save'}
            </button>
          </div>
          <div className="settings-card">
            <h3>Activity audit export</h3>
            <p className="settings-description">
              Download payment and expense change history as CSV for your accountant or compliance pack.
            </p>
            <div className="form-group" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <label>
                From
                <input type="date" value={auditStart} onChange={(e) => setAuditStart(e.target.value)} />
              </label>
              <label>
                To
                <input type="date" value={auditEnd} onChange={(e) => setAuditEnd(e.target.value)} />
              </label>
            </div>
            <button type="button" className="btn-primary" disabled={auditExporting} onClick={handleAuditExport}>
              {auditExporting ? 'Exporting…' : 'Download audit CSV'}
            </button>
          </div>
          <div className="settings-card" style={{ borderColor: 'var(--error-color, #c62828)' }}>
            <h3>Clear all customer data</h3>
            <p className="settings-description">
              Permanently delete all customers, orders, payments, and related transaction data. Use this to remove test data and start fresh with real customers. This cannot be undone.
            </p>
            <button
              type="button"
              className="btn-secondary"
              style={{ borderColor: 'var(--error-color, #c62828)', color: 'var(--error-color, #c62828)' }}
              onClick={() => { setClearDataConfirm(''); setShowClearDataModal(true); }}
            >
              Clear all customer data
            </button>
          </div>
        </div>
      )}

      {tempPasswordReveal && (
        <div className="modal-overlay" onClick={() => setTempPasswordReveal(null)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <div className="modal-header">
              <h3>Temporary password</h3>
            </div>
            <p style={{ marginBottom: 12 }}>
              User <strong>{tempPasswordReveal.username}</strong> must change this on next login. Copy it now — it will not be shown again.
            </p>
            <code style={{ display: 'block', padding: 12, marginBottom: 16, wordBreak: 'break-all', background: 'var(--bg-secondary)' }}>
              {tempPasswordReveal.password}
            </code>
            <div className="form-actions" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  navigator.clipboard?.writeText(tempPasswordReveal.password);
                  showToast('Copied to clipboard', 'success');
                }}
              >
                Copy
              </button>
              <button type="button" className="btn-primary" onClick={() => setTempPasswordReveal(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clear all customer data confirmation modal */}
      {showClearDataModal && (
        <div className="modal-overlay" onClick={() => !clearDataLoading && setShowClearDataModal(false)}>
          <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: '420px' }}>
            <div className="modal-header">
              <h3>Clear all customer data</h3>
            </div>
            <p style={{ marginBottom: '12px', color: 'var(--text-secondary)' }}>
              This will permanently delete all customers, orders, payments, and related data. Type <strong>CLEAR</strong> below to confirm.
            </p>
            <input
              type="text"
              value={clearDataConfirm}
              onChange={e => setClearDataConfirm(e.target.value)}
              placeholder="Type CLEAR"
              className="form-group"
              style={{ width: '100%', padding: '10px', marginBottom: '16px', boxSizing: 'border-box' }}
              autoFocus
            />
            <div className="form-actions" style={{ justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={clearDataLoading}
                onClick={() => setShowClearDataModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={clearDataConfirm !== 'CLEAR' || clearDataLoading}
                style={clearDataConfirm === 'CLEAR' ? { background: 'var(--error-color, #c62828)' } : {}}
                onClick={async () => {
                  if (clearDataConfirm !== 'CLEAR') return;
                  setClearDataLoading(true);
                  try {
                    const res = await clearAllCustomerData();
                    showToast(res.data?.message || 'All customer data cleared. You can start fresh.', 'success');
                    setShowClearDataModal(false);
                    setClearDataConfirm('');
                  } catch (e) {
                    showToast(e.response?.data?.error || e.message || 'Failed to clear data', 'error');
                  } finally {
                    setClearDataLoading(false);
                  }
                }}
              >
                {clearDataLoading ? 'Clearing...' : 'Clear all data'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Branch Features/Privileges Modal */}
      {showFeaturesModal && editingBranchFeatures && (
        <div className="modal-overlay" onClick={(e) => {
          if (e.target === e.currentTarget) {
            setShowFeaturesModal(false);
            setEditingBranchFeatures(null);
            setBranchFeatures([]);
          }
        }}>
          <div className="modal-content features-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3><AppIcon icon={LockKeyhole} size={17} /> Manage privileges — {editingBranchFeatures.name}</h3>
              <div className="modal-subtitle">Enable or disable features for this branch</div>
            </div>
            <form onSubmit={handleSaveFeatures}>
              <div className="features-list">
                {availableFeatures.map(feature => {
                  const featureState = branchFeatures.find(f => f.feature_key === feature.key);
                  const isEnabled = isFeatureEnabled(featureState?.is_enabled);
                  
                  return (
                    <div key={feature.key} className="feature-item">
                      <label className="feature-label">
                        <input
                          type="checkbox"
                          checked={isEnabled}
                          onChange={() => handleToggleFeature(feature.key)}
                        />
                        <div className="feature-info">
                          <span className="feature-name">{feature.label}</span>
                          <span className="feature-description">{feature.description}</span>
                        </div>
                      </label>
                    </div>
                  );
                })}
              </div>
              <div className="form-actions">
                <button 
                  type="button" 
                  className="btn-secondary"
                  onClick={(e) => {
                    e.preventDefault();
                    setShowFeaturesModal(false);
                    setEditingBranchFeatures(null);
                    setBranchFeatures([]);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary">
                  <><AppIcon icon={Save} size={16} /> Save privileges</>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showUserForm && typeof document !== 'undefined' && createPortal(
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="user-form-title"
          {...overlayDismissProps(closeUserForm)}
        >
          <div className="modal-content">
            <div className="modal-header">
              <h3 id="user-form-title"><AppIcon icon={editingUser ? Pencil : Plus} size={17} /> {editingUser ? 'Edit user' : 'Create new user'}</h3>
              {editingUser && (
                <div className="modal-subtitle">{editingUser.full_name}</div>
              )}
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Close"
                onClick={closeUserForm}
              >
                ×
              </button>
            </div>
            <form
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (editingUser) handleUpdateUser(e);
                else handleCreateUser(e);
              }}
            >
              <div className="form-group">
                <label htmlFor="new-user-username">Username *</label>
                <input
                  id="new-user-username"
                  type="text"
                  name="new-username"
                  value={userForm.username}
                  onChange={(e) => setUserForm((prev) => ({ ...prev, username: e.target.value }))}
                  required
                  placeholder="Login name for this user"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                />
                {editingUser && (
                  <small className="field-hint">You can change the username; the user will log in with the new name.</small>
                )}
              </div>
              <div className="form-group">
                <label htmlFor="new-user-password">Password {editingUser ? '(leave blank to keep current)' : '*'}</label>
                <input
                  id="new-user-password"
                  type="password"
                  name="new-password"
                  value={userForm.password}
                  onChange={(e) => setUserForm((prev) => ({ ...prev, password: e.target.value }))}
                  required={!editingUser}
                  placeholder={editingUser ? 'Enter new password to change' : 'Set password'}
                  autoComplete="new-password"
                  data-lpignore="true"
                  data-1p-ignore="true"
                />
                {editingUser && (
                  <small className="field-hint">Passwords are stored securely and cannot be viewed. Enter a new password above only if you want to change it.</small>
                )}
              </div>
              <div className="form-group">
                <label htmlFor="new-user-fullname">Full Name *</label>
                <input
                  id="new-user-fullname"
                  type="text"
                  name="new-full-name"
                  value={userForm.full_name}
                  onChange={(e) => setUserForm((prev) => ({ ...prev, full_name: e.target.value }))}
                  required
                  autoComplete="off"
                />
              </div>
              <div className="form-group">
                <label htmlFor="new-user-role">Role *</label>
                <select
                  id="new-user-role"
                  value={userForm.role}
                  onChange={(e) => setUserForm((prev) => ({
                    ...prev,
                    role: e.target.value,
                    branch_id: e.target.value === 'admin' ? '' : prev.branch_id,
                  }))}
                  required
                >
                  <option value="admin">Admin</option>
                  <option value="manager">Manager</option>
                  <option value="cashier">Cashier</option>
                  <option value="processor">Processor</option>
                </select>
              </div>
              {userForm.role !== 'admin' && (
                <div className="form-group">
                  <label htmlFor="new-user-branch">Branch *</label>
                  <select
                    id="new-user-branch"
                    value={userForm.branch_id}
                    onChange={(e) => setUserForm((prev) => ({ ...prev, branch_id: e.target.value }))}
                    required={userForm.role !== 'admin'}
                  >
                    <option value="">Select a branch</option>
                    {branches.map((branch) => (
                      <option key={branch.id} value={branch.id}>
                        {branch.code} - {branch.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="form-group">
                <label>
                  <input
                    type="checkbox"
                    checked={userForm.is_active}
                    onChange={(e) => setUserForm((prev) => ({ ...prev, is_active: e.target.checked }))}
                  />
                  {' '}Active
                </label>
              </div>
              {!editingUser && (
                <div className="form-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={!!userForm.invite}
                      onChange={(e) => setUserForm((prev) => ({ ...prev, invite: e.target.checked }))}
                    />
                    {' '}Require password change on first login (invite)
                  </label>
                </div>
              )}
              <div className="form-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={closeUserForm}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary">
                  {editingUser ? 'Update User' : 'Create User'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};

export default AdminBranches;
