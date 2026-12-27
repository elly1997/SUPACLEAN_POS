const db = require('../database/query');
const sessionCache = require('../utils/sessionCache');

const isDev = process.env.NODE_ENV !== 'production';

function applySession(req, sessionUser, sessionBranch) {
  req.user = { ...sessionUser };
  if (sessionBranch) req.branch = { ...sessionBranch };

  // Effective branch is per request: an admin filter must not leak into another user's session.
  if (req.user.role === 'admin') {
    const headerBranch = req.headers['x-branch-id'];
    const queryBranch = req.query.branch_id;
    const bid = headerBranch ? parseInt(headerBranch, 10) : (queryBranch ? parseInt(queryBranch, 10) : null);
    req.effectiveBranchId = (bid != null && !Number.isNaN(bid)) ? bid : null;
  } else {
    req.effectiveBranchId = req.user.branchId || null;
  }
}

function isTruthyFlag(v) {
  return v === true || v === 1 || v === '1' || v === 't' || v === 'true';
}

function sessionFromRow(session) {
  const resolvedBranchId =
    session.user_branch_id != null ? session.user_branch_id : session.branch_id;
  const user = {
    id: session.user_id,
    username: session.username,
    fullName: session.full_name,
    role: session.role,
    branchId: resolvedBranchId != null ? resolvedBranchId : null,
    mustChangePassword: isTruthyFlag(session.must_change_password)
  };
  const branch = resolvedBranchId != null
    ? {
        id: session.branch_table_id ?? resolvedBranchId,
        name: session.branch_name,
        code: session.branch_code,
        branchType: session.branch_branch_type
      }
    : null;
  return { user, branch };
}

// Authentication middleware. Refuses everything until a required password change is done.
function authenticate(req, res, next) {
  authenticateSession(req, res, () => {
    if (req.user.mustChangePassword) {
      return res.status(403).json({
        error: 'You must set a new password before continuing.',
        code: 'PASSWORD_CHANGE_REQUIRED'
      });
    }
    next();
  });
}

// Valid session only: for the change-password route, which has to work while a change is required.
function authenticateSession(req, res, next) {
  const sessionToken = req.headers.authorization?.replace('Bearer ', '');

  if (!sessionToken) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const cached = sessionCache.get(sessionToken);
  if (cached) {
    applySession(req, cached.user, cached.branch);
    return next();
  }

  if (isDev) console.log('Auth middleware: Checking session token');

  (async () => {
    try {
      const session = await db.get(
        `SELECT us.*, u.username, u.full_name, u.role, u.branch_id AS user_branch_id, u.is_active, u.must_change_password,
                b.id AS branch_table_id, b.name AS branch_name, b.code AS branch_code, b.branch_type AS branch_branch_type
         FROM user_sessions us
         JOIN users u ON us.user_id = u.id
         LEFT JOIN branches b ON b.id = COALESCE(us.branch_id, u.branch_id)
         WHERE us.session_token = $1 AND us.expires_at > CURRENT_TIMESTAMP AND COALESCE(u.is_active::int, 0) != 0`,
        [sessionToken]
      );

      if (!session) {
        sessionCache.invalidate(sessionToken);
        if (isDev) console.log('Auth middleware: Invalid or expired session');
        return res.status(401).json({ error: 'Invalid or expired session' });
      }

      if (isDev) console.log('Auth middleware: Session valid for user:', session.username);

      const packed = sessionFromRow(session);
      sessionCache.set(sessionToken, packed);
      applySession(req, packed.user, packed.branch);
      next();
    } catch (err) {
      console.error('Auth middleware: Database error:', err);
      return res.status(500).json({ error: err.message });
    }
  })();
}

// Role-based authorization middleware
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    next();
  };
}

// Branch access check (users can only access their branch's data unless admin)
function requireBranchAccess() {
  return (req, res, next) => {
    if (isDev) {
      console.log('requireBranchAccess: Checking access for user:', req.user?.username, 'role:', req.user?.role);
    }
    if (!req.user) {
      if (isDev) console.log('requireBranchAccess: No user found');
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Admin can access all branches
    if (req.user.role === 'admin') {
      if (isDev) console.log('requireBranchAccess: Admin user, allowing access');
      return next();
    }

    // Other users must have a branch assigned
    if (!req.user.branchId) {
      if (isDev) console.log('requireBranchAccess: User has no branch assigned');
      return res.status(403).json({ error: 'No branch assigned' });
    }

    if (isDev) console.log('requireBranchAccess: User has branch, allowing access');
    next();
  };
}

// Cleaning services: only admin or branches with cleaning_services feature
function requireCleaningAccess() {
  return requireBranchFeature('cleaning_services');
}

/**
 * Require that the user's branch has the given feature enabled (admin bypasses).
 * Use after authenticate. Use for routes that must respect admin-configured branch privileges.
 */
function requireBranchFeature(featureKey) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.role === 'admin') {
      return next();
    }
    if (!req.user.branchId) {
      return res.status(403).json({ error: 'This feature is not available for your account.' });
    }
    try {
      const row = await db.get(
        'SELECT 1 FROM branch_features WHERE branch_id = $1 AND feature_key = $2 AND is_enabled = true',
        [req.user.branchId, featureKey]
      );
      if (row) {
        return next();
      }
      res.status(403).json({ error: 'This feature is not enabled for your branch. Contact your administrator.' });
    } catch (err) {
      console.error('requireBranchFeature:', err);
      res.status(500).json({ error: err.message });
    }
  };
}

/** Require at least one of the given branch features (admin bypasses). */
function requireBranchFeatureAny(...featureKeys) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.role === 'admin') {
      return next();
    }
    if (!req.user.branchId) {
      return res.status(403).json({ error: 'This feature is not available for your account.' });
    }
    try {
      for (const key of featureKeys) {
        const row = await db.get(
          'SELECT 1 FROM branch_features WHERE branch_id = $1 AND feature_key = $2 AND is_enabled = true',
          [req.user.branchId, key]
        );
        if (row) return next();
      }
      res.status(403).json({ error: 'This feature is not enabled for your branch. Contact your administrator.' });
    } catch (err) {
      console.error('requireBranchFeatureAny:', err);
      res.status(500).json({ error: err.message });
    }
  };
}
/**
 * Require receipt access (any authenticated user can access receipts).
 * Use after authenticate.
 */
function requireReceiptAccess() {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    next();
  };
}

module.exports = {
  authenticate,
  authenticateSession,
  requireRole,
  requireBranchAccess,
  requireCleaningAccess,
  requireBranchFeature,
  requireBranchFeatureAny,
  requireReceiptAccess,
};

