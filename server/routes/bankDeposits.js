const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { authenticate, requireBranchAccess, requireBranchFeature } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { getEffectiveBranchId } = require('../utils/branchFilter');
const { assertNotFutureBusinessDate } = require('../utils/businessDate');
const { assertWritableBusinessDay } = require('../utils/reconciledDay');
const { createDepositDeleteRequest } = require('../utils/adminInbox');
const cashManagement = require('./cashManagement');
const {
  postBankDepositIn,
  removeDepositLedgerPosts,
} = require('../utils/bankingLedger');

router.use(authenticate, requireBranchFeature('bank_deposits'));

// Get all bank deposits (filtered by branch when not admin or when branch selected)
router.get('/', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const { start_date, end_date } = req.query;
  const branchId = getEffectiveBranchId(req);
  
  let query = `SELECT d.*, b.name as bank_account_name 
    FROM bank_deposits d 
    LEFT JOIN bank_accounts b ON d.bank_account_id = b.id 
    WHERE 1=1`;
  const params = [];
  
  if (branchId != null) {
    query += ' AND d.branch_id = ?';
    params.push(branchId);
  }
  if (start_date) {
    query += ' AND d.date >= ?';
    params.push(start_date);
  }
  if (end_date) {
    query += ' AND d.date <= ?';
    params.push(end_date);
  }
  
  query += ' ORDER BY d.date DESC, d.created_at DESC';
  
  try {
    const rows = await db.all(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get deposit by ID
router.get('/:id', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const { id } = req.params;
  const branchId = getEffectiveBranchId(req);
  
  try {
    let query = `SELECT d.*, b.name as bank_account_name FROM bank_deposits d LEFT JOIN bank_accounts b ON d.bank_account_id = b.id WHERE d.id = ?`;
    const params = [id];
    if (branchId != null) {
      query += ' AND d.branch_id = ?';
      params.push(branchId);
    }
    const row = await db.get(query, params);
    if (!row) {
      return res.status(404).json({ error: 'Deposit not found' });
    }
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create new bank deposit
router.post('/', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const {
    date,
    amount,
    reference_number,
    bank_name,
    bank_account_id,
    notes,
    created_by
  } = req.body;
  const branchId = getEffectiveBranchId(req);
  
  if (!date || amount == null || amount === '') {
    return res.status(400).json({ error: 'Date and amount are required' });
  }
  
  if (branchId == null) {
    return res.status(400).json({ error: 'Select a branch to record a bank deposit' });
  }

  const depositDate = String(date).trim().slice(0, 10);
  if (!assertNotFutureBusinessDate(depositDate, res, 'date')) {
    return;
  }
  if (
    !(await assertWritableBusinessDay(depositDate, branchId, res, {
      fieldName: 'date',
      errorMessage:
        'This deposit date is already reconciled. Pick an unreconciled day from the Dashboard catch-up tool, or ask an admin to unreconcile.',
    }))
  ) {
    return;
  }
  
  const displayName = bank_name && bank_name.trim() ? bank_name.trim() : null;
  
  try {
    const result = await db.run(
      `INSERT INTO bank_deposits (date, amount, reference_number, bank_name, bank_account_id, notes, created_by, branch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [date, amount, reference_number || null, displayName, bank_account_id || null, notes || null, created_by || null, branchId]
    );
    const newId = result.lastID ?? result.row?.id;
    if (newId && bank_account_id) {
      try {
        await postBankDepositIn({
          depositId: newId,
          accountId: bank_account_id,
          branchId,
          date: depositDate,
          amount,
          referenceNumber: reference_number,
          description: notes || `Cash deposit to bank`,
          createdBy: created_by || req.user?.fullName || req.user?.username || null,
        });
      } catch (ledgerErr) {
        console.error('[bank-deposits] ledger credit failed:', ledgerErr.message);
      }
    }
    const deposit = await db.get(
      `SELECT d.*, b.name as bank_account_name FROM bank_deposits d LEFT JOIN bank_accounts b ON d.bank_account_id = b.id WHERE d.id = ?`,
      [newId]
    );
    // Refresh this day and all later unreconciled days so closing → next opening chain stays correct.
    try {
      await cashManagement.refreshUnreconciledSummariesFromDate(branchId, String(date).trim().slice(0, 10));
    } catch (refreshErr) {
      console.error('refreshUnreconciledSummariesFromDate after bank deposit:', refreshErr.message);
    }
    res.status(201).json(deposit || result.row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update bank deposit
router.put('/:id', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const { id } = req.params;
  const {
    date,
    amount,
    reference_number,
    bank_name,
    bank_account_id,
    notes
  } = req.body;
  const branchId = getEffectiveBranchId(req);
  
  try {
    let prevQuery = `SELECT id, date, branch_id FROM bank_deposits WHERE id = ?`;
    const prevParams = [id];
    if (branchId != null) {
      prevQuery += ' AND branch_id = ?';
      prevParams.push(branchId);
    }
    const previous = await db.get(prevQuery, prevParams);
    if (!previous) {
      return res.status(404).json({ error: 'Deposit not found' });
    }

    if (!assertNotFutureBusinessDate(String(date).trim().slice(0, 10), res, 'date')) {
      return;
    }

    let query = `UPDATE bank_deposits SET date = ?, amount = ?, reference_number = ?, bank_name = ?, bank_account_id = ?, notes = ? WHERE id = ?`;
    const params = [date, amount, reference_number || null, (bank_name && bank_name.trim()) || null, bank_account_id || null, notes || null, id];
    if (branchId != null) {
      query += ' AND branch_id = ?';
      params.push(branchId);
    }
    const result = await db.run(query, params);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Deposit not found' });
    }
    
    const deposit = await db.get(
      `SELECT d.*, b.name as bank_account_name FROM bank_deposits d LEFT JOIN bank_accounts b ON d.bank_account_id = b.id WHERE d.id = ?`,
      [id]
    );
    try {
      await removeDepositLedgerPosts(Number(id));
      if (bank_account_id) {
        await postBankDepositIn({
          depositId: Number(id),
          accountId: bank_account_id,
          branchId: previous.branch_id != null ? previous.branch_id : branchId,
          date: String(date).trim().slice(0, 10),
          amount,
          referenceNumber: reference_number,
          description: notes || `Cash deposit to bank`,
          createdBy: req.user?.fullName || req.user?.username || null,
        });
      }
    } catch (ledgerErr) {
      console.error('[bank-deposits] ledger update failed:', ledgerErr.message);
    }
    const bid = previous.branch_id != null ? previous.branch_id : branchId;
    const newDay = String(date).trim().slice(0, 10);
    const oldDay = String(previous.date).trim().slice(0, 10);
    if (bid != null) {
      try {
        const anchor = oldDay <= newDay ? oldDay : newDay;
        await cashManagement.refreshUnreconciledSummariesFromDate(bid, anchor);
      } catch (refreshErr) {
        console.error('refreshUnreconciledSummariesFromDate after bank deposit update:', refreshErr.message);
      }
    }
    res.json(deposit);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete bank deposit
router.delete('/:id', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const { id } = req.params;
  const branchId = getEffectiveBranchId(req);
  
  try {
    let qPrev = `SELECT d.*, b.name AS bank_account_name
      FROM bank_deposits d
      LEFT JOIN bank_accounts b ON d.bank_account_id = b.id
      WHERE d.id = ?`;
    const pPrev = [id];
    if (branchId != null) {
      qPrev += ' AND d.branch_id = ?';
      pPrev.push(branchId);
    }
    const row = await db.get(qPrev, pPrev);
    if (!row) {
      return res.status(404).json({ error: 'Deposit not found' });
    }

    const deleteDay = String(row.date).trim().slice(0, 10);
    const deleteBid = row.branch_id != null ? row.branch_id : branchId;

    // Reconciled day: the locked summary would drift from the deposit list. Reverse the
    // reconciliation first (admin), then delete.
    if (
      !(await assertWritableBusinessDay(deleteDay, deleteBid, res, {
        fieldName: 'date',
        errorMessage:
          'This deposit is on a reconciled day. An admin must reverse the reconciliation first, then the deposit can be deleted.',
      }))
    ) {
      return;
    }

    // Managers (anyone who is not an admin) can't delete directly: send a request to the admin inbox.
    if (req.user?.role !== 'admin') {
      try {
        const { item } = await createDepositDeleteRequest({
          deposit: row,
          reason: req.body?.reason,
          requestedBy: req.user?.fullName || req.user?.username || 'Manager',
          requestedByUserId: req.user?.id,
        });
        return res.status(202).json({
          pending_approval: true,
          message: 'Delete request sent to admin for approval. The deposit is removed once an admin approves it.',
          inbox_item: item,
        });
      } catch (reqErr) {
        if (reqErr.status) {
          return res.status(reqErr.status).json({ error: reqErr.message, code: reqErr.code, inbox_item: reqErr.inboxItem });
        }
        throw reqErr;
      }
    }

    try {
      await removeDepositLedgerPosts(Number(id));
    } catch (ledgerErr) {
      console.error('[bank-deposits] ledger delete cleanup failed:', ledgerErr.message);
    }
    let query = 'DELETE FROM bank_deposits WHERE id = ?';
    const params = [id];
    if (branchId != null) {
      query += ' AND branch_id = ?';
      params.push(branchId);
    }
    const result = await db.run(query, params);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Deposit not found' });
    }
    const bid = row.branch_id != null ? row.branch_id : branchId;
    const day = String(row.date).trim().slice(0, 10);
    if (bid != null) {
      try {
        await cashManagement.refreshUnreconciledSummariesFromDate(bid, day);
      } catch (refreshErr) {
        console.error('refreshUnreconciledSummariesFromDate after bank deposit delete:', refreshErr.message);
      }
    }
    res.json({ message: 'Deposit deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get total deposits by date range
router.get('/summary/total', requireBranchAccess(), requirePermission('canManageCash'), async (req, res) => {
  const { start_date, end_date } = req.query;
  const branchId = getEffectiveBranchId(req);
  
  let query = 'SELECT SUM(amount) as total FROM bank_deposits WHERE 1=1';
  const params = [];
  if (branchId != null) {
    query += ' AND branch_id = ?';
    params.push(branchId);
  }
  if (start_date) {
    query += ' AND date >= ?';
    params.push(start_date);
  }
  if (end_date) {
    query += ' AND date <= ?';
    params.push(end_date);
  }
  
  try {
    const row = await db.get(query, params);
    res.json({ total: parseFloat(row?.total || 0) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
