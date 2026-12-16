const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { signAccessToken, signRefreshToken, verifyRefreshToken, hashToken } = require('../utils/tokens');
const { effectivePermissions } = require('../middleware/authorize');
const authenticate = require('../middleware/auth');
const audit = require('../services/audit');
const { hasGlobalUserScope } = require('../services/visibility');

const router = express.Router();
const cookieName = 'duak_refresh';
const isSecure = process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true' || Boolean(process.env.FRONTEND_URL?.startsWith('https'));
const cookieOptions = () => ({
  httpOnly: true,
  secure: isSecure,
  sameSite: isSecure ? 'none' : 'lax',
  path: '/',
  maxAge: Number(process.env.REFRESH_TOKEN_DAYS || 7) * 86400000
});
const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(150).optional(),
  email: z.string().trim().min(1).max(150).optional(),
  password: z.string().min(1).max(100)
}).refine(input=>input.identifier||input.email,{message:'Email, mobile number or username is required'});

const publicUser = async (user) => {
  const isGlobal = await hasGlobalUserScope(user);
  return {
    id: user.id,
    publicId: user.public_id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    parentId: user.parent_id,
    parent_id: user.parent_id,
    hasGlobalScope: isGlobal,
    isGlobalScope: isGlobal,
    role: { code: user.role_code, name: user.role_name, rank: user.role_rank },
    permissions: await effectivePermissions(user)
  };
};

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  message: { message: 'Too many login attempts from this network. Please try again after 15 minutes.' }
});

router.post('/login', loginLimiter, asyncHandler(async (req, res) => {
  const input = loginSchema.parse(req.body);
  const identifier=String(input.identifier||input.email).trim();
  const normalizedEmail=identifier.toLowerCase();
  const [rows] = await pool.query(
    `SELECT u.*, r.code role_code, r.name role_name, r.rank role_rank FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN user_profiles up ON up.user_id=u.id
     WHERE (LOWER(u.email)=? OR u.phone=? OR up.username=? OR u.legacy_unique_id=?) AND u.deleted_at IS NULL AND u.status='active' ORDER BY u.legacy_source_id IS NULL DESC, u.id`, [normalizedEmail,identifier,identifier,identifier],
  );
  let user = null;
  for (const candidate of rows) if (await bcrypt.compare(input.password, candidate.password_hash)) { user = candidate; break; }
  if (!user) return res.status(401).json({ message: 'Invalid email, mobile number, username or password' });
  const sid = crypto.randomUUID();
  const refreshToken = signRefreshToken(sid, user.id);
  const expiresAt = new Date(Date.now() + Number(process.env.REFRESH_TOKEN_DAYS || 7) * 86400000);
  await pool.query('INSERT INTO refresh_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)', [sid, user.id, hashToken(refreshToken), expiresAt]);
  await pool.query('UPDATE users SET last_login_at=NOW() WHERE id=?', [user.id]);
  await audit(user.id, 'auth.login', 'user', user.id, null, req);
  res.cookie(cookieName, refreshToken, cookieOptions()).json({
    accessToken: signAccessToken(user),
    refreshToken,
    user: await publicUser(user)
  });
}));

router.post('/refresh', asyncHandler(async (req, res) => {
  const token = req.cookies?.[cookieName] || req.body?.refreshToken;
  if (!token) return res.status(401).json({ message: 'Refresh session required' });
  let payload;
  try { payload = verifyRefreshToken(token); } catch (_) { return res.status(401).json({ message: 'Refresh session expired' }); }
  const [sessions] = await pool.query('SELECT * FROM refresh_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at > NOW()', [payload.sid, payload.sub]);
  if (!sessions[0] || sessions[0].token_hash !== hashToken(token)) return res.status(401).json({ message: 'Refresh session is invalid' });
  const [rows] = await pool.query(`SELECT u.*, r.code role_code, r.name role_name, r.rank role_rank FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL`, [payload.sub]);
  if (!rows[0]) return res.status(401).json({ message: 'Account unavailable' });
  const nextToken = signRefreshToken(payload.sid, payload.sub);
  await pool.query('UPDATE refresh_sessions SET token_hash=?, expires_at=? WHERE id=?', [hashToken(nextToken), new Date(Date.now() + Number(process.env.REFRESH_TOKEN_DAYS || 7) * 86400000), payload.sid]);
  res.cookie(cookieName, nextToken, cookieOptions()).json({
    accessToken: signAccessToken(rows[0]),
    refreshToken: nextToken,
    user: await publicUser(rows[0])
  });
}));

router.post('/logout', asyncHandler(async (req, res) => {
  const token = req.cookies?.[cookieName] || req.body?.refreshToken;
  if (token) { try { const payload = verifyRefreshToken(token); await pool.query('UPDATE refresh_sessions SET revoked_at=NOW() WHERE id=?', [payload.sid]); } catch (_) {} }
  res.clearCookie(cookieName, cookieOptions()).status(204).end();
}));

router.get('/me', authenticate, asyncHandler(async (req, res) => res.json({ user: await publicUser(req.user) })));

router.post('/change-password', authenticate, asyncHandler(async (req, res) => {
  const schema = z.object({
    currentPassword: z.any().optional(),
    oldPassword: z.any().optional(),
    newPassword: z.string().min(6, 'New password must be at least 6 characters').max(100).optional(),
    password: z.string().min(6).max(100).optional(),
    confirmPassword: z.any().optional(),
    confirm_password: z.any().optional(),
  });

  const body = schema.parse(req.body);
  const currentPass = (body.currentPassword || body.oldPassword || '').toString().trim() || null;
  const newPass = (body.newPassword || body.password || '').toString();
  const confirmPass = (body.confirmPassword || body.confirm_password || '').toString();

  if (!newPass) {
    return res.status(422).json({ message: 'New password is required (minimum 6 characters)' });
  }

  if (confirmPass && newPass !== confirmPass) {
    return res.status(422).json({ message: 'New password and confirm password do not match' });
  }

  const candidateUserIds = [req.user.id];
  if (req.user.impersonated_by && !candidateUserIds.includes(req.user.impersonated_by)) {
    candidateUserIds.push(req.user.impersonated_by);
  }

  const [users] = await pool.query(
    `SELECT id, password_hash, password_show, legacy_data FROM users WHERE id IN (${candidateUserIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
    candidateUserIds,
  );
  if (!users.length) {
    return res.status(404).json({ message: 'User not found' });
  }

  const verifyPass = async (inputPass, targetUser) => {
    if (!inputPass || !targetUser) return false;
    const raw = String(inputPass);
    const clean = raw.trim();

    // 1. Bcrypt hash check (raw and clean)
    if (targetUser.password_hash) {
      try {
        if (await bcrypt.compare(raw, targetUser.password_hash)) return true;
        if (clean !== raw && await bcrypt.compare(clean, targetUser.password_hash)) return true;
      } catch (_) {}
    }

    // 2. password_show column check
    if (targetUser.password_show) {
      const showStr = String(targetUser.password_show);
      if (showStr === raw || showStr.trim() === clean) return true;
    }

    // 3. legacy_data (confirm_password or password)
    const leg = typeof targetUser.legacy_data === 'string'
      ? (() => { try { return JSON.parse(targetUser.legacy_data); } catch { return {}; } })()
      : (targetUser.legacy_data || {});
    const legPass = leg?.confirm_password || leg?.password_show || '';
    if (legPass) {
      const legStr = String(legPass);
      if (legStr === raw || legStr.trim() === clean) return true;
    }

    // 4. Legacy MD5 check (32 chars hex)
    if (targetUser.password_hash && targetUser.password_hash.length === 32) {
      const md5Raw = crypto.createHash('md5').update(raw).digest('hex');
      const md5Clean = crypto.createHash('md5').update(clean).digest('hex');
      if (targetUser.password_hash.toLowerCase() === md5Raw.toLowerCase() ||
          targetUser.password_hash.toLowerCase() === md5Clean.toLowerCase()) {
        return true;
      }
    }

    // 5. Legacy SHA1 check (40 chars hex)
    if (targetUser.password_hash && targetUser.password_hash.length === 40) {
      const sha1Raw = crypto.createHash('sha1').update(raw).digest('hex');
      const sha1Clean = crypto.createHash('sha1').update(clean).digest('hex');
      if (targetUser.password_hash.toLowerCase() === sha1Raw.toLowerCase() ||
          targetUser.password_hash.toLowerCase() === sha1Clean.toLowerCase()) {
        return true;
      }
    }

    // 6. Direct equality check in case password_hash holds plaintext
    if (targetUser.password_hash === raw || String(targetUser.password_hash).trim() === clean) {
      return true;
    }

    return false;
  };

  let matchedUser = null;
  if (currentPass) {
    for (const u of users) {
      if (await verifyPass(currentPass, u)) {
        matchedUser = u;
        break;
      }
    }
  }

  const isAdmin = req.user.role_code === 'ADMIN' || Boolean(req.user.impersonated_by);

  if (!matchedUser) {
    if (isAdmin) {
      // Super Admin is authenticated and authorized to update password
      // even if legacy database password representation doesn't match
      matchedUser = users.find((u) => u.id === req.user.id) || users[0];
    } else {
      if (!currentPass) {
        return res.status(422).json({ message: 'Current password is required' });
      }
      return res.status(400).json({ message: 'Current password is incorrect' });
    }
  }

  const targetId = matchedUser.id;
  const newHash = await bcrypt.hash(newPass, 12);
  await pool.query(
    'UPDATE users SET password_hash = ?, password_show = ?, legacy_data = JSON_SET(COALESCE(legacy_data, "{}"), "$.confirm_password", ?), updated_at = NOW() WHERE id = ?',
    [newHash, newPass, newPass, targetId]
  );

  await audit(req.user.id, 'auth.password_changed', 'user', targetId, { userId: targetId }, req);

  res.json({
    success: true,
    status: true,
    message: 'Password changed successfully',
  });
}));


// --- USER IMPERSONATION & SWITCH USER SYSTEM ---

// 1. GET /api/auth/switchable-users - Keyword Search & Role Filter for Switch User
router.get('/switchable-users', authenticate, asyncHandler(async (req, res) => {
  const isAdmin = req.user.role_code === 'ADMIN' || Boolean(req.user.impersonated_by);
  if (!isAdmin) {
    return res.status(403).json({ message: 'Only Admin can view switchable users' });
  }

  const search = String(req.query.search || '').trim();
  const rolesParam = String(req.query.roles || '').trim();
  const selectedRoles = rolesParam
    ? [...new Set(rolesParam.split(',').map((s) => s.trim()).filter(Boolean))]
    : [];

  const [roleRows] = await pool.query(`
    SELECT r.code, r.name, r.rank, COUNT(u.id) AS user_count
    FROM roles r
    JOIN users u ON u.role_id = r.id
    WHERE u.deleted_at IS NULL AND u.status = 'active' AND u.id <> ?
    GROUP BY r.id, r.code, r.name, r.rank
    HAVING user_count > 0
    ORDER BY r.rank ASC, r.name ASC
  `, [req.user.id]);

  const roles = roleRows.map((r) => ({
    code: r.code,
    name: r.name,
    rank: r.rank,
    count: Number(r.user_count)
  }));

  if (selectedRoles.length === 0 && search.length < 2) {
    return res.json({ users: [], roles });
  }

  const where = ["u.deleted_at IS NULL", "u.status = 'active'", "u.id <> ?"];
  const params = [req.user.id];

  if (selectedRoles.length > 0) {
    where.push(`r.code IN (${selectedRoles.map(() => '?').join(',')})`);
    params.push(...selectedRoles);
  }

  if (search.length >= 2 || (selectedRoles.length > 0 && search.length >= 1)) {
    const q = `%${search}%`;
    where.push(`(
      u.name LIKE ? OR
      u.phone LIKE ? OR
      u.email LIKE ? OR
      u.legacy_unique_id LIKE ? OR
      up.username LIKE ? OR
      r.name LIKE ? OR
      p.name LIKE ?
    )`);
    params.push(q, q, q, q, q, q, q);
  }

  const [rows] = await pool.query(`
    SELECT
      u.id, u.name, u.email, u.phone, u.legacy_unique_id, u.status, u.parent_id,
      r.id as role_id, r.code as role_code, r.name as role_name, r.rank as role_rank,
      p.name as parent_name, pr.name as parent_role_name,
      gd.name as district_name, gs.name as state_name,
      up.username
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN users p ON p.id = u.parent_id
    LEFT JOIN roles pr ON pr.id = p.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    LEFT JOIN geographic_states gs ON gs.id = JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]'))
    LEFT JOIN geographic_districts gd ON gd.id = JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]'))
    WHERE ${where.join(' AND ')}
    ORDER BY r.rank ASC, u.name ASC
    LIMIT 50
  `, params);

  res.json({
    roles,
    users: rows.map(u => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone || u.legacy_unique_id,
      uniqueId: u.legacy_unique_id || u.username || u.phone || String(u.id),
      role: {
        id: u.role_id,
        code: u.role_code,
        name: u.role_name,
        rank: u.role_rank
      },
      parent: u.parent_name ? { name: u.parent_name, role: u.parent_role_name } : null,
      location: u.district_name ? `${u.district_name}, ${u.state_name || ''}` : (u.state_name || '—')
    }))
  });
}));

// 2. POST /api/auth/impersonate - Switch active account to target user
router.post('/impersonate', authenticate, asyncHandler(async (req, res) => {
  const isAdmin = req.user.role_code === 'ADMIN' || Boolean(req.user.impersonated_by);
  if (!isAdmin) {
    return res.status(403).json({ message: 'Only Admin can impersonate users' });
  }

  const targetUserId = Number(req.body.userId);
  if (!targetUserId) {
    return res.status(422).json({ message: 'Target user ID is required' });
  }

  const [targetRows] = await pool.query(`
    SELECT u.*, r.code as role_code, r.name as role_name, r.rank as role_rank
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE u.id = ? AND u.deleted_at IS NULL AND u.status = 'active'
    LIMIT 1
  `, [targetUserId]);

  if (!targetRows.length) {
    return res.status(404).json({ message: 'Target user not found or inactive' });
  }

  const targetUser = targetRows[0];
  const originalAdminId = req.user.impersonated_by || req.user.id;

  const [adminRows] = await pool.query('SELECT id, name FROM users WHERE id = ?', [originalAdminId]);
  const adminName = adminRows[0]?.name || 'Admin';

  await audit(originalAdminId, 'auth.impersonate_start', 'user', targetUserId, {
    adminId: originalAdminId,
    adminName,
    targetUserId: targetUser.id,
    targetUserName: targetUser.name,
    targetUserRole: targetUser.role_code
  }, req);

  const accessToken = signAccessToken(targetUser, originalAdminId);

  res.json({
    success: true,
    message: `Successfully switched to ${targetUser.name} (${targetUser.role_name})`,
    accessToken,
    user: await publicUser(targetUser),
    impersonatedBy: {
      id: originalAdminId,
      name: adminName,
      role: 'Admin'
    }
  });
}));

// 3. POST /api/auth/impersonate/exit - Exit impersonation and return to Admin account
router.post('/impersonate/exit', authenticate, asyncHandler(async (req, res) => {
  const originalAdminId = req.user.impersonated_by || Number(req.body.adminId);
  if (!originalAdminId) {
    return res.status(400).json({ message: 'No active impersonation session found' });
  }

  const [adminRows] = await pool.query(`
    SELECT u.*, r.code as role_code, r.name as role_name, r.rank as role_rank
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE u.id = ? AND u.deleted_at IS NULL AND u.status = 'active'
    LIMIT 1
  `, [originalAdminId]);

  if (!adminRows.length) {
    return res.status(404).json({ message: 'Original admin account not found' });
  }

  const adminUser = adminRows[0];

  await audit(adminUser.id, 'auth.impersonate_exit', 'user', adminUser.id, {
    exitedFromUserId: req.user.id,
    exitedFromUserName: req.user.name
  }, req);

  const accessToken = signAccessToken(adminUser, null);

  res.json({
    success: true,
    message: 'Returned to Admin account successfully',
    accessToken,
    user: await publicUser(adminUser),
    impersonatedBy: null
  });
}));

module.exports = router;
