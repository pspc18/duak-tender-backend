// Image / document links for the mobile app.
//
// Problem this solves: the app received raw `/uploads/...` links. Those break when
//   - the file lives in a legacy folder (LeadAttachments/, storage/app/public/ …) that the
//     static /uploads route does not serve – the backend finds it, the URL gives 404;
//   - the server sits behind nginx and builds an `http://` link – Android blocks clear-text http.
// The app then only showed "Uploaded" with an empty preview.
//
// Now every file link for the app is a signed URL served by /api/mobile-file/<sig>/<path>,
// which resolves legacy folders the same way the web panel does and always uses the public origin.

const crypto = require('crypto');
const path = require('path');
const { normalizeUploadPath, resolveUploadPath } = require('./storage');

const SECRET = process.env.MOBILE_FILE_SECRET || process.env.JWT_ACCESS_SECRET || 'duak-default-jwt-access-secret-fallback-key-2026';

const sign = (relPath) => crypto.createHmac('sha256', SECRET).update(`mobile-file:${relPath}`).digest('hex').slice(0, 32);

const isLocalHost = (host) => /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?)/i.test(String(host || ''));

function publicOrigin(req) {
  if (process.env.PUBLIC_API_ORIGIN) return process.env.PUBLIC_API_ORIGIN.replace(/\/+$/, '');
  const host = req.get('x-forwarded-host') || req.get('host');
  // a real domain is always served over https (the app itself calls https://…)
  const proto = req.secure || !isLocalHost(host) ? 'https' : req.protocol;
  return `${proto}://${host}`;
}

// value: "/uploads/leads/5/a.jpg", "leads/5/a.jpg", "LeadAttachments/x.jpg" or a full URL of this server
function mobileFileUrl(req, value) {
  if (!value) return null;
  const raw = String(value);
  if (/^https?:\/\//i.test(raw) && !/\/uploads\/|\/storage\//i.test(raw)) return raw; // external link
  const rel = normalizeUploadPath(raw);
  if (!rel) return null;
  // The path goes in the query string on purpose: the live nginx has a rule for URLs ENDING in
  // .jpg/.png/.pdf that serves them from disk (and returns 404) before they reach the API.
  return `${publicOrigin(req)}/api/mobile-file/${sign(rel)}?p=${encodeURIComponent(rel)}`;
}

// GET /api/mobile-file/:sig?p=<path>   (also accepts the older /api/mobile-file/:sig/<path>)
// No login needed – the signature is the permission.
function serveMobileFile(req, res) {
  let raw = typeof req.query?.p === 'string' ? req.query.p : '';
  if (!raw && req.params.path) {
    const parts = Array.isArray(req.params.path) ? req.params.path : String(req.params.path).split('/');
    raw = parts.map((p) => { try { return decodeURIComponent(p); } catch { return p; } }).join('/');
  }
  const rel = normalizeUploadPath(raw);
  if (!rel || req.params.sig !== sign(rel)) return res.status(403).json({ message: 'Invalid file link' });
  const file = resolveUploadPath(rel);
  if (!file) return res.status(404).json({ message: 'File not found' });
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.sendFile(file, { dotfiles: 'deny' }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode === 404 || err.code === 'ENOENT' ? 404 : 500).json({ message: 'File not found' });
  });
}

module.exports = { mobileFileUrl, serveMobileFile, publicOrigin, sign, path };
