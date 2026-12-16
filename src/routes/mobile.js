const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const authenticate = require('../middleware/auth');
const { effectivePermissions } = require('../middleware/authorize');
const { signAccessToken, signMobileAccessToken, signRefreshToken, hashToken } = require('../utils/tokens');
const { normalizeUploadPath } = require('../services/storage');
const { mobileFileUrl: absoluteUploadUrl, serveMobileFile } = require('../services/mobileFiles');
const { withGeoStamp } = require('../services/geoStamp');
const { servedStates, servedDistricts, servedCities } = require('../services/servedGeography');
const audit = require('../services/audit');
const { visibleUserIds } = require('../services/visibility');
const { WORKFLOW_STAGES } = require('../services/workflowStages');
const compat = require('../services/mobileCompatibility');

const router = express.Router();

// The React Native app still uses the role IDs from the Laravel application.
// Keep those IDs at the mobile API boundary while the Node database remains
// free to use its own normalized role primary keys.
// Role ids the mobile app understands. New hierarchy roles get ids that do not clash with
// the app's legacy checks (4 = Banker, 6/8 = Installer, 13/16 = Customer).
const MOBILE_ROLE_ID_BY_CODE = Object.freeze({
  ADMIN: 1,
  STATE_DISTRIBUTOR: 2,
  DISTRICT_DISTRIBUTOR: 3,
  RM: 5,
  INSTALLER: 8,
  BANKER: 9,
  DEALER: 10,
  SUPERVISOR: 11,
  EMPLOYEE: 12,
  CLIENT: 13,
  SUPPLIER: 14,
});
const roleCodeOf = (user) => String(user?.role_code || user?.role?.code || '').toUpperCase();
const ROLE_LABELS = Object.freeze({
  ADMIN: 'Admin', STATE_DISTRIBUTOR: 'Circle', DISTRICT_DISTRIBUTOR: 'Circle', DEALER: 'Division', RM: 'Sub Division',
  SUPERVISOR: 'Feeder', INSTALLER: 'Installer', BANKER: 'Banker', EMPLOYEE: 'Employee', CLIENT: 'Customer', SUPPLIER: 'Supplier',
});

const MOBILE_ROLE_CODE_BY_ID = Object.freeze(
  Object.fromEntries(Object.entries(MOBILE_ROLE_ID_BY_CODE).map(([code, id]) => [id, code]))
);

// Login role picker of the mobile app → backend role codes.
// Circle can be a State or District Circle user.
const MOBILE_LOGIN_ROLE_GROUPS = Object.freeze({
  CIRCLE: ['STATE_DISTRIBUTOR', 'DISTRICT_DISTRIBUTOR'],
  DIVISION: ['DEALER'],
  SUB_DIVISION: ['RM'],
  FEEDER: ['SUPERVISOR'],
  INSTALLER: ['INSTALLER'],
  CUSTOMER: ['CLIENT'],
  BANKER: ['BANKER'],
  ADMIN: ['ADMIN'],
});

// Returns the allowed role codes for a login request, [] = any role, null = unknown role.
function requestedLoginRoleCodes(body = {}) {
  const roleKey = String(body.role_code ?? body.roleCode ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (roleKey) {
    if (MOBILE_LOGIN_ROLE_GROUPS[roleKey]) return MOBILE_LOGIN_ROLE_GROUPS[roleKey];
    // a backend role code sent directly (e.g. "DEALER")
    const direct = Object.values(MOBILE_LOGIN_ROLE_GROUPS).flat();
    return direct.includes(roleKey) ? [roleKey] : null;
  }
  const roleId = body.role_id;
  if (roleId == null || roleId === '') return [];
  const legacyCode = MOBILE_ROLE_CODE_BY_ID[Number(roleId)]; // older app versions
  return legacyCode ? [legacyCode] : null;
}

// Feeder users follow /permissions like every other role (same rule as the web panel):
// each handler checks the workflow.stage.* / leads.create / leads.edit permission itself.
const forbidFeederMutation = (_req, _res, next) => next();

function mobileRoleId(user) {
  return MOBILE_ROLE_ID_BY_CODE[roleCodeOf(user)] || Number(user.role_id);
}

// Multer storage for documents and tickets
const uploadRoot = path.join(__dirname, '../../uploads');
const docUploadDir = path.join(uploadRoot, 'documents');
const ticketUploadDir = path.join(uploadRoot, 'tickets');
const installationUploadDir = path.join(uploadRoot, 'installation');
const leadUploadRoot = path.join(uploadRoot, 'leads');

[docUploadDir, ticketUploadDir, installationUploadDir, leadUploadRoot].forEach(dir => {
  fs.mkdirSync(dir, { recursive: true });
});

// withGeoStamp: photos captured/picked in the app get the location stamp (see services/geoStamp.js)
const upload = withGeoStamp(multer({
  storage: multer.diskStorage({
    destination: (req, file, done) => {
      if (req.path.includes('ticket')) done(null, ticketUploadDir);
      else if (req.path.includes('geo') || req.path.includes('installation')) done(null, installationUploadDir);
      else done(null, docUploadDir);
    },
    filename: (_req, file, done) => {
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
      done(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 100 }
}));

// Helper: Format User for Mobile
async function formatMobileUser(user, req) {
  const [profileRows] = await pool.query(
    'SELECT * FROM user_profiles WHERE user_id = ? LIMIT 1',
    [user.id]
  );
  const profile = profileRows[0] || {};
  
  const appData = await compat.settings(req);

  let location = '';
  if (profile.geography) {
    let geo = profile.geography;
    if (typeof geo === 'string') {
      try { geo = JSON.parse(geo); } catch { geo = {}; }
    }
    if (geo.stateIds?.length) {
      const [st] = await pool.query('SELECT name FROM geographic_states WHERE id IN (?)', [geo.stateIds]);
      location = st.map(s => s.name).join(', ');
    }
  }

  const apiRoleId = mobileRoleId(user);
  const permissions = await effectivePermissions(user);
  const roleCode = String(user.role_code || '').toUpperCase();
  const canCreateLead = permissions.includes('*') || permissions.includes('leads.create') || ['ADMIN', 'RM', 'DEALER', 'DISTRICT_DISTRIBUTOR', 'STATE_DISTRIBUTOR'].includes(roleCode);

  // Sync client & verification status from associated lead
  const [leadRows] = await pool.query(
    `SELECT l.id, l.conversion_status, l.client_id, l.approval_status,
            JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.is_client')) as legacy_is_client,
            qp.document_verified, qp.bank_loan_processed,
            (SELECT status FROM lead_workflow_progress wp WHERE wp.lead_id = l.id AND wp.stage_key = 'document' LIMIT 1) as document_status
     FROM leads l
     LEFT JOIN lead_qualified_profiles qp ON qp.lead_id = l.id
     WHERE l.client_id = ? OR (l.phone IS NOT NULL AND l.phone <> '' AND l.phone = ?)
     ORDER BY (l.client_id = ?) DESC, l.id DESC LIMIT 1`,
    [user.id, user.phone || '', user.id]
  );
  const userLead = leadRows[0];
  const isLeadApproved = userLead && userLead.approval_status === 'approved';
  // Only a CLIENT login can be "the client" of a lead (a staff user's phone may match a lead's phone)
  const isClientRole = roleCode === 'CLIENT';
  const isClientLead = userLead && isClientRole
    ? (isLeadApproved && (userLead.conversion_status === 'client' || Number(userLead.legacy_is_client) === 1 || Number(userLead.is_client) === 1))
    : false;

  const isDocumentVerified = userLead && isClientRole
    ? (isLeadApproved && (Number(userLead.document_verified) === 1 || userLead.document_status === 'completed' || isClientLead))
    : false;

  const isDbVerified = user.verification_status === 'verified' || user.verification_status === 'completed' || Number(user.is_verified) === 1;
  const isVerifiedUser = Boolean(isDbVerified || isClientLead);

  if (isClientLead && !isDbVerified) {
    pool.query('UPDATE users SET is_verified = 1, verification_status = "verified", updated_at = NOW() WHERE id = ?', [user.id]).catch(() => {});
  }

  return {
    id: user.id,
    unique_id: (user.legacy_unique_id && String(user.legacy_unique_id).length >= 10)
      ? user.legacy_unique_id
      : (user.phone || user.mobile || user.legacy_unique_id || String(user.id)),
    name: user.name,
    email: user.email,
    mobile: user.phone,
    phone: user.phone,
    userName: user.email || user.phone,
    role_id: apiRoleId,
    internal_role_id: user.role_id,
    role_code: roleCode,
    role_name: user.role_name,
    role_label: ROLE_LABELS[roleCode] || user.role_name,
    status: user.status === 'active' ? 1 : 0,
    is_client: isClientLead ? 1 : 0,
    isClient: isClientLead,
    is_verified: isVerifiedUser ? 1 : 0,
    isVerified: isVerifiedUser,
    verification_status: isVerifiedUser ? (user.verification_status || 'verified') : (user.verification_status || 'pending'),
    approval_status: isClientRole ? (userLead?.approval_status || 'pending') : null,
    approvalStatus: isClientRole ? (userLead?.approval_status || 'pending') : null,
    lead_id: isClientRole ? (userLead?.id || null) : null,
    leadId: isClientRole ? (userLead?.id || null) : null,
    role: {
      id: apiRoleId,
      internal_id: user.role_id,
      code: user.role_code,
      name: user.role_name,
      label: ROLE_LABELS[roleCode] || user.role_name,
      rank: user.role_rank
    },
    profile_photo: profile.profile_photo ? absoluteUploadUrl(req, profile.profile_photo) : null,
    location,
    appData,
    can_create_lead: canCreateLead,
    permissions
  };
}

async function persistUserFcmToken(userId, fcmToken, platform = 'android') {
  if (!userId || !fcmToken) return;
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS fcm_tokens (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT UNSIGNED NOT NULL,
        token TEXT NOT NULL,
        platform VARCHAR(50) DEFAULT 'android',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_platform (user_id, platform),
        INDEX idx_fcm_user (user_id)
      ) ENGINE=InnoDB`
    );
    await pool.query(
      `INSERT INTO fcm_tokens (user_id, token, platform, updated_at) 
       VALUES (?, ?, ?, NOW()) 
       ON DUPLICATE KEY UPDATE token = VALUES(token), platform = VALUES(platform), updated_at = NOW()`,
      [userId, fcmToken, platform]
    );
  } catch (err) {
    console.warn('fcm_tokens write error:', err.message);
  }

  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS mobile_fcm_tokens (
        user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
        token TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB`
    );
    await pool.query(
      `INSERT INTO mobile_fcm_tokens (user_id, token, updated_at) 
       VALUES (?, ?, NOW()) 
       ON DUPLICATE KEY UPDATE token = VALUES(token), updated_at = NOW()`,
      [userId, fcmToken]
    );
  } catch (err) {
    console.warn('mobile_fcm_tokens write error:', err.message);
  }

  try {
    await pool.query(
      `INSERT INTO user_notification_preferences (user_id, alert_enabled, updated_by, updated_at)
       VALUES (?, TRUE, ?, NOW()) 
       ON DUPLICATE KEY UPDATE alert_enabled = TRUE, updated_by = VALUES(updated_by), updated_at = NOW()`,
      [userId, userId]
    );
  } catch (err) {
    console.warn('user_notification_preferences write error:', err.message);
  }
}

// ==========================================
// 1. AUTHENTICATION & PROFILE
// ==========================================

// POST /login
router.post('/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(422).json({ status: false, message: 'Username/mobile and password are required' });
  }

  const identifier = String(username).trim();
  const normalizedEmail = identifier.toLowerCase();
  const requestedRoleCodes = requestedLoginRoleCodes(req.body);
  if (requestedRoleCodes === null) {
    return res.status(403).json({ status: false, message: 'Access denied for this role' });
  }

  const [rows] = await pool.query(
    `SELECT u.*, r.code AS role_code, r.name AS role_name, r.rank AS role_rank 
     FROM users u 
     JOIN roles r ON r.id = u.role_id 
     LEFT JOIN user_profiles up ON up.user_id = u.id
     WHERE (
       LOWER(u.email) = ? 
       OR u.phone = ? 
       OR up.username = ? 
       OR u.legacy_unique_id = ?
       OR LOWER(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.userName'))) = ?
       OR JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.userName')) = ?
     ) 
       AND u.deleted_at IS NULL 
     ORDER BY u.id ASC`,
    [normalizedEmail, identifier, identifier, identifier, normalizedEmail, identifier]
  );

  let user = null;
  for (const candidate of rows) {
    let passwordValid = false;
    if (candidate.password_hash && await bcrypt.compare(password, candidate.password_hash)) {
      passwordValid = true;
    } else if (candidate.password_show && candidate.password_show === password) {
      passwordValid = true;
    } else if (candidate.legacy_data && candidate.legacy_data.confirm_password === password) {
      passwordValid = true;
    }

    if (passwordValid) {
      if (requestedRoleCodes.length && !requestedRoleCodes.includes(candidate.role_code)) {
        continue;
      }
      user = candidate;
      break;
    }
  }

  if (!user) {
    return res.status(401).json({
      status: false,
      message: requestedRoleCodes.length
        ? 'Invalid credentials for the selected role'
        : 'Invalid username/mobile or password'
    });
  }

  if (user.status !== 'active') {
    return res.status(403).json({ status: false, message: 'Account is inactive or suspended' });
  }

  const clientFcmToken = req.body?.fcm_token || req.body?.fcmToken || req.body?.token;
  const platform = req.body?.platform || (req.headers['user-agent']?.includes('iPhone') ? 'ios' : 'android');
  if (clientFcmToken) {
    await persistUserFcmToken(user.id, clientFcmToken, platform);
  }

  const token = signMobileAccessToken(user);
  const formattedUser = await formatMobileUser(user, req);

  res.json({
    status: true,
    message: 'Login successful',
    access_token: token,
    token_type: 'Bearer',
    user: formattedUser
  });
}));

// POST /register (Client Self-Registration)
router.post('/register', asyncHandler(async (req, res) => {
  const { name, mobile, password, role_id, dealer_unique_id, parent_id } = req.body;
  if (!name || !mobile || !password) {
    return res.status(422).json({ status: false, message: 'Name, mobile and password are required' });
  }

  const cleanMobile = String(mobile || '').replace(/[^0-9]/g, '');
  const phone = cleanMobile.length > 10 ? cleanMobile.slice(-10) : cleanMobile;

  // Check if mobile already exists in active users
  const [existing] = await pool.query(
    'SELECT id FROM users WHERE (phone = ? OR phone = ?) AND deleted_at IS NULL LIMIT 1',
    [phone, cleanMobile]
  );
  if (existing.length > 0) {
    return res.status(409).json({
      status: false,
      message: 'This mobile number is already registered. Please sign in instead.'
    });
  }

  // Acquire dedicated connection for atomic transaction
  const connection = await pool.getConnection();
  await connection.beginTransaction();

  try {
    // 1. Resolve parent dealer or fallback to Admin (role_id = 1)
    const refInput = String(dealer_unique_id || parent_id || '').trim();
    let parentId = null;

    if (refInput) {
      const [dealer] = await connection.query(
        'SELECT id FROM users WHERE (legacy_unique_id = ? OR id = ? OR phone = ?) AND deleted_at IS NULL LIMIT 1',
        [refInput, refInput, refInput]
      );
      if (dealer[0]) parentId = dealer[0].id;
    }

    if (!parentId) {
      const [admin] = await connection.query(
        "SELECT u.id FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE (u.role_id = 1 OR r.code = 'ADMIN') AND u.deleted_at IS NULL ORDER BY u.id ASC LIMIT 1"
      );
      parentId = admin[0]?.id || 1;
    }

    // 2. Resolve Client Role ID
    const [clientRole] = await connection.query("SELECT id FROM roles WHERE code = 'CLIENT' LIMIT 1");
    const targetRoleId = clientRole[0]?.id || (Number(role_id) === 13 ? 16 : (role_id || 16));

    // 3. Hash password
    const passwordHash = await bcrypt.hash(password, 10);
    const publicId = crypto.randomUUID();

    // 4. Create User
    const [result] = await connection.query(
      `INSERT INTO users (public_id, parent_id, role_id, name, phone, password_hash, password_show, status, verification_status, is_verified, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'verified', 1, NOW(), NOW())`,
      [publicId, parentId, targetRoleId, String(name).trim(), phone, passwordHash, password]
    );
    const userId = result.insertId;

    // 5. Create User Profile
    await connection.query(
      `INSERT INTO user_profiles (user_id, username, personal_details, updated_at)
       VALUES (?, ?, ?, NOW())`,
      [userId, phone, JSON.stringify({ name: String(name).trim(), mobile: phone })]
    );

    // 6. Create or link lead
    const [existingLeads] = await connection.query(
      'SELECT id FROM leads WHERE phone = ? AND client_id IS NULL AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
      [phone]
    );
    let leadId = null;
    if (existingLeads.length > 0) {
      leadId = existingLeads[0].id;
      await connection.query(
        'UPDATE leads SET client_id = ?, updated_at = NOW() WHERE id = ?',
        [userId, leadId]
      );
    } else {
      const [leadResult] = await connection.query(
        `INSERT INTO leads (public_id, name, phone, client_id, lead_owner_id, assigned_to_id, added_by, approval_status, lifecycle_status, conversion_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'open', 'lead', NOW(), NOW())`,
        [crypto.randomUUID(), String(name).trim(), phone, userId, parentId, parentId, userId]
      );
      leadId = leadResult.insertId;
    }

    // 7. Initialize Workflow Steps
    for (let i = 0; i < WORKFLOW_STAGES.length; i++) {
      await connection.query(
        `INSERT INTO lead_workflow_progress (lead_id, stage_key, status, created_at, updated_at)
         VALUES (?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE updated_at = NOW()`,
        [leadId, WORKFLOW_STAGES[i].key, 'pending']
      );
    }

    // 8. Commit the transaction ONLY after all write queries succeed
    await connection.commit();
    req.app.locals.broadcast?.({
      type: 'leads.changed',
      action: 'created',
      leadId
    });

    // 9. Fetch user and generate token
    const [newUserRows] = await pool.query(
      `SELECT u.*, r.code AS role_code, r.name AS role_name, r.rank AS role_rank 
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [userId]
    );
    const newUser = newUserRows[0];
    const token = signMobileAccessToken(newUser);
    const formatted = await formatMobileUser(newUser, req);

    return res.status(201).json({
      status: true,
      message: 'Client registered successfully',
      access_token: token,
      token_type: 'Bearer',
      user: formatted
    });

  } catch (err) {
    await connection.rollback();
    console.error('Mobile registration transaction failed, cleanly rolled back:', err);
    return res.status(500).json({
      status: false,
      message: err.message || 'Registration failed. Please try again.'
    });
  } finally {
    connection.release();
  }
}));

// GET /user-profile or /user/profile
router.get(['/user-profile', '/user/profile'], authenticate, asyncHandler(async (req, res) => {
  const formatted = await formatMobileUser(req.user, req);
  res.json({
    status: true,
    user: formatted,
    data: formatted
  });
}));

// POST /getProfile
router.post('/getProfile', authenticate, asyncHandler(async (req, res) => {
  const targetId = req.body?.user_id || req.user.id;
  const visibleIds = await visibleUserIds(req.user);
  if (!visibleIds.includes(Number(targetId))) {
    return res.status(403).json({ status: false, message: 'User is outside your hierarchy' });
  }
  const [rows] = await pool.query(
    `SELECT u.*, r.code AS role_code, r.name AS role_name, r.rank AS role_rank 
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
    [targetId]
  );
  if (!rows[0]) return res.status(404).json({ status: false, message: 'User not found' });
  const formatted = await formatMobileUser(rows[0], req);
  res.json({ status: true, data: formatted, user: formatted });
}));

// POST /change-password
router.post('/change-password', authenticate, asyncHandler(async (req, res) => {
  const oldPassword = req.body.old_password || req.body.current_password || req.body.currentPassword;
  const newPassword = req.body.new_password || req.body.password || req.body.newPassword;
  const confirmation = req.body.confirm_password || req.body.password_confirmation || req.body.confirmPassword;
  if (!newPassword || newPassword.length < 6 || (confirmation && confirmation !== newPassword)) {
    return res.status(422).json({ status: false, message: 'Password must be at least 6 characters and confirmation must match' });
  }

  if (oldPassword) {
    const [rows] = await pool.query('SELECT password_hash, password_show FROM users WHERE id = ?', [req.user.id]);
    const hashMatch = rows[0]?.password_hash ? await bcrypt.compare(oldPassword, rows[0].password_hash) : false;
    const plainMatch = rows[0]?.password_show ? (rows[0].password_show === oldPassword) : false;
    if (!hashMatch && !plainMatch) {
      return res.status(400).json({ status: false, message: 'Incorrect old password' });
    }
  }

  const newHash = await bcrypt.hash(newPassword, 10);
  await pool.query(
    'UPDATE users SET password_hash = ?, password_show = ?, legacy_data = JSON_SET(COALESCE(legacy_data, "{}"), "$.confirm_password", ?), updated_at = NOW() WHERE id = ?',
    [newHash, newPassword, newPassword, req.user.id]
  );
  res.json({ status: true, message: 'Password changed successfully.' });
}));

// POST /send-otp
router.post('/send-otp', asyncHandler(async (req, res) => {
  const mobile = String(req.body.mobile || '').trim();
  if (!/^\d{10,15}$/.test(mobile)) return res.status(422).json({ status: false, message: 'Valid mobile number required' });
  const [[user]] = await pool.query(`SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id
    WHERE u.phone=? AND r.code IN ('RM','INSTALLER','BANKER','CLIENT') AND u.status='active' AND u.deleted_at IS NULL LIMIT 1`, [mobile]);
  if (!user) return res.status(404).json({ status: false, message: 'Mobile number not registered' });
  const otp = String(crypto.randomInt(100000, 1000000));
  const hash = crypto.createHash('sha256').update(otp).digest('hex');
  await pool.query(`INSERT INTO mobile_otp_challenges (user_id,otp_hash,expires_at,attempts,used_at)
    VALUES (?,?,DATE_ADD(NOW(),INTERVAL 5 MINUTE),0,NULL)
    ON DUPLICATE KEY UPDATE otp_hash=VALUES(otp_hash),expires_at=VALUES(expires_at),attempts=0,used_at=NULL,created_at=NOW()`, [user.id, hash]);
  const response = { status: true, message: 'OTP generated successfully' };
  if (process.env.NODE_ENV !== 'production') response.otp = otp;
  res.json(response);
}));

// POST /verify-otp
router.post('/verify-otp', asyncHandler(async (req, res) => {
  const { mobile, otp } = req.body;
  if (!mobile || !otp) return res.status(422).json({ status: false, message: 'Mobile and OTP required' });
  const [[user]] = await pool.query(`SELECT u.*,r.code role_code,r.name role_name,r.rank role_rank,o.otp_hash,o.expires_at,o.attempts,o.used_at
    FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN mobile_otp_challenges o ON o.user_id=u.id
    WHERE u.phone=? AND u.status='active' AND u.deleted_at IS NULL LIMIT 1`, [mobile]);
  const hash = crypto.createHash('sha256').update(String(otp)).digest('hex');
  if (!user?.otp_hash || user.used_at || new Date(user.expires_at) <= new Date() || user.attempts >= 5 || hash !== user.otp_hash) {
    if (user?.id) await pool.query('UPDATE mobile_otp_challenges SET attempts=attempts+1 WHERE user_id=?', [user.id]);
    return res.status(400).json({ status: false, message: 'Invalid or expired OTP' });
  }
  await pool.query('UPDATE mobile_otp_challenges SET used_at=NOW() WHERE user_id=?', [user.id]);
  const accessToken = signMobileAccessToken(user);
  const formatted = await formatMobileUser(user, req);
  res.json({ status: true, access_token: accessToken, token_type: 'Bearer', user: formatted });
}));

// POST /save-fcm-token & /fcm/store-token
const saveFcmTokenHandler = asyncHandler(async (req, res) => {
  const token = req.body?.token || req.body?.fcm_token || req.body?.fcmToken || req.body?.device_token;
  const platform = req.body?.platform || (req.headers['user-agent']?.includes('iPhone') ? 'ios' : 'android');
  
  if (!token) {
    return res.status(422).json({ status: false, message: 'FCM token required' });
  }

  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ status: false, message: 'Unauthorized' });
  }

  await persistUserFcmToken(userId, token, platform);

  return res.status(200).json({
    status: true,
    message: 'FCM token saved successfully',
    data: {
      user_id: userId,
      token: token,
      platform: platform,
    },
  });
});

router.post('/save-fcm-token', authenticate, saveFcmTokenHandler);
router.post('/fcm/store-token', authenticate, saveFcmTokenHandler);
router.post('/fcm/save-token', authenticate, saveFcmTokenHandler);

// ==========================================
router.all('/appData', asyncHandler(async (req,res) => res.json({status:true,data:await compat.settings(req)})));

const appVersionHandler = asyncHandler(async (req, res) => {
  const settings = await compat.settings(req);
  const clientVersion = req.query.version || req.body?.version || req.headers['x-app-version'] || '0.0.1';
  const platform = (req.query.platform || req.body?.platform || 'android').toLowerCase();

  const latestVersion = settings.app_version || '1.4.0';
  const forceUpdate = settings.force_update === 'true' || settings.force_update === true;
  const storeUrl = platform === 'ios'
    ? (settings.appstore_url || 'https://apps.apple.com/app/idcom.duakenergy')
    : (settings.playstore_url || settings.store_url || 'https://play.google.com/store/apps/details?id=com.duakenergy');

  let releaseNotes = [];
  if (settings.release_notes) {
    try {
      releaseNotes = typeof settings.release_notes === 'string' ? JSON.parse(settings.release_notes) : settings.release_notes;
    } catch {
      releaseNotes = [settings.release_notes];
    }
  }
  if (!Array.isArray(releaseNotes) || releaseNotes.length === 0) {
    releaseNotes = [
      '⚡ Real-time live notifications & instant alerts',
      '🔒 Instant role & permission synchronization',
      '🛡️ Enhanced security and automatic session management',
      '✨ Performance upgrades & modern UI improvements'
    ];
  }

  const isUpdateAvailable = clientVersion !== latestVersion;

  res.json({
    status: true,
    success: true,
    current_version: clientVersion,
    latest_version: latestVersion,
    version: latestVersion,
    update_available: isUpdateAvailable,
    force_update: forceUpdate,
    forceUpdate: forceUpdate,
    title: settings.update_title || 'App Update Available! 🚀',
    message: settings.update_message || 'A new version of Duak Energy Pvt. Ltd. is available with improved performance and new features. Please update to continue.',
    release_notes: releaseNotes,
    store_url: storeUrl,
    storeUrl: storeUrl,
    playstore_url: settings.playstore_url || storeUrl,
    appstore_url: settings.appstore_url || 'https://apps.apple.com/app/idcom.duakenergy'
  });
});

router.get('/check-app-version', appVersionHandler);
router.post('/check-app-version', appVersionHandler);
router.get('/app-version', appVersionHandler);
router.post('/app-version', appVersionHandler);

// Signed file links used by the app for images / documents (no Authorization header needed)
router.get(['/mobile-file/:sig', '/mobile-file/:sig/*path'], serveMobileFile);

// GET /get-states, /get-districts, /get-cities
// Same served lists as the web panel (services/servedGeography.js)
router.get('/get-states', asyncHandler(async (_req, res) => {
  res.json(await servedStates());
}));

router.get('/get-districts', asyncHandler(async (req, res) => {
  res.json(await servedDistricts(req.query.state_id || req.query.stateIds));
}));

router.get('/get-cities', asyncHandler(async (req, res) => {
  res.json(await servedCities(req.query.district_id || req.query.districtIds));
}));

// GET /get-discoms
router.get('/get-discoms', authenticate, asyncHandler(async (_req, res) => {
  const [rows] = await pool.query('SELECT id, name, short_name, state, is_active FROM discoms WHERE is_active = 1 ORDER BY name ASC');
  res.json(rows);
}));

// GET /get-bankers
router.get('/get-bankers', authenticate, asyncHandler((req,res) => compat.roleUsers(req,res,'BANKER')));

// GET /get-installers
router.get('/get-installers', authenticate, asyncHandler((req,res) => compat.roleUsers(req,res,'INSTALLER')));

// GET /get-lead-sources
router.get('/get-lead-sources', asyncHandler(async (_req, res) => {
  const [rows] = await pool.query("SELECT id, name FROM lookup_options WHERE type = 'lead_source' ORDER BY id ASC");
  if (rows.length > 0) return res.json(rows);
  res.json([
    { id: 1, name: 'Direct Inquiry' },
    { id: 2, name: 'Dealer Referral' },
    { id: 3, name: 'Solar Camp' },
    { id: 4, name: 'Social Media' },
    { id: 5, name: 'Existing Customer Referral' }
  ]);
}));

router.get('/get-hierarchy', authenticate, asyncHandler(compat.hierarchy));

// GET /get-sidebar
router.get('/get-sidebar', authenticate, asyncHandler(async (req, res) => {
  const roleCode = roleCodeOf(req.user);
  const isCustomer = roleCode === 'CLIENT';

  let menus = [];

  if (isCustomer) {
    menus = [
      { id: 1, label: 'Dashboard', title: 'Dashboard', route: 'customer', icon: 'grid' },
      { id: 2, label: 'KYC & Documents', title: 'KYC & Documents', route: 'KycWizard', icon: 'folder' },
      { id: 3, label: 'Support Tickets', title: 'Support Tickets', route: 'MyTickets', icon: 'ticketManagement' },
      { id: 4, label: 'RM & Support Team', title: 'RM & Support Team', route: 'HierarchySupport', icon: 'users' },
      { id: 5, label: 'My Profile', title: 'My Profile', route: 'Profile', icon: 'employee' }
    ];
  } else if (roleCode === 'INSTALLER') {
    menus = [
      { id: 1, label: 'Dashboard', title: 'Dashboard', route: 'Dashboard', icon: 'grid' },
      { id: 2, label: 'Assigned Leads', title: 'Assigned Leads', route: 'leadView', icon: 'installer' },
      { id: 3, label: 'Support Tickets', title: 'Support Tickets', route: 'MyTickets', icon: 'ticketManagement' },
      { id: 4, label: 'My Profile', title: 'My Profile', route: 'Profile', icon: 'employee' }
    ];
  } else if (roleCode === 'BANKER') {
    menus = [
      { id: 1, label: 'Dashboard', title: 'Dashboard', route: 'Dashboard', icon: 'grid' },
      { id: 2, label: 'Loan Applications', title: 'Loan Applications', route: 'leadView', icon: 'banker' },
      { id: 3, label: 'Support Tickets', title: 'Support Tickets', route: 'MyTickets', icon: 'ticketManagement' },
      { id: 4, label: 'My Profile', title: 'My Profile', route: 'Profile', icon: 'employee' }
    ];
  } else {
    // RM / Sales / Admin / Ops
    menus = [
      { id: 1, label: 'Dashboard', title: 'Dashboard', route: 'Dashboard', icon: 'grid' },
      { id: 2, label: 'Lead Management', title: 'Lead Management', route: 'leadView', icon: 'leadManagement' },
      { id: 3, label: 'Support Tickets', title: 'Support Tickets', route: 'MyTickets', icon: 'ticketManagement' },
      { id: 4, label: 'Team Hierarchy', title: 'Team Hierarchy', route: 'HierarchySupport', icon: 'users' },
      { id: 5, label: 'My Profile', title: 'My Profile', route: 'Profile', icon: 'employee' }
    ];
  }

  res.json({ status: true, success: true, data: menus, items: menus });
}));

// POST /getUsers & POST /getRoles
router.post('/getUsers', authenticate, asyncHandler(async (req, res) => {
  const visibleIds = await visibleUserIds(req.user);
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.email, r.name AS role_name 
     FROM users u JOIN roles r ON r.id = u.role_id 
     WHERE u.status = 'active' AND u.deleted_at IS NULL AND u.id IN (?) ORDER BY u.name ASC LIMIT 100`,
    [visibleIds]
  );
  res.json({ status: true, data: rows, users: rows });
}));

router.post('/getRoles', authenticate, asyncHandler(async (_req, res) => {
  const [rows] = await pool.query('SELECT id, name, code, rank FROM roles ORDER BY rank ASC');
  res.json({ status: true, data: rows, roles: rows });
}));

// ==========================================
// 3. DASHBOARD COUNTS & OVERVIEW
// ==========================================

// GET & POST /dashboard-counts
router.all('/dashboard-counts', authenticate, asyncHandler(async (req, res) => {
  const userId = req.user.id;
  // req.user.role_id is the INTERNAL id (4 = Division, 13 = Employee …) – always decide by role code
  const rawRoleCode = roleCodeOf(req.user);
  const isInstaller = rawRoleCode === 'INSTALLER';
  const isBanker = rawRoleCode === 'BANKER';
  const isClient = rawRoleCode === 'CLIENT';
  const isAdmin = rawRoleCode === 'ADMIN';

  const [ticketStats] = await pool.query(
    `SELECT COUNT(*) AS total_tickets,
            SUM(CASE WHEN status = 1 OR status = '1' OR status = 'open' THEN 1 ELSE 0 END) AS open_tickets
     FROM tickets WHERE client_id = ? OR assigned_to = ? OR updated_by = ?`,
    [userId, userId, userId]
  );
  const ticketsCount = Number(ticketStats[0]?.total_tickets || 0);
  const openTicketsCount = Number(ticketStats[0]?.open_tickets || 0);

  // 1. INSTALLER WORKFLOW METRICS
  if (isInstaller) {
    const [leadStats] = await pool.query(
      `SELECT 
         COUNT(DISTINCT l.id) AS total_leads,
         COUNT(DISTINCT CASE WHEN wp_inst.status = 'completed' THEN l.id END) AS completed_installs,
         COUNT(DISTINCT CASE WHEN wp_inst.status = 'in_progress' THEN l.id END) AS in_progress_installs,
         COUNT(DISTINCT CASE WHEN wp_inst.status = 'rejected' THEN l.id END) AS rejected_installs,
         COUNT(DISTINCT CASE WHEN wp_inst.status IN ('pending', 'new') OR wp_inst.status IS NULL OR wp_inst.status NOT IN ('completed', 'in_progress', 'rejected') THEN l.id END) AS pending_installs
       FROM leads l
       LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
       WHERE l.deleted_at IS NULL AND (
         l.installer_id = ?
         OR l.id IN (SELECT lead_id FROM lead_installation_details WHERE installer_id = ?)
         OR l.assigned_to_id = ?
         OR CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.installer_id')) AS UNSIGNED) = ?
       )`,
      [userId, userId, userId, userId]
    );

    const total = Number(leadStats[0]?.total_leads || 0);
    const completed = Number(leadStats[0]?.completed_installs || 0);
    const inProgress = Number(leadStats[0]?.in_progress_installs || 0);
    const rejected = Number(leadStats[0]?.rejected_installs || 0);
    const pending = Number(leadStats[0]?.pending_installs || 0);

    const stats = {
      totalLeads: total,
      totalSites: total,
      totalApplications: total,
      leads: total,
      pendingInstalls: pending,
      inProgressInstalls: inProgress,
      completedInstalls: completed,
      rejectedInstalls: rejected,
      initialInstalls: pending,
      leadPending: pending,
      leadInProgress: inProgress,
      leadClosure: completed,
      installed: completed,
      active_leads: inProgress,
      tickets: ticketsCount,
      open_tickets: openTicketsCount,
      conversionRate: total > 0 ? Math.round((completed / total) * 100) : 0,
      totalClients: 0,
      totalInstaller: 0,
      totalInstallers: 0,
      totalBanker: 0,
      totalBankers: 0,
    };
    return res.json({ status: true, ...stats, data: stats });
  }

  // 2. BANKER WORKFLOW METRICS
  if (isBanker) {
    const [leadStats] = await pool.query(
      `SELECT 
         COUNT(DISTINCT l.id) AS total_leads,
         COUNT(DISTINCT CASE 
           WHEN wp_loan.status = 'completed' AND (wp_doc.status = 'completed' OR wp_doc.status IS NULL) 
           THEN l.id END) AS completed_loans,
         COUNT(DISTINCT CASE 
           WHEN (wp_loan.status = 'in_progress' OR wp_doc.status = 'in_progress')
                AND NOT (wp_loan.status = 'completed' AND (wp_doc.status = 'completed' OR wp_doc.status IS NULL))
           THEN l.id END) AS in_progress_loans,
         COUNT(DISTINCT CASE 
           WHEN (wp_loan.status = 'rejected' OR wp_doc.status = 'rejected')
                AND NOT (wp_loan.status = 'completed')
           THEN l.id END) AS rejected_loans
       FROM leads l
       LEFT JOIN lead_workflow_progress wp_loan ON wp_loan.lead_id = l.id AND (wp_loan.stage_key = 'bank_loan_process' OR wp_loan.stage_key = 'bank_loan_processed')
       LEFT JOIN lead_workflow_progress wp_doc ON wp_doc.lead_id = l.id AND (wp_doc.stage_key = 'bank_documents' OR wp_doc.stage_key = 'application_document')
       WHERE l.deleted_at IS NULL AND (
         l.banker_id = ?
         OR l.assigned_to_id = ?
         OR CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.banker_id')) AS UNSIGNED) = ?
       )`,
      [userId, userId, userId]
    );

    const total = Number(leadStats[0]?.total_leads || 0);
    const completed = Number(leadStats[0]?.completed_loans || 0);
    const inProgress = Number(leadStats[0]?.in_progress_loans || 0);
    const rejected = Number(leadStats[0]?.rejected_loans || 0);
    const pending = Math.max(0, total - completed - inProgress - rejected);

    const stats = {
      totalLeads: total,
      totalApplications: total,
      leads: total,
      bankProcessPendings: pending,
      bankProcessInprogress: inProgress,
      bankProcessCompleted: completed,
      bankProcessRejected: rejected,
      pendingInstalls: pending,
      inProgressInstalls: inProgress,
      completedInstalls: completed,
      leadPending: pending,
      leadInProgress: inProgress,
      leadClosure: completed,
      installed: completed,
      active_leads: inProgress,
      tickets: ticketsCount,
      open_tickets: openTicketsCount,
      conversionRate: total > 0 ? Math.round((completed / total) * 100) : 0,
      totalClients: 0,
      totalInstaller: 0,
      totalInstallers: 0,
      totalBanker: 0,
      totalBankers: 0,
    };
    return res.json({ status: true, ...stats, data: stats });
  }

  // 3. RM / DEALER / ADMIN / OTHER ROLES
  const access = await compat.scope(req.user, 'l');

  // Same KPI definitions as the web dashboard (/leads/dashboard-analytics), for the user's own scope:
  // Circle → its leads, Division → its leads, Sub Division → its leads, Feeder → its feeder leads.
  const [[kpi]] = await pool.query(
    `SELECT
       COUNT(*) AS total_leads,
       COALESCE(SUM(CASE WHEN l.approval_status = 'pending' AND l.lifecycle_status = 'open' AND NOT EXISTS (SELECT 1 FROM lead_workflow_progress wp_ip WHERE wp_ip.lead_id = l.id AND wp_ip.status = 'in_progress') THEN 1 ELSE 0 END), 0) AS pending_approval,
       COALESCE(SUM(CASE WHEN (l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')) OR (l.approval_status = 'pending' AND l.lifecycle_status = 'open' AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_ip WHERE wp_ip.lead_id = l.id AND wp_ip.status = 'in_progress')) THEN 1 ELSE 0 END), 0) AS active_leads,
       COALESCE(SUM(CASE WHEN l.lifecycle_status = 'closed' OR l.loss_reason IS NOT NULL THEN 1 ELSE 0 END), 0) AS closed_leads,
       COALESCE(SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END), 0) AS won_clients,
       COALESCE(SUM(CASE WHEN l.loss_reason IS NOT NULL OR (l.lifecycle_status = 'closed' AND l.conversion_status <> 'client') THEN 1 ELSE 0 END), 0) AS lost_leads
     FROM leads l
     WHERE l.deleted_at IS NULL AND ${access.sql}`,
    access.values
  );
  const totalLeads = Number(kpi?.total_leads || 0);
  const pendingApproval = Number(kpi?.pending_approval || 0);
  const activeLeads = Number(kpi?.active_leads || 0);
  const closedLeads = Number(kpi?.closed_leads || 0);
  const wonClients = Number(kpi?.won_clients || 0);
  const lostLeads = Number(kpi?.lost_leads || 0);

  const [instStats] = await pool.query(
    `SELECT 
       SUM(CASE WHEN wp_inst.stage_key = 'installation' AND wp_inst.status = 'completed' THEN 1 ELSE 0 END) AS installed_leads,
       SUM(CASE WHEN wp_inst.stage_key = 'installation' AND wp_inst.status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_installs,
       SUM(CASE WHEN wp_inst.stage_key = 'installation' AND (wp_inst.status = 'pending' OR wp_inst.status = 'new' OR wp_inst.status IS NULL) THEN 1 ELSE 0 END) AS pending_installs
     FROM leads l
     LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
     WHERE l.deleted_at IS NULL AND ${access.sql}`,
    access.values
  );
  const installedLeads = Number(instStats[0]?.installed_leads || 0);
  const inProgressInstalls = Number(instStats[0]?.in_progress_installs || 0);
  const pendingInstalls = Number(instStats[0]?.pending_installs || 0);

  let scopedUserIds = [];
  if (!isClient && !isAdmin) {
    scopedUserIds = await visibleUserIds(req.user);
  }
  const userScopeParams = [];
  let userScopeFilter = '';
  if (isClient) {
    userScopeFilter = ' AND 1 = 0';
  } else if (!isAdmin) {
    if (!scopedUserIds.length) scopedUserIds = [userId];
    userScopeFilter = ` AND u.id IN (${scopedUserIds.map(() => '?').join(',')})`;
    userScopeParams.push(...scopedUserIds);
  }

  const [userCounts] = await pool.query(
    `SELECT 
       SUM(CASE WHEN r.code = 'CLIENT' THEN 1 ELSE 0 END) AS total_clients,
       SUM(CASE WHEN r.code = 'INSTALLER' THEN 1 ELSE 0 END) AS total_installers,
       SUM(CASE WHEN r.code = 'BANKER' THEN 1 ELSE 0 END) AS total_bankers
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.deleted_at IS NULL AND u.status = 'active' ${userScopeFilter}`,
    userScopeParams
  );

  let totalClients = Number(userCounts[0]?.total_clients || 0);
  if (totalClients === 0) {
    const [clientLeadCount] = await pool.query(
      `SELECT COUNT(*) as count FROM leads l WHERE l.deleted_at IS NULL AND (l.conversion_status = 'client' OR l.is_client = 1) AND ${access.sql}`,
      access.values
    );
    totalClients = Number(clientLeadCount[0]?.count || 0);
  }

  const stats = {
    totalLeads,
    // web-identical KPIs
    pendingApproval,
    activeLeads,
    closedLeads,
    wonClients,
    lostLeads,
    // legacy keys used by older app builds (now with the same meaning as the web)
    leadPending: pendingApproval,
    leadInProgress: activeLeads,
    leadClosure: wonClients,
    leadConverted: wonClients,
    leadRejected: lostLeads,
    leadsGrowth: '+0%',
    pendingGrowth: '+0%',
    conversionRate: totalLeads > 0 ? Math.round((wonClients / totalLeads) * 100) : 0,
    totalClients,
    totalInstaller: Number(userCounts[0]?.total_installers || 0),
    totalInstallers: Number(userCounts[0]?.total_installers || 0),
    totalBanker: Number(userCounts[0]?.total_bankers || 0),
    totalBankers: Number(userCounts[0]?.total_bankers || 0),
    initialInstalls: pendingInstalls,
    pendingInstalls: pendingInstalls,
    inProgressInstalls: inProgressInstalls,
    completedInstalls: installedLeads,
    queuedInstalls: 0,
    totalApplications: totalLeads,
    leads: totalLeads,
    active_leads: activeLeads,
    installed: installedLeads,
    tickets: ticketsCount,
    open_tickets: openTicketsCount,
  };

  res.json({ status: true, ...stats, data: stats });
}));

// POST /get-lead-overview (Customer Solar Journey)
router.all(['/get-lead-overview', '/lead-overview'], authenticate, asyncHandler(async (req, res) => {
  const targetLeadId = req.body?.lead_id || req.query?.lead_id || req.body?.id || req.query?.id;
  const targetPhone = req.body?.phone || req.query?.phone || req.body?.client_mobile || req.query?.client_mobile || req.user.phone;

  let leadRows;
  if (targetLeadId) {
    [leadRows] = await pool.query(
      `SELECT l.*, qp.document_verified, qp.bank_loan_processed,
              qp.project_cost AS qualified_project_cost, qp.pm_subsidy_amount,
              qp.cm_subsidy_amount, qp.approved_capacity,
              banker.name AS banker_name, installer.name AS installer_name
       FROM leads l
       LEFT JOIN lead_qualified_profiles qp ON qp.lead_id = l.id
       LEFT JOIN users banker ON banker.id = l.banker_id
       LEFT JOIN users installer ON installer.id = l.installer_id
       WHERE l.id = ? OR l.client_id = ?
       ORDER BY (l.id = ?) DESC LIMIT 1`,
      [targetLeadId, targetLeadId, targetLeadId]
    );
  }
  if (!leadRows || !leadRows.length) {
    [leadRows] = await pool.query(
      `SELECT l.*, qp.document_verified, qp.bank_loan_processed,
              qp.project_cost AS qualified_project_cost, qp.pm_subsidy_amount,
              qp.cm_subsidy_amount, qp.approved_capacity,
              banker.name AS banker_name, installer.name AS installer_name
       FROM leads l
       LEFT JOIN lead_qualified_profiles qp ON qp.lead_id = l.id
       LEFT JOIN users banker ON banker.id = l.banker_id
       LEFT JOIN users installer ON installer.id = l.installer_id
       WHERE l.client_id = ? OR l.phone = ? OR (l.phone IS NOT NULL AND ? IS NOT NULL AND RIGHT(l.phone, 10) = RIGHT(?, 10))
       ORDER BY (l.client_id = ?) DESC, l.id DESC LIMIT 1`,
      [req.user.id, targetPhone, targetPhone, targetPhone, req.user.id]
    );
  }

  const lead = leadRows[0];
  if (!lead) {
    return res.status(404).json({
      status: false,
      success: false,
      message: 'No lead is linked to this client account'
    });
  }

  const [progressRows, documentRows, paymentRows, historyRows] = await Promise.all([
    pool.query('SELECT stage_key, status, note, completed_at, updated_at FROM lead_workflow_progress WHERE lead_id = ?', [lead.id]),
    pool.query('SELECT stage_key, category_key, created_at FROM lead_documents WHERE lead_id = ?', [lead.id]),
    pool.query('SELECT amount, payment_date FROM lead_payments WHERE lead_id = ? ORDER BY payment_date ASC, id ASC', [lead.id]),
    pool.query('SELECT stage_key, new_status, note, created_at FROM lead_workflow_history WHERE lead_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [lead.id])
  ]).then(results => results.map(([rows]) => rows));

  const progress = new Map(progressRows.map(row => [row.stage_key, row]));
  const documentKeys = new Set(documentRows.map(row => `${row.stage_key}:${row.category_key}`));
  const mobileStageMeta = {
    lead: { legacyKey: 'lead', name: 'Lead Information & Intake' },
    document: { legacyKey: 'document', name: 'Customer Document Verification' },
    qualified: { legacyKey: 'qualified', name: 'Qualification, Capacity & Quotation' },
    bank_documents: { legacyKey: 'application_document', name: 'Bank Loan Documents' },
    bank_loan_process: { legacyKey: 'bank_loan_process', name: 'Bank Loan Processing & Sanctions' },
    payment: { legacyKey: 'payment_received', name: 'Customer Payment Collections' },
    discom: { legacyKey: 'material_dispatch', name: 'DISCOM Net-Metering Approval' },
    installation: { legacyKey: 'installation', name: 'Rooftop Solar Installation' },
    project_commissioning: { legacyKey: 'net_metering', name: 'Plant Commissioning & Certificate' },
    subsidy: { legacyKey: 'subsidy', name: 'PM & CM Subsidy Claim' },
    disbursed: { legacyKey: 'disbursed', name: 'Final Disbursement & Settlement' }
  };
  const normalizeStatus = (workflowKey, status) => {
    let s = (status || 'pending').toLowerCase().trim();
    if (s === 'in-progress') s = 'in_progress';
    if (s === 'new') s = 'pending';
    if (s === 'complete' || s === 'approved' || s === 'done') s = 'completed';
    return ['pending', 'in_progress', 'completed', 'rejected'].includes(s) ? s : 'pending';
  };
  let legacyIsClient = 0;
  try {
    const leg = typeof lead.legacy_data === 'string' ? JSON.parse(lead.legacy_data || '{}') : (lead.legacy_data || {});
    legacyIsClient = Number(leg.is_client || 0);
  } catch {}
  const isLeadApproved = lead.approval_status === 'approved';
  const isClientLead = isLeadApproved && (lead.conversion_status === 'client' || Number(lead.is_client) === 1 || legacyIsClient === 1);

  const statusFor = workflowKey => {
    let s = normalizeStatus(workflowKey, progress.get(workflowKey)?.status);
    if ((workflowKey === 'document' || workflowKey === 'lead') && isClientLead) {
      return 'completed';
    }
    return s;
  };
  const formatDate = value => value
    ? new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value)).replaceAll('/', '-')
    : null;
  const messagesFor = workflowKey => {
    const seen = new Set();
    const messages = historyRows
      .filter(row => row.stage_key === workflowKey && row.note?.trim())
      .map(row => ({ message: row.note.trim(), date: formatDate(row.created_at) }))
      .filter(item => {
        const fingerprint = `${item.message.toLowerCase()}|${item.date || ''}`;
        if (seen.has(fingerprint)) return false;
        seen.add(fingerprint);
        return true;
      })
      .slice(0, 3);
    if (messages.length) return messages;
    const row = progress.get(workflowKey);
    return row?.note ? [{ message: row.note, date: formatDate(row.updated_at) }] : [];
  };
  const isStageDone = workflowKey => statusFor(workflowKey) === 'completed';
  const hasDocument = (stages, categories) => stages.some(stage => categories.some(category => documentKeys.has(`${stage}:${category}`)));
  const detail = (label, status, date = '', amount = null) => ({ label, status: Boolean(status), date, amount });

  const detailsForLegacyKey = {
    lead: [
      detail('Lead Intake', isStageDone('lead') || Boolean(lead.name)),
      detail('Bank Loan Required', isStageDone('lead') || lead.bank_loan_required === 'yes')
    ],
    document: [
      detail('Selfie', isStageDone('document') || hasDocument(['document'], ['selfie', 'selfie_photo']) || isClientLead),
      detail('Pan Card', isStageDone('document') || hasDocument(['document'], ['pan', 'pan_card']) || isClientLead),
      detail('Aadhar', isStageDone('document') || hasDocument(['document'], ['aadhaar']) || (
        hasDocument(['document'], ['aadhaar_front']) && hasDocument(['document'], ['aadhaar_back'])
      ) || isClientLead),
      detail('Electricity Bill', isStageDone('document') || hasDocument(['document'], ['electricity_bill', 'electricity_bill_1', 'electricity_bill_2']) || isClientLead),
      detail('Bank Details', isStageDone('document') || hasDocument(['document'], ['bank_passbook', 'bank_passbook_cancelled_cheque', 'cancelled_cheque']) || isClientLead)
    ],
    qualified: [
      detail('Document Verified', isStageDone('qualified') || Boolean(lead.document_verified || isClientLead)),
      detail('Bank Loan Processed', isStageDone('qualified') || Boolean(lead.bank_loan_processed)),
      detail('Project Cost', isStageDone('qualified') || Boolean(lead.qualified_project_cost || lead.project_cost), '', lead.qualified_project_cost || lead.project_cost || null),
      detail('PM Subsidy', isStageDone('qualified') || Number(lead.pm_subsidy_amount) > 0, '', lead.pm_subsidy_amount || null),
      detail('CM Subsidy', isStageDone('qualified') || Number(lead.cm_subsidy_amount) > 0, '', lead.cm_subsidy_amount || null)
    ],
    application_document: [
      detail('Application Acknowledgement', isStageDone('bank_documents') || hasDocument(['bank_documents'], ['application_acknowledgement'])),
      detail('Net Meter Agreement', isStageDone('bank_documents') || hasDocument(['bank_documents', 'discom'], ['net_metering_agreement'])),
      detail('Feasibility Document', isStageDone('bank_documents') || hasDocument(['bank_documents'], ['feasibility_document'])),
      detail('Feasibility Report', isStageDone('bank_documents') || hasDocument(['bank_documents', 'discom'], ['feasibility_report'])),
      detail('E-Token', isStageDone('bank_documents') || hasDocument(['bank_documents'], ['e_token'])),
      detail('Bank Approval Letter', isStageDone('bank_documents') || hasDocument(['bank_documents'], ['bank_digital_approval_letter'])),
      detail('Invoice', isStageDone('bank_documents') || hasDocument(['bank_documents'], ['invoice'])),
      detail('Quotation', isStageDone('bank_documents') || hasDocument(['bank_documents', 'qualified'], ['quotation'])),
      detail('CM Subsidy Document', isStageDone('bank_documents') || hasDocument(['qualified'], ['cm_subsidy_document']))
    ],
    bank_loan_process: [
      detail(lead.banker_name ? `${lead.banker_name} assigned as banker` : 'Banker Assigned', Boolean(lead.banker_id || isStageDone('bank_loan_process'))),
      detail('Subsidy Bank Document', isStageDone('bank_loan_process') || hasDocument(['bank_loan_process'], ['subsidy_cheque'])),
      detail('Loan Bank Document', isStageDone('bank_loan_process') || hasDocument(['bank_loan_process'], ['loan_cheque']))
    ],
    payment_received: paymentRows.length
      ? paymentRows.map((payment, index) => detail(`Payment ${index + 1}`, true, formatDate(payment.payment_date), payment.amount))
      : [detail('Customer Payment Collection', isStageDone('payment'), null, null)],
    material_dispatch: [
      detail('DISCOM Feasibility', isStageDone('discom') || hasDocument(['discom', 'bank_documents'], ['feasibility_report', 'feasibility_document'])),
      detail('Net Metering Agreement', isStageDone('discom') || hasDocument(['discom', 'bank_documents'], ['net_metering_agreement'])),
      detail('Work Completion Report', isStageDone('discom') || hasDocument(['discom'], ['work_completion_report']))
    ],
    installation: [
      detail(
        lead.installer_name ? `${lead.installer_name} assigned as Installer` : 'Installer Assigned',
        Boolean(lead.installer_id || isStageDone('installation')), null, null
      ),
      detail('Rooftop Solar Installed', isStageDone('installation') || Boolean(lead.installation_date))
    ],
    net_metering: [
      detail('Net Meter Testing', isStageDone('project_commissioning') || hasDocument(['project_commissioning'], ['testing_of_net_meter'])),
      detail('Solar Meter Testing', isStageDone('project_commissioning') || hasDocument(['project_commissioning'], ['testing_of_solar_meter'])),
      detail('Commissioning Certificate', isStageDone('project_commissioning') || hasDocument(['project_commissioning'], ['project_commissioning_certificate']))
    ],
    subsidy: [
      detail('PM Subsidy Claim', isStageDone('subsidy')),
      detail('CM Subsidy Claim', isStageDone('subsidy'))
    ],
    disbursed: [
      detail('PM Subsidy Approval Date', Boolean(lead.pm_subsidy_approval_date || lead.subsidy_approval_date || isStageDone('disbursed')), formatDate(lead.pm_subsidy_approval_date || lead.subsidy_approval_date), null),
      detail('CM Subsidy Approval Date', Boolean(lead.cm_subsidy_approval_date), formatDate(lead.cm_subsidy_approval_date), null),
      detail('Final Settlement & Disbursed', isStageDone('disbursed'))
    ]
  };

  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');

  const steps = WORKFLOW_STAGES.map((stage, index) => {
    const meta = mobileStageMeta[stage.key];
    const isAllowed = isSuper || userPerms.includes(`workflow.stage.${stage.key}`);
    const stStatus = statusFor(stage.key);
    return {
      step_key: meta.legacyKey,
      workflow_key: stage.key,
      key: meta.legacyKey,
      node_key: stage.key,
      step_number: index + 1,
      step_name: meta.name || stage.label,
      label: stage.label,
      status: stStatus,
      is_completed: stStatus === 'completed' ? 1 : 0,
      admin_messages: messagesFor(stage.key),
      step_details: detailsForLegacyKey[meta.legacyKey] || [],
      permission: isAllowed,
      isAllowed: isAllowed,
      can_edit: isAllowed
    };
  });
  const completedSteps = steps.filter(step => step.status === 'completed').length;
  const currentStep = steps.find(step => step.status !== 'completed') || steps[steps.length - 1];
  const summary = {
    completed_steps: completedSteps,
    total_steps: steps.length,
    progress_percent: Math.round((completedSteps / steps.length) * 100),
    current_step_key: currentStep.workflow_key,
    current_step_name: currentStep.step_name,
    current_step_number: currentStep.step_number
  };

  const isDocVerified = Number(lead.document_verified) === 1 || steps.find(s => s.workflow_key === 'document')?.status === 'completed' || isClientLead;
  const isReqUserVerified = Number(req.user.is_verified) === 1 || req.user.verification_status === 'verified' || isClientLead;

  if (isClientLead && Number(req.user.is_verified) !== 1) {
    pool.query('UPDATE users SET is_verified = 1, verification_status = "verified", updated_at = NOW() WHERE id = ?', [req.user.id]).catch(() => {});
  }
  if (isClientLead && Number(lead.document_verified) !== 1) {
    pool.query('UPDATE lead_qualified_profiles SET document_verified = 1 WHERE lead_id = ?', [lead.id]).catch(() => {});
  }

  res.json({
    status: true,
    success: true,
    message: 'Lead overview fetched successfully',
    leadId: lead.id,
    customer_name: lead.name || req.user.name,
    capacity: lead.approved_capacity ? `${lead.approved_capacity} kW` : null,
    summary,
    data: steps,
    steps,
    current_status: lead.lifecycle_status || 'open',
    approval_status: lead.approval_status || 'pending',
    approvalStatus: lead.approval_status || 'pending',
    is_client: isClientLead ? 1 : 0,
    isClient: isClientLead,
    is_verified: isReqUserVerified ? 1 : 0,
    isVerified: Boolean(isReqUserVerified),
    verification_status: isReqUserVerified ? (req.user.verification_status || 'verified') : (req.user.verification_status || 'pending')
  });
}));

router.all(['/get-system-details', '/system-details'], authenticate, asyncHandler(compat.systemDetails));

// ==========================================
// 4. LEADS & WORKFLOW
// ==========================================

router.post('/my-leads', authenticate, asyncHandler(compat.leadList));
router.all(['/get-direct-clients', '/direct-clients'], authenticate, asyncHandler(compat.directClients));

// POST /lead-create
router.post('/lead-create', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.createLead));

router.post('/lead-update/:id', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.leadUpdate));

router.post('/bank-details-update/:id', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.bankUpdate));

router.get('/client-workflow', authenticate, asyncHandler(compat.workflowData));

router.get('/client-workflow-steps/:clientMobile', authenticate, asyncHandler(compat.workflowSteps));

router.put('/client-workflow-stage/:stageKey', authenticate, forbidFeederMutation, asyncHandler(compat.workflowStageUpdate));

router.post('/document-upload', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.documentUpload));

router.post('/upload-geo-tagged-photo', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.geoUpload));

router.get('/get-available-serials', authenticate, asyncHandler(compat.availableSerials));

router.post('/installation-update', authenticate, forbidFeederMutation, upload.any(), asyncHandler(compat.installationUpdate));

router.get('/client-communications/:leadId', authenticate, asyncHandler(compat.communications));

// ==========================================
// 5. PRODUCTS & CATALOG
// ==========================================

router.get('/products', authenticate, asyncHandler(compat.products));

// POST /cart-create, /cart-view, /cart-update
router.post('/cart-create', authenticate, upload.any(), asyncHandler(compat.cartCreate));

router.post('/cart-view', authenticate, asyncHandler(compat.cartView));

router.post('/cart-update', authenticate, asyncHandler(compat.cartUpdate));

// ==========================================
// 6. TICKETS & NOTIFICATIONS
// ==========================================

// GET /get-ticket-clients & /ticket-clients
router.all(['/get-ticket-clients', '/ticket-clients'], authenticate, asyncHandler(async (req, res) => {
  const isCustomer = roleCodeOf(req.user) === 'CLIENT';
  if (isCustomer) {
    return res.json({ status: true, clients: [], leads: [], data: [] });
  }

  const access = await compat.scope(req.user, 'l');

  const [rows] = await pool.query(`
    SELECT l.id,
           l.name,
           l.phone,
           l.consumer_no,
           l.application_number,
           l.client_id
    FROM leads l
    WHERE l.deleted_at IS NULL AND ${access.sql}
    ORDER BY l.id DESC
  `, access.values);

  const list = rows.map(r => ({
    id: r.id,
    name: r.name || `Lead #${r.id}`,
    phone: r.phone,
    consumer_no: r.consumer_no,
    application_number: r.application_number,
    lead_id: r.id,
    client_id: r.client_id || r.id,
  }));

  res.json({
    status: true,
    total: list.length,
    clients: list,
    leads: list,
    data: list,
  });
}));

// POST /create-ticket & /ticket-generate
router.post(['/create-ticket', '/ticket-generate'], authenticate, upload.any(), asyncHandler(async (req, res) => {
  const { subject, description, priority, category, sub_category, client_id, assigned_to } = req.body;
  const ticketSubject = subject || 'Mobile App Support Ticket';
  const ticketDesc = description || req.body.message || '';

  const isCustomer = roleCodeOf(req.user) === 'CLIENT';
  let targetClientId = req.user.id;

  if (isCustomer) {
    targetClientId = req.user.id;
  } else if (client_id) {
    targetClientId = Number(client_id);
    const isSuperAdmin = req.user.role_code === 'SUPER_ADMIN';
    const isAdmin = req.user.role_code === 'ADMIN';

    if (!isSuperAdmin && !isAdmin) {
      const access = await compat.scope(req.user, 'l');
      const [[leadCheck]] = await pool.query(`
        SELECT l.id, l.client_id FROM leads l
        WHERE (l.id = ? OR l.client_id = ?) AND l.deleted_at IS NULL AND ${access.sql}
        LIMIT 1
      `, [targetClientId, targetClientId, ...access.values]);

      if (!leadCheck) {
        const visibleIds = await visibleUserIds(req.user);
        const [[clientCheck]] = await pool.query(`
          SELECT u.id FROM users u
          JOIN leads l ON (l.client_id = u.id OR (l.phone = u.phone AND u.phone IS NOT NULL AND u.phone != '')) AND l.deleted_at IS NULL
          WHERE u.id = ? AND u.deleted_at IS NULL AND ${access.sql}
          LIMIT 1
        `, [targetClientId, ...access.values]);

        if (!clientCheck && !visibleIds.includes(targetClientId)) {
          return res.status(403).json({ status: false, message: 'Selected client is outside your leads' });
        }
      }
    }
  } else {
    // If user is customer, resolve their lead so tickets.client_id accurately stores lead id
    const [[custLead]] = await pool.query(
      'SELECT id FROM leads WHERE (client_id = ? OR (phone = ? AND phone IS NOT NULL AND phone != "")) AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
      [req.user.id, req.user.phone || '']
    );
    targetClientId = custLead?.id || req.user.id;
  }

  const ticketNo = `TKT-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
  const attachment = req.files?.[0] ? `tickets/${req.files[0].filename}` : null;

  const normalizedPriority = String(priority || 'High').toLowerCase();
  const ticketPriority = normalizedPriority.charAt(0).toUpperCase() + normalizedPriority.slice(1);

  // Fetch actual existing columns in tickets table to avoid ER_BAD_FIELD_ERROR
  const [columnsRows] = await pool.query('SHOW COLUMNS FROM tickets');
  const availableCols = new Set(columnsRows.map((c) => c.Field));

  const rowData = {
    ticket_number: ticketNo,
    subject: ticketSubject,
    description: ticketDesc,
    priority: ticketPriority,
    status: 1,
    client_id: targetClientId,
  };

  // Auto-assign to self if user is employee/staff (non-customer)
  if (!isCustomer) {
    const assignedUser = assigned_to ? Number(assigned_to) : req.user.id;
    if (availableCols.has('assigned_to')) {
      rowData.assigned_to = assignedUser;
    }
    if (availableCols.has('assigned_by')) {
      rowData.assigned_by = req.user.id;
    }
  }

  if (availableCols.has('category')) {
    rowData.category = category || 'General Support & Inquiry';
  }
  if (availableCols.has('sub_category')) {
    rowData.sub_category = sub_category || 'Other Support Request';
  }
  if (availableCols.has('updated_by')) {
    rowData.updated_by = req.user.id;
  }
  if (availableCols.has('attachment') && attachment) {
    rowData.attachment = attachment;
  }
  if (availableCols.has('lead_id')) {
    rowData.lead_id = targetClientId;
  }
  if (availableCols.has('created_at')) {
    rowData.created_at = new Date();
  }
  if (availableCols.has('updated_at')) {
    rowData.updated_at = new Date();
  }

  const keys = Object.keys(rowData).filter((k) => availableCols.has(k));
  const values = keys.map((k) => rowData[k]);
  const placeholders = keys.map(() => '?').join(', ');

  const [result] = await pool.query(
    `INSERT INTO tickets (${keys.join(', ')}) VALUES (${placeholders})`,
    values
  );

  // Insert initial ticket status history
  try {
    const histNotes = !isCustomer ? 'Ticket raised by employee and auto-assigned' : 'Ticket raised via mobile app';
    await pool.query(
      `INSERT INTO ticket_status_history (ticket_id, old_status, new_status, updated_by, old_notes, new_notes)
       VALUES (?, NULL, 1, ?, NULL, ?)`,
      [result.insertId, req.user.id, histNotes]
    );
  } catch (errHist) {
    console.warn('Initial ticket status history warning:', errHist?.message);
  }

  res.status(201).json({
    status: true,
    message: 'Ticket raised successfully',
    ticket_id: result.insertId,
    ticket_number: ticketNo,
    data: {
      id: result.insertId,
      ticket_number: ticketNo,
      subject: ticketSubject,
      title: ticketSubject,
      description: ticketDesc,
      priority: ticketPriority.toLowerCase(),
      status: 'open',
      status_name: 'Open',
      client_id: targetClientId,
      assigned_to: rowData.assigned_to || null,
      assigned_by: rowData.assigned_by || null,
      attachment: attachment ? absoluteUploadUrl(req, attachment) : null,
      created_at: new Date().toISOString(),
    },
  });
}));

router.all(['/get-my-tickets', '/client-tickets'], authenticate, asyncHandler(compat.ticketList));

router.all(['/update-ticket-status', '/update-ticket', '/ticket-update', '/tickets/status', '/tickets/:id/status'], authenticate, upload.any(), asyncHandler(compat.ticketUpdate));

router.all(['/get-notifications', '/notifications'], authenticate, asyncHandler(compat.notifications));

// POST /notifications/mark-read & /mark-notification-read
router.all(['/notifications/mark-read', '/mark-notification-read', '/read-notification'], authenticate, asyncHandler(async (req, res) => {
  const notificationId = req.body?.nu_id || req.body?.notification_id || req.body?.id;
  if (notificationId) {
    await pool.query('UPDATE system_notifications SET read_at = NOW() WHERE id = ? AND recipient_user_id = ?', [notificationId, req.user.id]);
  } else {
    await pool.query('UPDATE system_notifications SET read_at = NOW() WHERE recipient_user_id = ?', [req.user.id]);
  }
  res.json({ status: true, success: true, message: 'Marked as read' });
}));

module.exports = router;
