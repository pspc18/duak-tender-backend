const fs = require('fs');
const path = require('path');

const uploadRoot = path.resolve(__dirname, '../../uploads');
const legacyUploadRoots = [
  process.env.LEGACY_UPLOAD_ROOT,
  path.resolve(__dirname, '../../storage/app/public'),
  path.resolve(__dirname, '../../../storage/app/public'),
].filter(Boolean).map(value => path.resolve(value));
const directoryAliases = new Map([
  ['user', ['User', 'users']],
  ['users', ['users', 'User']],
  ['leadattachments', ['LeadAttachments', 'leads']],
  ['leads', ['leads', 'LeadAttachments', 'LeadBankAttachments', 'installation', 'documents']],
  ['leadbankattachments', ['LeadBankAttachments', 'leads']],
  ['installation', ['installation', 'leads']],
  ['documents', ['documents', 'leads']],
  ['setting', ['Setting', 'settings']],
  ['settings', ['settings', 'Setting']],
  ['ticket', ['Ticket', 'tickets']],
  ['tickets', ['tickets', 'Ticket']],
]);

function normalizeUploadPath(value) {
  if (!value) return null;
  let normalized = String(value).trim().replace(/\\/g, '/');
  try {
    if (/^https?:\/\//i.test(normalized)) normalized = new URL(normalized).pathname;
  } catch (_) {}
  try { normalized = decodeURIComponent(normalized); } catch (_) {}
  normalized = normalized.replace(/^\/+/, '');
  for (const prefix of ['storage/app/public/', 'public/storage/', 'public/uploads/', 'uploads/']) {
    const index = normalized.toLowerCase().indexOf(prefix.toLowerCase());
    if (index >= 0) { normalized = normalized.slice(index + prefix.length); break; }
  }
  normalized = normalized.replace(/^\/+/, '');
  if (!normalized || normalized.split('/').some(part => part === '..')) return null;
  return normalized;
}

function resolveUploadPath(value) {
  const relative = normalizeUploadPath(value);
  if (!relative) return null;
  const roots = [uploadRoot, ...legacyUploadRoots];
  const parts = relative.split('/');
  const first = parts[0] || '';
  const variants = directoryAliases.get(first.toLowerCase()) || [first];
  const relativeVariants = [...new Set(variants.map(folder => [folder, ...parts.slice(1)]))];
  const candidates = [];
  for (const root of roots) {
    for (const variant of relativeVariants) {
      const resolved = path.resolve(root, ...variant);
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) candidates.push(resolved);
    }
  }
  const existing = candidates.find(candidate => fs.existsSync(candidate));
  return existing || candidates[0] || null;
}

function uploadExists(value) {
  const resolved = resolveUploadPath(value);
  return Boolean(resolved && fs.existsSync(resolved));
}

function publicUploadUrl(value) {
  const relative = normalizeUploadPath(value);
  return relative ? `/uploads/${relative.split('/').map(encodeURIComponent).join('/')}` : null;
}

function absoluteUploadUrl(req, value) {
  const publicPath = publicUploadUrl(value);
  return publicPath ? `${req.protocol}://${req.get('host')}${publicPath}` : null;
}

function relativeUploadPath(absolutePath) {
  const resolved = path.resolve(absolutePath);
  if (!(resolved === uploadRoot || resolved.startsWith(`${uploadRoot}${path.sep}`))) return null;
  return path.relative(uploadRoot, resolved).split(path.sep).join('/');
}

module.exports = { uploadRoot, normalizeUploadPath, resolveUploadPath, uploadExists, publicUploadUrl, absoluteUploadUrl, relativeUploadPath };
