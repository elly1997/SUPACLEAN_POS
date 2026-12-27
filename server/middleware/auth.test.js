const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');

// In-memory stand-in for the database, installed before anything loads the real one.
const user = { id: 7, username: 'cashier', full_name: 'Cashier', role: 'cashier', branch_id: 3, is_active: 1 };
const sessions = new Map();
const db = {
  async get(sql, params) {
    if (/FROM user_sessions/.test(sql)) {
      if (!sessions.has(params[0])) return null;
      // Only return the flag when the query asks for it, as a real database would.
      const row = { user_id: user.id, username: user.username, full_name: user.full_name, role: user.role, user_branch_id: 3 };
      if (/u\.must_change_password/.test(sql)) row.must_change_password = user.must_change_password;
      return row;
    }
    if (/FROM users/.test(sql)) return { ...user };
    if (/FROM branches/.test(sql)) return { id: 3, name: 'Branch 3' };
    throw new Error(`Unexpected SQL: ${sql}`);
  },
  async run(sql, params) {
    await new Promise((r) => setTimeout(r, 15)); // a slow write must still land before the session is usable
    if (/INSERT INTO user_sessions/.test(sql)) sessions.set(params[1], true);
    if (/must_change_password = TRUE/.test(sql)) user.must_change_password = true;
    if (/must_change_password = FALSE/.test(sql)) {
      user.password_hash = params[0];
      user.must_change_password = false;
    }
    return { changes: 1 };
  },
};
const dbPath = require.resolve('../database/query');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };

const { authenticate } = require('./auth');
const sessionCache = require('../utils/sessionCache');

const app = express();
app.use(express.json());
app.use('/api/auth', require('../routes/auth'));
app.get('/api/orders', authenticate, (req, res) => res.json({ ok: true }));

let server;
let base;
test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => server.close());

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function signIn(password, flagged) {
  user.password_hash = await bcrypt.hash(password, 4);
  user.must_change_password = flagged;
  const res = await call('POST', '/auth/login', null, { username: 'cashier', password });
  assert.equal(res.status, 200);
  return res.body.sessionToken;
}

test('a normal user is not affected', async () => {
  const token = await signIn('Strong-pass-1', false);
  assert.equal((await call('GET', '/orders', token)).status, 200);
});

test('a flagged user can only change the password, verify or log out', async () => {
  const token = await signIn('Temp-pass-1', true);

  const blocked = await call('GET', '/orders', token);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');

  const verify = await call('GET', '/auth/verify', token);
  assert.equal(verify.status, 200);
  assert.equal(verify.body.user.mustChangePassword, true);

  const changed = await call('POST', '/auth/change-password', token, {
    current_password: 'Temp-pass-1',
    new_password: 'Better-pass-2',
  });
  assert.equal(changed.status, 200);
  assert.equal((await call('GET', '/orders', token)).status, 200, 'same session works straight away');
});

test('signing in with a weak default password is blocked from the first request', async () => {
  const token = await signIn('admin123', false);
  assert.equal((await call('GET', '/orders', token)).status, 403);
});

test('a session that is already cached is blocked once the user is flagged', async () => {
  const token = await signIn('Strong-pass-1', false);
  assert.equal((await call('GET', '/orders', token)).status, 200);
  user.must_change_password = true;
  sessionCache.invalidateUser(user.id); // what PUT /users/:id does
  assert.equal((await call('GET', '/orders', token)).status, 403);
  assert.equal((await call('POST', '/auth/logout', token)).status, 200);
});

test('missing and unknown sessions still get 401', async () => {
  assert.equal((await call('GET', '/orders')).status, 401);
  assert.equal((await call('GET', '/orders', 'nope')).status, 401);
});
