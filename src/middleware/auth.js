const pool = require('../config/db');
const { verifyAccessToken } = require('../utils/tokens');

async function authenticate(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    if (!header.startsWith('Bearer ')) return res.status(401).json({ message: 'Authentication required' });
    const payload = verifyAccessToken(header.slice(7));
    const [rows] = await pool.query(
      `SELECT u.id, u.public_id, u.name, u.email, u.phone, u.role_id, u.parent_id,
              u.status, r.code AS role_code, r.name AS role_name, r.rank AS role_rank
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.id = ? AND u.deleted_at IS NULL AND u.status = 'active' LIMIT 1`,
      [payload.sub],
    );
    if (!rows[0]) return res.status(401).json({ message: 'Account is inactive or unavailable' });
    req.user = rows[0];
    req.user.impersonated_by = payload.impersonated_by || null;
    next();
  } catch (_) {
    return res.status(401).json({ message: 'Invalid or expired access token' });
  }
}

module.exports = authenticate;
