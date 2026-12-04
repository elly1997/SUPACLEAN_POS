const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { authenticate, requireBranchAccess, requireBranchFeature } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const { getBranchFilter, getEffectiveBranchId } = require('../utils/branchFilter');
const { branchCustomerMatchSql, customerBelongsToBranch } = require('../utils/customerBranch');
const { normalizePhoneDigits, isPlaceholderPhone, digitsOnlySql } = require('../utils/customerPhone');
const { releaseCompanyWidePhoneLock } = require('../database/ensureLongevitySchema');
const { sqlYearPoints } = require('../utils/loyaltyYear');

async function phoneNormalizedForCustomer(phone, excludeId = null, branchId = null) {
  const normalized = normalizePhoneDigits(String(phone || '').trim());
  if (!normalized) return null;
  const params = [normalized];
  let sql = 'SELECT id FROM customers WHERE phone_normalized = ?';
  if (branchId != null) {
    sql += ' AND primary_branch_id = ?';
    params.push(branchId);
  } else {
    sql += ' AND primary_branch_id IS NULL';
  }
  if (excludeId) {
    sql += ' AND id <> ?';
    params.push(excludeId);
  }
  sql += ' LIMIT 1';
  const existing = await db.get(sql, params);
  return existing ? null : normalized;
}
const multer = require('multer');
const ExcelJS = require('exceljs');
const fs = require('fs');
const path = require('path');

// Serverless-safe uploads directory (/tmp is writable on Vercel)
const uploadsDir = process.env.VERCEL
  ? path.join('/tmp', 'uploads')
  : path.join(__dirname, '../../uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (error) {
  console.error('Upload directory unavailable:', error && error.message ? error.message : error);
}

const upload = multer({ dest: uploadsDir });

function phoneMatchSql() {
  return `(
    phone_normalized = ?
    OR TRIM(phone) = ?
    OR phone = ?
    OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?
  )`;
}

/** Find a customer by phone inside one branch, including older rows that have orders there but no home branch yet. */
async function findCustomerByPhone(phone, branchId = null) {
  if (!phone || !phone.trim()) return null;
  const trimmed = phone.trim();
  if (isPlaceholderPhone(trimmed)) return null;
  const normalized = normalizePhoneDigits(trimmed);
  const digitsOnly = trimmed.replace(/\D/g, '');
  const phoneParams = [normalized, trimmed, normalized, digitsOnly];
  let branchSql = '';
  const branchParam = [];
  if (branchId != null) {
    branchSql = `AND (
      primary_branch_id = ?
      OR (
        primary_branch_id IS NULL
        AND EXISTS (
          SELECT 1 FROM orders ob
          WHERE ob.customer_id = customers.id
            AND ob.branch_id = ?
            AND COALESCE(ob.is_voided, FALSE) = FALSE
        )
      )
    )`;
    branchParam.push(branchId, branchId);
  }
  const rows = await db.all(
    `SELECT * FROM customers
     WHERE ${phoneMatchSql()}
     ${branchSql}
     ORDER BY
       CASE WHEN primary_branch_id = ? THEN 0 WHEN phone_normalized = ? THEN 1 ELSE 2 END,
       id ASC
     LIMIT 1`,
    [...phoneParams, ...branchParam, branchId, normalized]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function findPhoneOwner(phone) {
  if (!phone || !phone.trim()) return null;
  const trimmed = phone.trim();
  if (isPlaceholderPhone(trimmed)) return null;
  const normalized = normalizePhoneDigits(trimmed);
  const digitsOnly = trimmed.replace(/\D/g, '');
  return db.get(
    `SELECT * FROM customers
     WHERE ${phoneMatchSql()}
     ORDER BY id ASC
     LIMIT 1`,
    [normalized, trimmed, normalized, digitsOnly]
  );
}

function isPhoneUniqueError(err) {
  const msg = String(err?.message || '');
  return /unique/i.test(msg) && /phone/i.test(msg);
}

/** A customer already visible on this branch's list, including older rows with no home branch yet. */
async function findListedCustomer(phone, name, branchId, options = {}) {
  const byPhone = await findCustomerByPhone(phone, branchId);
  if (byPhone) return byPhone;
  const owner = await findPhoneOwner(phone);
  if (owner && await customerBelongsToBranch(db, owner, branchId)) {
    return owner;
  }
  if (!options.matchName) return null;
  const trimmedName = String(name || '').trim();
  if (!trimmedName || branchId == null) return null;
  return db.get(
    `SELECT c.* FROM customers c
     WHERE lower(trim(c.name)) = lower(trim(?))
       AND ${branchCustomerMatchSql('c')}
     ORDER BY c.id ASC
     LIMIT 1`,
    [trimmedName, branchId, branchId]
  );
}

function phonesMatch(left, right) {
  const a = normalizePhoneDigits(String(left || '').trim());
  const b = normalizePhoneDigits(String(right || '').trim());
  return !!a && a === b;
}

/**
 * Save a customer for one branch.
 * A phone already used at another branch still creates a new row here.
 * A phone already used at this branch returns that existing row.
 */
async function createBranchCustomer({ name, phone, branchId, email = null, address = null, tin = null, vrn = null }) {
  const existing = await findListedCustomer(phone, name, branchId);
  if (existing) {
    await claimCustomerForBranch(existing, branchId);
    return { customer: existing, created: false };
  }

  const owner = await findPhoneOwner(phone);
  if (owner && !(await customerBelongsToBranch(db, owner, branchId))) {
    await releaseCompanyWidePhoneLock();
  }

  const normalizedPhone = await phoneNormalizedForCustomer(phone, null, branchId);
  const params = [
    String(name).trim(),
    String(phone).trim(),
    normalizedPhone,
    email ? String(email).trim() || null : null,
    address ? String(address).trim() || null : null,
    tin ? String(tin).trim() || null : null,
    vrn ? String(vrn).trim() || null : null,
    branchId,
  ];
  const insertSql = `INSERT INTO customers (name, phone, phone_normalized, email, address, tin, vrn, primary_branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;

  const insertOnce = () => db.run(insertSql, params);
  try {
    const result = await insertOnce();
    const id = result?.row?.id ?? result?.lastID;
    const customer = await db.get('SELECT * FROM customers WHERE id = ?', [id]);
    return { customer, created: true };
  } catch (err) {
    if (!isPhoneUniqueError(err)) throw err;
    await releaseCompanyWidePhoneLock();
    const listed = await findListedCustomer(phone, name, branchId, { matchName: true });
    if (listed && phonesMatch(listed.phone, phone) && await customerBelongsToBranch(db, listed, branchId)) {
      await claimCustomerForBranch(listed, branchId);
      return { customer: listed, created: false };
    }
    const result = await insertOnce();
    const id = result?.row?.id ?? result?.lastID;
    const customer = await db.get('SELECT * FROM customers WHERE id = ?', [id]);
    return { customer, created: true };
  }
}

async function claimCustomerForBranch(customer, branchId) {
  if (!customer || branchId == null || customer.primary_branch_id != null) return customer;
  const other = await db.get(
    `SELECT 1 AS ok FROM orders
     WHERE customer_id = ? AND branch_id IS NOT NULL AND branch_id <> ?
       AND COALESCE(is_voided, FALSE) = FALSE
     LIMIT 1`,
    [customer.id, branchId]
  );
  if (other) return customer;
  await db.run(
    'UPDATE customers SET primary_branch_id = ? WHERE id = ? AND primary_branch_id IS NULL',
    [branchId, customer.id]
  );
  customer.primary_branch_id = branchId;
  return customer;
}

// Task 1.1 — Customer visibility rule (documented & enforced):
// A customer appears in / is accessible from a branch if:
//   home branch = this branch (primary_branch_id = branchId), OR
//   they have order activity at this branch (EXISTS orders at branch for this customer).
// Admin bypasses (handled at route level by checking role).
async function isCustomerAccessibleFromBranch(customerId, branchId) {
  if (!branchId) return false;
  const row = await db.get(
    `SELECT 1 FROM customers
      WHERE id = ?
        AND (primary_branch_id = ?
             OR EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = customers.id AND o.branch_id = ?))
      LIMIT 1`,
    [customerId, branchId, branchId]
  );
  return !!row;
}

async function formatExistingCustomerResponse(existing, extras = {}) {
  let home_branch_name = null;
  let home_branch_code = null;
  if (existing.primary_branch_id) {
    const branch = await db.get('SELECT name, code FROM branches WHERE id = ?', [existing.primary_branch_id]);
    home_branch_name = branch?.name || null;
    home_branch_code = branch?.code || null;
  }
  const branchLabel = home_branch_code || home_branch_name;
  return {
    id: existing.id,
    name: existing.name,
    phone: existing.phone,
    email: existing.email ?? extras.email ?? null,
    address: existing.address ?? extras.address ?? null,
    existing: true,
    home_branch_id: existing.primary_branch_id ?? null,
    home_branch_name,
    home_branch_code,
    message: `Using ${existing.name}, already saved${branchLabel ? ` at ${branchLabel}` : ' at this branch'}.`,
  };
}

router.use(authenticate, requireBranchFeature('customers'));

// Fast typeahead search for New Order / Collection autocomplete (must be before /:id)
// Searches all branches — customers may collect laundry at any branch.
// Task 1.5: this branch's customers rank first; each result carries is_other_branch flag.
router.get('/search', async (req, res) => {
  const q = String(req.query.q || req.query.search || '').trim();
  if (q.length < 2) {
    return res.json([]);
  }

  const branchId = getEffectiveBranchId(req);
  // #region agent log
  try {
    const { agentDebugLog } = require('../utils/agentDebugLog');
    agentDebugLog({
      hypothesisId: 'D',
      location: 'customers.js:GET /search entry',
      message: 'customer search entry',
      data: {
        qLen: q.length,
        branchId: branchId == null ? null : branchId,
        role: req.user?.role || null,
      },
    });
  } catch (_) { /* ignore */ }
  // #endregion
  if (branchId == null) {
    // #region agent log
    try {
      const { agentDebugLog } = require('../utils/agentDebugLog');
      agentDebugLog({
        hypothesisId: 'D',
        location: 'customers.js:GET /search no-branch',
        message: 'customer search blocked: no branch',
        data: { qLen: q.length },
      });
    } catch (_) { /* ignore */ }
    // #endregion
    return res.status(400).json({
      error: 'Select a branch before searching customers. Each branch keeps its own customer list.',
    });
  }

  const limit = Math.min(parseInt(req.query.limit, 10) || 15, 30);
  const effectiveBranchId = getEffectiveBranchId(req);
  const digitsOnly = q.replace(/\D/g, '');
  let normalizedPhone = digitsOnly;
  if (digitsOnly.length === 10 && digitsOnly.startsWith('0')) {
    normalizedPhone = '255' + digitsOnly.slice(1);
  } else if (digitsOnly.length === 9) {
    normalizedPhone = '255' + digitsOnly;
  }

  const searchConditions = ['c.name ILIKE ?', 'c.phone ILIKE ?'];
  const params = [`%${q}%`, `%${q}%`];
  if (normalizedPhone.length >= 3) {
    searchConditions.push('c.phone_normalized LIKE ?');
    params.push(`%${normalizedPhone}%`);
  }

  const whereClause = ` WHERE ${branchCustomerMatchSql('c')} AND (${searchConditions.join(' OR ')})`;
  params.unshift(branchId, branchId);

  try {
    const rows = await db.all(
      `SELECT c.id, c.name, c.phone, c.email, c.primary_branch_id AS branch_id, b.name AS branch_name, b.code AS branch_code,
              CASE WHEN c.primary_branch_id = ? THEN 0 ELSE 1 END AS is_other_branch
       FROM customers c
       LEFT JOIN branches b ON b.id = c.primary_branch_id
       ${whereClause}
       ORDER BY is_other_branch ASC, c.name ASC
       LIMIT ?`,
      [effectiveBranchId, ...params, limit]
    );
    // #region agent log
    try {
      const { agentDebugLog } = require('../utils/agentDebugLog');
      agentDebugLog({
        hypothesisId: 'D',
        location: 'customers.js:GET /search success',
        message: 'customer search success',
        data: { branchId, rowCount: (rows || []).length },
      });
    } catch (_) { /* ignore */ }
    // #endregion
    res.json((rows || []).map((row) => ({
      ...row,
      is_other_branch: Number(row.is_other_branch) === 1,
    })));
  } catch (err) {
    console.error('Error searching customers:', err);
    // #region agent log
    try {
      const { agentDebugLog } = require('../utils/agentDebugLog');
      agentDebugLog({
        hypothesisId: 'D',
        location: 'customers.js:GET /search error',
        message: 'customer search failed',
        data: { error: String(err && err.message), code: err && err.code },
      });
    } catch (_) { /* ignore */ }
    // #endregion
    res.status(500).json({ error: err.message });
  }
});

// Get all customers with optional outstanding balance (?light=1 for fast list, no JOIN)
router.get('/', async (req, res) => {
  const { search, limit: limitParam, offset: offsetParam, page, light } = req.query;
  const useLight = light === '1' || light === 'true';
  const limit = Math.min(parseInt(limitParam, 10) || (useLight ? 50 : 200), 500);
  const offset = offsetParam !== undefined ? parseInt(offsetParam, 10) : (page ? (Math.max(1, parseInt(page, 10)) - 1) * limit : 0);

  const effectiveBranchId = getEffectiveBranchId(req);

  if (useLight) {
    const whereConditions = [];
    const params = [];
    // Outstanding is scoped to the active branch when set (all-branch admins see all).
    const outstandingBranchSql =
      effectiveBranchId != null ? ' AND o.branch_id = ?' : '';
    if (effectiveBranchId != null) {
      whereConditions.push('(c.primary_branch_id = ? OR c.id IN (SELECT DISTINCT customer_id FROM orders WHERE branch_id = ?))');
      params.push(effectiveBranchId, effectiveBranchId);
    }
    if (search) {
      whereConditions.push('(c.name ILIKE ? OR c.phone ILIKE ?)');
      params.push(`%${search}%`, `%${search}%`);
    }
    const whereClause = whereConditions.length > 0 ? ' WHERE ' + whereConditions.join(' AND ') : '';
    // Subquery ? binds before WHERE ? in the SQL text.
    const outstandingParams = effectiveBranchId != null ? [effectiveBranchId] : [];
    try {
      const rows = await db.all(
        `SELECT c.*,
                c.primary_branch_id AS branch_id,
                b.name AS branch_name,
                COALESCE(lp.current_points, 0) AS current_points,
                COALESCE(lp.lifetime_points, 0) AS lifetime_points,
                COALESCE(lp.lifetime_points, 0) AS tier_points_this_year,
                COALESCE(lp.tier, 'Bronze') AS tier,
                ${sqlYearPoints('c.id')} AS year_points,
                COALESCE((
                  SELECT SUM(GREATEST(COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0), 0))
                  FROM orders o
                  WHERE o.customer_id = c.id
                    AND o.status != 'collected'
                    AND COALESCE(o.is_voided, FALSE) = FALSE
                    AND o.archived_at IS NULL
                    AND (COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) > 0
                    ${outstandingBranchSql}
                ), 0) AS outstanding_balance
         FROM customers c
         LEFT JOIN branches b ON b.id = c.primary_branch_id
         LEFT JOIN loyalty_points lp ON c.id = lp.customer_id
         ${whereClause} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
        [...outstandingParams, ...params, limit, offset]
      );
      const formattedRows = (rows || []).map(row => ({
        ...row,
        tags: row.tags || null,
        sms_notifications_enabled: row.sms_notifications_enabled !== undefined ? row.sms_notifications_enabled : 1,
        outstanding_balance: parseFloat(row.outstanding_balance || 0),
        current_points: parseInt(row.current_points || 0),
        lifetime_points: parseInt(row.lifetime_points || 0),
        tier_points_this_year: parseInt(row.tier_points_this_year ?? row.lifetime_points ?? 0),
        year_points: parseInt(row.year_points ?? row.year_tokens ?? 0),
        year_tokens: parseInt(row.year_points ?? row.year_tokens ?? 0),
        tier: row.tier || 'Bronze',
        branch_id: row.branch_id != null ? row.branch_id : null,
        branch_name: row.branch_name || null
      }));
      return res.json(formattedRows);
    } catch (err) {
      console.error('Error fetching customers (light):', err);
      return res.status(500).json({ error: err.message });
    }
  }

  // Full list with outstanding balance (and branch isolation: only customers with orders at this branch)
  const branchFilter = getBranchFilter(req, 'o');
  const branchCondition = branchFilter.clause 
    ? branchFilter.clause.replace(/^AND\s+/, '') 
    : '1=1';
  
  let query = `
    SELECT c.*,
           (SELECT o.branch_id FROM orders o WHERE o.customer_id = c.id ORDER BY o.order_date DESC LIMIT 1) AS branch_id,
           (SELECT b.name FROM orders o JOIN branches b ON o.branch_id = b.id WHERE o.customer_id = c.id ORDER BY o.order_date DESC LIMIT 1) AS branch_name,
           COALESCE(lp.current_points, 0) AS current_points,
           COALESCE(lp.lifetime_points, 0) AS lifetime_points,
           COALESCE(lp.lifetime_points, 0) AS tier_points_this_year,
           COALESCE(lp.tier, 'Bronze') AS tier,
           ${sqlYearPoints('c.id')} AS year_points,
           COALESCE(SUM(CASE 
             WHEN o.id IS NOT NULL 
             AND o.status != 'collected' 
             AND COALESCE(o.is_voided, FALSE) = FALSE
             AND o.archived_at IS NULL
             AND (o.total_amount - COALESCE(o.paid_amount, 0)) > 0
             AND ${branchCondition}
             THEN (o.total_amount - o.paid_amount) 
             ELSE 0 
           END), 0) as outstanding_balance
    FROM customers c
    LEFT JOIN loyalty_points lp ON c.id = lp.customer_id
    LEFT JOIN orders o ON c.id = o.customer_id 
      AND o.status != 'collected' 
      AND COALESCE(o.is_voided, FALSE) = FALSE
      AND o.archived_at IS NULL
      AND (o.total_amount - COALESCE(o.paid_amount, 0)) > 0
      ${branchFilter.clause}
  `;
  let params = branchFilter.clause ? [...branchFilter.params, ...branchFilter.params] : [...branchFilter.params];

  const whereConditions = [];
  if (effectiveBranchId != null) {
    whereConditions.push('(c.primary_branch_id = ? OR c.id IN (SELECT DISTINCT customer_id FROM orders WHERE branch_id = ?))');
    params.push(effectiveBranchId, effectiveBranchId);
  }
  if (search) {
    whereConditions.push('(c.name ILIKE ? OR c.phone ILIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  if (whereConditions.length > 0) {
    query += ' WHERE ' + whereConditions.join(' AND ');
  }

  query += ' GROUP BY c.id ORDER BY c.created_at DESC';
  query += ' LIMIT ? OFFSET ?';
  params.push(limit, offset);

  try {
    const rows = await db.all(query, params);
    // Ensure all rows have required fields with defaults
    const formattedRows = (rows || []).map(row => ({
      ...row,
      tags: row.tags || null,
      sms_notifications_enabled: row.sms_notifications_enabled !== undefined ? row.sms_notifications_enabled : 1,
      outstanding_balance: parseFloat(row.outstanding_balance || 0),
      current_points: parseInt(row.current_points || 0),
      lifetime_points: parseInt(row.lifetime_points || 0),
      tier_points_this_year: parseInt(row.tier_points_this_year ?? row.lifetime_points ?? 0),
      year_points: parseInt(row.year_points ?? row.year_tokens ?? 0),
      year_tokens: parseInt(row.year_points ?? row.year_tokens ?? 0),
      tier: row.tier || 'Bronze'
    }));
    res.json(formattedRows);
  } catch (err) {
    console.error('Error fetching customers:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get customer by ID — branch-guarded (Task 1.3)
// Access allowed when home branch = user's branch OR customer has orders at user's branch; admin bypasses.
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  const effectiveBranchId = getEffectiveBranchId(req);
  try {
    const row = await db.get('SELECT * FROM customers WHERE id = ?', [id]);
    const branchId = getEffectiveBranchId(req);
    if (!row || (branchId != null && !(await customerBelongsToBranch(db, row, branchId)))) {
      return res.status(404).json({ error: 'Customer not found in this branch' });
    }
    // Admin bypasses branch checks
    if (req.user.role !== 'admin') {
      const accessible = await isCustomerAccessibleFromBranch(id, effectiveBranchId);
      if (!accessible) {
        return res.status(403).json({ error: 'Customer not accessible from your branch.' });
      }
    }
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Quick-add customer for billing (name, phone, TIN, VRN) – canCreateOrders. Find-or-create by phone.
// Task 1.6: set primary_branch_id to the effective branch like POST / does.
router.post('/quick-add', requirePermission('canCreateOrders'), async (req, res) => {
  const { name, phone, tin, vrn } = req.body;
  const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? req.branch?.id ?? null;
  if (!name || !phone) {
    return res.status(400).json({ error: 'Name and phone are required' });
  }
  try {
    const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? null;
    if (!branchId) {
      return res.status(400).json({ error: 'Select a branch before adding a customer. Customers stay in the branch where they are created.' });
    }
    const { customer, created } = await createBranchCustomer({
      name,
      phone,
      branchId,
      tin,
      vrn,
    });
    const c = await db.get(
      'SELECT id, name, phone, tin, vrn, primary_branch_id FROM customers WHERE id = ?',
      [customer.id]
    );
    if (!created) {
      const payload = await formatExistingCustomerResponse(customer, { tin: c?.tin, vrn: c?.vrn });
      return res.status(200).json({ ...c, ...payload, existing: true });
    }
    res.status(201).json(c);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create customer in the open branch. A matching phone at another branch is not reused.
router.post('/', requireBranchAccess(), requireAnyPermission('canManageCustomers', 'canCreateOrders'), async (req, res) => {
  const { name, phone, email, address } = req.body;
  const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? req.branch?.id ?? null;

  if (!name || !phone) {
    return res.status(400).json({ error: 'Name and phone are required' });
  }
  if (!branchId) {
    return res.status(400).json({ error: 'Select a branch before adding a customer. Customers stay in the branch where they are created.' });
  }

  try {
    const { customer, created } = await createBranchCustomer({
      name,
      phone,
      branchId,
      email,
      address,
    });
    if (!created) {
      return res.status(200).json(await formatExistingCustomerResponse(customer, { email, address }));
    }
    res.status(201).json({
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      email: customer.email || null,
      address: customer.address || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update customer (managers and admins only)
// Branch-guarded (Task 1.4): editing allowed when home branch = user's branch OR
// customer has orders at user's branch; admin bypasses. Cross-branch edits of a
// customer with no reachability are rejected to prevent data bleed.
router.put('/:id', requireBranchAccess(), requirePermission('canManageCustomers'), async (req, res) => {
  const { id } = req.params;
  const { name, phone, email, address, tags, sms_notifications_enabled } = req.body;
  const effectiveBranchId = getEffectiveBranchId(req);

  // SMS deactivation is an admin-only capability.
  // This prevents branch managers from disabling customer SMS notifications.
  if (sms_notifications_enabled !== undefined && req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Only admins can change SMS notification settings for customers.' });
  }

  // Admin bypasses branch checks; others must reach the customer from their branch
  if (req.user.role !== 'admin') {
    const accessible = await isCustomerAccessibleFromBranch(id, effectiveBranchId);
    if (!accessible) {
      return res.status(403).json({ error: 'Customer not accessible from your branch.' });
    }
  }

  // Convert tags array to comma-separated string if it's an array
  const tagsString = Array.isArray(tags) ? tags.join(',') : (tags || '');

  try {
    const current = await db.get('SELECT * FROM customers WHERE id = ?', [id]);
    const openBranchId = getEffectiveBranchId(req);
    if (!current || (openBranchId != null && !(await customerBelongsToBranch(db, current, openBranchId)))) {
      return res.status(404).json({ error: 'Customer not found in this branch' });
    }
    const branchId = current.primary_branch_id ?? openBranchId;
    if (phone != null && phone.trim()) {
      const existing = await findCustomerByPhone(phone, branchId);
      if (existing && String(existing.id) !== String(id)) {
        return res.status(400).json({ error: 'Phone number already in use by another customer at this branch' });
      }
    }
    const normalizedPhone = await phoneNormalizedForCustomer(phone, id, branchId);
    const result = await db.run(
      'UPDATE customers SET name = ?, phone = ?, phone_normalized = ?, email = ?, address = ?, tags = ?, sms_notifications_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [name, phone, normalizedPhone, email || null, address || null, tagsString || null, sms_notifications_enabled !== undefined ? sms_notifications_enabled : null, id]
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    res.json({ message: 'Customer updated successfully' });
  } catch (err) {
    if (err.message && (err.message.includes('UNIQUE') || err.message.includes('customers_phone_key'))) {
      return res.status(400).json({ error: 'Phone number already in use by another customer at this branch' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Update customer tags
router.put('/:id/tags', requireBranchAccess(), requirePermission('canManageCustomers'), async (req, res) => {
  const { id } = req.params;
  const { tags } = req.body;

  const tagsString = Array.isArray(tags) ? tags.join(',') : (tags || '');

  try {
    const result = await db.run(
      'UPDATE customers SET tags = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [tagsString || null, id]
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    res.json({ message: 'Customer tags updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get customers by tag
router.get('/by-tag/:tag', authenticate, requireAnyPermission('canManageCustomers', 'canViewCustomers'), async (req, res) => {
  const { tag } = req.params;
  
  try {
    const branchId = getEffectiveBranchId(req);
    const params = [`%${tag},%`, `%,${tag},%`, `%,${tag}%`];
    let branchSql = '';
    if (branchId != null) {
      branchSql = ' AND primary_branch_id = ?';
      params.push(branchId);
    }
    const rows = await db.all(
      `SELECT * FROM customers 
       WHERE (tags ILIKE ? OR tags ILIKE ? OR tags ILIKE ?)
       ${branchSql}
       ORDER BY name ASC`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all unique tags
router.get('/tags/all', authenticate, requireAnyPermission('canManageCustomers', 'canViewCustomers'), async (req, res) => {
  try {
    const rows = await db.all(
      'SELECT DISTINCT tags FROM customers WHERE tags IS NOT NULL AND tags != \'\'',
      []
    );
    
    // Extract all unique tags
    const allTags = new Set();
    rows.forEach(row => {
      if (row.tags) {
        row.tags.split(',').forEach(tag => {
          const trimmedTag = tag.trim();
          if (trimmedTag) {
            allTags.add(trimmedTag);
          }
        });
      }
    });
    
    res.json(Array.from(allTags).sort());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload Excel file and import customers
router.post('/upload-excel', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const filePath = req.file.path;

  try {
    // Read Excel file using ExcelJS (more secure than xlsx)
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    const worksheet = workbook.worksheets[0];
    
    if (!worksheet || worksheet.rowCount === 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Excel file is empty' });
    }

    // Convert worksheet to JSON array
    const data = [];
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // Skip header row
      const rowData = {};
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const header = worksheet.getRow(1).getCell(colNumber).value;
        if (header) {
          rowData[header] = cell.value;
        }
      });
      if (Object.keys(rowData).length > 0) {
        data.push(rowData);
      }
    });

    if (data.length === 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Excel file contains no data rows' });
    }

    const importBranchId = getEffectiveBranchId(req);
    if (!importBranchId) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Select a branch before importing customers. Imported customers stay in that branch.' });
    }

    let imported = 0;
    let skipped = 0;
    const errors = [];
    const branchId = getEffectiveBranchId(req);

    // Process each row sequentially
    for (let index = 0; index < data.length; index++) {
      const row = data[index];
      // Try to find name and phone in various column formats
      const name = row.Name || row.name || row['Customer Name'] || row['Customer name'] || row['NAME'] || row['Full Name'] || row['full name'] || '';
      const phone = String(row.Phone || row.phone || row['Phone Number'] || row['Phone number'] || row['PHONE'] || row['Phone'] || row['Mobile'] || row['mobile'] || '').trim();
      const email = row.Email || row.email || row['E-mail'] || row['E-Mail'] || row['EMAIL'] || row['Email Address'] || '';
      const address = row.Address || row.address || row['ADDRESS'] || row['Location'] || row['location'] || '';

      if (!name || !phone) {
        errors.push(`Row ${index + 2}: Missing name or phone`);
        skipped++;
        continue;
      }

      try {
        const existing = await findCustomerByPhone(phone);
        if (existing) {
          skipped++;
          continue;
        }
        await db.run(
          branchId
            ? 'INSERT INTO customers (name, phone, email, address, primary_branch_id) VALUES (?, ?, ?, ?, ?) RETURNING id'
            : 'INSERT INTO customers (name, phone, email, address) VALUES (?, ?, ?, ?) RETURNING id',
          branchId
            ? [name, phone, email || null, address || null, branchId]
            : [name, phone, email || null, address || null]
        );
        imported++;
      } catch (insertErr) {
        errors.push(`Row ${index + 2}: ${insertErr.message}`);
        skipped++;
      }
    }

    // Clean up uploaded file
    try {
      fs.unlinkSync(filePath);
    } catch (unlinkErr) {
      console.error('Error deleting file:', unlinkErr);
    }

    res.json({
      imported,
      skipped,
      total: data.length,
      errors: errors.slice(0, 10) // Limit errors to first 10
    });
  } catch (error) {
    // Clean up uploaded file on error
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (unlinkErr) {
      console.error('Error deleting file:', unlinkErr);
    }
    res.status(500).json({ error: 'Error processing Excel file: ' + error.message });
  }
});

// Get customer orders — branch-guarded (Task 1.3)
// Access allowed when home branch = user's branch OR customer has orders at user's branch; admin bypasses.
router.get('/:id/orders', async (req, res) => {
  const { id } = req.params;
  const effectiveBranchId = getEffectiveBranchId(req);
  const branchFilter = getBranchFilter(req, 'o');
  try {
    // Admin bypasses branch checks
    if (req.user.role !== 'admin') {
      const accessible = await isCustomerAccessibleFromBranch(id, effectiveBranchId);
      if (!accessible) {
        return res.status(403).json({ error: 'Customer not accessible from your branch.' });
      }
    }
    const rows = await db.all(
      `SELECT o.*, s.name as service_name, c.name as customer_name, c.phone as customer_phone,
              COALESCE(tx.total_received, 0) as receipt_total_received,
              COALESCE(tx.payments_count, 0) as receipt_payments_count,
              tx.last_payment_at as receipt_last_payment_at
       FROM orders o
       JOIN services s ON o.service_id = s.id
       JOIN customers c ON o.customer_id = c.id
       LEFT JOIN (
         SELECT ro.receipt_number,
                ro.customer_id,
                SUM(t.amount) as total_received,
                COUNT(t.id) as payments_count,
                MAX(t.transaction_date) as last_payment_at
         FROM orders ro
         JOIN transactions t ON t.order_id = ro.id
         WHERE t.transaction_type = 'payment_received'
         GROUP BY ro.receipt_number, ro.customer_id
       ) tx ON tx.receipt_number = o.receipt_number AND tx.customer_id = o.customer_id
       WHERE o.customer_id = ?
       AND COALESCE(o.is_voided, FALSE) = FALSE
       ${branchFilter.clause}
       ORDER BY o.order_date DESC`,
      [id, ...branchFilter.params]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Send balance reminder to customer
router.post('/:id/send-balance-reminder', async (req, res) => {
  const { id } = req.params;
  const { channels = ['sms'] } = req.body;
  const { sendBalanceReminder } = require('../utils/notifications');

  try {
    const result = await sendBalanceReminder(id, Array.isArray(channels) ? channels : [channels]);
    if (result.skippedDuplicate) {
      return res.json({
        message: 'A balance reminder was already sent recently for this customer; not sending again.',
        skipped_duplicate: true,
        result
      });
    }

    // Global SMS suppression (don’t treat as a generic failure).
    if (result?.channels?.sms?.smsSuppressed && !result?.channels?.whatsapp?.success) {
      return res.json({
        message: 'SMS sending is globally disabled by admin',
        channel: null,
        sent: false,
        sms_suppressed: true,
        result
      });
    }

    if (result.success) {
      res.json({
        message: 'Balance reminder sent successfully',
        result
      });
    } else {
      res.status(400).json({
        error: result.error || 'Failed to send reminder',
        result
      });
    }
  } catch (err) {
    res.status(500).json({ error: 'Error sending reminder: ' + err.message });
  }
});

module.exports = router;
