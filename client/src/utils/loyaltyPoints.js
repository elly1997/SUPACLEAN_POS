/** Client mirror of server LOYALTY_CONFIG (1 point / TSh 20,000 paid cash per single receipt). */
export const POINT_EARN_SPEND_TSH = 20000;
export const POINT_REDEEM_MIN = 1;
export const POINT_VALUE_TSH = 500;
export const POINT_REDEEM_STEP = 1;
/** Discount may cover the full ticket; never more than subtotal. */
export const POINT_MAX_PERCENT_OF_TICKET = 1;

/** What a redemption pays for. `onReceipt` purposes reduce the receipt total. */
export const REDEEM_PURPOSES = [
  { key: 'discount', label: 'Discount on receipt', valueLabel: 'Discount amount (TSh)', onReceipt: true },
  { key: 'delivery', label: 'Free pickup / delivery', valueLabel: 'Pickup / delivery cost (TSh)', onReceipt: false },
  { key: 'service', label: 'Other service (e.g. blanket cleaning)', valueLabel: 'Service price (TSh)', onReceipt: true },
];

export const redeemPurposeInfo = (key) => REDEEM_PURPOSES.find((p) => p.key === key) || REDEEM_PURPOSES[0];

export function pointsToTsh(points) {
  const n = Math.floor(Number(points) || 0);
  if (n <= 0) return 0;
  return n * POINT_VALUE_TSH;
}

/** Points needed to cover a TSh value (rounded up to a whole point). */
export function tshToPoints(valueTsh) {
  const v = Math.round(Number(valueTsh) || 0);
  if (v <= 0) return 0;
  return Math.ceil(v / POINT_VALUE_TSH);
}

/**
 * Check whether a wallet can cover a TSh value.
 * Returns { ok, pointsNeeded, available, maxValueTsh, shortfall, error }.
 */
export function checkPointsCover(valueTsh, availablePoints) {
  const pointsNeeded = tshToPoints(valueTsh);
  const available = Math.max(0, Math.floor(Number(availablePoints) || 0));
  const maxValueTsh = pointsToTsh(available);
  if (pointsNeeded <= 0) {
    return { ok: false, pointsNeeded, available, maxValueTsh, shortfall: 0, error: 'Enter an amount (TSh)' };
  }
  if (pointsNeeded > available) {
    return {
      ok: false,
      pointsNeeded,
      available,
      maxValueTsh,
      shortfall: pointsNeeded - available,
      error: `Not enough loyalty points: TSh ${Math.round(valueTsh).toLocaleString()} needs ${pointsNeeded} point${pointsNeeded === 1 ? '' : 's'}, customer has ${available} (worth TSh ${maxValueTsh.toLocaleString()})`,
    };
  }
  return { ok: true, pointsNeeded, available, maxValueTsh, shortfall: 0, error: '' };
}

export function formatPointsBalance(points) {
  const n = Math.max(0, Math.floor(Number(points) || 0));
  return `${n} point${n === 1 ? '' : 's'}`;
}
