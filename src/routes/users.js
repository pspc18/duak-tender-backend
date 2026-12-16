const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize, authorizeAny } = require('../middleware/authorize');
const { visibleUserIds, descendantIds, assertVisible, hasGlobalUserScope } = require('../services/visibility');
const audit = require('../services/audit');
const { resolveUploadPath, relativeUploadPath, publicUploadUrl } = require('../services/storage');

const router = express.Router();
router.get('/online-presence',asyncHandler(async(req,res)=>{
  if(req.user.role_code!=='ADMIN')return res.status(403).json({message:'Only administrators can view online presence'});
  const ids=req.app.locals.getOnlineUserIds?.()||[];
  if(!ids.length)return res.json({employees:[],hierarchyMembers:[],totalOnline:0});
  const [rows]=await pool.query(`SELECT u.id,u.name,u.phone,u.email,r.code roleCode,r.name roleName,up.profile_photo profilePhoto FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.id IN (${ids.map(()=>'?').join(',')}) AND u.id<>? AND u.status='active' AND u.deleted_at IS NULL ORDER BY r.rank,u.name`,[...ids,req.user.id]);
  const employees=rows.filter(row=>row.roleCode==='EMPLOYEE');
  const hierarchyCodes=new Set(['STATE_DISTRIBUTOR','DISTRICT_DISTRIBUTOR','DEALER','RM','SUPERVISOR','INSTALLER']);
  const hierarchyMembers=rows.filter(row=>hierarchyCodes.has(row.roleCode));
  res.json({employees,hierarchyMembers,totalOnline:rows.length});
}));
const uploadDir = path.join(__dirname, '../../uploads'); fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ storage: multer.diskStorage({ destination: (req,_file,done) => { const dir=path.join(uploadDir,'users',String(Number(req.params.id)));fs.mkdirSync(dir,{recursive:true});done(null,dir); }, filename: (_req, file, done) => done(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }), limits: { fileSize: 8 * 1024 * 1024, files: 12 }, fileFilter: (_req, file, done) => { if(['image/jpeg','image/png','image/webp','application/pdf'].includes(file.mimetype))return done(null,true);const error=new Error('Only PDF, JPG, PNG or WEBP documents are allowed');error.status=422;done(error); } });
const requireVisibleUser = async (req,res,next) => { try { await assertVisible(req.user,req.params.id); next(); } catch(error) { next(error); } };
const userSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email().transform((v) => v.toLowerCase()),
  phone: z.union([z.string().trim().regex(/^[0-9]{10}$/), z.literal(''), z.null()]).optional(),
  password: z.string().min(1).max(100).optional(),
  username: z.string().max(100).optional(),
  roleCode: z.string().min(2), parentId: z.coerce.number().int().positive(), status: z.enum(['active', 'inactive']).optional(),
});

const selectFields = `u.id, u.public_id, u.legacy_unique_id, u.parent_id, u.name, u.email, u.phone, u.password_show, u.status, u.verification_status, u.is_verified, u.last_login_at, u.deleted_at,
  u.created_at, u.updated_at, r.code role_code, r.name role_name, r.rank role_rank,
  COALESCE(NULLIF(p.name, ''), NULLIF(lo.name, ''), NULLIF(p.phone, ''), NULLIF(lo.phone, '')) parent_name,
  COALESCE(pr.name, lor.name, 'Division / Partner') parent_role_name,
  COALESCE(p.id, lo.id) effective_parent_id,
  up.username, up.profile_photo,
  up.personal_details, up.employment_details, up.business_details, up.geography,
  l.id as lead_id, l.consumer_no, l.application_number, l.sanctioned_load,
  COALESCE(l.applied_capacity, l.support_capacity) as applied_capacity,
  l.installation_date, l.project_cost, l.conversion_status,
  lo.id as lead_owner_id, lo.name as lead_owner_name,
  COALESCE(JSON_UNQUOTE(JSON_EXTRACT(lop.business_details, '$.firmName')), JSON_UNQUOTE(JSON_EXTRACT(pp.business_details, '$.firmName')), '') as lead_owner_firm,
  gs.name as state_name, gd.name as district_name,
  disc.name as discom_name, disc.short_name as discom_short_name,
  (SELECT COUNT(*) FROM user_documents ud WHERE ud.user_id=u.id) document_count`;
const parseJson = (value, fallback = {}) => {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
};
const mapUser = (u) => {
  const pDetails = parseJson(u.personal_details);
  const resolvedParentId = u.effective_parent_id || u.parent_id || u.lead_owner_id || null;
  const resolvedParentName = u.parent_name || u.lead_owner_name || null;
  const resolvedParentRole = u.parent_role_name || (u.lead_owner_name ? 'Division / Partner' : null);

  return {
    id: u.id,
    publicId: u.public_id,
    legacyUniqueId: u.legacy_unique_id,
    parentId: resolvedParentId,
    name: u.name,
    email: u.email,
    phone: u.phone,
    status: u.status,
    deletedAt: u.deleted_at,
    lastLoginAt: u.last_login_at,
    createdAt: u.created_at,
    updatedAt: u.updated_at,
    username: u.username || u.phone || '—',
    passwordShow: u.password_show || '—',
    hasPhoto: Boolean(u.profile_photo),
    profilePhoto: u.profile_photo ? (publicUploadUrl(u.profile_photo) || `/api/users/${u.id}/photo`) : null,
    documentCount: Number(u.document_count || 0),
    personalDetails: pDetails,
    employmentDetails: parseJson(u.employment_details),
    businessDetails: parseJson(u.business_details),
    geography: (() => {
      const g = parseJson(u.geography, {});
      return {
        stateIds: Array.isArray(g?.stateIds) ? g.stateIds : [],
        districtIds: Array.isArray(g?.districtIds) ? g.districtIds : [],
        cityIds: Array.isArray(g?.cityIds) ? g.cityIds : [],
      };
    })(),
    role: { code: u.role_code, name: u.role_name, rank: u.role_rank },
    parent: resolvedParentName ? { id: resolvedParentId, name: resolvedParentName, roleName: resolvedParentRole, firmName: u.lead_owner_firm || '' } : null,
    // Client specific fields
    leadId: u.lead_id,
    consumerNo: u.consumer_no || pDetails.consumer_no || pDetails.consumerNo || '—',
    applicationNumber: u.application_number || '—',
    sanctionedLoad: u.sanctioned_load ? `${u.sanctioned_load} kW` : '—',
    appliedCapacity: u.applied_capacity ? `${u.applied_capacity} kW` : '—',
    installationDate: u.installation_date || '—',
    projectCost: u.project_cost ? `₹${Number(u.project_cost).toLocaleString('en-IN')}` : '—',
    conversionStatus: u.conversion_status || (u.role_code === 'CLIENT' ? 'client' : 'lead'),
    isClient: u.conversion_status === 'client' || (!u.conversion_status && u.role_code === 'CLIENT'),
    verificationStatus: u.verification_status || 'pending',
    isVerified: u.verification_status === 'verified' || u.verification_status === 'completed' || u.is_verified === 1 || u.is_verified === '1',
    leadOwner: u.lead_owner_name ? { id: u.lead_owner_id, name: u.lead_owner_name, firmName: u.lead_owner_firm } : (resolvedParentName ? { id: resolvedParentId, name: resolvedParentName, firmName: '' } : null),
    stateName: u.state_name || '—',
    districtName: u.district_name || '—',
    discomName: u.discom_short_name ? `${u.discom_short_name} (${u.discom_name})` : (u.discom_name || ''),
  };
};

async function validatePlacement(actor, parentId, roleCode, connection = pool, currentUserId = null) {
  await assertVisible(actor, parentId, connection);
  const [rows] = await connection.query(
    `SELECT p.id, p.role_id, pr.code parent_role_code, pr.rank parent_rank, r.id target_role_id, r.code target_role_code, r.rank target_rank
     FROM users p JOIN roles pr ON pr.id=p.role_id JOIN roles r ON r.code=?
     WHERE p.id=? AND p.deleted_at IS NULL AND p.status='active'`, [roleCode, parentId],
  );
  const placement = rows[0];
  if (!placement) { const error = new Error('Parent or role not found'); error.status = 422; throw error; }
  // Temporarily commented out as requested so any active visible user can be assigned as parent regardless of role rank:
  // const isFeederUnderSubDivision = placement.target_role_code === 'SUPERVISOR' && placement.parent_role_code === 'RM';
  // if (placement.target_rank <= placement.parent_rank && !isFeederUnderSubDivision) { const error = new Error('Selected role must be below the parent role'); error.status = 422; throw error; }
  // const isSubDivisionAssigningFeeder = actor.role_code === 'RM' && placement.target_role_code === 'SUPERVISOR';
  // if (placement.target_rank <= actor.role_rank && actor.role_code !== 'ADMIN' && !isSubDivisionAssigningFeeder) { const error = new Error('You can only assign roles below your own role'); error.status = 403; throw error; }
  if (currentUserId && Number(parentId) === Number(currentUserId)) { const error = new Error('A user cannot be their own parent'); error.status = 422; throw error; }
  return placement.target_role_id;
}

router.get('/', authorize('users.view'), asyncHandler(async (req, res) => {
  const globalUserScope = await hasGlobalUserScope(req.user);
  const isOnlyDeleted = String(req.query.includeDeleted || '') === '1' || String(req.query.includeDeleted || '') === 'true' || String(req.query.status || '') === 'deleted';
  const ids = await visibleUserIds(req.user, pool, isOnlyDeleted);
  const pageSizeParam = String(req.query.pageSize || '').trim().toLowerCase();
  const isAll = pageSizeParam === 'all';
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = isAll ? 100000 : Math.min(100000, Math.max(1, Number(req.query.pageSize || 20)));
  const offset = isAll ? 0 : (page - 1) * pageSize;
  const search = String(req.query.search || '').trim(); const status = String(req.query.status || ''); const role = String(req.query.role || '');
  const clauses = [`u.id IN (${ids.map(() => '?').join(',')})`]; const params = [...ids];

  if (isOnlyDeleted) {
    clauses.push('u.deleted_at IS NOT NULL');
  } else {
    clauses.push('u.deleted_at IS NULL');
    if (status && status !== 'all' && status !== 'deleted') {
      clauses.push('u.status=?');
      params.push(status);
    }
  }
  if (role) { clauses.push('r.code=?'); params.push(role); }
  if (search && req.query.group !== 'client') {
    clauses.push("(u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR up.username LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(up.business_details, '$.firmName')) LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(up.personal_details, '$.aadhar')) LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(up.personal_details, '$.alternateMobile')) LIKE ?)");
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }
  const groupRoles = { employee: ['EMPLOYEE'], stockist: ['STATE_DISTRIBUTOR','DISTRICT_DISTRIBUTOR'], dealer: ['DEALER'], rm: ['RM'], supervisor: ['SUPERVISOR'], installer: ['INSTALLER'], 'loan-person': ['BANKER'], client: ['CLIENT'], supplier: ['SUPPLIER'] };
  const group = String(req.query.group || '');
  if (groupRoles[group]) { clauses.push(`r.code IN (${groupRoles[group].map(() => '?').join(',')})`); params.push(...groupRoles[group]); }
  if (group === 'employee') {
    const employeeRole = String(req.query.employeeRole || ''); const department = String(req.query.department || '');
    const designation = String(req.query.designation || ''); const employment = String(req.query.employment || '');
    if (employeeRole) { clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.employeeRole')),JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.employee_role')))=?"); params.push(employeeRole); }
    if (department) { clauses.push("JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.department'))=?"); params.push(department); }
    if (designation) { clauses.push("JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.designation'))=?"); params.push(designation); }
    if (employment === 'working') clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.resignationDate')),JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.resignation_date')),'')=''");
    if (employment === 'resigned') clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.resignationDate')),JSON_UNQUOTE(JSON_EXTRACT(up.employment_details,'$.resignation_date')),'')<>''");
  }
  if (['stockist', 'dealer', 'rm', 'supervisor', 'installer', 'loan-person'].includes(group)) {
    const rawStateId = req.query.stateId;
    const rawDistrictId = req.query.districtId;
    const rawCityId = req.query.cityId;
    const parentId = Number(req.query.parentId || 0);
    const verified = String(req.query.verified || ''); const createdFrom = String(req.query.createdFrom || ''); const createdTo = String(req.query.createdTo || '');
    if (String(req.query.ownRms || '') === '1') {
      if (globalUserScope) {
        clauses.push("u.parent_id IN (SELECT admin_user.id FROM users admin_user JOIN roles admin_role ON admin_role.id=admin_user.role_id WHERE admin_role.code='ADMIN' AND admin_user.deleted_at IS NULL)");
      } else {
        clauses.push('u.parent_id=?'); params.push(req.user.id);
      }
    }
    if (parentId) { clauses.push('u.parent_id=?'); params.push(parentId); }
    if (rawStateId !== undefined && rawStateId !== null && String(rawStateId).trim() !== '') {
      if (String(rawStateId).toLowerCase() === 'unassigned' || String(rawStateId) === '0') {
        clauses.push("(up.geography IS NULL OR JSON_LENGTH(up.geography, '$.stateIds') IS NULL OR JSON_LENGTH(up.geography, '$.stateIds') = 0 OR JSON_CONTAINS(up.geography, '0', '$.stateIds') OR JSON_CONTAINS(up.geography, 'null', '$.stateIds'))");
      } else {
        clauses.push("JSON_CONTAINS(up.geography, ?, '$.stateIds')"); params.push(String(rawStateId));
      }
    }
    if (rawDistrictId !== undefined && rawDistrictId !== null && String(rawDistrictId).trim() !== '') {
      if (String(rawDistrictId).toLowerCase() === 'unassigned' || String(rawDistrictId) === '0') {
        clauses.push("(up.geography IS NULL OR JSON_LENGTH(up.geography, '$.districtIds') IS NULL OR JSON_LENGTH(up.geography, '$.districtIds') = 0 OR JSON_CONTAINS(up.geography, '0', '$.districtIds') OR JSON_CONTAINS(up.geography, 'null', '$.districtIds'))");
      } else {
        clauses.push("JSON_CONTAINS(up.geography, ?, '$.districtIds')"); params.push(String(rawDistrictId));
      }
    }
    if (rawCityId !== undefined && rawCityId !== null && String(rawCityId).trim() !== '') {
      if (String(rawCityId).toLowerCase() === 'unassigned' || String(rawCityId) === '0') {
        clauses.push("(up.geography IS NULL OR JSON_LENGTH(up.geography, '$.cityIds') IS NULL OR JSON_LENGTH(up.geography, '$.cityIds') = 0 OR JSON_CONTAINS(up.geography, '0', '$.cityIds') OR JSON_CONTAINS(up.geography, 'null', '$.cityIds'))");
      } else {
        clauses.push("JSON_CONTAINS(up.geography, ?, '$.cityIds')"); params.push(String(rawCityId));
      }
    }
    if (verified === '1' || verified === '0') { clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data,'$.is_verified')),'0')=?"); params.push(verified); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(createdFrom)) { clauses.push('DATE(u.created_at)>=?'); params.push(createdFrom); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(createdTo)) { clauses.push('DATE(u.created_at)<=?'); params.push(createdTo); }
  }
  if (group === 'client') {
    if (!isOnlyDeleted) {
      clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.is_genuine')), '1') = '1'");
      clauses.push("l.conversion_status = 'client'");
      clauses.push("l.lifecycle_status = 'open'");
      clauses.push("u.status = 'active'");
      clauses.push("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.is_verified')), '1') = '1'");
    }
    const rawStateId = req.query.stateId;
    const rawDistrictId = req.query.districtId;
    const rawCityId = req.query.cityId;
    const parentId = Number(req.query.parentId || req.query.leadOwnerId || 0);
    const ownClients = String(req.query.ownClients || req.query.all_data || '') === '1' || String(req.query.ownClients || '') === 'yes';

    if (ownClients) {
      if (globalUserScope) {
        clauses.push("u.parent_id IN (SELECT admin_user.id FROM users admin_user JOIN roles admin_role ON admin_role.id=admin_user.role_id WHERE admin_role.code='ADMIN' AND admin_user.deleted_at IS NULL)");
      } else {
        clauses.push('(u.parent_id=? OR l.lead_owner_id=?)');
        params.push(req.user.id, req.user.id);
      }
    }
    if (parentId) {
      clauses.push('(u.parent_id=? OR l.lead_owner_id=?)');
      params.push(parentId, parentId);
    }
    if (rawStateId !== undefined && rawStateId !== null && String(rawStateId).trim() !== '') {
      if (String(rawStateId).toLowerCase() === 'unassigned' || String(rawStateId) === '0') {
        clauses.push('(l.state_id IS NULL OR l.state_id = 0)');
      } else {
        const sNum = Number(rawStateId);
        clauses.push('(l.state_id=? OR JSON_CONTAINS(up.geography, ?, "$.stateIds"))');
        params.push(sNum, String(sNum));
      }
    }
    if (rawDistrictId !== undefined && rawDistrictId !== null && String(rawDistrictId).trim() !== '') {
      if (String(rawDistrictId).toLowerCase() === 'unassigned' || String(rawDistrictId) === '0') {
        clauses.push('(l.district_id IS NULL OR l.district_id = 0)');
      } else {
        const dNum = Number(rawDistrictId);
        clauses.push('(l.district_id=? OR JSON_CONTAINS(up.geography, ?, "$.districtIds"))');
        params.push(dNum, String(dNum));
      }
    }
    if (rawCityId !== undefined && rawCityId !== null && String(rawCityId).trim() !== '') {
      if (String(rawCityId).toLowerCase() === 'unassigned' || String(rawCityId) === '0') {
        clauses.push('(l.city_id IS NULL OR l.city_id = 0)');
      } else {
        const cNum = Number(rawCityId);
        clauses.push('(l.city_id=? OR JSON_CONTAINS(up.geography, ?, "$.cityIds"))');
        params.push(cNum, String(cNum));
      }
    }
    if (search) {
      clauses.push(`(
        u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR
        l.consumer_no LIKE ? OR l.application_number LIKE ? OR
        lo.name LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(lop.business_details, '$.firmName')) LIKE ? OR
        JSON_UNQUOTE(JSON_EXTRACT(up.personal_details, '$.aadhar')) LIKE ? OR
        JSON_UNQUOTE(JSON_EXTRACT(up.personal_details, '$.address')) LIKE ?
      )`);
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
  }

  const where = clauses.join(' AND ');
  const joins = `
    JOIN roles r ON r.id=u.role_id
    LEFT JOIN user_profiles up ON up.user_id=u.id
    LEFT JOIN leads l ON ${group === 'client' ? 'l.client_id=u.id OR l.phone=u.phone' : 'l.client_id=u.id'}
    LEFT JOIN users lo ON lo.id=COALESCE(l.lead_owner_id, u.parent_id)
    LEFT JOIN roles lor ON lor.id=lo.role_id
    LEFT JOIN user_profiles lop ON lop.user_id=lo.id
    LEFT JOIN geographic_states gs ON gs.id=COALESCE(l.state_id, JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]')))
    LEFT JOIN geographic_districts gd ON gd.id=COALESCE(l.district_id, JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]')))
    LEFT JOIN discoms disc ON disc.id=COALESCE(l.discom_id, JSON_UNQUOTE(JSON_EXTRACT(up.business_details, '$.discom')), JSON_UNQUOTE(JSON_EXTRACT(up.personal_details, '$.discomId')))
  `;
  const [[count]] = await pool.query(`SELECT COUNT(DISTINCT u.id) total FROM users u ${joins} WHERE ${where}`, params);
  const total = count?.total || 0;
  const totalPages = isAll ? 1 : Math.ceil(total / (pageSize || 1));

  if (total === 0) {
    return res.json({ items: [], total: 0, page: isAll ? 1 : page, pageSize: isAll ? 0 : pageSize, pages: 0, totalPages: 0 });
  }

  // Two-step pagination to prevent duplicate rows caused by 1-to-many joins
  const idQuery = isAll
    ? `SELECT u.id FROM users u ${joins} WHERE ${where} GROUP BY u.id ORDER BY MIN(r.rank), u.id DESC`
    : `SELECT u.id FROM users u ${joins} WHERE ${where} GROUP BY u.id ORDER BY MIN(r.rank), u.id DESC LIMIT ? OFFSET ?`;
  const idParams = isAll ? params : [...params, pageSize, offset];
  const [idRows] = await pool.query(idQuery, idParams);
  const pageIds = idRows.map(r => r.id);

  if (!pageIds.length) {
    return res.json({ items: [], total, page: isAll ? 1 : page, pageSize: isAll ? total : pageSize, pages: totalPages, totalPages });
  }

  const [rows] = await pool.query(
    `SELECT ${selectFields} FROM users u ${joins} LEFT JOIN users p ON p.id=u.parent_id LEFT JOIN roles pr ON pr.id=p.role_id LEFT JOIN user_profiles pp ON pp.user_id=p.id
     WHERE u.id IN (${pageIds.map(() => '?').join(',')})
     ORDER BY r.rank, u.id DESC`,
    pageIds,
  );

  // Deduplicate by u.id in JavaScript to guarantee single entry per user
  const itemMap = new Map();
  for (const row of rows) {
    if (!itemMap.has(row.id)) {
      itemMap.set(row.id, mapUser(row));
    }
  }
  const items = pageIds.map(id => itemMap.get(id)).filter(Boolean);

  res.json({ items, total, page: isAll ? 1 : page, pageSize: isAll ? total : pageSize, pages: totalPages, totalPages });
}));

router.post('/:id/revert-client', authorize('users.update'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const [[user]] = await pool.query('SELECT u.id, u.name, u.phone, u.legacy_data FROM users u WHERE u.id=?', [id]);
  if (!user) return res.status(404).json({ message: 'Client not found' });

  await pool.query("UPDATE leads SET conversion_status='reverted',client_id=NULL,lifecycle_status='open',legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.is_client',0,'$.status',1)) WHERE client_id=? OR phone=?", [id, user.phone]);
  // Update user status
  await pool.query("UPDATE users SET status = 'inactive', updated_at = NOW() WHERE id = ?", [id]);

  await audit(req.user.id, 'client.reverted_to_lead', 'user', id, { clientName: user.name }, req);
  req.app.locals.broadcast?.({ type: 'users.changed', action: 'client.reverted', userId: id });
  req.app.locals.broadcast?.({ type: 'leads.changed', action: 'client.reverted' });

  res.json({ success: true, message: `Client ${user.name} reverted to lead successfully` });
}));

router.get('/dashboard-stats', authorizeAny(['users.view', 'dashboard.view', 'leads.view']), asyncHandler(async (req, res) => {
  const hasFullScope = await hasGlobalUserScope(req.user);
  let userScopeFilter = '';
  let queryParams = [];

  if (!hasFullScope) {
    const visibleIds = await visibleUserIds(req.user);
    if (!visibleIds.length) {
      return res.json({
        overall: { totalUsers: 0, activeUsers: 0, inactiveUsers: 0, verifiedUsers: 0, pendingUsers: 0, revisionRequiredUsers: 0, rejectedUsers: 0 },
        groups: [
          { key: 'stockist', label: 'Circles', roleTitle: 'State & District Circles', route: '/users?group=stockist', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: '0 State · 0 District' },
          { key: 'dealer', label: 'Divisions', roleTitle: 'Authorized Divisions', route: '/users?group=dealer', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Division partners' },
          { key: 'client', label: 'Clients / Consumers', roleTitle: 'Solar Rooftop Customers', route: '/users?group=client', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Converted solar leads & consumers' },
          { key: 'employee', label: 'Employees', roleTitle: 'Internal Corporate Staff', route: '/users?group=employee', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Operations & Management team' },
          { key: 'rm', label: 'Sub Divisions', roleTitle: 'Sales & Field Sub Divisions', route: '/users?group=rm', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Field operations & sub division relations' },
          { key: 'supervisor', label: 'Feeders', roleTitle: 'Site & Team Field Feeders', route: '/users?group=supervisor', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Field feeder & site coordination' },
          { key: 'installer', label: 'Installers', roleTitle: 'Site Engineers & Technicians', route: '/users?group=installer', total: 0, active: 0, inactive: 0, verified: 0, pending: 0, revisionRequired: 0, rejected: 0, extra: 'Solar rooftop installation partners' }
        ],
        recentUsers: []
      });
    }
    userScopeFilter = `AND u.id IN (${visibleIds.map(() => '?').join(',')})`;
    queryParams = visibleIds;
  }

  const [roleCounts] = await pool.query(`
    SELECT r.code, r.name, COUNT(u.id) as total,
           COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0) as active,
           COALESCE(SUM(CASE WHEN u.status = 'inactive' THEN 1 ELSE 0 END), 0) as inactive,
           COALESCE(SUM(CASE WHEN u.verification_status = 'verified' OR u.verification_status = 'completed' THEN 1 ELSE 0 END), 0) as verified,
           COALESCE(SUM(CASE WHEN u.verification_status = 'pending' OR u.verification_status IS NULL OR u.verification_status = '' THEN 1 ELSE 0 END), 0) as pending,
           COALESCE(SUM(CASE WHEN u.verification_status = 'revision_required' OR u.verification_status = 'revised_required' THEN 1 ELSE 0 END), 0) as revision_required,
           COALESCE(SUM(CASE WHEN u.verification_status = 'rejected' THEN 1 ELSE 0 END), 0) as rejected
    FROM roles r
    LEFT JOIN users u ON u.role_id = r.id AND u.deleted_at IS NULL ${userScopeFilter}
    GROUP BY r.id, r.code, r.name
    ORDER BY r.rank, r.name
  `, queryParams);

  const roleMap = {};
  roleCounts.forEach((r) => {
    roleMap[r.code] = {
      name: r.name,
      total: Number(r.total || 0),
      active: Number(r.active || 0),
      inactive: Number(r.inactive || 0),
      verified: Number(r.verified || 0),
      pending: Number(r.pending || 0),
      revisionRequired: Number(r.revision_required || 0),
      rejected: Number(r.rejected || 0)
    };
  });

  // Calculate CLIENT counts based on genuinely converted leads only
  const [[clientStats]] = await pool.query(`
    SELECT 
      COUNT(DISTINCT u.id) as total,
      COUNT(DISTINCT CASE WHEN u.status = 'active' THEN u.id END) as active,
      COUNT(DISTINCT CASE WHEN u.status = 'inactive' THEN u.id END) as inactive,
      COUNT(DISTINCT CASE WHEN u.verification_status = 'verified' OR u.verification_status = 'completed' THEN u.id END) as verified,
      COUNT(DISTINCT CASE WHEN u.verification_status = 'pending' OR u.verification_status IS NULL OR u.verification_status = '' THEN u.id END) as pending,
      COUNT(DISTINCT CASE WHEN u.verification_status = 'revision_required' OR u.verification_status = 'revised_required' THEN u.id END) as revision_required,
      COUNT(DISTINCT CASE WHEN u.verification_status = 'rejected' THEN u.id END) as rejected
    FROM users u
    JOIN roles r ON r.id = u.role_id AND r.code = 'CLIENT'
    JOIN leads l ON (l.client_id = u.id OR l.phone = u.phone)
    WHERE u.deleted_at IS NULL
      AND l.conversion_status = 'client'
      AND l.lifecycle_status = 'open'
      AND u.status = 'active'
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.is_genuine')), '1') = '1'
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(u.legacy_data, '$.is_verified')), '1') = '1'
      ${userScopeFilter}
  `, queryParams);

  if (clientStats) {
    roleMap['CLIENT'] = {
      name: 'Client',
      total: Number(clientStats.total || 0),
      active: Number(clientStats.active || 0),
      inactive: Number(clientStats.inactive || 0),
      verified: Number(clientStats.verified || 0),
      pending: Number(clientStats.pending || 0),
      revisionRequired: Number(clientStats.revision_required || 0),
      rejected: Number(clientStats.rejected || 0)
    };
  }

  const stockistTotal = (roleMap['STATE_DISTRIBUTOR']?.total || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.total || 0);
  const stockistActive = (roleMap['STATE_DISTRIBUTOR']?.active || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.active || 0);
  const stockistInactive = (roleMap['STATE_DISTRIBUTOR']?.inactive || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.inactive || 0);
  const stockistVerified = (roleMap['STATE_DISTRIBUTOR']?.verified || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.verified || 0);
  const stockistPending = (roleMap['STATE_DISTRIBUTOR']?.pending || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.pending || 0);
  const stockistRevision = (roleMap['STATE_DISTRIBUTOR']?.revisionRequired || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.revisionRequired || 0);
  const stockistRejected = (roleMap['STATE_DISTRIBUTOR']?.rejected || 0) + (roleMap['DISTRICT_DISTRIBUTOR']?.rejected || 0);

  const groups = [
    {
      key: 'stockist',
      label: 'Circles',
      roleTitle: 'State & District Circles',
      route: '/users?group=stockist',
      total: stockistTotal,
      active: stockistActive,
      inactive: stockistInactive,
      verified: stockistVerified,
      pending: stockistPending,
      revisionRequired: stockistRevision,
      rejected: stockistRejected,
      extra: `${roleMap['STATE_DISTRIBUTOR']?.total || 0} State · ${roleMap['DISTRICT_DISTRIBUTOR']?.total || 0} District`
    },
    {
      key: 'dealer',
      label: 'Divisions',
      roleTitle: 'Authorized Divisions',
      route: '/users?group=dealer',
      total: roleMap['DEALER']?.total || 0,
      active: roleMap['DEALER']?.active || 0,
      inactive: roleMap['DEALER']?.inactive || 0,
      verified: roleMap['DEALER']?.verified || 0,
      pending: roleMap['DEALER']?.pending || 0,
      revisionRequired: roleMap['DEALER']?.revisionRequired || 0,
      rejected: roleMap['DEALER']?.rejected || 0,
      extra: 'Division partners'
    },
    {
      key: 'client',
      label: 'Clients / Consumers',
      roleTitle: 'Solar Rooftop Customers',
      route: '/users?group=client',
      total: roleMap['CLIENT']?.total || 0,
      active: roleMap['CLIENT']?.active || 0,
      inactive: roleMap['CLIENT']?.inactive || 0,
      verified: roleMap['CLIENT']?.verified || 0,
      pending: roleMap['CLIENT']?.pending || 0,
      revisionRequired: roleMap['CLIENT']?.revisionRequired || 0,
      rejected: roleMap['CLIENT']?.rejected || 0,
      extra: 'Converted solar leads & consumers'
    },
    {
      key: 'employee',
      label: 'Employees',
      roleTitle: 'Internal Corporate Staff',
      route: '/users?group=employee',
      total: roleMap['EMPLOYEE']?.total || 0,
      active: roleMap['EMPLOYEE']?.active || 0,
      inactive: roleMap['EMPLOYEE']?.inactive || 0,
      verified: roleMap['EMPLOYEE']?.verified || 0,
      pending: roleMap['EMPLOYEE']?.pending || 0,
      revisionRequired: roleMap['EMPLOYEE']?.revisionRequired || 0,
      rejected: roleMap['EMPLOYEE']?.rejected || 0,
      extra: 'Operations & Management team'
    },
    {
      key: 'rm',
      label: 'Sub Divisions',
      roleTitle: 'Sales & Field Sub Divisions',
      route: '/users?group=rm',
      total: roleMap['RM']?.total || 0,
      active: roleMap['RM']?.active || 0,
      inactive: roleMap['RM']?.inactive || 0,
      verified: roleMap['RM']?.verified || 0,
      pending: roleMap['RM']?.pending || 0,
      revisionRequired: roleMap['RM']?.revisionRequired || 0,
      rejected: roleMap['RM']?.rejected || 0,
      extra: 'Field operations & sub division relations'
    },
    {
      key: 'supervisor',
      label: 'Feeders',
      roleTitle: 'Site & Team Field Feeders',
      route: '/users?group=supervisor',
      total: roleMap['SUPERVISOR']?.total || 0,
      active: roleMap['SUPERVISOR']?.active || 0,
      inactive: roleMap['SUPERVISOR']?.inactive || 0,
      verified: roleMap['SUPERVISOR']?.verified || 0,
      pending: roleMap['SUPERVISOR']?.pending || 0,
      revisionRequired: roleMap['SUPERVISOR']?.revisionRequired || 0,
      rejected: roleMap['SUPERVISOR']?.rejected || 0,
      extra: 'Field feeder & site coordination'
    },
    {
      key: 'installer',
      label: 'Installers',
      roleTitle: 'Site Engineers & Technicians',
      route: '/users?group=installer',
      total: roleMap['INSTALLER']?.total || 0,
      active: roleMap['INSTALLER']?.active || 0,
      inactive: roleMap['INSTALLER']?.inactive || 0,
      verified: roleMap['INSTALLER']?.verified || 0,
      pending: roleMap['INSTALLER']?.pending || 0,
      revisionRequired: roleMap['INSTALLER']?.revisionRequired || 0,
      rejected: roleMap['INSTALLER']?.rejected || 0,
      extra: 'Solar rooftop installation partners'
    }
  ];

  const overall = {
    totalUsers: groups.reduce((sum, g) => sum + (g.total || 0), 0),
    activeUsers: groups.reduce((sum, g) => sum + (g.active || 0), 0),
    inactiveUsers: groups.reduce((sum, g) => sum + (g.inactive || 0), 0),
    verifiedUsers: groups.reduce((sum, g) => sum + (g.verified || 0), 0),
    pendingUsers: groups.reduce((sum, g) => sum + (g.pending || 0), 0),
    revisionRequiredUsers: groups.reduce((sum, g) => sum + (g.revisionRequired || 0), 0),
    rejectedUsers: groups.reduce((sum, g) => sum + (g.rejected || 0), 0)
  };

  const [recentUsers] = await pool.query(`
    SELECT u.id, u.name, u.email, u.phone, u.status, u.verification_status, u.created_at,
           r.code as role_code, r.name as role_name,
           p.name as parent_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN users p ON p.id = u.parent_id
    WHERE u.deleted_at IS NULL ${userScopeFilter}
    ORDER BY u.id DESC
    LIMIT 8
  `, queryParams);

  res.json({
    success: true,
    overall,
    groups,
    recentUsers
  });
}));

router.get('/:id', authorize('users.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query(`
    SELECT 
      u.id, u.public_id, u.legacy_unique_id, u.name, u.email, u.phone, u.status, u.deleted_at, u.created_at,
      r.id as role_id, r.code as role_code, r.name as role_name, r.rank as role_rank,
      COALESCE(p.id, lo.id) as parent_id,
      COALESCE(p.name, lo.name) as parent_name,
      COALESCE(pr.name, lor.name, 'Dealer / Partner') as parent_role_name,
      JSON_UNQUOTE(JSON_EXTRACT(lop.business_details, '$.firmName')) as parent_firm_name,
      lo.id as lead_owner_id, lo.name as lead_owner_name,
      up.username, up.profile_photo, up.personal_details, up.business_details, up.employment_details, up.geography
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN leads l ON (l.client_id = u.id OR l.phone = u.phone)
    LEFT JOIN users lo ON lo.id = l.lead_owner_id
    LEFT JOIN roles lor ON lor.id = lo.role_id
    LEFT JOIN user_profiles lop ON lop.user_id = lo.id
    LEFT JOIN users p ON p.id = u.parent_id
    LEFT JOIN roles pr ON pr.id = p.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    WHERE u.id = ?
    LIMIT 1
  `, [id]);

  if (!rows.length) return res.status(404).json({ message: 'User not found' });
  const user = rows[0];
  user.personal_details = parseJson(user.personal_details, {});
  user.business_details = parseJson(user.business_details, {});
  user.employment_details = parseJson(user.employment_details, {});
  const userGeo = parseJson(user.geography, {});
  user.geography = {
    stateIds: Array.isArray(userGeo?.stateIds) ? userGeo.stateIds : [],
    districtIds: Array.isArray(userGeo?.districtIds) ? userGeo.districtIds : [],
    cityIds: Array.isArray(userGeo?.cityIds) ? userGeo.cityIds : [],
  };
  if (user.profile_photo) {
    user.profilePhotoUrl = publicUploadUrl(user.profile_photo) || `/api/users/${id}/photo`;
  }
  user.parentId = user.parent_id;
  user.role = { id: user.role_id, code: user.role_code, name: user.role_name, rank: user.role_rank };
  if (user.parent_name) {
    user.parent = {
      id: user.parent_id,
      name: user.parent_name,
      roleName: user.parent_role_name,
      firmName: user.parent_firm_name || '',
    };
  }
  if (user.lead_owner_name) {
    user.leadOwner = {
      id: user.lead_owner_id,
      name: user.lead_owner_name,
      firmName: user.parent_firm_name || '',
    };
  }
  res.json({ user });
}));

router.get('/:id/documents', authorize('users.view'), requireVisibleUser, asyncHandler(async (req, res) => {
  const [documents] = await pool.query('SELECT id,category,original_name,mime_type,size_bytes,created_at FROM user_documents WHERE user_id=? ORDER BY id DESC', [req.params.id]);
  res.json({ items: documents, total: documents.length });
}));

router.get('/:id/profile', authorize('users.view'), asyncHandler(async (req, res) => {
  await assertVisible(req.user, req.params.id);
  const [profiles] = await pool.query('SELECT username,profile_photo,personal_details,employment_details,business_details,geography FROM user_profiles WHERE user_id=?', [req.params.id]);
  const [documents] = await pool.query('SELECT id,category,original_name,mime_type,size_bytes,created_at FROM user_documents WHERE user_id=? ORDER BY id DESC', [req.params.id]);
  const profile=profiles[0]||null;
  if (profile) {
    profile.personal_details = parseJson(profile.personal_details);
    profile.employment_details = parseJson(profile.employment_details);
    profile.business_details = parseJson(profile.business_details);
    const profileGeo = parseJson(profile.geography, {});
    profile.geography = {
      stateIds: Array.isArray(profileGeo?.stateIds) ? profileGeo.stateIds : [],
      districtIds: Array.isArray(profileGeo?.districtIds) ? profileGeo.districtIds : [],
      cityIds: Array.isArray(profileGeo?.cityIds) ? profileGeo.cityIds : [],
    };
  }
  if(profile?.profile_photo) profile.profilePhotoUrl = publicUploadUrl(profile.profile_photo) || `/api/users/${req.params.id}/photo`;
  res.json({ profile, documents:documents.map((item)=>({...item,downloadUrl:`/api/users/${req.params.id}/documents/${item.id}/download`})) });
}));

function validateUserProfileDetails(pDetails = {}, eDetails = {}, bDetails = {}) {
  const errors = [];
  const check = (val, key, testFn, message) => {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      if (!testFn(String(val).trim())) {
        errors.push({ field: key, message });
      }
    }
  };

  const alt = pDetails.alternateMobile || pDetails.alternate_mobile;
  check(alt, 'alternateMobile', (v) => /^[0-9]{10}$/.test(v.replace(/\D/g, '')), 'Alternate mobile must be exactly 10 digits');

  const emg = eDetails.emergencyContactNumber || eDetails.emergency_contact_number;
  check(emg, 'emergencyContactNumber', (v) => /^[0-9]{10}$/.test(v.replace(/\D/g, '')), 'Emergency contact number must be exactly 10 digits');

  const pin = pDetails.pincode || pDetails.pin_code || bDetails.pincode || bDetails.pin_code;
  check(pin, 'pincode', (v) => /^\d{6}$/.test(v.replace(/\D/g, '')), 'Pincode must be exactly 6 digits');

  const aadhar = pDetails.aadhar || pDetails.aadhar_number;
  check(aadhar, 'aadhar', (v) => /^\d{12}$/.test(v.replace(/\D/g, '')), 'Aadhar number must be exactly 12 digits');

  const pan = pDetails.pan || pDetails.pan_number || bDetails.pan || bDetails.pan_number;
  check(pan, 'pan', (v) => /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(v.toUpperCase()), 'Invalid PAN format (e.g. ABCDE1234F)');

  const gstin = bDetails.gstin || bDetails.gst;
  check(gstin, 'gstin', (v) => /^[0-9A-Z]{15}$/.test(v.toUpperCase()), 'Invalid GSTIN format (15 characters)');

  const acc = eDetails.bankAccount || eDetails.bank_account || bDetails.accountNumber || bDetails.account_number;
  check(acc, 'accountNumber', (v) => /^\d{9,18}$/.test(v.replace(/\s+/g, '')), 'Account number must contain only numbers (9 to 18 digits)');

  const ifsc = eDetails.ifscCode || eDetails.ifsc_code || bDetails.ifscCode || bDetails.ifsc_code;
  check(ifsc, 'ifscCode', (v) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(v.toUpperCase()), 'Invalid IFSC code format (e.g. SBIN0001234)');

  const offEmail = pDetails.officialEmail || pDetails.official_email;
  check(offEmail, 'officialEmail', (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Invalid official email format');

  const salary = eDetails.salaryCtc || eDetails.salary_ctc;
  check(salary, 'salaryCtc', (v) => !isNaN(Number(v)) && Number(v) >= 0, 'Salary / CTC must be a positive number');

  const pf = eDetails.pfEsiNumber || eDetails.pf_esi_number;
  check(pf, 'pfEsiNumber', (v) => /^[A-Za-z0-9\/\-]{7,26}$/.test(v), 'Invalid PF/ESI number format');

  return errors;
}

router.put('/:id/profile', authorize('users.update'), asyncHandler(async (req, res) => {
  await assertVisible(req.user, req.params.id);
  const schema = z.object({ username: z.string().max(100), personalDetails: z.record(z.string(), z.any()).default({}), employmentDetails: z.record(z.string(), z.any()).default({}), businessDetails: z.record(z.string(), z.any()).default({}), geography: z.object({ stateIds: z.array(z.coerce.number().int().positive()).max(40).default([]), districtIds: z.array(z.coerce.number().int().positive()).max(200).default([]), cityIds: z.array(z.coerce.number().int().positive()).max(500).default([]) }).default({}) });
  const input = schema.parse(req.body);

  const validationErrors = validateUserProfileDetails(input.personalDetails, input.employmentDetails, input.businessDetails);
  if (validationErrors.length > 0) {
    return res.status(422).json({ message: validationErrors[0]?.message || 'Validation failed', errors: validationErrors });
  }

  const [[owner]] = await pool.query('SELECT phone FROM users WHERE id=? AND deleted_at IS NULL', [req.params.id]);
  if (!owner) return res.status(404).json({ message: 'User not found' });
  input.businessDetails.uniqueId = owner.phone || '';
  try {
    await pool.query(`INSERT INTO user_profiles (user_id,username,personal_details,employment_details,business_details,geography) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE username=VALUES(username),personal_details=VALUES(personal_details),employment_details=VALUES(employment_details),business_details=VALUES(business_details),geography=VALUES(geography)`, [req.params.id,input.username,JSON.stringify(input.personalDetails),JSON.stringify(input.employmentDetails),JSON.stringify(input.businessDetails),JSON.stringify(input.geography)]);
  } catch (error) { if (error.code === 'ER_DUP_ENTRY') { error.status=409; error.message='Username already exists'; } throw error; }
  await audit(req.user.id,'user.profile.updated','user',req.params.id,null,req); res.json({ message:'Profile details saved' });
}));

router.post('/:id/files', authorize('users.update'), requireVisibleUser, upload.fields([{ name:'profilePhoto',maxCount:1 },{ name:'documents',maxCount:10 }]), asyncHandler(async (req,res) => {
  const photo=req.files?.profilePhoto?.[0]; const documents=req.files?.documents || []; const categories=Array.isArray(req.body.categories)?req.body.categories:[req.body.categories].filter(Boolean);
  if (photo) {
    const relativePath = relativeUploadPath(photo.path);
    const [[userRow]] = await pool.query('SELECT phone, email, name FROM users WHERE id=?', [req.params.id]);
    const fallbackUsername = userRow?.phone || userRow?.email || userRow?.name || '';
    await pool.query(
      `INSERT INTO user_profiles (user_id, username, profile_photo) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE profile_photo=VALUES(profile_photo)`,
      [req.params.id, fallbackUsername, relativePath]
    );
  }
  for (let index=0;index<documents.length;index++) { const file=documents[index]; await pool.query('INSERT INTO user_documents (user_id,category,original_name,stored_name,mime_type,size_bytes) VALUES (?,?,?,?,?,?)',[req.params.id,categories[index]||'Other',file.originalname,relativeUploadPath(file.path),file.mimetype,file.size]); }
  await audit(req.user.id,'user.files.uploaded','user',req.params.id,{profilePhoto:Boolean(photo),documents:documents.length},req);
  req.app.locals.broadcast?.({type:'users.changed',action:'files.uploaded',userId:Number(req.params.id)});
  res.json({ message:documents.length ? `${documents.length} document(s) saved successfully` : 'Files saved successfully', uploaded:documents.length+(photo?1:0) });
}));

router.delete('/:id/photo', authorize('users.update'), requireVisibleUser, asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT profile_photo FROM user_profiles WHERE user_id=?', [req.params.id]);
  const filePath = resolveUploadPath(rows[0]?.profile_photo);
  if (filePath && fs.existsSync(filePath)) {
    fs.rm(filePath, { force: true }, () => {});
  }
  await pool.query('UPDATE user_profiles SET profile_photo=NULL WHERE user_id=?', [req.params.id]);
  await audit(req.user.id, 'user.photo.deleted', 'user', req.params.id, null, req);
  req.app.locals.broadcast?.({ type: 'users.changed', action: 'photo.deleted', userId: Number(req.params.id) });
  res.json({ success: true, message: 'Profile photo removed successfully' });
}));

router.get('/:id/photo', authorize('users.view'), requireVisibleUser, asyncHandler(async(req,res)=>{const [rows]=await pool.query('SELECT profile_photo FROM user_profiles WHERE user_id=?',[req.params.id]);const filePath=resolveUploadPath(rows[0]?.profile_photo);if(!filePath||!fs.existsSync(filePath))return res.status(404).json({message:'Photo not found'});res.sendFile(filePath);}));
router.get('/:id/documents/:documentId/download', authorize('users.view'), requireVisibleUser, asyncHandler(async(req,res)=>{const [rows]=await pool.query('SELECT original_name,stored_name,mime_type FROM user_documents WHERE id=? AND user_id=?',[req.params.documentId,req.params.id]);const document=rows[0],filePath=resolveUploadPath(document?.stored_name);if(!document||!filePath||!fs.existsSync(filePath))return res.status(404).json({message:'Document not found'});if(req.query.disposition==='inline'){res.type(document.mime_type||'application/octet-stream');res.setHeader('Content-Disposition',`inline; filename="${path.basename(document.original_name).replace(/["\r\n]/g,'')}"`);return res.sendFile(filePath)}res.download(filePath,document.original_name);}));

router.delete('/:id/documents/:documentId', authorize('users.update'), asyncHandler(async (req,res) => {
  await assertVisible(req.user,req.params.id); const [rows]=await pool.query('SELECT stored_name FROM user_documents WHERE id=? AND user_id=?',[req.params.documentId,req.params.id]); if(!rows[0]) return res.status(404).json({message:'Document not found'});
  await pool.query('DELETE FROM user_documents WHERE id=?',[req.params.documentId]); const filePath=resolveUploadPath(rows[0].stored_name);if(filePath)fs.rm(filePath,{force:true},()=>{});await audit(req.user.id,'user.document.deleted','user',req.params.id,{documentId:Number(req.params.documentId)},req);req.app.locals.broadcast?.({type:'users.changed',action:'document.deleted',userId:Number(req.params.id)});res.status(204).end();
}));

router.get('/:id/hierarchy-chain', authorize('users.view'), requireVisibleUser, asyncHandler(async (req, res) => {
  const chain = [];
  const targetId = Number(req.params.id);
  let currentId = targetId;
  const visited = new Set();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const [rows] = await pool.query(`
      SELECT
        u.id, u.parent_id, u.name, u.email, u.phone, u.status,
        r.code as role_code, r.name as role_name, r.rank as role_rank,
        up.personal_details, up.business_details,
        gs.name as state_name, gd.name as district_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      LEFT JOIN geographic_states gs ON gs.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]')) AS UNSIGNED)
      LEFT JOIN geographic_districts gd ON gd.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]')) AS UNSIGNED)
      WHERE u.id = ?
    `, [currentId]);

    if (!rows.length) break;
    const row = rows[0];
    let biz = {};
    try { biz = JSON.parse(row.business_details || '{}'); } catch(e) {}
    let personal = {};
    try { personal = JSON.parse(row.personal_details || '{}'); } catch(e) {}

    chain.unshift({
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      status: row.status,
      role: {
        code: row.role_code,
        name: row.role_name,
        rank: row.role_rank
      },
      firmName: biz.firm_name || biz.dealerFirmName || biz.firmName || null,
      address: personal.address || null,
      stateName: row.state_name,
      districtName: row.district_name
    });

    currentId = row.parent_id;
  }

  // Ensure chain connects to system Admin at the top if target is not Admin
  if (chain.length > 0 && chain[0].role?.code !== 'ADMIN') {
    const [[adminUser]] = await pool.query(`
      SELECT
        u.id, u.parent_id, u.name, u.email, u.phone, u.status,
        r.code as role_code, r.name as role_name, r.rank as role_rank,
        up.personal_details, up.business_details,
        gs.name as state_name, gd.name as district_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      LEFT JOIN geographic_states gs ON gs.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]')) AS UNSIGNED)
      LEFT JOIN geographic_districts gd ON gd.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]')) AS UNSIGNED)
      WHERE r.code = 'ADMIN' AND u.status = 'active' AND u.deleted_at IS NULL
      ORDER BY u.id ASC LIMIT 1
    `);
    if (adminUser) {
      let biz = {};
      try { biz = JSON.parse(adminUser.business_details || '{}'); } catch(e) {}
      let personal = {};
      try { personal = JSON.parse(adminUser.personal_details || '{}'); } catch(e) {}
      chain.unshift({
        id: adminUser.id,
        parentId: null,
        name: adminUser.name,
        email: adminUser.email,
        phone: adminUser.phone,
        status: adminUser.status,
        role: {
          code: adminUser.role_code,
          name: adminUser.role_name,
          rank: adminUser.role_rank
        },
        firmName: biz.firm_name || biz.dealerFirmName || biz.firmName || null,
        address: personal.address || null,
        stateName: adminUser.state_name,
        districtName: adminUser.district_name
      });
    }
  }

  const target = chain[chain.length - 1] || null;
  const isTargetAdmin = target?.role?.code === 'ADMIN';

  // 2. Fetch Downline Tree (Children -> Grandchildren) strictly for hierarchy channel members (no employees, clients, suppliers)
  async function fetchChildrenRecursive(parentId, depth = 1, maxDepth = 10, isParentAdmin = false) {
    if (depth > maxDepth) return [];

    const clientFilterCondition = `AND u.status != '2' AND (
      r.code != 'CLIENT'
      OR EXISTS (
        SELECT 1 FROM leads l
        WHERE (l.client_id = u.id OR l.phone = u.phone)
          AND l.is_client = 1
          AND l.deleted_at IS NULL
          AND COALESCE(l.approval_status, 'approved') != 'pending'
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.status')), '1') != '2'
          AND COALESCE(l.lifecycle_status, 'open') != 'closed'
      )
    )`;

    let whereClause = `u.parent_id = ? AND r.code NOT IN ('SUPPLIER', 'BANKER') AND u.deleted_at IS NULL ${clientFilterCondition}`;
    let params = [parentId];

    if (isParentAdmin) {
      whereClause = `(u.parent_id = ? OR u.parent_id IS NULL OR u.parent_id = 0 OR u.parent_id IN (SELECT u2.id FROM users u2 JOIN roles r2 ON r2.id = u2.role_id WHERE r2.code = 'ADMIN')) AND r.code NOT IN ('ADMIN', 'SUPPLIER', 'BANKER') AND u.deleted_at IS NULL ${clientFilterCondition}`;
      params = [parentId];
    }

    const [rows] = await pool.query(`
      SELECT
        u.id, u.parent_id, u.name, u.email, u.phone, u.status,
        r.code as role_code, r.name as role_name, r.rank as role_rank,
        up.personal_details, up.business_details,
        gs.name as state_name, gd.name as district_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      LEFT JOIN geographic_states gs ON gs.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]')) AS UNSIGNED)
      LEFT JOIN geographic_districts gd ON gd.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]')) AS UNSIGNED)
      WHERE ${whereClause}
      ORDER BY r.rank ASC, u.name ASC
    `, params);

    const children = [];
    for (const r of rows) {
      let biz = {};
      try { biz = JSON.parse(r.business_details || '{}'); } catch(e) {}
      let personal = {};
      try { personal = JSON.parse(r.personal_details || '{}'); } catch(e) {}
      const subChildren = r.role_code === 'CLIENT' ? [] : await fetchChildrenRecursive(r.id, depth + 1, maxDepth, false);
      children.push({
        id: r.id,
        parentId: r.parent_id,
        name: r.name,
        email: r.email,
        phone: r.phone,
        status: r.status,
        role: {
          code: r.role_code,
          name: r.role_name,
          rank: r.role_rank
        },
        firmName: biz.firm_name || biz.dealerFirmName || biz.firmName || null,
        address: personal.address || null,
        stateName: r.state_name,
        districtName: r.district_name,
        children: subChildren,
        downlineCount: subChildren.length
      });
    }
    return children;
  }

  const downline = await fetchChildrenRecursive(targetId, 1, 10, isTargetAdmin);

  // Compute Downline Statistics
  let totalDownline = 0;
  const roleBreakdown = {};

  function countStats(nodes) {
    for (const n of nodes) {
      totalDownline++;
      const role = n.role?.name || 'Other';
      roleBreakdown[role] = (roleBreakdown[role] || 0) + 1;
      if (n.children?.length) countStats(n.children);
    }
  }
  countStats(downline);

  res.json({
    chain,
    target: chain[chain.length - 1] || null,
    downline,
    stats: {
      totalDownline,
      directChildrenCount: downline.length,
      roleBreakdown
    }
  });
}));

router.get('/hierarchy', authorize('hierarchy.view'), asyncHandler(async (req, res) => {
  const globalUserScope = await hasGlobalUserScope(req.user);
  let defaultRootId = req.user.id;
  if (req.user.role_code !== 'ADMIN' && globalUserScope) {
    const [[systemAdmin]] = await pool.query(`SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='ADMIN' AND u.status='active' AND u.deleted_at IS NULL ORDER BY u.id LIMIT 1`);
    defaultRootId = Number(systemAdmin?.id || defaultRootId);
  }
  const rootId = globalUserScope ? Number(req.query.rootId || defaultRootId) : req.user.id;
  await assertVisible(req.user, rootId);
  const ids = await descendantIds(rootId);
  const [rows] = await pool.query(`SELECT ${selectFields} FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN user_profiles up ON up.user_id=u.id LEFT JOIN users p ON p.id=u.parent_id LEFT JOIN roles pr ON pr.id=p.role_id WHERE u.id IN (${ids.map(() => '?').join(',')}) AND r.code NOT IN ('EMPLOYEE', 'CLIENT', 'SUPPLIER', 'BANKER') AND u.deleted_at IS NULL ORDER BY r.rank,u.name`, ids);
  const byId = new Map(rows.map((row) => [row.id, { ...mapUser(row), children: [] }]));
  let root = null; for (const node of byId.values()) { if (byId.has(node.parentId)) byId.get(node.parentId).children.push(node); else root = node; }
  res.json({ root });
}));

router.post('/', authorize('users.create'), asyncHandler(async (req, res) => {
  const input = userSchema.extend({ password: userSchema.shape.password.unwrap() }).parse(req.body);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[mobileOwner]] = await connection.query('SELECT id FROM users WHERE phone=? AND deleted_at IS NULL LIMIT 1 FOR UPDATE', [input.phone]);
    if (mobileOwner) { const error = new Error('Mobile number already in use'); error.status = 409; throw error; }
    const roleId = await validatePlacement(req.user, input.parentId, input.roleCode, connection);
    const passwordHash = await bcrypt.hash(input.password, 12);
    const [result] = await connection.query(
      `INSERT INTO users (public_id,legacy_unique_id,parent_id,role_id,name,email,phone,password_hash,password_show,status,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [crypto.randomUUID(), input.phone || null, input.parentId, roleId, input.name, input.email, input.phone || null, passwordHash, input.password || '12345678', input.status || 'active', req.user.id],
    );
    await connection.query('INSERT INTO user_profiles (user_id,username,personal_details,employment_details,business_details,geography) VALUES (?,?,JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT())',[result.insertId, input.username || input.phone || input.email || '']);
    await audit(req.user.id, 'user.created', 'user', result.insertId, { roleCode: input.roleCode, parentId: input.parentId }, req, connection);
    await connection.commit(); req.app.locals.broadcast({ type: 'users.changed', action: 'created', userId: result.insertId });
    res.status(201).json({ id: result.insertId, message: 'User created successfully' });
  } catch (error) { await connection.rollback(); if (error.code === 'ER_DUP_ENTRY') { error.status = 409; error.message = String(error.message).includes('active_phone') ? 'Mobile number already in use' : String(error.message).includes('username') ? 'Username already exists' : 'Email already exists'; } throw error; } finally { connection.release(); }
}));

router.put('/:id', authorize('users.update'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id); if (id === req.user.id && req.body.status === 'inactive') return res.status(422).json({ message: 'You cannot deactivate your own account' });
  await assertVisible(req.user, id); const input = userSchema.partial().parse(req.body);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction(); const [currentRows] = await connection.query('SELECT * FROM users WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id]);
    const current = currentRows[0]; if (!current) { const e = new Error('User not found'); e.status = 404; throw e; }
    if (input.phone !== undefined && input.phone) {
      const [[mobileOwner]] = await connection.query('SELECT id FROM users WHERE phone=? AND id<>? AND deleted_at IS NULL LIMIT 1 FOR UPDATE', [input.phone, id]);
      if (mobileOwner) { const e = new Error('Mobile number already in use'); e.status = 409; throw e; }
    }
    if (input.roleCode) {
      const [currentRoleRows] = await connection.query('SELECT code FROM roles WHERE id=?', [current.role_id]);
      const stockistRoles = ['STATE_DISTRIBUTOR', 'DISTRICT_DISTRIBUTOR'];
      if (!stockistRoles.includes(currentRoleRows[0]?.code) || !stockistRoles.includes(input.roleCode)) {
        const e = new Error('Role changes are only allowed between Stockist State and Stockist District'); e.status = 422; throw e;
      }
    }
    let roleId = current.role_id; if (input.roleCode || input.parentId) {
      const [roleRows] = await connection.query('SELECT code FROM roles WHERE id=?', [current.role_id]);
      roleId = await validatePlacement(req.user, input.parentId || current.parent_id, input.roleCode || roleRows[0].code, connection, id);
      const subtreeIds = await descendantIds(id, connection); if (subtreeIds.includes(Number(input.parentId))) { const e = new Error('Parent cannot be inside the user’s own subtree'); e.status = 422; throw e; }
    }
    const fields = []; const values = []; const add = (field, value) => { fields.push(`${field}=?`); values.push(value); };
    for (const key of ['name','email','phone','status']) if (input[key] !== undefined) add(key, input[key] || null);
    if (input.phone !== undefined) add('legacy_unique_id', input.phone || null);
    if (input.parentId !== undefined) {
      add('parent_id', input.parentId);
      await connection.query('UPDATE leads SET lead_owner_id = ? WHERE client_id = ? OR phone = ?', [input.parentId, id, current.phone]);
    }
    if (input.roleCode !== undefined) add('role_id', roleId);
    if (input.password) { add('password_hash', await bcrypt.hash(input.password, 12)); add('password_show', input.password); }
    if (fields.length) await connection.query(`UPDATE users SET ${fields.join(',')} WHERE id=?`, [...values, id]);
    if (input.phone !== undefined) await connection.query("UPDATE user_profiles SET business_details=JSON_SET(COALESCE(business_details,JSON_OBJECT()),'$.uniqueId',?) WHERE user_id=?", [input.phone || '', id]);
    await audit(req.user.id, 'user.updated', 'user', id, { fields: fields.map((f) => f.split('=')[0]) }, req, connection);
    await connection.commit(); req.app.locals.broadcast({ type: 'users.changed', action: 'updated', userId: id }); res.json({ message: 'User updated successfully' });
  } catch (error) { await connection.rollback(); if (error.code === 'ER_DUP_ENTRY') { error.status = 409; error.message = String(error.message).includes('active_phone') ? 'Mobile number already in use' : 'Email already exists'; } throw error; } finally { connection.release(); }
}));

router.get('/:id/delete-info', authorize('users.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await assertVisible(req.user, id, pool, true);
  const [targetRows] = await pool.query(
    `SELECT u.id, u.name, u.parent_id, u.role_id, r.code as role_code, r.name as role_name, r.rank as role_rank
     FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?`,
    [id]
  );
  if (!targetRows[0]) return res.status(404).json({ message: 'User not found' });
  const target = targetRows[0];

  const [children] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.legacy_unique_id, r.code as role_code, r.name as role_name, r.rank as role_rank
     FROM users u JOIN roles r ON r.id=u.role_id
     WHERE u.parent_id=? AND u.deleted_at IS NULL ORDER BY r.rank, u.name`,
    [id]
  );

  const subtreeIds = await descendantIds(id);
  const excludeIds = new Set([id, ...subtreeIds]);

  const ids = await visibleUserIds(req.user);
  let eligibleParents = [];
  if (ids.length) {
    const [parentRows] = await pool.query(
      `SELECT u.id, u.name, u.phone, u.legacy_unique_id, r.code as role_code, r.name as role_name, r.rank as role_rank,
              JSON_UNQUOTE(JSON_EXTRACT(up.business_details, '$.firmName')) as firm_name
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN user_profiles up ON up.user_id = u.id
       WHERE u.id IN (${ids.map(() => '?').join(',')})
         AND u.status = 'active'
         AND u.deleted_at IS NULL
         AND r.code NOT IN ('CLIENT', 'EMPLOYEE')
         AND r.rank <= ?
       ORDER BY r.rank, u.name`,
      [...ids, target.role_rank]
    );
    eligibleParents = parentRows
      .filter((p) => !excludeIds.has(Number(p.id)))
      .map((r) => ({
        id: r.id,
        name: r.name,
        phone: r.phone,
        legacyUniqueId: r.legacy_unique_id,
        firmName: r.firm_name,
        roleCode: r.role_code,
        roleName: r.role_name,
        roleRank: r.role_rank,
        role_code: r.role_code,
        role_name: r.role_name,
        role_rank: r.role_rank,
      }));
  }

  res.json({
    target,
    childCount: children.length,
    children,
    eligibleParents
  });
}));

router.delete('/:id', authorize('users.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(422).json({ message: 'You cannot delete your own account' });
  await assertVisible(req.user, id);

  const [[targetUser]] = await pool.query(
    `SELECT u.id, u.name, u.role_id, r.code as role_code, r.rank as role_rank
     FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.deleted_at IS NULL`,
    [id]
  );
  if (!targetUser) return res.status(404).json({ message: 'User not found' });

  const [children] = await pool.query('SELECT id, name FROM users WHERE parent_id=? AND deleted_at IS NULL', [id]);
  const newParentId = Number(req.body?.reassignToParentId || req.query?.reassignToParentId || 0);

  if (children.length > 0) {
    if (!newParentId) {
      return res.status(409).json({
        message: `This user has ${children.length} direct child member(s). Please select a replacement parent to reassign them before deleting.`,
        childCount: children.length
      });
    }

    if (newParentId === id) {
      return res.status(422).json({ message: 'Replacement parent cannot be the user being deleted' });
    }

    const subtreeIds = await descendantIds(id);
    if (subtreeIds.includes(newParentId)) {
      return res.status(422).json({ message: 'Replacement parent cannot be inside the user’s own downline subtree' });
    }

    const [[newParent]] = await pool.query(
      `SELECT u.id, u.name, r.code as role_code, r.rank as role_rank
       FROM users u JOIN roles r ON r.id=u.role_id
       WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL`,
      [newParentId]
    );
    if (!newParent) {
      return res.status(422).json({ message: 'Selected replacement parent is invalid or inactive' });
    }

    if (newParent.role_code === 'CLIENT' || newParent.role_code === 'EMPLOYEE') {
      return res.status(422).json({ message: 'Replacement parent cannot be a Client or Employee' });
    }

    if (newParent.role_rank > targetUser.role_rank) {
      return res.status(422).json({ message: 'Selected replacement parent must be of similar or higher role rank' });
    }

    // Reassign all direct active children to the new parent
    await pool.query('UPDATE users SET parent_id=?, updated_at=NOW() WHERE parent_id=? AND deleted_at IS NULL', [newParentId, id]);
  }

  // Soft delete user
  await pool.query("UPDATE users SET status='inactive', deleted_at=NOW(), updated_at=NOW() WHERE id=?", [id]);
  await pool.query('UPDATE refresh_sessions SET revoked_at=NOW() WHERE user_id=? AND revoked_at IS NULL', [id]);

  await audit(req.user.id, 'user.deleted', 'user', id, {
    reassignedChildrenCount: children.length,
    newParentId: newParentId || null
  }, req);

  req.app.locals.broadcast?.({ type: 'users.changed', action: 'deleted', userId: id });
  res.status(204).end();
}));

router.post('/:id/restore', authorize('users.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await assertVisible(req.user, id, pool, true);
  const [[user]] = await pool.query('SELECT id, name, status, deleted_at FROM users WHERE id=?', [id]);
  if (!user) return res.status(404).json({ message: 'User not found' });
  if (!user.deleted_at) return res.status(400).json({ message: 'User is not deleted' });

  await pool.query("UPDATE users SET status='active', deleted_at=NULL, updated_at=NOW() WHERE id=?", [id]);
  await audit(req.user.id, 'user.restored', 'user', id, { name: user.name }, req);
  req.app.locals.broadcast?.({ type: 'users.changed', action: 'restored', userId: id });
  res.json({ success: true, message: `User ${user.name} restored successfully` });
}));

router.delete('/:id/permanent', authorize('users.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(422).json({ message: 'You cannot delete your own account' });
  await assertVisible(req.user, id, pool, true);
  const [[user]] = await pool.query('SELECT id, name, deleted_at FROM users WHERE id=?', [id]);
  if (!user) return res.status(404).json({ message: 'User not found' });

  const [[children]] = await pool.query('SELECT COUNT(*) total FROM users WHERE parent_id=? AND id<>?', [id, id]);
  if (children.total) return res.status(409).json({ message: 'Cannot permanently delete user with child users. Move or delete child users first.' });

  // Delete physical files and user upload folder
  const userUploadDir = path.join(uploadDir, 'users', String(id));
  if (fs.existsSync(userUploadDir)) {
    try {
      fs.rmSync(userUploadDir, { recursive: true, force: true });
    } catch (err) {
      console.error(`Failed to delete user upload dir ${userUploadDir}:`, err);
    }
  }

  // Delete related database records
  await pool.query('DELETE FROM user_documents WHERE user_id=?', [id]);
  await pool.query('DELETE FROM user_profiles WHERE user_id=?', [id]);
  await pool.query('DELETE FROM profile_status_histories WHERE user_id=?', [id]);
  await pool.query('DELETE FROM user_menu_permissions WHERE user_id=?', [id]);
  await pool.query('DELETE FROM user_permission_overrides WHERE user_id=?', [id]);
  await pool.query('DELETE FROM user_notification_preferences WHERE user_id=?', [id]);
  await pool.query('DELETE FROM user_notification_reads WHERE user_id=?', [id]);
  await pool.query('DELETE FROM refresh_sessions WHERE user_id=?', [id]);
  await pool.query('DELETE FROM users WHERE id=?', [id]);

  await audit(req.user.id, 'user.permanently_deleted', 'user', id, { name: user.name }, req);
  req.app.locals.broadcast?.({ type: 'users.changed', action: 'permanently_deleted', userId: id });
  res.status(204).end();
}));

router.get('/:id/verification-history', authorize('users.view'), requireVisibleUser, asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT psh.id, psh.user_id, psh.status, psh.admin_message, psh.created_at,
            u.name as updated_by_name, r.name as updated_by_role
     FROM profile_status_histories psh
     LEFT JOIN users u ON u.id = psh.updated_by
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE psh.user_id = ?
     ORDER BY psh.created_at DESC, psh.id DESC`,
    [req.params.id]
  );
  res.json({ success: true, history: rows });
}));

router.put('/:id/verification-status', authorize('users.update'), requireVisibleUser, asyncHandler(async (req, res) => {
  if (!(await hasGlobalUserScope(req.user))) {
    return res.status(403).json({ success: false, message: 'Only Admin can update verification status.' });
  }
  const { status, note, adminMessage } = req.body;
  const message = adminMessage || note || '';
  const validStatuses = ['pending', 'revision_required', 'revised_required', 'rejected', 'verified', 'completed'];
  if (!status || !validStatuses.includes(status)) {
    return res.status(422).json({ success: false, message: 'Invalid verification status.' });
  }

  const normalizedStatus = status === 'revised_required' ? 'revision_required' : (status === 'completed' ? 'verified' : status);
  const isVerified = normalizedStatus === 'verified' ? 1 : 0;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.query(
      `INSERT INTO profile_status_histories (user_id, status, admin_message, updated_by, created_at)
       VALUES (?, ?, ?, ?, NOW())`,
      [req.params.id, normalizedStatus, message, req.user.id]
    );

    await connection.query(
      `UPDATE users SET verification_status = ?, is_verified = ?, updated_at = NOW() WHERE id = ?`,
      [normalizedStatus, isVerified, req.params.id]
    );

    await connection.commit();

    await audit(req.user.id, 'user.verification_status_updated', 'user', req.params.id, { status: normalizedStatus, message }, req);
    req.app.locals.broadcast({ type: 'users.changed', action: 'updated', userId: req.params.id });

    res.json({
      success: true,
      message: 'Verification status updated successfully.',
      verificationStatus: normalizedStatus,
      isVerified: Boolean(isVerified)
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

module.exports = router;

