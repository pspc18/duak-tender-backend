const pool = require('../config/db');
const { hasGlobalUserScope } = require('../services/visibility');

async function effectivePermissions(user) {
  if (user.role_code === 'ADMIN' || (await hasGlobalUserScope(user))) return ['*'];
  const [overrides] = await pool.query(
    'SELECT permission_key, allowed FROM user_permission_overrides WHERE user_id = ?', [user.id],
  );
  const overrideMap = new Map(overrides.map((item) => [item.permission_key, Boolean(item.allowed)]));
  const [defaults] = await pool.query('SELECT permission_key FROM role_permissions WHERE role_id = ?', [user.role_id]);
  const keys = new Set(defaults.map((item) => item.permission_key));
  for (const [key, allowed] of overrideMap) allowed ? keys.add(key) : keys.delete(key);
  return [...keys];
}

const authorize = (permission) => async (req, res, next) => {
  try {
    const permissions = await effectivePermissions(req.user);
    req.permissions = permissions;
    // Keep the resolved set on the request user as well. Shared visibility
    // services receive this object and can apply module-level full-data scope.
    req.user.permissions = permissions;
    req.user.full_data_access = permission.endsWith('.view') || permission === 'billing.ledger' || permission === 'serials.track';
    if (permissions.includes('*') || permissions.includes(permission)) return next();
    return res.status(403).json({ message: `Permission denied: ${permission}` });
  } catch (error) { return next(error); }
};

const authorizeAny = (requestedPermissions) => async (req, res, next) => {
  try {
    const permissions = await effectivePermissions(req.user);
    req.permissions = permissions;
    req.user.permissions = permissions;
    req.user.full_data_access = requestedPermissions.some((permission) => permission.endsWith('.view'));
    if (permissions.includes('*') || requestedPermissions.some((permission) => permissions.includes(permission))) return next();
    return res.status(403).json({ message: `Permission denied: ${requestedPermissions.join(' or ')}` });
  } catch (error) { return next(error); }
};

module.exports = { authorize, authorizeAny, effectivePermissions };
