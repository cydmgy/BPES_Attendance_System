const DOTS = '••••';

function maskUid(uid) {
  const s = String(uid ?? '').trim();
  if (!s) return null;
  return s.length <= 4 ? DOTS : DOTS + s.slice(-4);
}

function maskPhone(phone) {
  const s = String(phone ?? '').trim();
  if (!s) return null;
  return s.length <= 6 ? DOTS : s.slice(0, 2) + DOTS + s.slice(-4);
}

function maskEmail(email) {
  const s = String(email ?? '').trim();
  if (!s) return null;
  const at = s.indexOf('@');
  return at < 1 ? DOTS : s[0] + DOTS + s.slice(at);
}

// LRN and employee ID use the same keep-last-4 rule as the card UID.
const maskLrn = maskUid;

// Staff routes: the admin sees a masked LRN, everyone else (teacher, the student) the full one.
const maskLrnFor = (req, value) => (req.user?.role === 'admin' ? maskLrn(value) : value);

module.exports = { maskUid, maskPhone, maskLrn, maskEmployeeId: maskUid, maskEmail, maskLrnFor };
