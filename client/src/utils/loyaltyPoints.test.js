import {
  checkPointsCover,
  formatPointsBalance,
  pointsToTsh,
  tshToPoints,
} from './loyaltyPoints';

describe('loyalty point value helpers', () => {
  test('converts whole points to TSh and rounds required points up', () => {
    expect(pointsToTsh(3)).toBe(1500);
    expect(tshToPoints(500)).toBe(1);
    expect(tshToPoints(501)).toBe(2);
  });

  test('checks redemption against the available balance', () => {
    expect(checkPointsCover(1000, 2)).toMatchObject({
      ok: true,
      pointsNeeded: 2,
      available: 2,
    });
    expect(checkPointsCover(1001, 2)).toMatchObject({
      ok: false,
      pointsNeeded: 3,
      available: 2,
      shortfall: 1,
    });
  });

  test('formats balances with the unified points term', () => {
    expect(formatPointsBalance(1)).toBe('1 point');
    expect(formatPointsBalance(3)).toBe('3 points');
  });
});
