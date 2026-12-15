// Per-session response sealing: AES-256-GCM, key derived from the token secret + identity + login moment.
const crypto = require('crypto');
const { getSecret } = require('./token');

function deriveKey(c) {
  const id = c.id || c.student_id || c.instructor_id || c.username;
  return crypto.createHmac('sha256', getSecret()).update(`enc:${id}:${c.auth_time ?? c.iat}`).digest();
}

function sealBody(key, value) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]);
  return { enc: 1, iv: iv.toString('base64'), data: ct.toString('base64') };
}

function openBody(key, body) {
  const raw = Buffer.from(body.data, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(body.iv, 'base64'));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8'));
}

// Use after auth. Only 2xx bodies are sealed; errors stay plain JSON.
function seal(req, res, next) {
  const json = res.json.bind(res);
  res.json = body => json(res.statusCode < 400 ? sealBody(deriveKey(req.user), body) : body);
  next();
}

module.exports = { deriveKey, sealBody, openBody, seal };
