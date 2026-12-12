// Self-service password changes are limited to once per COOLDOWN_DAYS. Admins are exempt.
const COOLDOWN_DAYS = 7;

// End of the cooldown if still running, else null (never changed, over, or invalid date).
function cooldownEnd(changedAt, now = new Date()) {
  if (!changedAt) return null;
  const t = new Date(changedAt).getTime();
  if (Number.isNaN(t)) return null;
  const end = new Date(t + COOLDOWN_DAYS * 86400000);
  return end > now ? end : null;
}

// null = allowed, a Date = blocked until then.
function canChange(isAdmin, changedAt, now = new Date()) {
  return isAdmin ? null : cooldownEnd(changedAt, now);
}

function formatCooldownDate(d) {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }).format(d);
}

module.exports = { COOLDOWN_DAYS, cooldownEnd, canChange, formatCooldownDate };
