// Trimmed string within min..max. undefined = optional and empty, null = invalid.
function cleanStr(v, { min = 1, max, optional = false } = {}) {
  if (optional && (v === undefined || v === null || v === '')) return undefined;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (optional && s === '') return undefined;
  return s.length >= min && s.length <= max ? s : null;
}

// Integer (or digit-only string) within min..max. undefined = optional and empty, null = invalid.
function cleanInt(v, { min, max, optional = false } = {}) {
  if (optional && (v === undefined || v === null || (typeof v === 'string' && v.trim() === ''))) return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const ID_RE = /^[A-Za-z0-9]{1,20}$/;
const LRN_RE = /^[A-Za-z0-9-]{1,20}$/;
const PHONE_RE = /^(?=.*\d)[0-9+\-() ]{1,20}$/;

module.exports = { cleanStr, cleanInt, ID_RE, LRN_RE, PHONE_RE };
