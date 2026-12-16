const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const authenticate = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const metaRoutes = require('./routes/meta');
const leadRoutes = require('./routes/leads');
const leadImportRoutes = require('./routes/leadImport');
const settingRoutes = require('./routes/settings');
const ticketRoutes = require('./routes/tickets');
const categoryRoutes = require('./routes/categories');
const productRoutes = require('./routes/products');
const serialRoutes = require('./routes/serials');
const billingRoutes = require('./routes/billing');
const notificationRoutes = require('./routes/notifications');
const mobileRoutes = require('./routes/mobile');
const tablePreferenceRoutes = require('./routes/tablePreferences');

const fs = require('fs');
const pool = require('./config/db');
const asyncHandler = require('./utils/asyncHandler');
const { resolveUploadPath } = require('./services/storage');

const app = express();
const envOrigins = (process.env.FRONTEND_URL || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const allowedOrigins = new Set([
  ...envOrigins,
  'https://crm.duak.in',
  'https://tender.duak.in',
  'https://admin.soraenergy.in',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
]);
const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  const clean = String(origin).trim().replace(/\/$/, '');
  if (allowedOrigins.has(clean)) return true;
  if (/^https?:\/\/([a-z0-9-]+\.)*duak\.in(:\d+)?$/i.test(clean)) return true;
  if (/^https?:\/\/([a-z0-9-]+\.)*soraenergy\.in(:\d+)?$/i.test(clean)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)) return true;
  return false;
};
app.set('trust proxy', 1); app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } })); app.use(cors({ origin: (origin, done) => isAllowedOrigin(origin) ? done(null, true) : done(new Error('Origin not allowed')), credentials: true })); app.use(express.json({ limit: '50mb' })); app.use(express.urlencoded({ limit: '50mb', extended: true })); app.use(cookieParser()); app.use(morgan(process.env.NODE_ENV === 'test' ? 'tiny' : 'dev'));
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/users/:id/photo', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT profile_photo FROM user_profiles WHERE user_id=?', [req.params.id]);
  const filePath = resolveUploadPath(rows[0]?.profile_photo);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ message: 'Photo not found' });
  res.sendFile(filePath);
}));
app.get('/api/settings/logo', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const [rows] = await pool.query(
    "SELECT setting_value FROM app_settings WHERE setting_key IN ('logoUrl', 'logo', 'logo_url', 'company_logo') AND setting_value IS NOT NULL AND setting_value != '' ORDER BY updated_at DESC LIMIT 1"
  );
  const logoSetting = rows[0]?.setting_value;
  const filePath = logoSetting ? resolveUploadPath(logoSetting) : null;
  if (filePath && fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  const fallbacks = [
    path.join(__dirname, '../uploads/settings/logo.png'),
    path.join(__dirname, '../../frontend/public/logoduak.png'),
    path.join(__dirname, '../../frontend/public/logo.png'),
  ];
  for (const fallback of fallbacks) {
    if (fs.existsSync(fallback)) return res.sendFile(fallback);
  }
  return res.status(404).json({ message: 'Logo not found' });
}));
app.use('/api/auth', authRoutes);
app.use('/api/notifications', authenticate, notificationRoutes);
app.use('/api', mobileRoutes);
// The legacy mobile API owns GET /api/products and returns its older catalog
// shape. Keep that contract intact, and expose the management list at a
// dedicated path so the React catalog receives tracking/status fields.
app.use('/api/management/products', authenticate, productRoutes);
app.use('/api/users', authenticate, userRoutes);
app.use('/api/leads/import-excel', authenticate, leadImportRoutes);
app.use('/api/leads', authenticate, leadRoutes);
app.use('/api/settings', authenticate, settingRoutes);
app.use('/api/tickets', authenticate, ticketRoutes);
app.use('/api/categories', authenticate, categoryRoutes);
app.use('/api/products', authenticate, productRoutes);
app.use('/api/serials', authenticate, serialRoutes);
app.use('/api/billing', authenticate, billingRoutes);
app.use('/api/table-preferences', authenticate, tablePreferenceRoutes);
app.use('/api', authenticate, metaRoutes);
app.use((_req, res) => res.status(404).json({ message: 'Route not found' }));
app.use((error, req, res, _next) => {
  const requestId = req.get('x-request-id') || require('crypto').randomUUID();
  if (error.name === 'MulterError') return res.status(422).json({ message: error.code === 'LIMIT_FILE_SIZE' ? (req.path.includes('/settings/web') ? 'Logo size must be 2 MB or less' : 'Each document must be 10 MB or less') : error.message });
  if (error.name === 'ZodError') return res.status(422).json({ message: 'Validation failed', errors: error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })) });
  const databaseMessages = {
    ER_BAD_FIELD_ERROR: 'The server database is missing a field required for this action',
    ER_NO_SUCH_TABLE: 'The server database is missing a table required for this action',
    ER_NO_REFERENCED_ROW_2: 'A related record required for this action is missing',
    ER_DUP_ENTRY: 'This record already exists',
  };
  const status = error.status || (error.code === 'ER_DUP_ENTRY' ? 409 : 500);
  const message = error.status ? error.message : (databaseMessages[error.code] || error.message || 'The server could not complete this action');
  const errorCode = error.code || (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_FAILED');
  console.error(`[${requestId}] ${req.method} ${req.originalUrl}`, error);
  return res.status(status).json({ message, errorCode, requestId });
});
module.exports = app;
