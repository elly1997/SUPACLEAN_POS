const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCoupon } = require('./coupons');

function createCouponClient(coupon) {
  return {
    queries: [],
    async query(sql, params) {
      this.queries.push({ sql, params });
      if (sql.includes('SELECT id, code')) {
        return { rows: coupon ? [{ ...coupon }] : [] };
      }
      if (sql.includes('UPDATE coupons SET used_count')) {
        return { rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in coupon test: ${sql}`);
    },
  };
}

test('revalidates a coupon and increments usage through the supplied transaction', async () => {
  const client = createCouponClient({
    id: 8,
    code: 'SAVE10',
    type: 'percent',
    value: 10,
    min_order_amount: 20000,
    max_uses: 2,
    used_count: 1,
    is_active: true,
    branch_id: 3,
  });

  const result = await validateCoupon({
    code: 'save10',
    subtotal: 30000,
    branchId: 3,
    client,
    increment: true,
  });

  assert.equal(result.valid, true);
  assert.equal(result.discount_amount, 3000);
  assert.equal(result.coupon.id, 8);
  assert.equal(client.queries.length, 2);
  assert.match(client.queries[0].sql, /FOR UPDATE/);
  assert.match(client.queries[1].sql, /UPDATE coupons SET used_count/);
});

test('validates coupons without locking or consuming a use when increment is disabled', async () => {
  const client = createCouponClient({
    id: 8,
    code: 'SAVE10',
    type: 'percent',
    value: 10,
    min_order_amount: 20000,
    max_uses: 2,
    used_count: 0,
    is_active: true,
    branch_id: 3,
  });

  const result = await validateCoupon({
    code: 'SAVE10',
    subtotal: 30000,
    branchId: 3,
    client,
    increment: false,
  });

  assert.equal(result.valid, true);
  assert.doesNotMatch(client.queries[0].sql, /FOR UPDATE/);
  assert.equal(client.queries.length, 1);
});

test('rejects coupons scoped to a different branch without consuming a use', async () => {
  const client = createCouponClient({
    id: 8,
    code: 'SAVE10',
    type: 'percent',
    value: 10,
    min_order_amount: 20000,
    max_uses: 2,
    used_count: 0,
    is_active: true,
    branch_id: 3,
  });

  const result = await validateCoupon({
    code: 'SAVE10',
    subtotal: 30000,
    branchId: 4,
    client,
    increment: true,
  });

  assert.deepEqual(result, { valid: false, error: 'This coupon is not valid at this branch' });
  assert.equal(client.queries.length, 1);
});

test('rejects branch-scoped coupons when the order has no branch', async () => {
  const client = createCouponClient({
    id: 8,
    code: 'SAVE10',
    type: 'percent',
    value: 10,
    min_order_amount: 20000,
    max_uses: 2,
    used_count: 0,
    is_active: true,
    branch_id: 3,
  });

  const result = await validateCoupon({
    code: 'SAVE10',
    subtotal: 30000,
    client,
    increment: true,
  });

  assert.deepEqual(result, { valid: false, error: 'This coupon is not valid at this branch' });
  assert.equal(client.queries.length, 1);
});
