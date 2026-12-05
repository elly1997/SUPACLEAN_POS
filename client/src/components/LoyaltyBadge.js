import React from 'react';
import { formatPointsBalance, POINT_VALUE_TSH } from '../utils/loyaltyPoints';
import './LoyaltyBadge.css';

const TIER_LABELS = {
  bronze: 'Bronze',
  silver: 'Silver',
  gold: 'Gold',
  platinum: 'Platinum',
  vip: 'VIP',
};

/**
 * Compact loyalty tier badge — shows points (1 point / TSh 20,000 paid cash per receipt).
 */
export default function LoyaltyBadge({
  tier,
  points,
  yearPoints,
  showPoints = true,
  size = 'sm',
  className = '',
}) {
  const rawTier = String(tier || 'Bronze').trim() || 'Bronze';
  const tierKey = rawTier.toLowerCase();
  const label = TIER_LABELS[tierKey] || rawTier;
  const pts = Number(points);
  const pointsLabel = Number.isFinite(pts) ? Math.max(0, Math.floor(pts)) : 0;
  const yr = Number(yearPoints);
  const yearNote =
    yearPoints != null && Number.isFinite(yr)
      ? ` · ${Math.max(0, Math.floor(yr))} earned in ${new Date().getFullYear()}`
      : '';

  return (
    <span
      className={`loyalty-badge loyalty-badge--${size} loyalty-badge--${tierKey} ${className}`.trim()}
      title={`${label} · ${formatPointsBalance(pointsLabel)}${yearNote} (1 point = TSh ${POINT_VALUE_TSH.toLocaleString()} redeem)`}
    >
      <span className="loyalty-badge__tier">{label}</span>
      {showPoints && (
        <span className="loyalty-badge__points">
          {pointsLabel} pts
        </span>
      )}
    </span>
  );
}
