const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// Replace the database before the routes load it: these tests never touch real data.
const settings = new Map();
const dbPath = require.resolve('../database/query');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    all: async () => [],
    get: async (sql, [key]) => (settings.has(key) ? { id: 1, setting_value: settings.get(key) } : null),
    run: async (sql, params) => {
      if (sql.startsWith('INSERT')) settings.set(params[0], params[1]);
      else settings.set(params[1], params[0]);
    },
  },
};
const router = require('./reportInsights');

async function request(role, method, path, body) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: 1, role, branchId: role === 'admin' ? null : 1 };
    next();
  });
  app.use(router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test('every report answers with no data at all', async () => {
  for (const path of ['/summary', '/retention', '/stock', '/stock/receipts', '/credit', '/expense-insight', '/expense-insight/statement?category=lunch', '/expense-insight/statement?category=lunch&month=all', '/banking?start_date=2026-01-01&end_date=2026-01-31']) {
    const res = await request('admin', 'GET', path);
    assert.equal(res.status, 200, path);
  }
});

test('cashiers cannot open the decision reports', async () => {
  for (const path of ['/summary', '/retention', '/stock', '/stock/receipts', '/credit', '/expense-insight', '/expense-insight/statement?category=lunch', '/banking']) {
    assert.equal((await request('cashier', 'GET', path)).status, 403, path);
  }
});

test('an expense statement needs an expense', async () => {
  assert.equal((await request('admin', 'GET', '/expense-insight/statement')).status, 400);
});

test('only an admin can see the manager scorecard', async () => {
  assert.equal((await request('admin', 'GET', '/performance')).status, 200);
  assert.equal((await request('manager', 'GET', '/performance')).status, 403);
  assert.equal((await request('cashier', 'GET', '/performance')).status, 403);
});

test('the items report rejects bad periods and cashiers', async () => {
  const period = '/items?start_date=2026-01-01&end_date=2026-01-31';
  assert.equal((await request('admin', 'GET', period)).status, 200);
  assert.equal((await request('cashier', 'GET', period)).status, 403);
  assert.equal((await request('admin', 'GET', '/items')).status, 400);
  assert.equal((await request('admin', 'GET', '/items?start_date=2026-02-01&end_date=2026-01-01')).status, 400);
});

test('banking rejects missing, reversed and over-long periods', async () => {
  assert.equal((await request('admin', 'GET', '/banking')).status, 400);
  assert.equal((await request('admin', 'GET', '/banking?start_date=2026-02-01&end_date=2026-01-01')).status, 400);
  assert.equal((await request('admin', 'GET', '/banking?start_date=2024-01-01&end_date=2026-01-01')).status, 400);
});

test('only an admin can change how an expense is treated, and changes add up', async () => {
  const put = (role, body) => request(role, 'PUT', '/expense-insight/class', body);
  assert.equal((await put('manager', { category: 'Lunch', class: 'pause' })).status, 403);
  assert.equal(settings.size, 0);
  assert.equal((await put('admin', { category: 'Lunch', class: 'delete' })).status, 400);
  assert.equal((await put('admin', { category: ' Lunch ', class: 'pause' })).status, 200);
  assert.equal((await put('admin', { category: 'Car Fuel', class: 'protect' })).status, 200);
  assert.deepEqual(JSON.parse(settings.get('reports_expense_classes')), { lunch: 'pause', 'car fuel': 'protect' });
});
