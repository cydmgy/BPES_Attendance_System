// Opens sealed API responses (AES-256-GCM, see backend/src/utils/seal.js); window.BpesSeal, also exported for node tests.
(function (root) {
  const subtle = (globalThis.crypto || require('node:crypto').webcrypto).subtle;
  const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

  const isSealed = body => !!body && body.enc === 1;

  // Rejects on a wrong key or changed data (GCM tag check).
  async function open(keyB64, body) {
    const key = await subtle.importKey('raw', bytes(keyB64), 'AES-GCM', false, ['decrypt']);
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: bytes(body.iv) }, key, bytes(body.data));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  const api = { open, isSealed };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BpesSeal = api;
})(typeof window !== 'undefined' ? window : globalThis);
