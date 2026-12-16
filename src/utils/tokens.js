const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'duak-default-jwt-access-secret-fallback-key-2026';
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'duak-default-jwt-refresh-secret-fallback-key-2026';

const signAccessToken = (user, impersonatedBy = null) => jwt.sign(
  { sub: user.id, role: user.role_code, type: 'access', impersonated_by: impersonatedBy },
  ACCESS_SECRET,
  { expiresIn: process.env.ACCESS_TOKEN_TTL || '15m', issuer: 'duak-api' },
);

const signMobileAccessToken = (user) => jwt.sign(
  { sub: user.id, role: user.role_code, type: 'access', client: 'mobile' },
  ACCESS_SECRET,
  { expiresIn: process.env.MOBILE_ACCESS_TOKEN_TTL || '180d', issuer: 'duak-api' },
);

const signRefreshToken = (sessionId, userId) => jwt.sign(
  { sub: userId, sid: sessionId, type: 'refresh' },
  REFRESH_SECRET,
  { expiresIn: `${Number(process.env.REFRESH_TOKEN_DAYS || 7)}d`, issuer: 'duak-api' },
);

const verifyAccessToken = (token) => jwt.verify(token, ACCESS_SECRET, { issuer: 'duak-api' });
const verifyRefreshToken = (token) => jwt.verify(token, REFRESH_SECRET, { issuer: 'duak-api' });
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

module.exports = { signAccessToken, signMobileAccessToken, signRefreshToken, verifyAccessToken, verifyRefreshToken, hashToken };
