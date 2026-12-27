import { syncCacheKey } from './syncCache';

const signIn = (user, selectedBranchId) => {
  localStorage.clear();
  localStorage.setItem('sessionUser', JSON.stringify(user));
  if (selectedBranchId != null) localStorage.setItem('selectedBranchId', String(selectedBranchId));
};
const admin = { id: 1, role: 'admin', branchId: null };

test('admin copies are separate per selected branch and for all branches', () => {
  signIn(admin, 1);
  const one = syncCacheKey('expenses', { start_date: '2026-12-27' });
  signIn(admin, 2);
  const two = syncCacheKey('expenses', { start_date: '2026-12-27' });
  signIn(admin);
  const all = syncCacheKey('expenses', { start_date: '2026-12-27' });
  expect(new Set([one, two, all]).size).toBe(3);
});

test('copies are separate per user, date and filter', () => {
  signIn({ id: 5, role: 'cashier', branchId: 3 });
  const base = syncCacheKey('expenses', { start_date: '2026-12-27' });
  expect(syncCacheKey('expenses', { start_date: '2026-12-26' })).not.toBe(base);
  expect(syncCacheKey('expenses', { start_date: '2026-12-27', category: 'Lunch' })).not.toBe(base);
  signIn({ id: 6, role: 'cashier', branchId: 3 });
  expect(syncCacheKey('expenses', { start_date: '2026-12-27' })).not.toBe(base);
});

test('staff use their own branch even if an admin left one selected on the device', () => {
  signIn({ id: 5, role: 'cashier', branchId: 3 });
  const clean = syncCacheKey('customers');
  signIn({ id: 5, role: 'cashier', branchId: 3 }, 9);
  expect(syncCacheKey('customers')).toBe(clean);
});

test('order and empty filters do not matter; the price list is shared across branches', () => {
  signIn(admin, 1);
  expect(syncCacheKey('orders', { b: 1, a: 2, c: '', d: undefined })).toBe(syncCacheKey('orders', { a: '2', b: '1' }));
  const items = syncCacheKey('items');
  signIn(admin, 2);
  expect(syncCacheKey('items')).toBe(items);
});
