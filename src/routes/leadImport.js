// Lead Management → Import Leads from Excel
//
// Master Import flow (two-step):
//   1. POST /api/leads/import-excel/master/preview  → rows extracted in the browser are
//      checked against the DB (nothing is written). Returns per-row action + hierarchy plan.
//   2. POST /api/leads/import-excel/master/apply    → same plan is rebuilt inside a
//      transaction and written: missing Circle / Division / Sub Division users are created,
//      new leads are inserted and assigned across Circle → Division → Sub Division.
//
// Rules
//   • Consumer Number is unique: if it already exists in the DB (even in Trash) the row is skipped.
//   • A Consumer Number repeated inside the same file is imported only once (first row wins).
//   • Circle  → role DISTRICT_DISTRIBUTOR (parent: Admin)
//     Division → role DEALER (parent: Circle user)
//     Sub Division → role RM (parent: Division user)
//     Matching is "similar" by name: case / spaces / punctuation are ignored.
//   • Each lead gets a CLIENT login (username = mobile, password 12345678), parent = Circle user,
//     exactly like the earlier Master Excel import.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize } = require('../middleware/authorize');
const { hasGlobalUserScope } = require('../services/visibility');
const audit = require('../services/audit');
const { WORKFLOW_STAGES } = require('../services/workflowStages');

const router = express.Router();

const DEFAULT_PASSWORD = '12345678';
const ASSIGNMENT_NOTE = 'Imported from Excel & assigned across Circle/Division/Sub Division';
const MAX_ROWS = 20000;

const LEVELS = {
  circle: { label: 'Circle', roleCode: 'DISTRICT_DISTRIBUTOR', matchRoles: ['DISTRICT_DISTRIBUTOR', 'STATE_DISTRIBUTOR'] },
  division: { label: 'Division', roleCode: 'DEALER', matchRoles: ['DEALER'] },
  subDivision: { label: 'Sub Division', roleCode: 'RM', matchRoles: ['RM'] },
};

// ---------- helpers ----------
const text = (v, max = 255) => {
  if (v === null || v === undefined) return '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
};
const normKey = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const cleanConsumerNo = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return Number.isInteger(v) ? String(v) : String(Math.round(v));
  return String(v).trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\s+/g, '');
};
const cleanPhone = (v) => {
  const digits = String(v ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
};
const parseCapacity = (v) => {
  const s = String(v ?? '').replace(/[^0-9.]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
// Accepts Excel serial numbers, DD-MM-YY, DD-MM-YYYY, DD/MM/YYYY and YYYY-MM-DD
const parseDate = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2}|\d{4})$/);
  if (m) {
    const yyyy = m[3].length === 2 ? `20${m[3]}` : m[3];
    const mm = Number(m[2]); const dd = Number(m[1]);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  }
  return null;
};
const parseJson = (v) => {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
};
const slugify = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'user';
const chunk = (arr, size) => { const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; };

const requireGlobalScope = asyncHandler(async (req, res, next) => {
  const ok = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  if (!ok) return res.status(403).json({ message: 'Only Admin and Admin employees can import leads from Excel' });
  return next();
});

const parseSanctionedLoad = (v) => {
  const n = parseCapacity(v);
  if (n !== null) return String(n);
  const s = text(v, 100);
  return s || null;
};

const HIERARCHY_ROLE_CODES = ['STATE_DISTRIBUTOR', 'DISTRICT_DISTRIBUTOR', 'DEALER', 'RM', 'SUPERVISOR'];

async function loadRolesMap(conn) {
  const [roleRows] = await conn.query('SELECT id, code, name FROM roles');
  const roleByCode = new Map(roleRows.map((r) => [r.code, r]));
  for (const code of ['ADMIN', 'CLIENT', 'DISTRICT_DISTRIBUTOR', 'DEALER', 'RM', 'SUPERVISOR']) {
    if (!roleByCode.get(code)) { const e = new Error(`Role ${code} is missing in the roles table`); e.status = 500; throw e; }
  }
  const hierarchyRoleIds = HIERARCHY_ROLE_CODES.map((c) => roleByCode.get(c)?.id).filter(Boolean);
  return { roleByCode, hierarchyRoleIds };
}

// Walk up users.parent_id from selected Sub Division (RM) to build Circle -> Division -> Sub Division chain
async function resolveSubDivisionHierarchy(conn, rawSubDivisionId) {
  const subDivisionId = Number(rawSubDivisionId);
  if (!Number.isInteger(subDivisionId) || subDivisionId <= 0) {
    const e = new Error('Please select a Sub Division before uploading Excel');
    e.status = 422;
    throw e;
  }
  const { roleByCode, hierarchyRoleIds } = await loadRolesMap(conn);
  const [[rootAdmin]] = await conn.query(
    `SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id
     WHERE r.code='ADMIN' AND u.deleted_at IS NULL ORDER BY u.id LIMIT 1`,
  );
  if (!rootAdmin) { const e = new Error('No active Admin user found'); e.status = 500; throw e; }

  const [hierUsers] = await conn.query(
    `SELECT u.id, u.name, u.phone, u.legacy_unique_id, u.parent_id, u.role_id, r.code AS role_code, r.name AS role_name, up.geography
     FROM users u
     JOIN roles r ON r.id=u.role_id
     LEFT JOIN user_profiles up ON up.user_id=u.id
     WHERE u.deleted_at IS NULL AND r.code IN ('ADMIN','STATE_DISTRIBUTOR','DISTRICT_DISTRIBUTOR','DEALER','RM')`,
  );
  const byId = new Map(hierUsers.map((u) => [Number(u.id), {
    id: Number(u.id),
    name: u.name,
    uniqueId: u.legacy_unique_id || u.phone || null,
    parentId: u.parent_id ? Number(u.parent_id) : null,
    roleId: Number(u.role_id),
    roleCode: u.role_code,
    roleName: u.role_name,
    geography: parseJson(u.geography),
  }]));

  const subDivision = byId.get(subDivisionId);
  if (!subDivision || subDivision.roleCode !== 'RM') {
    const e = new Error('Selected Sub Division not found or inactive. Please create/select a valid Sub Division first.');
    e.status = 422;
    throw e;
  }

  let division = null;
  let circle = null;
  const visited = new Set([subDivision.id]);
  let curParentId = subDivision.parentId;
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    const parent = byId.get(curParentId);
    if (!parent || parent.roleCode === 'ADMIN') break;
    if (parent.roleCode === 'DEALER' && !division) division = parent;
    else if ((parent.roleCode === 'DISTRICT_DISTRIBUTOR' || parent.roleCode === 'STATE_DISTRIBUTOR') && !circle) circle = parent;
    curParentId = parent.parentId;
  }

  const chain = [circle, division, subDivision].filter(Boolean);
  return { subDivision, division, circle, chain, rootAdmin, roleByCode, hierarchyRoleIds };
}

async function prepareFeederPlanner(conn, subDivision, supRoleId) {
  const [supUsers] = await conn.query(
    "SELECT id, name, phone, legacy_unique_id, parent_id, status FROM users WHERE role_id=? AND deleted_at IS NULL ORDER BY (status='active') DESC, id ASC",
    [supRoleId],
  );
  const feederUserByKey = new Map();
  for (const u of supUsers) {
    const k = normKey(u.name);
    if (k && !feederUserByKey.has(k)) feederUserByKey.set(k, u);
  }
  const supNameById = new Map(supUsers.map((u) => [Number(u.id), u.name]));
  const feeders = new Map();
  const ensureFeeder = (name) => {
    const key = normKey(name);
    if (!key) return null;
    let node = feeders.get(key);
    if (!node) {
      const existing = feederUserByKey.get(key);
      const existingParentId = existing?.parent_id ? Number(existing.parent_id) : null;
      const needsReparent = Boolean(existing && existingParentId !== Number(subDivision.id));
      node = {
        key,
        name,
        status: existing ? 'existing' : 'new',
        userId: existing ? Number(existing.id) : null,
        uniqueId: existing ? (existing.legacy_unique_id || existing.phone || null) : null,
        existingName: existing ? existing.name : null,
        existingParentId,
        needsReparent,
        leadCount: 0,
      };
      feeders.set(key, node);
    }
    node.leadCount++;
    return node;
  };
  return { ensureFeeder, feeders, supNameById };
}

async function applyFeederUsers(conn, feeders, subDivision, supRoleId, req, source) {
  const reqUserId = req.user.id;
  const createdUsers = [];
  const reparentedUsers = [];
  const toCreate = feeders.filter((f) => f.status === 'new');
  const toReparent = feeders.filter((f) => f.status === 'existing' && f.needsReparent);

  if (toCreate.length) {
    const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 12);
    const [allUsers] = await conn.query('SELECT phone, email FROM users');
    const [allProfiles] = await conn.query('SELECT username FROM user_profiles');
    const usedPhones = new Set(allUsers.map((u) => String(u.phone || '').trim()).filter(Boolean));
    const usedEmails = new Set(allUsers.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean));
    const usedUsernames = new Set(allProfiles.map((p) => String(p.username || '').trim().toLowerCase()).filter(Boolean));
    let phoneSeed = 9000000101;
    const nextPhone = () => { while (usedPhones.has(String(phoneSeed))) phoneSeed++; const p = String(phoneSeed++); usedPhones.add(p); return p; };

    const geo = subDivision.geography || {};
    const stateIds = Array.isArray(geo.stateIds) ? geo.stateIds : [];
    const districtIds = Array.isArray(geo.districtIds) ? geo.districtIds : [];

    for (const f of toCreate) {
      const slug = slugify(f.name);
      let email = `feeder_${slug}@duak.in`; let i = 1;
      while (usedEmails.has(email)) email = `feeder_${slug}_${i++}@duak.in`;
      usedEmails.add(email);
      let username = f.name; let j = 1;
      while (usedUsernames.has(username.toLowerCase())) username = `${f.name}_${j++}`;
      usedUsernames.add(username.toLowerCase());
      const phone = nextPhone();

      const [ins] = await conn.query(
        `INSERT INTO users (public_id, legacy_unique_id, parent_id, role_id, name, email, phone,
           password_hash, password_show, status, verification_status, is_verified, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'verified', 1, ?)`,
        [crypto.randomUUID(), phone, subDivision.id, supRoleId, f.name, email, phone, passwordHash, DEFAULT_PASSWORD, reqUserId],
      );
      f.userId = ins.insertId;
      await conn.query(
        `INSERT INTO user_profiles (user_id, username, personal_details, employment_details, business_details, geography)
         VALUES (?, ?, ?, JSON_OBJECT(), ?, ?)`,
        [f.userId, username, JSON.stringify({ feeder_name: f.name }), JSON.stringify({ uniqueId: phone, firmName: f.name }),
          JSON.stringify({ stateIds, districtIds, cityIds: [] })],
      );
      await audit(reqUserId, 'user.created', 'user', f.userId, { roleCode: 'SUPERVISOR', parentId: subDivision.id, source }, req, conn);
      createdUsers.push({ id: f.userId, level: 'Feeder', name: f.name, parentName: subDivision.name, username, phone, email, password: DEFAULT_PASSWORD });
    }
  }

  for (const f of toReparent) {
    await conn.query('UPDATE users SET parent_id=?, updated_at=NOW() WHERE id=?', [subDivision.id, f.userId]);
    await audit(reqUserId, 'user.reparented', 'user', f.userId, {
      roleCode: 'SUPERVISOR', previousParentId: f.existingParentId, parentId: subDivision.id, source,
    }, req, conn);
    reparentedUsers.push({ id: f.userId, name: f.existingName || f.name, previousParentId: f.existingParentId, parentId: subDivision.id, parentName: subDivision.name });
  }

  return { createdUsers, reparentedUsers };
}

async function fetchExistingHierarchyAssignments(conn, leadIds, hierarchyRoleIds) {
  const map = new Map();
  if (!leadIds.length || !hierarchyRoleIds.length) return map;
  for (const part of chunk(leadIds, 800)) {
    const [rows] = await conn.query(
      `SELECT la.lead_id, la.user_id
       FROM lead_assignments la
       JOIN users u ON u.id = la.user_id
       WHERE la.lead_id IN (?) AND u.role_id IN (?)`,
      [part, hierarchyRoleIds],
    );
    for (const r of rows) {
      const lid = Number(r.lead_id);
      if (!map.has(lid)) map.set(lid, new Set());
      map.get(lid).add(Number(r.user_id));
    }
  }
  return map;
}

const sameIdSet = (setA, arrB) => {
  const b = new Set(arrB.map(Number));
  if (!setA || setA.size !== b.size) return false;
  for (const id of b) if (!setA.has(id)) return false;
  return true;
};

async function syncLeadHierarchyAssignments(conn, { leadId, chainIds, hierarchyRoleIds, reqUserId, prevAssignedId, nextDeepestId, note, historyNote }) {
  if (hierarchyRoleIds.length) {
    await conn.query(
      `DELETE la FROM lead_assignments la
       JOIN users u ON u.id = la.user_id
       WHERE la.lead_id = ? AND u.role_id IN (?)`,
      [leadId, hierarchyRoleIds],
    );
  }
  const uniqueIds = [...new Set(chainIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  for (const uid of uniqueIds) {
    await conn.query(
      `INSERT INTO lead_assignments (lead_id, user_id, assigned_by_id, note)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE assigned_by_id=VALUES(assigned_by_id), note=VALUES(note)`,
      [leadId, uid, reqUserId, note],
    );
  }
  if (nextDeepestId && Number(prevAssignedId || 0) !== Number(nextDeepestId)) {
    try {
      await conn.query(
        'INSERT INTO lead_assignment_history (lead_id, assigned_to_id, assigned_by_id, previous_assigned_to_id, note) VALUES (?, ?, ?, ?, ?)',
        [leadId, nextDeepestId, reqUserId, prevAssignedId || null, historyNote],
      );
    } catch (err) { if (err.code !== 'ER_NO_SUCH_TABLE') throw err; }
  }
}

// List active Sub Divisions (RM) with their auto-detected Division -> Circle parent chain
router.get('/sub-divisions', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.phone,
            COALESCE(NULLIF(u.legacy_unique_id, ''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(up.business_details, '$.uniqueId')), ''), u.phone) AS unique_id,
            u.parent_id, r.code AS role_code
     FROM users u
     JOIN roles r ON r.id=u.role_id
     LEFT JOIN user_profiles up ON up.user_id=u.id
     WHERE u.deleted_at IS NULL AND r.code IN ('ADMIN','STATE_DISTRIBUTOR','DISTRICT_DISTRIBUTOR','DEALER','RM')
     ORDER BY u.name ASC`,
  );
  const byId = new Map(rows.map((u) => [Number(u.id), u]));
  const subDivisions = rows
    .filter((u) => u.role_code === 'RM')
    .map((sd) => {
      let divisionName = null;
      let circleName = null;
      const visited = new Set([Number(sd.id)]);
      let cur = sd.parent_id ? Number(sd.parent_id) : null;
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        const p = byId.get(cur);
        if (!p || p.role_code === 'ADMIN') break;
        if (p.role_code === 'DEALER' && !divisionName) divisionName = p.name;
        else if ((p.role_code === 'DISTRICT_DISTRIBUTOR' || p.role_code === 'STATE_DISTRIBUTOR') && !circleName) circleName = p.name;
        cur = p.parent_id ? Number(p.parent_id) : null;
      }
      return {
        id: Number(sd.id),
        name: sd.name,
        phone: sd.phone || '',
        legacyUniqueId: sd.unique_id || sd.phone || '',
        roleCode: 'RM',
        roleName: 'Sub Division',
        firmName: [circleName, divisionName].filter(Boolean).join(' → '),
        divisionName,
        circleName,
        chainLabel: [circleName, divisionName, sd.name].filter(Boolean).join(' → '),
      };
    });
  res.json({ subDivisions });
}));

function normalizeRow(r, idx) {
  const feeder = text(r.feederName, 150).toUpperCase();
  return {
    rowNumber: Number(r.rowNumber) || idx + 2,
    consumerNo: cleanConsumerNo(r.consumerNo),
    applicationNumber: text(r.applicationNumber, 100),
    discomName: text(r.discomName, 255),
    circle: text(r.circle, 100),
    division: text(r.division, 100),
    subDivision: text(r.subDivision, 255),
    feederName: feeder,
    name: text(r.consumerName ?? r.name, 255),
    fatherName: text(r.fatherName ?? r.fathersName, 255),
    phone: cleanPhone(r.mobile ?? r.phone),
    capacity: parseCapacity(r.capacity),
    capacityRaw: text(r.capacity, 30),
    sanctionedLoad: parseSanctionedLoad(r.sanctionedLoad),
    status: text(r.status, 255),
    submittedOn: parseDate(r.submittedOn),
    submittedOnRaw: text(r.submittedOn, 30),
  };
}

// Builds the full Master Import plan. Read-only: safe to call for preview and again inside the
// apply transaction (where it sees the locked, current DB state).
// Auto-finds existing Circle -> Division -> Sub Division -> Feeder users (by normalized name)
// and creates missing ones top-down without creating duplicates.
async function buildMasterPlan(conn, rawRows) {
  const rows = rawRows.map(normalizeRow);
  const { roleByCode, hierarchyRoleIds } = await loadRolesMap(conn);
  const roleCodeById = new Map([...roleByCode.values()].map((r) => [Number(r.id), r.code]));

  const [[rootAdmin]] = await conn.query(
    `SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id
     WHERE r.code='ADMIN' AND u.deleted_at IS NULL ORDER BY u.id LIMIT 1`,
  );
  if (!rootAdmin) { const e = new Error('No active Admin user found'); e.status = 500; throw e; }

  const MASTER_LEVELS = {
    circle: { label: 'District Circle', roleCode: 'DISTRICT_DISTRIBUTOR', matchRoles: ['DISTRICT_DISTRIBUTOR', 'STATE_DISTRIBUTOR'] },
    division: { label: 'Division', roleCode: 'DEALER', matchRoles: ['DEALER'] },
    subDivision: { label: 'Sub Division', roleCode: 'RM', matchRoles: ['RM'] },
    feeder: { label: 'Feeder', roleCode: 'SUPERVISOR', matchRoles: ['SUPERVISOR'] },
  };

  const [hierUsers] = await conn.query(
    `SELECT u.id, u.name, u.phone, u.legacy_unique_id, u.parent_id, u.role_id, u.status, up.geography
     FROM users u
     LEFT JOIN user_profiles up ON up.user_id=u.id
     WHERE u.deleted_at IS NULL AND u.role_id IN (?)
     ORDER BY (u.status='active') DESC, u.id ASC`,
    [hierarchyRoleIds],
  );
  const usersByLevel = { circle: [], division: [], subDivision: [], feeder: [] };
  for (const u of hierUsers) {
    const code = roleCodeById.get(Number(u.role_id));
    const entry = {
      id: Number(u.id),
      name: u.name,
      uniqueId: u.legacy_unique_id || u.phone || null,
      parentId: u.parent_id ? Number(u.parent_id) : null,
      key: normKey(u.name),
      roleCode: code,
      geography: parseJson(u.geography),
    };
    for (const [level, cfg] of Object.entries(MASTER_LEVELS)) {
      if (cfg.matchRoles.includes(code)) usersByLevel[level].push(entry);
    }
  }

  // Match by normalized name: prefer exact parent match, fallback to any existing user at that level
  // so duplicate users are never created.
  const findExisting = (level, name, parentId) => {
    const key = normKey(name);
    if (!key) return null;
    const candidates = usersByLevel[level].filter((u) => u.key === key);
    if (!candidates.length) return null;
    if (level === 'circle') return candidates.find((u) => u.roleCode === MASTER_LEVELS.circle.roleCode) || candidates[0];
    return (parentId && candidates.find((u) => u.parentId === parentId)) || candidates[0];
  };

  // Deduplicate nodes across the whole file by level + normalized name
  const nodes = new Map();
  const ensureNode = (level, name, parentNode) => {
    const key = normKey(name);
    if (!key) return null;
    const fullKey = `${level}:${key}`;
    let node = nodes.get(fullKey);
    if (!node) {
      const existing = findExisting(level, name, parentNode?.userId || null);
      const existingParentId = existing?.parentId || null;
      const needsReparent = Boolean(level === 'feeder' && existing && parentNode?.userId && existingParentId !== Number(parentNode.userId));
      node = {
        level,
        levelLabel: MASTER_LEVELS[level].label,
        roleCode: MASTER_LEVELS[level].roleCode,
        name,
        parent: parentNode || null,
        parentName: parentNode ? parentNode.name : rootAdmin.name,
        userId: existing ? existing.id : null,
        uniqueId: existing ? existing.uniqueId : null,
        existingName: existing ? existing.name : null,
        existingParentId,
        needsReparent,
        geography: existing ? existing.geography : {},
        status: existing ? 'existing' : 'new',
        leadCount: 0,
      };
      nodes.set(fullKey, node);
    } else if (level === 'feeder' && parentNode?.userId && node.status === 'existing' && node.existingParentId !== Number(parentNode.userId)) {
      node.parent = parentNode;
      node.parentName = parentNode.name;
      node.needsReparent = true;
    }
    return node;
  };

  // Existing consumer numbers (prefer active over trashed)
  const consumerNos = [...new Set(rows.map((r) => r.consumerNo).filter(Boolean))];
  const existingByConsumer = new Map();
  for (const part of chunk(consumerNos, 800)) {
    const variants = [...part, ...part.map((c) => `'${c}`)];
    const [found] = await conn.query(
      `SELECT id, name, father_name, phone, consumer_no, application_number, applied_capacity,
              sanctioned_load, status_on_pm_portal, discom_id, submitted_on, circle, division,
              sub_district, feeder_name, lead_owner_id, assigned_to_id, supervisor_id,
              client_id, legacy_data, deleted_at
       FROM leads
       WHERE consumer_no IN (?) OR TRIM(BOTH CHAR(39) FROM TRIM(consumer_no)) IN (?)
       ORDER BY (deleted_at IS NULL) DESC, id ASC`,
      [variants, part],
    );
    for (const l of found) {
      const key = cleanConsumerNo(l.consumer_no).toUpperCase();
      if (key && !existingByConsumer.has(key)) existingByConsumer.set(key, l);
    }
  }

  const activeMatchedIds = [...existingByConsumer.values()].filter((l) => !l.deleted_at).map((l) => Number(l.id));
  const existingAssignMap = await fetchExistingHierarchyAssignments(conn, activeMatchedIds, hierarchyRoleIds);

  // Active users by phone (for client logins)
  const phones = [...new Set(rows.map((r) => r.phone).filter((p) => p.length === 10))];
  const usersByPhone = new Map();
  for (const part of chunk(phones, 800)) {
    const [found] = await conn.query(
      `SELECT u.id, u.name, u.phone, r.code role_code, r.name role_name FROM users u JOIN roles r ON r.id=u.role_id
       WHERE u.deleted_at IS NULL AND u.phone IN (?)`,
      [part],
    );
    for (const u of found) usersByPhone.set(String(u.phone), u);
  }

  // Discoms
  const [discoms] = await conn.query('SELECT id, name, short_name FROM discoms WHERE is_active = TRUE');
  // "Jaipur Vidyut Vitran Nigam Ltd." must match "Jaipur Vidyut Vitran Nigam Limited" / "JVVNL"
  const discomKey = (v) => normKey(String(v ?? '').replace(/\blimited\b/gi, 'ltd').replace(/\bltd\.?/gi, 'ltd'));
  const initials = (v) => String(v ?? '').replace(/\blimited\b/gi, 'ltd').split(/[^A-Za-z]+/).filter(Boolean).map((w) => w[0]).join('').toLowerCase();
  const findDiscom = (name) => {
    const k = discomKey(name);
    if (!k) return null;
    return discoms.find((d) => discomKey(d.name) === k || normKey(d.short_name) === k)
      || discoms.find((d) => d.short_name && initials(name) === normKey(d.short_name))
      || discoms.find((d) => discomKey(d.name).includes(k) || k.includes(discomKey(d.name)))
      || null;
  };

  const seenInFile = new Map();
  const newClientPhones = new Set();
  const items = [];
  const summary = {
    total: rows.length, toCreate: 0, toUpdate: 0, unchanged: 0,
    existing: 0, duplicate: 0, invalid: 0, clientsToCreate: 0, clientsReused: 0,
    warnings: 0, newFeeders: 0, reparentedFeeders: 0,
  };

  for (const r of rows) {
    const item = {
      ...r,
      action: 'create',
      reason: '',
      warnings: [],
      changes: [],
    };
    const cKey = r.consumerNo.toUpperCase();
    const existingLead = r.consumerNo ? existingByConsumer.get(cKey) : null;

    if (r.consumerNo && seenInFile.has(cKey)) {
      item.action = 'duplicate';
      item.reason = `Repeated in file (row ${seenInFile.get(cKey)})`;
      summary.duplicate++;
    } else if (existingLead && existingLead.deleted_at) {
      item.action = 'existing';
      item.reason = `Trashed lead #${existingLead.id} – skipped`;
      item.existingLeadId = Number(existingLead.id);
      summary.existing++;
    } else if (!r.consumerNo) {
      item.action = 'invalid';
      item.reason = 'Consumer Number missing';
      summary.invalid++;
    } else if (existingLead) {
      item.action = 'update';
      item.existingLeadId = Number(existingLead.id);
      item.existingLeadName = existingLead.name;
      item.lead = existingLead;

      const discom = findDiscom(r.discomName);
      item.discomId = discom ? Number(discom.id) : null;
      if (r.discomName && !discom) item.warnings.push('Discom not matched');
      if (r.submittedOnRaw && !r.submittedOn) item.warnings.push('Submitted On date not recognised');
      if (r.phone && r.phone.length !== 10) item.warnings.push('Mobile not 10 digits – kept old mobile');

      const effCircleName = r.circle || existingLead.circle || '';
      const effDivisionName = r.division || existingLead.division || '';
      const effSubDivName = r.subDivision || existingLead.sub_district || '';
      const circleNode = effCircleName ? ensureNode('circle', effCircleName, null) : null;
      const divisionNode = effDivisionName ? ensureNode('division', effDivisionName, circleNode) : null;
      const subNode = effSubDivName ? ensureNode('subDivision', effSubDivName, divisionNode || circleNode) : null;
      const feederNode = r.feederName ? ensureNode('feeder', r.feederName, subNode || divisionNode || circleNode) : null;
      [circleNode, divisionNode, subNode, feederNode].filter(Boolean).forEach((n) => { n.leadCount++; });
      item.nodes = { circle: circleNode, division: divisionNode, subDivision: subNode, feeder: feederNode };
      item.circle = circleNode?.name || effCircleName || null;
      item.division = divisionNode?.name || effDivisionName || null;
      item.subDivision = subNode?.name || effSubDivName || null;

      const next = {
        name: r.name || existingLead.name,
        father_name: r.fatherName || existingLead.father_name,
        phone: r.phone.length === 10 ? r.phone : existingLead.phone,
        application_number: r.applicationNumber || existingLead.application_number,
        applied_capacity: r.capacity !== null ? r.capacity : existingLead.applied_capacity,
        sanctioned_load: r.sanctionedLoad || existingLead.sanctioned_load,
        status_on_pm_portal: r.status || existingLead.status_on_pm_portal,
        submitted_on: r.submittedOn || existingLead.submitted_on,
        discom_id: item.discomId !== null ? item.discomId : existingLead.discom_id,
        feeder_name: r.feederName || existingLead.feeder_name,
      };
      item.next = next;

      const fieldLabels = {
        name: 'Name', father_name: 'Father Name', phone: 'Mobile',
        application_number: 'Application No.', applied_capacity: 'Capacity',
        sanctioned_load: 'Sanctioned Load', status_on_pm_portal: 'Status',
        submitted_on: 'Submitted On', discom_id: 'Discom', feeder_name: 'Feeder',
      };
      for (const f of Object.keys(next)) {
        const same = ['applied_capacity', 'discom_id'].includes(f)
          ? sameNum(existingLead[f], next[f])
          : f === 'submitted_on'
            ? String(existingLead[f] ? new Date(existingLead[f]).toISOString().slice(0, 10) : '') === String(next[f] || '')
            : sameText(existingLead[f], next[f]);
        if (same) next[f] = existingLead[f];
        else item.changes.push({ field: f, label: fieldLabels[f] });
      }

      const chainNodes = [circleNode, divisionNode, subNode, feederNode].filter(Boolean);
      const hasNewNode = chainNodes.some((n) => n.status === 'new');
      const expectedOwnerId = circleNode?.userId || divisionNode?.userId || subNode?.userId || existingLead.lead_owner_id;
      const deepestNode = chainNodes[chainNodes.length - 1] || null;
      const expectedSupId = feederNode ? feederNode.userId : (existingLead.supervisor_id ? Number(existingLead.supervisor_id) : null);
      const expectedAssignedId = deepestNode ? deepestNode.userId : existingLead.assigned_to_id;
      const expectedChainIds = chainNodes.map((n) => n.userId).filter(Boolean);
      const existingAssignSet = existingAssignMap.get(Number(existingLead.id));

      const hierChanged = chainNodes.length > 0 && (
        hasNewNode
        || Number(existingLead.lead_owner_id || 0) !== Number(expectedOwnerId || 0)
        || (feederNode && Number(existingLead.supervisor_id || 0) !== Number(expectedSupId || 0))
        || Number(existingLead.assigned_to_id || 0) !== Number(expectedAssignedId || 0)
        || !sameText(existingLead.circle, item.circle)
        || !sameText(existingLead.division, item.division)
        || !sameText(existingLead.sub_district, item.subDivision)
        || !sameIdSet(existingAssignSet, expectedChainIds)
      );
      if (hierChanged) item.changes.push({ field: 'hierarchy', label: 'Hierarchy' });
      if (feederNode?.needsReparent) item.changes.push({ field: 'feeder_parent', label: 'Feeder Parent' });

      if (!item.changes.length) {
        item.action = 'unchanged';
        item.reason = 'Already up to date';
        summary.unchanged++;
      } else {
        summary.toUpdate++;
      }
      if (item.warnings.length) summary.warnings++;
    } else {
      const problems = [];
      if (!r.name) problems.push('Consumer Name missing');
      if (r.phone.length !== 10) problems.push('Mobile No. must be 10 digits');
      if (!r.circle) problems.push('Circle Name missing');

      if (problems.length) {
        item.action = 'invalid';
        item.reason = problems.join(', ');
        summary.invalid++;
      } else {
        const circleNode = ensureNode('circle', r.circle, null);
        const divisionNode = r.division ? ensureNode('division', r.division, circleNode) : null;
        const subNode = r.subDivision ? ensureNode('subDivision', r.subDivision, divisionNode || circleNode) : null;
        const feederNode = r.feederName ? ensureNode('feeder', r.feederName, subNode || divisionNode || circleNode) : null;
        [circleNode, divisionNode, subNode, feederNode].filter(Boolean).forEach((n) => { n.leadCount++; });
        item.nodes = { circle: circleNode, division: divisionNode, subDivision: subNode, feeder: feederNode };
        if (!r.division) item.warnings.push('Division missing – assigned up to Circle');
        else if (!r.subDivision) item.warnings.push('Sub Division missing – assigned up to Division');

        const phoneUser = usersByPhone.get(r.phone);
        if (phoneUser) {
          if (phoneUser.role_code === 'CLIENT') { item.client = { mode: 'reuse', userId: Number(phoneUser.id) }; summary.clientsReused++; }
          else { item.client = { mode: 'none' }; item.warnings.push(`Mobile already used by ${phoneUser.role_name} "${phoneUser.name}" – client login not created`); }
        } else if (newClientPhones.has(r.phone)) {
          item.client = { mode: 'reuse-new' }; summary.clientsReused++;
        } else {
          item.client = { mode: 'create' }; newClientPhones.add(r.phone); summary.clientsToCreate++;
        }

        const discom = findDiscom(r.discomName);
        item.discomId = discom ? Number(discom.id) : null;
        if (r.discomName && !discom) item.warnings.push('Discom not matched');
        if (r.submittedOnRaw && !r.submittedOn) item.warnings.push('Submitted On date not recognised');
        if (item.warnings.length) summary.warnings++;
        summary.toCreate++;
      }
    }
    if (r.consumerNo && !seenInFile.has(cKey)) seenInFile.set(cKey, r.rowNumber);
    items.push(item);
  }

  const hierarchy = [...nodes.values()];
  summary.newFeeders = hierarchy.filter((n) => n.level === 'feeder' && n.status === 'new').length;
  summary.reparentedFeeders = hierarchy.filter((n) => n.level === 'feeder' && n.needsReparent).length;
  summary.newUsers = {
    circle: hierarchy.filter((n) => n.level === 'circle' && n.status === 'new').length,
    division: hierarchy.filter((n) => n.level === 'division' && n.status === 'new').length,
    subDivision: hierarchy.filter((n) => n.level === 'subDivision' && n.status === 'new').length,
    feeder: summary.newFeeders,
  };

  return { items, hierarchy, summary, rootAdmin, roleByCode, hierarchyRoleIds };
}

const publicNode = (n) => n && ({
  level: n.level, levelLabel: n.levelLabel, name: n.name, parentName: n.parentName,
  status: n.status, needsReparent: Boolean(n.needsReparent), userId: n.userId, uniqueId: n.uniqueId || null,
  existingName: n.existingName, leadCount: n.leadCount,
});
const publicItem = (it) => ({
  rowNumber: it.rowNumber, action: it.action, reason: it.reason, warnings: it.warnings,
  consumerNo: it.consumerNo, applicationNumber: it.applicationNumber, name: it.name, fatherName: it.fatherName, phone: it.phone,
  circle: it.circle, division: it.division, subDivision: it.subDivision,
  feederName: it.feederName || null,
  circleStatus: it.nodes?.circle?.status || null,
  divisionStatus: it.nodes?.division?.status || null,
  subDivisionStatus: it.nodes?.subDivision?.status || null,
  feederStatus: it.nodes?.feeder?.status || null,
  capacity: it.capacityRaw, sanctionedLoad: it.sanctionedLoad, status: it.status, submittedOn: it.submittedOn || it.submittedOnRaw,
  clientMode: it.client?.mode || null, existingLeadId: it.existingLeadId || null,
  updateFields: (it.changes || []).map((c) => c.label),
});

const readRows = (req) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) { const e = new Error('No rows found in the Master Import file'); e.status = 422; throw e; }
  if (rows.length > MAX_ROWS) { const e = new Error(`Too many rows (max ${MAX_ROWS} per file)`); e.status = 422; throw e; }
  return rows;
};

// ---------- PREVIEW ----------
router.post('/master/preview', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const rows = readRows(req);
  const plan = await buildMasterPlan(pool, rows);
  res.json({
    summary: plan.summary,
    hierarchy: plan.hierarchy.map(publicNode),
    items: plan.items.map(publicItem),
  });
}));

// ---------- APPLY ----------
router.post('/master/apply', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const rows = readRows(req);
  const conn = await pool.getConnection();
  let lockTaken = false;
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK('duak_master_lead_import', 5) AS ok");
    if (!lock?.ok) { const e = new Error('Another Excel import is already running. Please try again in a moment.'); e.status = 409; throw e; }
    lockTaken = true;

    await conn.beginTransaction();
    const plan = await buildMasterPlan(conn, rows);
    const { items, hierarchy, rootAdmin, roleByCode, hierarchyRoleIds } = plan;

    const toCreate = items.filter((it) => it.action === 'create');
    const toUpdate = items.filter((it) => it.action === 'update');
    const reparentNodes = hierarchy.filter((n) => n.needsReparent);

    if (!toCreate.length && !toUpdate.length && !reparentNodes.length) {
      await conn.rollback();
      return res.json({
        success: true,
        message: 'Nothing to import or update – every row is already up to date or skipped',
        summary: plan.summary,
        createdLeads: 0,
        updatedLeads: 0,
        clientsCreated: 0,
        createdUsers: [],
        reparentedUsers: [],
      });
    }

    const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 12);

    // 1. Create missing hierarchy users top-down (Circle -> Division -> Sub Division -> Feeder)
    const [allUsers] = await conn.query('SELECT phone, email FROM users');
    const [allProfiles] = await conn.query('SELECT username FROM user_profiles');
    const usedPhones = new Set(allUsers.map((u) => String(u.phone || '').trim()).filter(Boolean));
    const usedEmails = new Set(allUsers.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean));
    const usedUsernames = new Set(allProfiles.map((p) => String(p.username || '').trim().toLowerCase()).filter(Boolean));
    let phoneSeed = 9000000101;
    const nextPhone = () => { while (usedPhones.has(String(phoneSeed))) phoneSeed++; const p = String(phoneSeed++); usedPhones.add(p); return p; };
    const uniqueEmail = (base) => { let e = `${base}@duak.in`; let i = 1; while (usedEmails.has(e)) e = `${base}_${i++}@duak.in`; usedEmails.add(e); return e; };
    const uniqueUsername = (base) => { let u = base; let i = 1; while (usedUsernames.has(u.toLowerCase())) u = `${base}_${i++}`; usedUsernames.add(u.toLowerCase()); return u; };

    const createdUsers = [];
    const reparentedUsers = [];
    const levelOrder = ['circle', 'division', 'subDivision', 'feeder'];
    const emailPrefix = { circle: 'circle', division: 'division', subDivision: 'subdivision', feeder: 'feeder' };

    for (const level of levelOrder) {
      for (const node of hierarchy.filter((n) => n.level === level && n.status === 'new')) {
        const parentId = node.parent ? node.parent.userId : rootAdmin.id;
        const parentGeo = node.parent ? node.parent.geography : {};
        const phone = nextPhone();
        const email = uniqueEmail(`${emailPrefix[level]}_${slugify(node.name)}`);
        const username = uniqueUsername(node.name);
        const [ins] = await conn.query(
          `INSERT INTO users (public_id, legacy_unique_id, parent_id, role_id, name, email, phone,
             password_hash, password_show, status, verification_status, is_verified, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'verified', 1, ?)`,
          [crypto.randomUUID(), phone, parentId, roleByCode.get(node.roleCode).id, node.name, email, phone, passwordHash, DEFAULT_PASSWORD, req.user.id],
        );
        node.userId = ins.insertId;
        node.uniqueId = phone;
        node.geography = {
          stateIds: Array.isArray(parentGeo?.stateIds) ? parentGeo.stateIds : [],
          districtIds: Array.isArray(parentGeo?.districtIds) ? parentGeo.districtIds : [],
          cityIds: [],
        };
        const personalJson = level === 'feeder' ? JSON.stringify({ feeder_name: node.name }) : JSON.stringify({});
        const bizJson = level === 'feeder' ? JSON.stringify({ uniqueId: phone, firmName: node.name }) : JSON.stringify({ uniqueId: phone });
        await conn.query(
          `INSERT INTO user_profiles (user_id, username, personal_details, employment_details, business_details, geography)
           VALUES (?, ?, ?, JSON_OBJECT(), ?, ?)`,
          [node.userId, username, personalJson, bizJson, JSON.stringify(node.geography)],
        );
        await audit(req.user.id, 'user.created', 'user', node.userId, { roleCode: node.roleCode, parentId, source: 'master_excel_import' }, req, conn);
        createdUsers.push({ id: node.userId, level: node.levelLabel, name: node.name, parentName: node.parent ? node.parent.name : rootAdmin.name, username, phone, email, password: DEFAULT_PASSWORD });
      }
    }

    for (const node of reparentNodes) {
      const targetParentId = node.parent?.userId;
      if (!targetParentId || !node.userId) continue;
      await conn.query('UPDATE users SET parent_id=?, updated_at=NOW() WHERE id=?', [targetParentId, node.userId]);
      await audit(req.user.id, 'user.reparented', 'user', node.userId, {
        roleCode: node.roleCode, previousParentId: node.existingParentId, parentId: targetParentId, source: 'master_excel_import',
      }, req, conn);
      reparentedUsers.push({ id: node.userId, name: node.existingName || node.name, previousParentId: node.existingParentId, parentId: targetParentId, parentName: node.parent.name });
    }

    const clientRoleId = roleByCode.get('CLIENT').id;
    const clientByPhone = new Map();
    const workflowRows = [];
    const docRows = [];
    const qualRows = [];
    const importedAt = new Date().toISOString();
    const createdLeadIds = [];
    const updatedLeadIds = [];
    let clientsCreated = 0;

    const geoOf = (nodesObj) => {
      for (const n of [nodesObj?.feeder, nodesObj?.subDivision, nodesObj?.division, nodesObj?.circle]) {
        const g = n?.geography || {};
        if (g.stateIds?.[0] || g.districtIds?.[0]) return { stateId: g.stateIds?.[0] || null, districtId: g.districtIds?.[0] || null };
      }
      return { stateId: null, districtId: null };
    };

    // 2. Create new leads
    for (const it of toCreate) {
      const circleNode = it.nodes.circle;
      const assignNodes = [it.nodes.circle, it.nodes.division, it.nodes.subDivision, it.nodes.feeder].filter(Boolean);
      const deepest = assignNodes[assignNodes.length - 1];
      const feederId = it.nodes.feeder?.userId || null;

      let clientId = null;
      if (it.client.mode === 'reuse') clientId = it.client.userId;
      else if (it.client.mode === 'reuse-new') clientId = clientByPhone.get(it.phone) || null;
      else if (it.client.mode === 'create') {
        const [cu] = await conn.query(
          `INSERT INTO users (public_id, legacy_unique_id, parent_id, role_id, name, phone, password_hash, password_show, status, verification_status, is_verified, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'pending', 0, ?)`,
          [crypto.randomUUID(), it.phone, circleNode.userId, clientRoleId, it.name, it.phone, passwordHash, DEFAULT_PASSWORD, req.user.id],
        );
        clientId = cu.insertId;
        clientByPhone.set(it.phone, clientId);
        clientsCreated++;
        await conn.query(
          `INSERT INTO user_profiles (user_id, username, personal_details, employment_details, business_details, geography)
           VALUES (?, ?, ?, JSON_OBJECT(), JSON_OBJECT(), JSON_OBJECT())`,
          [clientId, it.phone, JSON.stringify(it.fatherName ? { father_name: it.fatherName } : {})],
        );
      }

      const { stateId, districtId } = geoOf(it.nodes);
      const [li] = await conn.query(
        `INSERT INTO leads (
           public_id, name, father_name, phone, lead_owner_id, assigned_to_id, supervisor_id, added_by, client_id, conversion_status,
           state_id, district_id, join_as, consumer_no, status_on_pm_portal, application_number, applied_capacity,
           sanctioned_load, sub_district, circle, division, feeder_name, discom_id, submitted_on, approval_status, lifecycle_status, is_client, legacy_data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'lead', ?, ?, 'Lead', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 'open', 0, ?)`,
        [
          crypto.randomUUID(), it.name, it.fatherName || null, it.phone, circleNode.userId, deepest.userId, feederId, req.user.id, clientId,
          stateId, districtId, it.consumerNo, it.status || null, it.applicationNumber || null, it.capacity,
          it.sanctionedLoad || null, it.subDivision || null, it.circle || null, it.division || null,
          it.feederName || null, it.discomId, it.submittedOn,
          JSON.stringify({ source: 'master_excel_import', imported_at: importedAt, excel_row: it.rowNumber, discom_name: it.discomName || null }),
        ],
      );
      const leadId = li.insertId;
      createdLeadIds.push(leadId);

      await syncLeadHierarchyAssignments(conn, {
        leadId,
        chainIds: assignNodes.map((n) => n.userId),
        hierarchyRoleIds,
        reqUserId: req.user.id,
        prevAssignedId: null,
        nextDeepestId: deepest.userId,
        note: ASSIGNMENT_NOTE,
        historyNote: `[Excel Import] Assigned across ${assignNodes.map((n) => n.name).join(' → ')}`,
      });
      for (const stage of WORKFLOW_STAGES) workflowRows.push([leadId, stage.key, 'pending']);
      docRows.push([leadId, it.consumerNo.slice(0, 15)]);
      qualRows.push([leadId, it.subDivision || null, it.applicationNumber || null, it.sanctionedLoad || null]);
    }

    // 3. Update existing leads & sync hierarchy
    for (const it of toUpdate) {
      const { lead, next } = it;
      const assignNodes = [it.nodes.circle, it.nodes.division, it.nodes.subDivision, it.nodes.feeder].filter(Boolean);
      const ownerId = it.nodes.circle?.userId || it.nodes.division?.userId || it.nodes.subDivision?.userId || lead.lead_owner_id;
      const feederId = it.nodes.feeder?.userId || (lead.supervisor_id ? Number(lead.supervisor_id) : null);
      const deepestId = assignNodes.length ? assignNodes[assignNodes.length - 1].userId : lead.assigned_to_id;
      const legacy = parseJson(lead.legacy_data);
      legacy.master_excel_sync = {
        synced_at: importedAt,
        excel_row: it.rowNumber,
        file_name: text(req.body?.fileName, 200) || null,
      };

      await conn.query(
        `UPDATE leads SET
           name=?, father_name=?, phone=?, application_number=?, applied_capacity=?, sanctioned_load=?,
           status_on_pm_portal=?, discom_id=?, submitted_on=?, feeder_name=?,
           circle=?, division=?, sub_district=?,
           lead_owner_id=?, assigned_to_id=?, supervisor_id=?, legacy_data=?, updated_at=NOW()
         WHERE id=?`,
        [
          next.name, next.father_name || null, next.phone, next.application_number || null,
          next.applied_capacity ?? null, next.sanctioned_load || null, next.status_on_pm_portal || null,
          next.discom_id ?? null, next.submitted_on || null, next.feeder_name || null,
          it.circle || null, it.division || null, it.subDivision || null,
          ownerId || null, deepestId || null, feederId || null, JSON.stringify(legacy), lead.id,
        ],
      );
      if (next.sanctioned_load) {
        await conn.query('UPDATE lead_qualified_profiles SET sanctioned_load=?, sub_division=COALESCE(sub_division, ?) WHERE lead_id=?', [next.sanctioned_load, it.subDivision || null, lead.id]);
      }
      if (lead.client_id && next.father_name) {
        await conn.query(
          `UPDATE user_profiles SET personal_details=JSON_SET(COALESCE(personal_details, JSON_OBJECT()), '$.father_name', ?) WHERE user_id=?`,
          [next.father_name, lead.client_id],
        );
      }
      if (assignNodes.length) {
        await syncLeadHierarchyAssignments(conn, {
          leadId: lead.id,
          chainIds: assignNodes.map((n) => n.userId),
          hierarchyRoleIds,
          reqUserId: req.user.id,
          prevAssignedId: lead.assigned_to_id,
          nextDeepestId: deepestId,
          note: ASSIGNMENT_NOTE,
          historyNote: `[Excel Re-Import] Synced hierarchy to ${assignNodes.map((n) => n.name).join(' → ')}`,
        });
      }
      updatedLeadIds.push(lead.id);
    }

    for (const part of chunk(workflowRows, 1000)) {
      await conn.query('INSERT IGNORE INTO lead_workflow_progress (lead_id, stage_key, status) VALUES ?', [part]);
    }
    for (const part of chunk(docRows, 500)) {
      await conn.query('INSERT IGNORE INTO lead_document_profiles (lead_id, electricity_number) VALUES ?', [part]);
    }
    for (const part of chunk(qualRows, 500)) {
      await conn.query('INSERT IGNORE INTO lead_qualified_profiles (lead_id, sub_division, application_number, sanctioned_load) VALUES ?', [part]);
    }

    await audit(req.user.id, 'leads.excel_imported', 'import', null, {
      source: 'master_excel_import',
      fileName: text(req.body?.fileName, 200) || null,
      createdLeads: createdLeadIds.length,
      updatedLeads: updatedLeadIds.length,
      createdHierarchyUsers: createdUsers.length,
      reparentedFeeders: reparentedUsers.length,
      clientsCreated,
      skippedDuplicate: plan.summary.duplicate,
      skippedInvalid: plan.summary.invalid,
    }, req, conn);

    await conn.commit();

    if (createdLeadIds.length || updatedLeadIds.length) {
      req.app.locals.broadcast?.({ type: 'leads.changed', action: 'bulk_imported', count: createdLeadIds.length + updatedLeadIds.length });
    }
    if (createdUsers.length || reparentedUsers.length || clientsCreated) {
      req.app.locals.broadcast?.({ type: 'users.changed', action: 'bulk_updated', count: createdUsers.length + reparentedUsers.length + clientsCreated });
    }

    res.status(201).json({
      success: true,
      message: `${createdLeadIds.length} lead(s) created, ${updatedLeadIds.length} updated, ${createdUsers.length} hierarchy user(s) created${reparentedUsers.length ? `, ${reparentedUsers.length} Feeder parent(s) updated` : ''}`,
      summary: plan.summary,
      createdLeads: createdLeadIds.length,
      updatedLeads: updatedLeadIds.length,
      clientsCreated,
      createdUsers,
      reparentedUsers,
      hierarchy: hierarchy.map(publicNode),
    });
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    if (lockTaken) { try { await conn.query("SELECT RELEASE_LOCK('duak_master_lead_import')"); } catch { /* ignore */ } }
    conn.release();
  }
}));

// =====================================================================================
// SMART METER DATA
//   • Excel Consumer Number is matched with leads.consumer_no (active leads only).
//   • Matched leads get: Feeder Name, Consumer Name, Mobile, Address, New Meter No., Lat/Long.
//   • Each Feeder becomes a SUPERVISOR ("Feeder") user (parent: Admin). If a Feeder user with a
//     similar name exists it is reused, otherwise it is created. The lead is assigned to it
//     (leads.supervisor_id + lead_assignments).
//   • Rows whose Consumer Number is not in the DB are skipped.
// =====================================================================================

const cleanAddress = (raw) => {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s || s.toLowerCase() === 'null') return null;
  if (/^null/i.test(s)) {
    s = s.replace(/^null\s*/i, '').trim();
    if (s.endsWith(')') && !s.includes('(')) s = s.slice(0, -1).trim(); // "nullAEN_OM_X)" → "AEN_OM_X"
  }
  s = s.replace(/^[,\s]+|[,\s]+$/g, '');
  return s || null;
};
const parseCoord = (v, min, max) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || n === 0) return null;
  return Number(n.toFixed(8));
};

function normalizeSmartRow(r, idx) {
  const feeder = text(r.feederName, 150).toUpperCase();
  return {
    rowNumber: Number(r.rowNumber) || idx + 2,
    consumerNo: cleanConsumerNo(r.consumerNo),
    feederName: feeder,
    consumerName: text(r.consumerName, 255),
    fatherName: text(r.fatherName ?? r.fathersName, 255),
    phone: cleanPhone(r.mobile ?? r.phone),
    address: cleanAddress(r.address),
    newMeterNo: text(r.newMeterNo, 100) || null,
    sanctionedLoad: parseSanctionedLoad(r.sanctionedLoad),
    latitude: parseCoord(r.latitude, -90, 90),
    longitude: parseCoord(r.longitude, -180, 180),
  };
}

// Extra spaces / letter case are not real changes ("PARASD   NA" == "Parasd na")
const looseText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
const sameText = (a, b) => looseText(a) === looseText(b);
const sameNum = (a, b) => (a === null || a === undefined || a === '' ? null : Number(a)) === (b === null || b === undefined || b === '' ? null : Number(b))
  || (a !== null && b !== null && a !== '' && b !== '' && Math.abs(Number(a) - Number(b)) < 1e-7);

async function buildSmartPlan(conn, rawRows, subDivisionId) {
  const rows = rawRows.map(normalizeSmartRow);
  const hier = await resolveSubDivisionHierarchy(conn, subDivisionId);
  const { subDivision, division, circle, chain, rootAdmin, roleByCode, hierarchyRoleIds } = hier;
  const supRole = roleByCode.get('SUPERVISOR');
  const { ensureFeeder, feeders, supNameById } = await prepareFeederPlanner(conn, subDivision, supRole.id);

  // Leads by consumer number (active only)
  const consumerNos = [...new Set(rows.map((r) => r.consumerNo).filter(Boolean))];
  const leadByConsumer = new Map();
  for (const part of chunk(consumerNos, 800)) {
    const variants = [...part, ...part.map((c) => `'${c}`)];
    const [found] = await conn.query(
      `SELECT id, consumer_no, name, father_name, phone, address, feeder_name, new_meter_no, sanctioned_load,
              latitude, longitude, circle, division, sub_district, lead_owner_id, assigned_to_id,
              supervisor_id, client_id, state_id, district_id, legacy_data
       FROM leads
       WHERE deleted_at IS NULL AND (consumer_no IN (?) OR TRIM(BOTH CHAR(39) FROM TRIM(consumer_no)) IN (?))
       ORDER BY id ASC`,
      [variants, part],
    );
    for (const l of found) {
      const key = cleanConsumerNo(l.consumer_no).toUpperCase();
      if (key && !leadByConsumer.has(key)) leadByConsumer.set(key, l);
    }
  }

  const matchedLeadIds = [...leadByConsumer.values()].map((l) => Number(l.id));
  const existingAssignMap = await fetchExistingHierarchyAssignments(conn, matchedLeadIds, hierarchyRoleIds);

  // Names of current supervisors that are not Feeder users (for display)
  const otherSupIds = [...new Set([...leadByConsumer.values()].map((l) => Number(l.supervisor_id)).filter((id) => id && !supNameById.has(id)))];
  if (otherSupIds.length) {
    const [others] = await conn.query('SELECT id, name FROM users WHERE id IN (?)', [otherSupIds]);
    others.forEach((u) => supNameById.set(Number(u.id), u.name));
  }

  const seen = new Map();
  const items = [];
  const summary = { total: rows.length, toUpdate: 0, unchanged: 0, notFound: 0, duplicate: 0, invalid: 0, feederAssignments: 0, reparentedFeeders: 0 };

  const expectedOwnerId = circle?.id || subDivision.id;
  const expectedCircleName = circle?.name || null;
  const expectedDivisionName = division?.name || null;
  const expectedSubDivName = subDivision.name;
  const baseChainIds = chain.map((c) => c.id);

  for (const r of rows) {
    const item = { ...r, action: 'update', reason: '', changes: [] };
    const key = r.consumerNo.toUpperCase();
    if (!r.consumerNo) { item.action = 'invalid'; item.reason = 'Consumer Number missing'; summary.invalid++; items.push(item); continue; }
    if (seen.has(key)) { item.action = 'duplicate'; item.reason = `Repeated in file (row ${seen.get(key)})`; summary.duplicate++; items.push(item); continue; }
    seen.set(key, r.rowNumber);

    const lead = leadByConsumer.get(key);
    if (!lead) { item.action = 'notFound'; item.reason = 'Consumer Number not found in leads'; summary.notFound++; items.push(item); continue; }
    item.leadId = Number(lead.id);
    item.leadName = lead.name;
    item.lead = lead;

    // Next values (blank Excel cells never wipe existing data)
    const next = {
      feeder_name: r.feederName || lead.feeder_name,
      name: r.consumerName || lead.name,
      father_name: r.fatherName || lead.father_name,
      phone: r.phone.length === 10 ? r.phone : lead.phone,
      address: r.address !== null ? r.address : lead.address,
      new_meter_no: r.newMeterNo || lead.new_meter_no,
      sanctioned_load: r.sanctionedLoad || lead.sanctioned_load,
      latitude: r.latitude !== null ? r.latitude : lead.latitude,
      longitude: r.longitude !== null ? r.longitude : lead.longitude,
    };
    item.next = next;
    const labels = {
      feeder_name: 'Feeder', name: 'Name', father_name: 'Father Name', phone: 'Mobile',
      address: 'Address', new_meter_no: 'New Meter No.', sanctioned_load: 'Sanctioned Load',
      latitude: 'Latitude', longitude: 'Longitude',
    };
    for (const f of Object.keys(next)) {
      const same = ['latitude', 'longitude'].includes(f) ? sameNum(lead[f], next[f]) : sameText(lead[f], next[f]);
      if (same) next[f] = lead[f];
      else item.changes.push({ field: f, label: labels[f], from: lead[f] ?? null, to: next[f] ?? null });
    }
    if (r.phone && r.phone.length !== 10) item.reason = 'Mobile not 10 digits – kept old mobile';

    if (r.feederName) {
      item.feeder = ensureFeeder(r.feederName);
      const currentSup = lead.supervisor_id ? Number(lead.supervisor_id) : null;
      if (item.feeder.status === 'new' || currentSup !== item.feeder.userId) {
        item.changes.push({ field: 'supervisor_id', label: 'Feeder assignment', from: currentSup ? (supNameById.get(currentSup) || `#${currentSup}`) : null, to: item.feeder.name });
        summary.feederAssignments++;
      }
      if (item.feeder.needsReparent) {
        item.changes.push({ field: 'feeder_parent', label: 'Feeder Parent' });
      }
    }

    const effectiveSupId = item.feeder ? item.feeder.userId : (lead.supervisor_id ? Number(lead.supervisor_id) : null);
    const expectedAssignedId = item.feeder ? item.feeder.userId : subDivision.id;
    const expectedChainIds = [...baseChainIds, ...(effectiveSupId ? [effectiveSupId] : [])];
    const existingAssignSet = existingAssignMap.get(Number(lead.id));

    const hierChanged = (
      Number(lead.lead_owner_id || 0) !== Number(expectedOwnerId)
      || (item.feeder?.status === 'new' || Number(lead.assigned_to_id || 0) !== Number(expectedAssignedId || 0))
      || !sameText(lead.circle, expectedCircleName)
      || !sameText(lead.division, expectedDivisionName)
      || !sameText(lead.sub_district, expectedSubDivName)
      || (item.feeder?.status === 'new' || !sameIdSet(existingAssignSet, expectedChainIds))
    );
    if (hierChanged) item.changes.push({ field: 'hierarchy', label: 'Hierarchy' });

    if (!item.changes.length) { item.action = 'unchanged'; item.reason = 'Already up to date'; summary.unchanged++; }
    else summary.toUpdate++;
    items.push(item);
  }

  const feederList = [...feeders.values()];
  summary.newFeeders = feederList.filter((f) => f.status === 'new').length;
  summary.reparentedFeeders = feederList.filter((f) => f.needsReparent).length;
  summary.matched = summary.toUpdate + summary.unchanged;
  return { items, feeders: feederList, hier, summary, rootAdmin, supRole };
}

const publicSmartItem = (it) => ({
  rowNumber: it.rowNumber, action: it.action, reason: it.reason, leadId: it.leadId || null, leadName: it.leadName || null,
  consumerNo: it.consumerNo, feederName: it.feederName, feederStatus: it.feeder?.status || null,
  consumerName: it.consumerName, fatherName: it.fatherName, phone: it.phone, address: it.address,
  newMeterNo: it.newMeterNo, sanctionedLoad: it.sanctionedLoad,
  latitude: it.latitude, longitude: it.longitude,
  updateFields: (it.changes || []).map((c) => c.label),
});
const publicFeeder = (f) => ({
  name: f.name, status: f.status, needsReparent: Boolean(f.needsReparent),
  userId: f.userId, uniqueId: f.uniqueId || null, existingName: f.existingName, leadCount: f.leadCount,
});

const readSmartRows = (req) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) { const e = new Error('No rows found in the Smart Meter file'); e.status = 422; throw e; }
  if (rows.length > 50000) { const e = new Error('Too many rows (max 50000 per file)'); e.status = 422; throw e; }
  return rows;
};

// Step 0 (keeps request bodies small for nginx): the browser sends only the Consumer Numbers,
// we return the ones that exist in active leads. Only those rows are sent to preview/apply.
router.post('/smart-meter/match', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const list = Array.isArray(req.body?.consumerNos) ? req.body.consumerNos : [];
  if (list.length > 200000) return res.status(422).json({ message: 'Too many rows' });
  const consumerNos = [...new Set(list.map(cleanConsumerNo).filter(Boolean))];
  const matched = new Set();
  for (const part of chunk(consumerNos, 1000)) {
    const variants = [...part, ...part.map((c) => `'${c}`)];
    const [found] = await pool.query(
      `SELECT consumer_no FROM leads
       WHERE deleted_at IS NULL AND (consumer_no IN (?) OR TRIM(BOTH CHAR(39) FROM TRIM(consumer_no)) IN (?))`,
      [variants, part],
    );
    found.forEach((l) => { const k = cleanConsumerNo(l.consumer_no).toUpperCase(); if (k) matched.add(k); });
  }
  res.json({ total: consumerNos.length, matched: [...matched] });
}));

router.post('/smart-meter/preview', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const plan = await buildSmartPlan(pool, readSmartRows(req), req.body?.subDivisionId);
  res.json({
    summary: plan.summary,
    selectedSubDivision: {
      id: plan.hier.subDivision.id,
      name: plan.hier.subDivision.name,
      divisionName: plan.hier.division?.name || null,
      circleName: plan.hier.circle?.name || null,
    },
    feeders: plan.feeders.map(publicFeeder),
    items: plan.items.map(publicSmartItem),
  });
}));

router.post('/smart-meter/apply', authorize('leads.create'), requireGlobalScope, asyncHandler(async (req, res) => {
  const rows = readSmartRows(req);
  const conn = await pool.getConnection();
  let lockTaken = false;
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK('duak_smart_meter_import', 5) AS ok");
    if (!lock?.ok) { const e = new Error('Another Smart Meter import is already running. Please try again in a moment.'); e.status = 409; throw e; }
    lockTaken = true;
    await conn.beginTransaction();

    const plan = await buildSmartPlan(conn, rows, req.body?.subDivisionId);
    const { items, feeders, hier, supRole } = plan;
    const { subDivision, division, circle, chain, hierarchyRoleIds } = hier;
    const toUpdate = items.filter((it) => it.action === 'update');
    const activeFeeders = feeders.filter((f) => toUpdate.some((it) => it.feeder === f) || f.needsReparent);

    if (!toUpdate.length && !activeFeeders.some((f) => f.needsReparent)) {
      await conn.rollback();
      return res.json({ success: true, message: 'Nothing to update – no matched lead has new data', summary: plan.summary, updatedLeads: 0, createdUsers: [], reparentedUsers: [] });
    }

    // 1. Create missing Feeder (SUPERVISOR) users under selected Sub Division & reparent existing ones
    const { createdUsers, reparentedUsers } = await applyFeederUsers(conn, activeFeeders, subDivision, supRole.id, req, 'smart_meter_excel_import');

    // 2. Update leads & sync multi-level hierarchy
    const syncedAt = new Date().toISOString();
    const ownerId = circle?.id || subDivision.id;
    const baseChainIds = chain.map((c) => c.id);
    let feederAssigned = 0;

    for (const it of toUpdate) {
      const { lead, next } = it;
      const prevSup = lead.supervisor_id ? Number(lead.supervisor_id) : null;
      const supervisorId = it.feeder ? it.feeder.userId : prevSup;
      const deepestId = supervisorId || subDivision.id;
      const fullChainIds = [...baseChainIds, ...(supervisorId ? [supervisorId] : [])];

      const legacy = parseJson(lead.legacy_data);
      legacy.smart_meter_sync = {
        synced_at: syncedAt, excel_row: it.rowNumber, sub_division_id: subDivision.id,
        previous: {
          name: lead.name, father_name: lead.father_name, phone: lead.phone,
          feeder_name: lead.feeder_name, new_meter_no: lead.new_meter_no,
          sanctioned_load: lead.sanctioned_load, supervisor_id: prevSup,
        },
        file_name: text(req.body?.fileName, 200) || null,
      };
      await conn.query(
        `UPDATE leads SET feeder_name=?, name=?, father_name=?, phone=?, address=?, new_meter_no=?, sanctioned_load=?,
           latitude=?, longitude=?, circle=?, division=?, sub_district=?,
           lead_owner_id=?, assigned_to_id=?, supervisor_id=?, legacy_data=?, updated_at=NOW() WHERE id=?`,
        [next.feeder_name || null, next.name, next.father_name || null, next.phone, next.address || null,
          next.new_meter_no || null, next.sanctioned_load || null,
          next.latitude ?? null, next.longitude ?? null,
          circle?.name || null, division?.name || null, subDivision.name,
          ownerId, deepestId, supervisorId || null, JSON.stringify(legacy), lead.id],
      );
      if (next.sanctioned_load) {
        await conn.query('UPDATE lead_qualified_profiles SET sanctioned_load=?, sub_division=COALESCE(sub_division, ?) WHERE lead_id=?', [next.sanctioned_load, subDivision.name, lead.id]);
      }
      if (lead.client_id && next.father_name) {
        await conn.query(
          `UPDATE user_profiles SET personal_details=JSON_SET(COALESCE(personal_details, JSON_OBJECT()), '$.father_name', ?) WHERE user_id=?`,
          [next.father_name, lead.client_id],
        );
      }
      if (next.latitude !== null && next.latitude !== undefined && next.longitude !== null && next.longitude !== undefined) {
        await conn.query(
          'UPDATE lead_installation_details SET latitude=COALESCE(latitude, ?), longitude=COALESCE(longitude, ?) WHERE lead_id=?',
          [next.latitude, next.longitude, lead.id],
        );
      }
      await syncLeadHierarchyAssignments(conn, {
        leadId: lead.id,
        chainIds: fullChainIds,
        hierarchyRoleIds,
        reqUserId: req.user.id,
        prevAssignedId: lead.assigned_to_id,
        nextDeepestId: deepestId,
        note: 'Smart Meter hierarchy assigned',
        historyNote: `[Smart Meter] Synced hierarchy to ${[...chain.map((c) => c.name), it.feeder?.name].filter(Boolean).join(' → ')}`,
      });
      if (it.feeder && supervisorId && prevSup !== supervisorId) feederAssigned++;
    }

    await audit(req.user.id, 'leads.smart_meter_imported', 'import', null, {
      source: 'smart_meter_excel_import', subDivisionId: subDivision.id,
      fileName: text(req.body?.fileName, 200) || null,
      updatedLeads: toUpdate.length, feederUsersCreated: createdUsers.length,
      reparentedFeeders: reparentedUsers.length, feederAssigned,
      unchanged: plan.summary.unchanged, notFound: plan.summary.notFound, duplicate: plan.summary.duplicate, invalid: plan.summary.invalid,
    }, req, conn);

    await conn.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'bulk_updated', count: toUpdate.length });
    if (createdUsers.length || reparentedUsers.length) {
      req.app.locals.broadcast?.({ type: 'users.changed', action: 'bulk_created', count: createdUsers.length + reparentedUsers.length });
    }

    res.json({
      success: true,
      message: `${toUpdate.length} lead(s) updated, ${feederAssigned} assigned to Feeder, ${createdUsers.length} Feeder user(s) created${reparentedUsers.length ? `, ${reparentedUsers.length} Feeder parent(s) updated` : ''}`,
      summary: plan.summary, updatedLeads: toUpdate.length, feederAssigned, createdUsers, reparentedUsers,
    });
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    if (lockTaken) { try { await conn.query("SELECT RELEASE_LOCK('duak_smart_meter_import')"); } catch { /* ignore */ } }
    conn.release();
  }
}));

module.exports = router;
module.exports._internals = { normalizeRow, parseDate, cleanConsumerNo, normKey, buildMasterPlan, buildSmartPlan, normalizeSmartRow };
