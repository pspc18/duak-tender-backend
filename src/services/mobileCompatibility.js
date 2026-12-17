const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { visibleUserIds, descendantIds, hasGlobalUserScope } = require('./visibility');
const { WORKFLOW_STAGES, getWorkflowStatuses } = require('./workflowStages');
const { relativeUploadPath, uploadExists } = require('./storage');
// app links go through the signed /api/mobile-file route (legacy folders + https) – see mobileFiles.js
const { mobileFileUrl: absoluteUploadUrl } = require('./mobileFiles');
const { assertServedSelection } = require('./servedGeography');
const { effectivePermissions } = require('../middleware/authorize');

const legacyKeys = { bank_documents: 'application_document', payment: 'payment_received', discom: 'material_dispatch', project_commissioning: 'net_metering' };
const nodeKey = key => Object.keys(legacyKeys).find(k => legacyKeys[k] === key) || key;
const legacyKey = key => legacyKeys[key] || key;
const statusNumber = status => ({ pending: 1, new: 1, in_progress: 2, completed: 3, rejected: 4, queued: 5 }[status] || 0);
const parseObject = value => typeof value === 'string' ? JSON.parse(value || '{}') : (value || {});
const fail = (message, status = 422) => { throw Object.assign(new Error(message), { status }); };
const bankFields = ['jan_samarth_id', 'jan_samarth_ifsc', 'jan_samarth_branch', 'jan_samarth_bank', 'subsidy_account_holder', 'subsidy_account_no', 'subsidy_ifsc', 'subsidy_branch', 'subsidy_bank', 'loan_account_holder', 'loan_account_no', 'loan_ifsc', 'loan_branch', 'loan_bank'];
const profileFields = ['aadhaar_number', 'pan_number', 'electricity_number', 'account_no', 'ifsc_code', 'bank_name', 'branch_name'];
const categoryKey = label => {
  const normalized = String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const map = {
    pan_card: 'pan',
    pan: 'pan',
    aadhar: 'aadhaar',
    aadhar_card: 'aadhaar',
    aadhar_front: 'aadhaar_front',
    aadhar_back: 'aadhaar_back',
    bank_passbook: 'bank_passbook',
    bank_passbook_cheque: 'bank_passbook',
    bank_passbook_cancelled_cheque: 'bank_passbook',
    selfie: 'selfie_photo',
    selfie_photo: 'selfie_photo',
    electricity_bill: 'electricity_bill',
    consent: 'consent_form',
    consent_form: 'consent_form',
  };
  return map[normalized] || normalized;
};
const categoryLabel = key => {
  const normKey = categoryKey(key);
  const map = {
    pan: 'PAN Card',
    aadhaar: 'Aadhar',
    aadhaar_front: 'Aadhaar Front',
    aadhaar_back: 'Aadhaar Back',
    electricity_bill: 'Electricity Bill',
    bank_passbook: 'Bank Passbook / Cheque',
    bank_passbook_cheque: 'Bank Passbook / Cheque',
    bank_passbook_cancelled_cheque: 'Bank Passbook / Cancelled Cheque',
    selfie_photo: 'Selfie Photo',
    consent_form: 'Consent Form',
    project_commissioning_certificate: 'Project Commissioning Certificate',
    testing_of_net_meter: 'Testing Of Net Meter Report',
    testing_of_solar_meter: 'Testing Of Solar Meter Report'
  };
  return map[normKey] || map[key] || String(key).split('_').map(s => s.charAt(0).toUpperCase() + s.slice(1)).join(' ');
};
const docUrl = (req, doc) => {
  if (!doc) return null;
  const relPath = doc.legacy_path || `leads/${doc.lead_id}/${doc.stored_name}`;
  if (!uploadExists(relPath)) return null;
  return absoluteUploadUrl(req, relPath);
};
const arrayField = (body, name) => {
  if (!body) return [];
  if (Array.isArray(body[name])) return body[name];
  if (typeof body[name] === 'string') {
    try {
      const parsed = JSON.parse(body[name]);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  if (body[name] !== undefined && body[name] !== '') return [body[name]];
  return Object.entries(body).filter(([key]) => key.startsWith(`${name}[`))
    .sort(([a],[b]) => Number(a.match(/\[(\d+)\]/)?.[1] || 0) - Number(b.match(/\[(\d+)\]/)?.[1] || 0))
    .map(([,value]) => value);
};

const formatYMD = (dateVal) => {
  if (!dateVal) return null;
  if (typeof dateVal === 'string') {
    const trimmed = dateVal.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const matchDMY = trimmed.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (matchDMY) return `${matchDMY[3]}-${matchDMY[2]}-${matchDMY[1]}`;
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    }
    return trimmed.split('T')[0];
  }
  if (dateVal instanceof Date) {
    if (isNaN(dateVal.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dateVal);
  }
  return String(dateVal);
};

async function scope(actor, alias = 'l') {
  if (await hasGlobalUserScope(actor)) return { sql: '1=1', values: [] };
  // actor.role_id is the INTERNAL id (4 = Division!) – decide by role code only
  const roleCode = String(actor.role_code || actor.role?.code || '').toUpperCase();
  const isInstaller = roleCode === 'INSTALLER';
  const isBanker = roleCode === 'BANKER';

  if (roleCode === 'CLIENT') return { sql: `${alias}.client_id=?`, values: [actor.id] };
  if (isInstaller) {
    return {
      sql: `(${alias}.installer_id = ? OR ${alias}.id IN (SELECT lead_id FROM lead_installation_details WHERE installer_id = ?) OR ${alias}.assigned_to_id = ? OR CAST(JSON_UNQUOTE(JSON_EXTRACT(${alias}.legacy_data,'$.installer_id')) AS UNSIGNED) = ?)`,
      values: [actor.id, actor.id, actor.id, actor.id]
    };
  }
  if (isBanker) {
    return {
      sql: `(${alias}.banker_id = ? OR ${alias}.assigned_to_id = ? OR CAST(JSON_UNQUOTE(JSON_EXTRACT(${alias}.legacy_data,'$.banker_id')) AS UNSIGNED) = ?)`,
      values: [actor.id, actor.id, actor.id]
    };
  }
  // Same coverage as the web panel: owner, assignee, Feeder (supervisor), installer, banker,
  // multi-level assignments (Circle / Division / Sub Division / Feeder) of the user or the downline
  const ids = await visibleUserIds(actor);
  if (!ids.length) return { sql: '1=0', values: [] };
  return {
    sql: `(${alias}.lead_owner_id IN (?) OR ${alias}.assigned_to_id IN (?) OR ${alias}.added_by IN (?) OR ${alias}.client_id IN (?) OR ${alias}.supervisor_id IN (?) OR ${alias}.installer_id IN (?) OR ${alias}.banker_id IN (?) OR EXISTS (SELECT 1 FROM lead_assignments la_scope WHERE la_scope.lead_id = ${alias}.id AND la_scope.user_id IN (?)))`,
    values: [ids, ids, ids, ids, ids, ids, ids, ids],
  };
}

async function findLead(req, selector, value, connection = pool) {
  const access = await scope(req.user);
  let whereClause = '';
  let whereParams = [];
  let orderClause = 'ORDER BY l.id DESC LIMIT 1';

  if (selector === 'id') {
    const idNum = Number(value) || 0;
    whereClause = '(l.id = ? OR l.client_id = ?)';
    whereParams = [idNum, idNum];
    orderClause = `ORDER BY (CASE WHEN l.id = ${idNum} THEN 0 ELSE 1 END), l.id DESC LIMIT 1`;
  } else if (selector === 'client_id') {
    const clientIdNum = Number(value) || 0;
    whereClause = '(l.client_id = ? OR l.id = ?)';
    whereParams = [clientIdNum, clientIdNum];
    orderClause = `ORDER BY (CASE WHEN l.client_id = ${clientIdNum} THEN 0 ELSE 1 END), l.id DESC LIMIT 1`;
  } else if (selector === 'phone') {
    const cleanPhone = String(value || '').replace(/\D/g, '').slice(-10);
    whereClause = '(l.phone = ? OR l.id = ?)';
    whereParams = [cleanPhone, Number(cleanPhone) || 0];
    orderClause = 'ORDER BY l.id DESC LIMIT 1';
  } else {
    fail('Invalid lead selector');
  }

  const queryParams = [...whereParams, ...access.values];

  const [[lead]] = await connection.query(`SELECT l.*, s.name state, d.name district, c.name city,
    o.legacy_unique_id owner_unique_id, i.name installer_name, dc.name discom
    FROM leads l LEFT JOIN geographic_states s ON s.id=l.state_id
    LEFT JOIN geographic_districts d ON d.id=l.district_id LEFT JOIN geographic_cities c ON c.id=l.city_id
    LEFT JOIN users o ON o.id=l.lead_owner_id LEFT JOIN users i ON i.id=l.installer_id
    LEFT JOIN discoms dc ON dc.id=l.discom_id
    WHERE ${whereClause} AND l.deleted_at IS NULL AND ${access.sql} ${orderClause}`, queryParams);
  if (!lead) fail('Lead not found or outside your hierarchy', 404);
  return lead;
}

// Web panel buckets: pending approval → active → converted (client) / lost (closed)
function pipelineStatus(row) {
  if (row.conversion_status === 'client') return 'converted';
  if (row.lifecycle_status === 'closed' || (row.loss_reason !== null && row.loss_reason !== undefined && String(row.loss_reason).trim() !== '')) return 'lost';
  if (row.approval_status === 'pending') return 'pending_approval';
  if (row.approval_status === 'approved' && row.lifecycle_status === 'open') return 'active';
  return 'lost';
}

function mobileLead(row) {
  const { legacy_data, ...lead } = row;
  const isApproved = row.approval_status === 'approved';
  const isClient = isApproved && (row.conversion_status === 'client' || Number(row.is_client || 0) === 1);
  return {
    ...parseObject(legacy_data),
    ...lead,
    mobile: row.phone,
    lead_owner: row.owner_unique_id || row.lead_owner_id,
    is_client: isClient ? 1 : 0,
    isClient: Boolean(isClient),
    is_verified: isClient ? 1 : 0,
    isVerified: Boolean(isClient),
    verification_status: isClient ? 'verified' : 'pending',
    approval_status: row.approval_status || 'pending',
    approvalStatus: row.approval_status || 'pending',
    client_status: (row.client_status || 'ACTIVE').toUpperCase(),
    clientStatus: (row.client_status || 'ACTIVE').toUpperCase(),
    is_genuine: isApproved ? 1 : 0,
    status: row.lifecycle_status === 'closed' ? 2 : 1,
    // Same status buckets as the web panel
    pipeline_status: pipelineStatus(row),
    sub_district_id: row.sub_district
  };
}

async function transaction(work) {
  const connection = await pool.getConnection();
  try { await connection.beginTransaction(); const result = await work(connection); await connection.commit(); return result; }
  catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function saveDocuments(req, connection, leadId, files, stage, categories) {
  const leadUploadDir = path.join(__dirname, '../../uploads/leads', String(leadId));
  fs.mkdirSync(leadUploadDir, { recursive: true });
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const key = categories?.[index] || file.fieldname;
    if (!key || key.length > 50) fail('Invalid document category');
    
    const targetPath = path.join(leadUploadDir, path.basename(file.path));
    if (path.resolve(file.path) !== path.resolve(targetPath)) {
      try {
        fs.renameSync(file.path, targetPath);
      } catch (err) {
        fs.copyFileSync(file.path, targetPath);
        try { fs.unlinkSync(file.path); } catch (_) {}
      }
      file.path = targetPath;
    }
    file.filename = path.basename(targetPath);

    await connection.query(`INSERT INTO lead_documents
      (lead_id,stage_key,category_key,original_name,stored_name,legacy_path,mime_type,size_bytes,uploaded_by)
      VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),
      legacy_path=VALUES(legacy_path),mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,
    [leadId, typeof stage === 'function' ? stage(index) : stage, key, file.originalname, file.filename, relativeUploadPath(file.path) || `leads/${leadId}/${file.filename}`, file.mimetype, file.size, req.user.id]);
  }
}

async function updateFields(connection, table, idColumn, id, input, allowed) {
  const fields = allowed.filter(k => Object.prototype.hasOwnProperty.call(input, k));
  if (!fields.length) return;
  await connection.query(`UPDATE ${table} SET ${fields.map(k => `${k}=?`).join(',')},updated_at=NOW() WHERE ${idColumn}=?`,
    [...fields.map(k => input[k] === '' ? null : input[k]), id]);
}

async function touchWorkflow(connection, leadId, stageKey, userId, note) {
  const [[current]] = await connection.query('SELECT status FROM lead_workflow_progress WHERE lead_id=? AND stage_key=?', [leadId, stageKey]);
  const oldStatus = current?.status || 'pending';
  const newStatus = oldStatus === 'completed' ? 'completed' : 'in_progress';
  await connection.query(`INSERT INTO lead_workflow_progress (lead_id,stage_key,status,note,updated_by)
    VALUES (?,?,?,NULL,?) ON DUPLICATE KEY UPDATE status=VALUES(status),note=NULL,updated_by=VALUES(updated_by),updated_at=NOW()`,
  [leadId, stageKey, newStatus, userId]);
  await connection.query(`INSERT INTO lead_workflow_history (lead_id,stage_key,old_status,new_status,note,changed_by)
    VALUES (?,?,?,?,?,?)`, [leadId, stageKey, oldStatus, newStatus, note || null, userId]);
}

const serialType = (row) => {
  if (!row) return null;
  const catCode = String(row.category_code || row.cat_code || '').toLowerCase();
  const catName = String(row.category_name || row.cat_name || '').toLowerCase();
  const prodName = String(row.product_name || row.p_name || '').toLowerCase();
  const combined = `${catCode} ${catName} ${prodName}`;

  if (combined.includes('inverter') || combined.includes('inverteer')) {
    return 'Inverter';
  }
  if (
    combined.includes('panel') ||
    combined.includes('pv') ||
    combined.includes('module') ||
    combined.includes('solar') ||
    combined.includes('mono') ||
    combined.includes('poly') ||
    combined.includes('topcon') ||
    combined.includes('bifacial') ||
    combined.includes('dcr')
  ) {
    return 'Panel';
  }
  return null;
};

async function workflowData(req, res) {
  const selector = (req.query.lead_id || req.query.id) ? 'id' : 'phone';
  const targetVal = req.query.lead_id || req.query.id || req.query.client_mobile || req.user.phone;
  const row = await findLead(req, selector, targetVal);
  const lead = mobileLead(row);

  const [relatedUsers] = await pool.query('SELECT id FROM users WHERE phone=? OR id=?', [lead.phone || '', lead.client_id || 0]);
  const candidateIds = [...new Set([Number(lead.id), Number(lead.client_id), ...relatedUsers.map(u => Number(u.id))].filter(Boolean))];

  const [docsResult, profileResult, qualifiedResult, paymentsResult, installResult, invoicedSerialsResult, directSerialsResult, clientInvoicesResult] = await Promise.all([
    pool.query('SELECT * FROM lead_documents WHERE lead_id=? ORDER BY id', [lead.id]),
    pool.query('SELECT * FROM lead_document_profiles WHERE lead_id=?', [lead.id]),
    pool.query('SELECT * FROM lead_qualified_profiles WHERE lead_id=?', [lead.id]),
    pool.query(`SELECT p.amount,p.payment_date,p.transaction_id,p.description payment_description,m.name payment_mode FROM lead_payments p LEFT JOIN payment_modes m ON m.id=p.payment_mode_id WHERE p.lead_id=? ORDER BY p.payment_date,p.id`, [lead.id]),
    pool.query('SELECT * FROM lead_installation_details WHERE lead_id=?', [lead.id]),
    pool.query(`
      SELECT DISTINCT s.id, s.category_id, s.serial_no, s.pallet_no,
             COALESCE(s.warranty_years, CASE WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (s.warranty_years = 25 OR s.warranty_years IS NULL) THEN 10 ELSE s.warranty_years END, 10) AS warranty_years,
             COALESCE(s.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
             COALESCE(s.warranty_value, p.warranty_value, s.warranty_years) AS warranty_value,
             s.warranty_years AS product_warranty_years,
             s.warranty_years AS serial_warranty_years,
             s.status, s.lead_id,
             p.name AS product_name, c.name AS category_name, c.code AS category_code,
             i.id as invoice_id, i.invoice_no, i.invoice_date, i.created_at AS invoice_created_at
      FROM invoice_item_serials iis
      JOIN invoices i ON i.id = iis.invoice_id
      JOIN product_serials s ON s.id = iis.serial_id
      JOIN products p ON p.id = s.product_id
      LEFT JOIN product_categories c ON c.id = COALESCE(s.category_id, p.category_id)
      WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
        AND i.status = 'issued'
        AND iis.serial_id NOT IN (
          SELECT cns.serial_id
          FROM credit_note_serials cns
          JOIN credit_notes cn ON cn.id = cns.credit_note_id
          WHERE cn.invoice_id = i.id
        )
      ORDER BY s.category_id, p.name, s.serial_no
    `, [candidateIds, candidateIds]),
    pool.query(`
      SELECT ps.id, ps.category_id, ps.serial_no, ps.pallet_no,
             COALESCE(ps.warranty_years, CASE WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (ps.warranty_years = 25 OR ps.warranty_years IS NULL) THEN 10 ELSE ps.warranty_years END, 10) AS warranty_years,
             COALESCE(ps.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
             COALESCE(ps.warranty_value, p.warranty_value, ps.warranty_years) AS warranty_value,
             ps.warranty_years AS product_warranty_years,
             ps.warranty_years AS serial_warranty_years,
             ps.status, ps.lead_id,
             p.name AS product_name, c.name AS category_name, c.code AS category_code,
             NULL AS invoice_id, NULL AS invoice_no, NULL AS invoice_date, NULL AS invoice_created_at
      FROM product_serials ps
      JOIN products p ON p.id = ps.product_id
      LEFT JOIN product_categories c ON c.id = COALESCE(ps.category_id, p.category_id)
      WHERE ps.lead_id IN (?)
      ORDER BY ps.category_id, p.name, ps.serial_no
    `, [candidateIds]),
    pool.query("SELECT id, invoice_no, invoice_date, created_at FROM invoices WHERE (lead_id IN (?) OR (buyer_type = 'client' AND buyer_id IN (?))) AND status = 'issued' ORDER BY id DESC LIMIT 1", [candidateIds, candidateIds]),
  ]);
  Object.assign(lead, profileResult[0][0] || {});
  const qualified = qualifiedResult[0][0] || {};
  for (const key of ['approved_capacity', 'application_number', 'project_cost', 'sanctioned_load', 'pm_subsidy_amount', 'cm_subsidy_amount', 'pm_subsidy_eligible', 'cm_subsidy_eligible']) if (qualified[key] != null) lead[key] = qualified[key];
  lead.pm_subsidy_amount = qualified.pm_subsidy_amount !== null && qualified.pm_subsidy_amount !== undefined ? Number(qualified.pm_subsidy_amount) : (lead.pm_subsidy_amount ? Number(lead.pm_subsidy_amount) : null);
  lead.cm_subsidy_amount = qualified.cm_subsidy_amount !== null && qualified.cm_subsidy_amount !== undefined ? Number(qualified.cm_subsidy_amount) : (lead.cm_subsidy_amount ? Number(lead.cm_subsidy_amount) : null);
  lead.pm_subsidy_eligible = qualified.pm_subsidy_eligible !== null && qualified.pm_subsidy_eligible !== undefined ? (Number(qualified.pm_subsidy_eligible) === 1 || qualified.pm_subsidy_eligible === true) : null;
  lead.cm_subsidy_eligible = qualified.cm_subsidy_eligible !== null && qualified.cm_subsidy_eligible !== undefined ? (Number(qualified.cm_subsidy_eligible) === 1 || qualified.cm_subsidy_eligible === true) : null;
  lead.pmSubsidyEligible = lead.pm_subsidy_eligible;
  lead.cmSubsidyEligible = lead.cm_subsidy_eligible;
  const pmEffective = (lead.pm_subsidy_eligible === true) ? (lead.pm_subsidy_amount || 0) : 0;
  const cmEffective = (lead.cm_subsidy_eligible === true) ? (lead.cm_subsidy_amount || 0) : 0;
  lead.subsidy_amount = pmEffective + cmEffective;
  lead.total_subsidy = lead.subsidy_amount;
  const docs = docsResult[0];
  lead.documents = {};
  for (const doc of docs) {
    const url = docUrl(req, doc);
    if (!url) continue;
    const catKey = categoryKey(doc.category_key);
    const key = legacyKey(doc.stage_key), label = categoryLabel(catKey || doc.category_key), type = path.extname(doc.original_name || '').slice(1);
    (lead.documents[key] ||= []).push({ id: doc.id, label, category_key: catKey, key: catKey, name: `${label}.${type}`, type, mime_type: doc.mime_type || null, size: `${(Number(doc.size_bytes || 0) / 1048576).toFixed(2)} MB`, file_path: url, uploaded_at: doc.created_at });
  }
  const file = category => docUrl(req, docs.find(d => d.category_key === category));
  lead.bank_details = Object.fromEntries(bankFields.map(k => [k, lead[k] ?? null]));
  Object.assign(lead.bank_details, { lead_id: lead.id, subsidy_cheque: file('subsidy_cheque'), loan_cheque: file('loan_cheque') });
  lead.payment_details = paymentsResult[0];
  const install = installResult[0][0] || {};
  lead.discom_id = row.discom_id || null;
  lead.discom_name = row.discom || null;
  lead.installer_id = row.installer_id || install.installer_id || null;
  lead.installation_date = formatYMD(row.installation_date || install.installation_date);
  lead.date_of_installation = lead.installation_date;
  lead.net_meter_no = install.net_meter_no || row.net_meter_no || null;
  lead.solar_meter_no = install.solar_meter_no || row.solar_meter_no || null;
  lead.latitude = install.latitude !== null && install.latitude !== undefined ? Number(install.latitude) : (row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null);
  lead.longitude = install.longitude !== null && install.longitude !== undefined ? Number(install.longitude) : (row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null);
  lead.existing_installed_capacity = install.existing_installed_capacity !== null && install.existing_installed_capacity !== undefined
    ? String(install.existing_installed_capacity)
    : (row.existing_installed_capacity !== null && row.existing_installed_capacity !== undefined ? String(row.existing_installed_capacity) : null);
  lead.existing_capacity = lead.existing_installed_capacity;
  lead.existingInstalledCapacity = lead.existing_installed_capacity;

  const parsePhotos = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      try { const parsed = JSON.parse(val); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    }
    return [];
  };

  const mapPhotoUrls = (photos) => {
    return parsePhotos(photos).map((p, idx) => {
      if (typeof p === 'string') {
        const stored = path.basename(p);
        const url = p.startsWith('http') ? p : absoluteUploadUrl(req, p.startsWith('/uploads') ? p : `/uploads/leads/${lead.id}/${stored}`);
        return {
          id: String(stored || idx),
          name: stored || `Photo #${idx + 1}`,
          originalName: stored || `Photo #${idx + 1}`,
          storedName: stored,
          url,
          uri: url,
        };
      }
      const stored = p.storedName || p.stored_name || (p.url ? path.basename(p.url) : `photo_${idx}.jpg`);
      const url = p.url?.startsWith('http') ? p.url : absoluteUploadUrl(req, p.url || `/uploads/leads/${lead.id}/${stored}`);
      return {
        ...p,
        id: String(p.id || stored || idx),
        name: p.originalName || p.name || stored || `Photo #${idx + 1}`,
        originalName: p.originalName || p.name || stored || `Photo #${idx + 1}`,
        storedName: stored,
        url,
        uri: url,
      };
    });
  };

  lead.panel_serial_photos = mapPhotoUrls(install.panel_serial_photos);
  lead.inverter_serial_photos = mapPhotoUrls(install.inverter_serial_photos);
  lead.meter_serial_photos = mapPhotoUrls(install.meter_serial_photos);

  const serialsMap = new Map();
  for (const s of (invoicedSerialsResult[0] || [])) {
    serialsMap.set(s.id, s);
  }
  for (const s of (directSerialsResult[0] || [])) {
    if (!serialsMap.has(s.id)) {
      serialsMap.set(s.id, s);
    }
  }

  const clientInvoiceRow = clientInvoicesResult[0]?.[0];
  const activeInvoiceDate = clientInvoiceRow?.invoice_date || clientInvoiceRow?.created_at || (invoicedSerialsResult[0] || [])[0]?.invoice_date || (invoicedSerialsResult[0] || [])[0]?.invoice_created_at || null;
  const activeInvoiceNo = clientInvoiceRow?.invoice_no || (invoicedSerialsResult[0] || [])[0]?.invoice_no || null;

  const allAssignedSerials = Array.from(serialsMap.values());
  const inverterSerialsList = allAssignedSerials
    .filter(s => serialType(s) === 'Inverter')
    .map(s => ({
      id: s.id,
      serial_no: s.serial_no,
      serial_number: s.serial_no,
      pallet_no: s.pallet_no,
      pallet_id: s.pallet_no,
      warranty_years: s.warranty_years || '10',
      warranty_unit: s.warranty_unit || 'years',
      warranty_value: s.warranty_value || s.warranty_years || '10',
      warranty_label: s.warranty_unit === 'months' ? `${s.warranty_value || 12} Months` : `${s.warranty_value || s.warranty_years || 10} Years`,
      product_name: s.product_name,
      category_name: s.category_name,
      invoice_date: s.invoice_date || activeInvoiceDate,
      invoice_no: s.invoice_no || activeInvoiceNo,
    }));

  const panelSerialsList = allAssignedSerials
    .filter(s => serialType(s) === 'Panel')
    .map(s => ({
      id: s.id,
      serial_no: s.serial_no,
      serial_number: s.serial_no,
      pallet_no: s.pallet_no,
      pallet_id: s.pallet_no,
      warranty_years: s.warranty_years || '25',
      warranty_unit: s.warranty_unit || 'years',
      warranty_value: s.warranty_value || s.warranty_years || '25',
      warranty_label: s.warranty_unit === 'months' ? `${s.warranty_value || 12} Months` : `${s.warranty_value || s.warranty_years || 25} Years`,
      product_name: s.product_name,
      category_name: s.category_name,
      invoice_date: s.invoice_date || activeInvoiceDate,
      invoice_no: s.invoice_no || activeInvoiceNo,
    }));

  lead.inverter_serials = inverterSerialsList;
  lead.panel_serials = panelSerialsList;
  lead.pv_serials = panelSerialsList;
  lead.has_client_invoice = Boolean(activeInvoiceNo || (invoicedSerialsResult[0] || []).length > 0);
  lead.client_invoice = (activeInvoiceNo || activeInvoiceDate) ? {
    id: clientInvoiceRow?.id || null,
    invoiceNo: activeInvoiceNo,
    invoice_no: activeInvoiceNo,
    invoiceDate: activeInvoiceDate,
    invoice_date: activeInvoiceDate,
  } : null;
  lead.invoice_date = activeInvoiceDate;
  lead.invoice_no = activeInvoiceNo;

  const field = (title, value, icon = 'document-text-outline') => ({ title, value: value ?? '', icon });
  lead.installation_details = [
    { index: 1, fields: [
      field('Installer ID', lead.installer_id),
      field('Installation Date', lead.installation_date),
      field('Discom', lead.discom_id || lead.discom),
      field('Discom Name', lead.discom_name),
      field('Approved Capacity', lead.approved_capacity || lead.applied_capacity || lead.support_capacity),
      field('Application Number', lead.application_number),
      field('Existing Installed Capacity', install.existing_installed_capacity ?? lead.existing_installed_capacity),
      field('Existing Capacity', install.existing_installed_capacity ?? lead.existing_installed_capacity),
      field('Net Meter No', lead.net_meter_no),
      field('Solar Meter No', lead.solar_meter_no),
      field('Latitude', lead.latitude, 'location-outline'),
      field('Longitude', lead.longitude, 'location-outline'),
      field('Meter Serial Photos', lead.meter_serial_photos),
      ...[['Geo Tagged Photo','geo_tagged_photo'],['DCR File','dcr_file'],['Certificate PV Module','certificate_file'],['Work Completion Report','work_completion_report']].map(([title,key]) => field(title,file(key)))
    ] },
    { index: 2, fields: [
      field('Inverter ID', install.id),
      field('Manufacturer', install.inverter_manufacturer),
      field('Capacity/Rating(kVA)', install.inverter_capacity),
      field('Quantity', install.inverter_quantity || (inverterSerialsList.length > 0 ? inverterSerialsList.length : '')),
      field('Serials', inverterSerialsList),
      field('Inverter Serial Photos', lead.inverter_serial_photos),
      field('Total Inverter Capacity (kWp)', install.inverter_total_capacity),
      field('Inverter Certificate', file('inverter_certificate'))
    ] },
    { index: 3, fields: [
      field('PV Module ID', install.id),
      field('Manufacturer', install.pv_manufacturer),
      field('Capacity/Rating(Wp)', install.pv_capacity),
      field('Quantity', install.pv_quantity || (panelSerialsList.length > 0 ? panelSerialsList.length : '')),
      field('Serials', panelSerialsList),
      field('Panel Serial Photos', lead.panel_serial_photos),
      field('Total PV Module Capacity (kWp)', install.pv_total_capacity),
      field('Certificate PV Module', file('certificate_file'))
    ] },
  ];
  lead.workflow_steps = await buildLeadWorkflowSteps(req, lead);
  lead.progress = lead.workflow_steps.map(s => ({
    step_key: s.key,
    node_key: s.node_key,
    status: s.status,
    is_completed: s.is_completed,
    raw_is_completed: s.raw_is_completed,
  }));
  res.json({ status: true, message: 'Lead fetched successfully', lead });
}

async function buildLeadWorkflowSteps(req, lead) {
  const [[progress], [qualifiedRows], [docs]] = await Promise.all([
    pool.query('SELECT * FROM lead_workflow_progress WHERE lead_id=?', [lead.id]),
    pool.query('SELECT * FROM lead_qualified_profiles WHERE lead_id=?', [lead.id]),
    pool.query("SELECT * FROM lead_documents WHERE lead_id=? AND stage_key='qualified'", [lead.id]),
  ]);
  const qualified = qualifiedRows[0] || {}, byKey = new Map(progress.map(p => [p.stage_key,p]));
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');

  const isPassed = (stageKey, status) => {
    if (status === 'completed') return true;
    if (stageKey === 'payment' && status === 'in_progress') return true;
    if (stageKey === 'lead' && status === 'in_progress') return true;
    return false;
  };

  let sequentialUnlocked = true;
  return WORKFLOW_STAGES.map(stage => {
    const p = byKey.get(stage.key);
    const isAllowed = isSuper || req.user.role_code === 'CLIENT' || userPerms.includes(`workflow.stage.${stage.key}`);
    const allowed = getWorkflowStatuses(stage.key);
    let stageStatus = p?.status || 'pending';
    if (stageStatus === 'in-progress') stageStatus = 'in_progress';
    if (stageStatus === 'new') stageStatus = 'pending';
    if (stageStatus === 'complete' || stageStatus === 'approved' || stageStatus === 'done') stageStatus = 'completed';
    if (!allowed.includes(stageStatus)) {
      stageStatus = stageStatus === 'completed' ? 'completed' : 'pending';
    }

    const isUnlocked = isSuper ? true : sequentialUnlocked;
    if (!isPassed(stage.key, stageStatus)) {
      sequentialUnlocked = false;
    }

    const canEdit = req.user.role_code === 'CLIENT'
      ? (stageStatus === 'pending' && isUnlocked)
      : (isAllowed && isUnlocked);

    return {
      key: legacyKey(stage.key),
      node_key: stage.key,
      label: stage.label,
      icon: 'checkmark-circle-outline',
      description: '',
      message: p?.note || '',
      time: p?.updated_at || '',
      status: stageStatus,
      is_completed: stageStatus === 'completed' ? 1 : 0,
      raw_is_completed: statusNumber(stageStatus),
      is_unlocked: isUnlocked ? 1 : 0,
      isUnlocked: isUnlocked,
      permission: isAllowed,
      isAllowed: isAllowed,
      can_edit: canEdit,
      bank_loan_processed: qualified.bank_loan_processed || 0,
      document_verified: qualified.document_verified || 0,
      document_updated_pm: qualified.document_updated_pm || 0,
      document_pm_portal_submitted: qualified.document_updated_pm || 0,
      project_cost: qualified.project_cost ?? lead.project_cost,
      application_number: qualified.application_number ?? lead.application_number,
      pm_subsidy_amount: qualified.pm_subsidy_amount ?? null,
      cm_subsidy_amount: qualified.cm_subsidy_amount ?? null,
      pm_subsidy_eligible: qualified.pm_subsidy_eligible !== null && qualified.pm_subsidy_eligible !== undefined ? (Number(qualified.pm_subsidy_eligible) === 1 || qualified.pm_subsidy_eligible === true) : null,
      cm_subsidy_eligible: qualified.cm_subsidy_eligible !== null && qualified.cm_subsidy_eligible !== undefined ? (Number(qualified.cm_subsidy_eligible) === 1 || qualified.cm_subsidy_eligible === true) : null,
      pmSubsidyEligible: qualified.pm_subsidy_eligible !== null && qualified.pm_subsidy_eligible !== undefined ? (Number(qualified.pm_subsidy_eligible) === 1 || qualified.pm_subsidy_eligible === true) : null,
      cmSubsidyEligible: qualified.cm_subsidy_eligible !== null && qualified.cm_subsidy_eligible !== undefined ? (Number(qualified.cm_subsidy_eligible) === 1 || qualified.cm_subsidy_eligible === true) : null,
      pm_subsidy_document: docUrl(req, docs.find(d=>d.category_key==='pm_subsidy_document')),
      cm_subsidy_document: docUrl(req, docs.find(d=>d.category_key==='cm_subsidy_document'))
    };
  });
}

async function workflowSteps(req, res) {
  const targetVal = req.query.lead_id || req.query.id || req.params.clientMobile;
  const selector = (req.query.lead_id || req.query.id) ? 'id' : 'phone';
  const lead = await findLead(req, selector, targetVal);
  const data = await buildLeadWorkflowSteps(req, lead);
  res.json({ status: true, data });
}

async function documentUpload(req, res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  const lead = await findLead(req, 'id', req.body.lead_id);
  const hasFiles = Boolean(req.files?.length);
  if (!hasFiles && !Object.keys(req.body || {}).length) {
    return res.status(400).json({ status: false, message: 'No documents or details provided.' });
  }
  if (hasFiles) {
    const submittedCategories = arrayField(req.body, 'categories'), submittedKeys = arrayField(req.body, 'keys');
    const categories = req.files.map((f,i) => categoryKey(submittedCategories[Number(f.fieldname.match(/\[(\d+)\]/)?.[1] ?? i)] || f.fieldname));
    const stage = i => nodeKey(submittedKeys[Number(req.files[i].fieldname.match(/\[(\d+)\]/)?.[1] ?? i)] || 'document');
    for (let i=0;i<req.files.length;i++) {
      const s = stage(i);
      if (!WORKFLOW_STAGES.some(st=>st.key===s)) fail('Invalid workflow stage');
      if (!isSuper && !userPerms.includes(`workflow.stage.${s}`)) {
        return res.status(403).json({ status: false, message: `You do not have permission to upload documents for ${s} stage.` });
      }
    }
  }
  // Document stage rule (same as the app & web): Selfie Photo is mandatory; Aadhaar, Electricity Bill,
  // PAN and Consent Form are optional; Consent Form may be a PDF.
  if (hasFiles) {
    const submittedCategories = arrayField(req.body, 'categories'), submittedKeys = arrayField(req.body, 'keys');
    const idx = f => Number(f.fieldname.match(/\[(\d+)\]/)?.[1] ?? req.files.indexOf(f));
    for (const f of req.files) {
      const cat = categoryKey(submittedCategories[idx(f)] || f.fieldname);
      const stg = nodeKey(submittedKeys[idx(f)] || 'document');
      const isPdf = /pdf/i.test(f.mimetype || '') || /\.pdf$/i.test(f.originalname || '');
      if (stg === 'document' && isPdf && cat !== 'consent_form') fail(`${categoryLabel(cat)} must be an image. Only the Consent Form can be a PDF.`);
    }
  }
  // checked when document-stage files are uploaded (other screens also post plain details here)
  const documentStageTouched = hasFiles && (arrayField(req.body, 'keys').some(k => nodeKey(k || 'document') === 'document') || !arrayField(req.body, 'keys').length);
  if (documentStageTouched) {
    const newSelfie = hasFiles && arrayField(req.body, 'categories').some(k => categoryKey(k) === 'selfie_photo');
    if (!newSelfie) {
      const [[selfie]] = await pool.query("SELECT id FROM lead_documents WHERE lead_id=? AND stage_key='document' AND category_key='selfie_photo' LIMIT 1", [lead.id]);
      if (!selfie) fail('Selfie Photo is required. Please upload the selfie photo.', 422);
    }
  }
  await transaction(async c => {
    await c.query('INSERT IGNORE INTO lead_document_profiles (lead_id,updated_by) VALUES (?,?)', [lead.id,req.user.id]);
    await updateFields(c,'lead_document_profiles','lead_id',lead.id,{...req.body,updated_by:req.user.id},[...profileFields,'updated_by']);
    if (req.body.latitude !== undefined || req.body.longitude !== undefined) {
      const lat = req.body.latitude !== '' && req.body.latitude !== null && req.body.latitude !== undefined ? Number(req.body.latitude) : null;
      const lng = req.body.longitude !== '' && req.body.longitude !== null && req.body.longitude !== undefined ? Number(req.body.longitude) : null;
      await c.query('UPDATE leads SET latitude=?, longitude=? WHERE id=?', [lat, lng, lead.id]);
      await c.query('INSERT INTO lead_installation_details (lead_id, latitude, longitude) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE latitude=VALUES(latitude), longitude=VALUES(longitude)', [lead.id, lat, lng]);
    }
    if (hasFiles) {
      const submittedCategories = arrayField(req.body, 'categories'), submittedKeys = arrayField(req.body, 'keys');
      const categories = req.files.map((f,i) => categoryKey(submittedCategories[Number(f.fieldname.match(/\[(\d+)\]/)?.[1] ?? i)] || f.fieldname));
      const stage = i => nodeKey(submittedKeys[Number(req.files[i].fieldname.match(/\[(\d+)\]/)?.[1] ?? i)] || 'document');
      await saveDocuments(req,c,lead.id,req.files,stage,categories);
      for (const stageKey of [...new Set(req.files.map((_,index) => stage(index)))]) {
        await touchWorkflow(c,lead.id,stageKey,req.user.id,'Documents uploaded');
      }
    } else {
      await touchWorkflow(c,lead.id,'document',req.user.id,'Document details updated');
    }
  });
  res.json({ status: true, message: 'Document details saved successfully' });
}

async function bankUpdate(req, res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  if (!isSuper && !userPerms.includes('workflow.stage.bank_loan_process') && !userPerms.includes('workflow.stage.bank_documents') && req.user.role_code !== 'CLIENT') {
    return res.status(403).json({ status: false, message: 'You do not have permission to manage bank documents or loan process.' });
  }
  const lead = await findLead(req,'id',req.params.id);
  const files = req.files || [];
  const fieldMap = {
    subsidy_cheque: 'subsidy_cheque',
    subsidyCheque: 'subsidy_cheque',
    loan_cheque: 'loan_cheque',
    loanCheque: 'loan_cheque',
  };
  if (files.some(f => !fieldMap[f.fieldname])) fail('Unsupported bank document');
  for (const f of files) {
    f.fieldname = fieldMap[f.fieldname];
  }
  await transaction(async c => {
    await updateFields(c,'leads','id',lead.id,req.body,[...bankFields,'banker_id']);
    await saveDocuments(req,c,lead.id,files,'bank_loan_process');
    await touchWorkflow(c,lead.id,'bank_loan_process',req.user.id,'Bank details updated');
  });
  res.json({status:true,message:'Bank details updated successfully'});
}

async function geoUpload(req,res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  if (!isSuper && !userPerms.includes('workflow.stage.installation')) {
    return res.status(403).json({ status: false, message: 'You do not have permission to upload installation photos.' });
  }
  const lead=await findLead(req,'id',req.body.lead_id);
  const file=req.files?.find(f=>f.fieldname==='geo_tagged_image');
  if(!file || !(file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(file.originalname)) || file.size>15*1024*1024) fail('A valid JPG, PNG or WebP image up to 15 MB is required');
  await saveDocuments(req,pool,lead.id,[file],'installation',['geo_tagged_photo']);
  await touchWorkflow(pool,lead.id,'installation',req.user.id,'Geo-tagged photo uploaded');
  res.json({status:true,message:'Geo-tagged photo uploaded successfully',url:absoluteUploadUrl(req,relativeUploadPath(file.path))});
}

async function leadList(req,res) {
  const access=await scope(req.user), search=String(req.body?.search || req.query.search || '').trim();
  const rawClientStatus = String(req.body?.client_status || req.body?.clientStatus || req.query?.client_status || req.query?.clientStatus || '').trim().toUpperCase();
  const clientStatusFilter = (rawClientStatus === 'ACTIVE' || rawClientStatus === 'DECEASED') ? rawClientStatus : '';
  const hierarchyUserId = Number(req.body?.hierarchy_user_id || req.body?.hierarchyUserId || req.query?.hierarchy_user_id || req.query?.hierarchyUserId || 0);
  const rawHierarchyRole = String(req.body?.hierarchy_role || req.body?.hierarchyRole || req.query?.hierarchy_role || req.query?.hierarchyRole || '').trim().toUpperCase();
  const hierarchyRoleFilter = rawHierarchyRole && rawHierarchyRole !== 'ALL' ? rawHierarchyRole : '';
  const rawStatusFilter = String(req.body?.status_filter || req.body?.statusFilter || req.query?.status_filter || req.query?.statusFilter || '').trim().toLowerCase();
  const statusAliasMap = { 'pending approval': 'pending', active: 'in progress', progress: 'in progress', converted: 'completed', closure: 'completed', clients: 'completed', 'direct clients': 'completed', lost: 'rejected', closed: 'rejected' };
  const statusFilter = statusAliasMap[rawStatusFilter] || rawStatusFilter;
  const leadStep = String(req.body?.lead_step || req.body?.leadStep || req.query?.lead_step || req.query?.leadStep || '').trim();
  const stepStatus = String(req.body?.step_status || req.body?.stepStatus || req.query?.step_status || req.query?.stepStatus || '').trim().toLowerCase();
  const installationStatus = String(req.body?.installation_status || req.body?.installationStatus || req.query?.installation_status || req.query?.installationStatus || '').trim().toLowerCase();
  const paymentStatus = String(req.body?.payment_status || req.body?.paymentStatus || req.query?.payment_status || req.query?.paymentStatus || '').trim().toLowerCase();
  const subsidyType = String(req.body?.subsidy_type || req.body?.subsidyType || req.query?.subsidy_type || req.query?.subsidyType || '').trim().toLowerCase();
  const parseHierId = (val) => {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : 0;
  };
  const circleFilterId = parseHierId(req.body?.circle_id || req.query?.circle_id || req.query?.circleId);
  const divisionFilterId = parseHierId(req.body?.division_id || req.query?.division_id || req.query?.divisionId);
  const subDivisionFilterId = parseHierId(req.body?.sub_division_id || req.query?.sub_division_id || req.query?.subDivisionId);
  const feederFilterId = parseHierId(req.body?.feeder_id || req.query?.feeder_id || req.query?.supervisorId);

  const rawPage = Number(req.body?.page || req.query?.page || 0);
  const isPaginated = Number.isInteger(rawPage) && rawPage > 0;
  const page = isPaginated ? rawPage : 1;
  const rawLimit = Number(req.body?.limit || req.query?.limit || 0);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : (isPaginated ? 25 : 0);
  const offset = isPaginated ? (page - 1) * limit : 0;
  const skipHierarchy = Boolean(req.body?.skip_hierarchy) || (isPaginated && page > 1);

  const isGlobalScope = await hasGlobalUserScope(req.user);
  const actorRoleCode = String(req.user.role_code || req.user.role?.code || '').toUpperCase();

  // Build hierarchy users (upline locked chain + user + downline) matching Web Panel /leads/filter-options
  let hierarchyUsers = [];
  const lockedHierarchy = { circleId: '', divisionId: '', subDivisionId: '', supervisorId: '' };
  if (!skipHierarchy && !['CLIENT', 'INSTALLER', 'BANKER'].includes(actorRoleCode)) {
    const chainUsers = [];
    const seenChainIds = new Set();
    let cursorId = req.user.id;
    for (let hop = 0; hop < 10 && cursorId; hop += 1) {
      const cid = Number(cursorId);
      if (!cid || seenChainIds.has(cid)) break;
      seenChainIds.add(cid);
      const [[uRow]] = await pool.query(
        `SELECT u.id, u.parent_id, u.name, u.phone, r.code AS role_code, r.name AS role_name, r.rank AS role_rank
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.id = ? AND u.deleted_at IS NULL
         LIMIT 1`,
        [cid]
      );
      if (!uRow) break;
      chainUsers.push(uRow);
      cursorId = uRow.parent_id;
    }

    for (const cu of chainUsers) {
      const cCode = String(cu.role_code || '').toUpperCase();
      if ((cCode === 'DISTRICT_DISTRIBUTOR' || cCode === 'STATE_DISTRIBUTOR') && !lockedHierarchy.circleId) {
        lockedHierarchy.circleId = String(cu.id);
      } else if (cCode === 'DEALER' && !lockedHierarchy.divisionId) {
        lockedHierarchy.divisionId = String(cu.id);
      } else if (cCode === 'RM' && !lockedHierarchy.subDivisionId) {
        lockedHierarchy.subDivisionId = String(cu.id);
      } else if (cCode === 'SUPERVISOR' && !lockedHierarchy.supervisorId) {
        lockedHierarchy.supervisorId = String(cu.id);
      }
    }

    let downlineRows = [];
    if (isGlobalScope) {
      const [hRows] = await pool.query(
        `SELECT u.id, u.parent_id, u.name, u.phone, r.code AS role_code, r.name AS role_name, r.rank AS role_rank
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.deleted_at IS NULL AND u.status = 'active' AND r.code NOT IN ('CLIENT', 'ADMIN', 'INSTALLER', 'BANKER')
         ORDER BY r.rank ASC, u.name ASC`
      );
      downlineRows = hRows;
    } else {
      const downlineIds = await descendantIds(req.user.id, pool);
      if (downlineIds.length) {
        const [hRows] = await pool.query(
          `SELECT u.id, u.parent_id, u.name, u.phone, r.code AS role_code, r.name AS role_name, r.rank AS role_rank
           FROM users u
           JOIN roles r ON r.id = u.role_id
           WHERE u.deleted_at IS NULL AND u.status = 'active' AND r.code NOT IN ('CLIENT', 'ADMIN', 'INSTALLER', 'BANKER') AND u.id IN (?)
           ORDER BY r.rank ASC, u.name ASC`,
          [downlineIds]
        );
        downlineRows = hRows;
      }
    }

    const hierarchyMap = new Map();
    for (const u of [...downlineRows, ...chainUsers]) {
      if (u && u.id != null && !hierarchyMap.has(Number(u.id))) {
        const rc = String(u.role_code || '').toUpperCase();
        if (!['CLIENT', 'ADMIN', 'INSTALLER', 'BANKER'].includes(rc)) {
          hierarchyMap.set(Number(u.id), u);
        }
      }
    }
    hierarchyUsers = [...hierarchyMap.values()].sort(
      (a, b) => (Number(a.role_rank || 0) - Number(b.role_rank || 0)) || String(a.name || '').localeCompare(String(b.name || ''))
    );
  }

  let extraSql = '';
  const extraParams = [];
  const effectiveFilterUserId = feederFilterId || subDivisionFilterId || divisionFilterId || circleFilterId || hierarchyUserId;
  if (Number.isInteger(effectiveFilterUserId) && effectiveFilterUserId > 0) {
    const allowedSet = new Set(hierarchyUsers.map((u) => Number(u.id)));
    let canAccessTarget = isGlobalScope || allowedSet.has(effectiveFilterUserId) || effectiveFilterUserId === Number(req.user.id);
    if (!canAccessTarget && (skipHierarchy || !hierarchyUsers.length)) {
      const downlineIds = await descendantIds(req.user.id, pool);
      canAccessTarget = downlineIds.includes(effectiveFilterUserId);
    }
    if (canAccessTarget) {
      const subIds = await descendantIds(effectiveFilterUserId, pool);
      const targetIds = subIds.length ? subIds : [effectiveFilterUserId];
      extraSql += ' AND (l.lead_owner_id IN (?) OR l.assigned_to_id IN (?) OR l.supervisor_id IN (?) OR EXISTS (SELECT 1 FROM lead_assignments la_hf WHERE la_hf.lead_id = l.id AND la_hf.user_id IN (?)))';
      extraParams.push(targetIds, targetIds, targetIds, targetIds);
    } else {
      extraSql += ' AND 1 = 0';
    }
  } else if (hierarchyRoleFilter) {
    let roleUserIds = hierarchyUsers
      .filter((u) => String(u.role_code || '').toUpperCase() === hierarchyRoleFilter)
      .map((u) => Number(u.id));
    if (!roleUserIds.length && skipHierarchy) {
      if (isGlobalScope) {
        const [rRows] = await pool.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.deleted_at IS NULL AND u.status = 'active' AND r.code = ?", [hierarchyRoleFilter]);
        roleUserIds = rRows.map((r) => Number(r.id));
      } else {
        const downlineIds = await descendantIds(req.user.id, pool);
        const childIds = downlineIds.filter((id) => Number(id) !== Number(req.user.id));
        if (childIds.length) {
          const [rRows] = await pool.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.deleted_at IS NULL AND u.status = 'active' AND r.code = ? AND u.id IN (?)", [hierarchyRoleFilter, childIds]);
          roleUserIds = rRows.map((r) => Number(r.id));
        }
      }
    }
    if (roleUserIds.length) {
      extraSql += ' AND (l.lead_owner_id IN (?) OR l.assigned_to_id IN (?) OR l.supervisor_id IN (?) OR EXISTS (SELECT 1 FROM lead_assignments la_rf WHERE la_rf.lead_id = l.id AND la_rf.user_id IN (?)))';
      extraParams.push(roleUserIds, roleUserIds, roleUserIds, roleUserIds);
    } else {
      extraSql += ' AND 1 = 0';
    }
  }

  let statusSql = '';
  if (statusFilter && statusFilter !== 'all') {
    if (actorRoleCode === 'INSTALLER') {
      if (statusFilter === 'pending') statusSql = " AND (EXISTS (SELECT 1 FROM lead_workflow_progress wp_f WHERE wp_f.lead_id = l.id AND wp_f.stage_key = 'installation' AND wp_f.status IN ('pending', 'new')) OR NOT EXISTS (SELECT 1 FROM lead_workflow_progress wp_f WHERE wp_f.lead_id = l.id AND wp_f.stage_key = 'installation'))";
      else if (statusFilter === 'in progress') statusSql = " AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_f WHERE wp_f.lead_id = l.id AND wp_f.stage_key = 'installation' AND wp_f.status = 'in_progress')";
      else if (statusFilter === 'completed') statusSql = " AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_f WHERE wp_f.lead_id = l.id AND wp_f.stage_key = 'installation' AND wp_f.status = 'completed')";
      else if (statusFilter === 'rejected') statusSql = " AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_f WHERE wp_f.lead_id = l.id AND wp_f.stage_key = 'installation' AND wp_f.status = 'rejected')";
    } else if (actorRoleCode === 'BANKER') {
      if (statusFilter === 'completed') statusSql = " AND (SELECT COUNT(*) FROM lead_workflow_progress wp_b WHERE wp_b.lead_id = l.id AND wp_b.stage_key IN ('bank_loan_process', 'bank_documents') AND wp_b.status = 'completed') = 2";
      else if (statusFilter === 'in progress') statusSql = " AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_b WHERE wp_b.lead_id = l.id AND wp_b.stage_key IN ('bank_loan_process', 'bank_documents') AND wp_b.status = 'in_progress')";
      else if (statusFilter === 'rejected') statusSql = " AND EXISTS (SELECT 1 FROM lead_workflow_progress wp_b WHERE wp_b.lead_id = l.id AND wp_b.stage_key IN ('bank_loan_process', 'bank_documents') AND wp_b.status = 'rejected')";
      else if (statusFilter === 'pending') statusSql = " AND NOT EXISTS (SELECT 1 FROM lead_workflow_progress wp_b WHERE wp_b.lead_id = l.id AND wp_b.stage_key IN ('bank_loan_process', 'bank_documents') AND wp_b.status IN ('in_progress', 'rejected')) AND (SELECT COUNT(*) FROM lead_workflow_progress wp_b WHERE wp_b.lead_id = l.id AND wp_b.stage_key IN ('bank_loan_process', 'bank_documents') AND wp_b.status = 'completed') < 2";
    } else {
      if (statusFilter === 'completed') statusSql = " AND l.conversion_status = 'client'";
      else if (statusFilter === 'rejected') statusSql = " AND (l.lifecycle_status = 'closed' OR (l.loss_reason IS NOT NULL AND TRIM(l.loss_reason) <> '')) AND l.conversion_status <> 'client'";
      else if (statusFilter === 'pending') statusSql = " AND l.approval_status = 'pending'";
      else if (statusFilter === 'in progress') statusSql = " AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')";
    }
  }

  let analyticsFilterSql = '';
  const analyticsFilterParams = [];

  // Stage-level funnel filter (matches Web Panel GET /leads)
  if (leadStep) {
    const normStep = nodeKey(leadStep);
    const stageIdx = WORKFLOW_STAGES.findIndex((s) => s.key === normStep);
    if (stageIdx >= 0) {
      analyticsFilterSql += " AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')";
      const prevStages = WORKFLOW_STAGES.slice(0, stageIdx);
      for (const ps of prevStages) {
        if (ps.key === 'payment') {
          analyticsFilterSql += " AND EXISTS(SELECT 1 FROM lead_workflow_progress wp_prev WHERE wp_prev.lead_id=l.id AND wp_prev.stage_key=? AND wp_prev.status IN ('completed','in_progress'))";
        } else {
          analyticsFilterSql += " AND EXISTS(SELECT 1 FROM lead_workflow_progress wp_prev WHERE wp_prev.lead_id=l.id AND wp_prev.stage_key=? AND wp_prev.status='completed')";
        }
        analyticsFilterParams.push(ps.key);
      }
      if (stepStatus && ['completed', 'in_progress', 'pending', 'rejected', 'new'].includes(stepStatus)) {
        if (stepStatus === 'pending') {
          analyticsFilterSql += " AND (EXISTS(SELECT 1 FROM lead_workflow_progress wp_s WHERE wp_s.lead_id=l.id AND wp_s.stage_key=? AND wp_s.status='pending') OR NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_s WHERE wp_s.lead_id=l.id AND wp_s.stage_key=?))";
          analyticsFilterParams.push(normStep, normStep);
        } else {
          analyticsFilterSql += ' AND EXISTS(SELECT 1 FROM lead_workflow_progress wp_s WHERE wp_s.lead_id=l.id AND wp_s.stage_key=? AND wp_s.status=?)';
          analyticsFilterParams.push(normStep, stepStatus);
        }
      }
    }
  } else if (stepStatus && ['completed', 'in_progress', 'pending', 'rejected', 'new'].includes(stepStatus)) {
    analyticsFilterSql += ' AND EXISTS(SELECT 1 FROM lead_workflow_progress wp_s WHERE wp_s.lead_id=l.id AND wp_s.status=?)';
    analyticsFilterParams.push(stepStatus);
  }

  if (installationStatus) {
    analyticsFilterSql += " AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')";
    if (installationStatus === 'completed') {
      analyticsFilterSql += " AND EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed')";
    } else if (installationStatus === 'in_review') {
      analyticsFilterSql += " AND (NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed')) AND (EXISTS(SELECT 1 FROM product_serials ps WHERE ps.lead_id=l.id) OR EXISTS(SELECT 1 FROM lead_installation_details lid WHERE lid.lead_id=l.id AND (COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0)))";
    } else if (installationStatus === 'pending') {
      analyticsFilterSql += " AND (NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed')) AND NOT EXISTS(SELECT 1 FROM product_serials ps WHERE ps.lead_id=l.id) AND NOT EXISTS(SELECT 1 FROM lead_installation_details lid WHERE lid.lead_id=l.id AND (COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0))";
    }
  }

  if (paymentStatus) {
    analyticsFilterSql += " AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')";
    if (paymentStatus === 'full') {
      analyticsFilterSql += " AND (EXISTS(SELECT 1 FROM lead_workflow_progress wp_pay WHERE wp_pay.lead_id=l.id AND wp_pay.stage_key='payment' AND wp_pay.status='completed') AND (SELECT COALESCE(SUM(amount), 0) FROM lead_payments lp WHERE lp.lead_id=l.id) > 0)";
    } else if (paymentStatus === 'partial') {
      analyticsFilterSql += " AND ((NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_pay WHERE wp_pay.lead_id=l.id AND wp_pay.stage_key='payment' AND wp_pay.status='completed')) AND (SELECT COALESCE(SUM(amount), 0) FROM lead_payments lp WHERE lp.lead_id=l.id) > 0)";
    } else if (paymentStatus === 'none' || paymentStatus === 'unpaid') {
      analyticsFilterSql += ' AND NOT EXISTS(SELECT 1 FROM lead_payments lp WHERE lp.lead_id=l.id AND lp.amount > 0)';
    }
  }

  if (subsidyType) {
    analyticsFilterSql += " AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')";
    if (subsidyType === 'total_disbursed' || subsidyType === 'disbursed') {
      analyticsFilterSql += ' AND (COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL OR l.cm_subsidy_approval_date IS NOT NULL)';
    } else if (subsidyType === 'total_eligible' || subsidyType === 'eligible') {
      analyticsFilterSql += ' AND EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND ((lqp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (lqp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL)))';
    } else if (subsidyType === 'total_not_eligible' || subsidyType === 'rejected') {
      analyticsFilterSql += ' AND EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND ((lqp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (lqp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL)))';
    } else if (subsidyType === 'total_not_applied' || subsidyType === 'not_applied') {
      analyticsFilterSql += ' AND (((NOT EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id)) OR (EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND (lqp.pm_subsidy_eligible IS NULL OR lqp.cm_subsidy_eligible IS NULL)))) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL)';
    }
  }

  const baseWhere = `l.deleted_at IS NULL AND ${access.sql}${search ? ' AND (l.name LIKE ? OR l.phone LIKE ? OR l.consumer_no LIKE ?)' : ''}${extraSql}`;
  const baseParams = [...access.values, ...(search ? Array(3).fill(`%${search}%`) : []), ...extraParams];

  const fullWhere = `${baseWhere}${clientStatusFilter ? " AND COALESCE(UPPER(l.client_status), 'ACTIVE') = ?" : ''}${statusSql}${analyticsFilterSql}`;
  const fullParams = [...baseParams, ...(clientStatusFilter ? [clientStatusFilter] : []), ...analyticsFilterParams];

  const selectCols = isPaginated
    ? `l.id, l.name, l.phone, l.email, l.address, l.consumer_no, l.application_number, l.support_capacity, l.sanctioned_load, l.applied_capacity, l.client_status, l.approval_status, l.lifecycle_status, l.conversion_status, l.is_client, l.loss_reason, l.created_at, l.lead_owner_id, l.client_id, l.installer_id, l.banker_id, l.supervisor_id, l.state_id, l.district_id, l.city_id, l.discom_id, l.sub_district, l.zip_code, l.feeder_name, l.new_meter_no, l.latitude, l.longitude, s.name state, d.name district, c.name city, dc.name discom, o.legacy_unique_id owner_unique_id, q.approved_capacity`
    : `l.*, s.name state, d.name district, c.name city, dc.name discom, o.legacy_unique_id owner_unique_id, q.approved_capacity`;

  const limitClause = limit ? (isPaginated ? 'LIMIT ? OFFSET ?' : 'LIMIT ?') : '';
  const limitParams = limit ? (isPaginated ? [limit, offset] : [limit]) : [];

  const rowsPromise = pool.query(
    `SELECT ${selectCols}
     FROM leads l LEFT JOIN geographic_states s ON s.id=l.state_id LEFT JOIN geographic_districts d ON d.id=l.district_id
     LEFT JOIN geographic_cities c ON c.id=l.city_id LEFT JOIN discoms dc ON dc.id=l.discom_id LEFT JOIN users o ON o.id=l.lead_owner_id
     LEFT JOIN lead_qualified_profiles q ON q.lead_id=l.id
     WHERE ${fullWhere} ORDER BY l.id DESC ${limitClause}`,
    [...fullParams, ...limitParams]
  );

  const countPromise = isPaginated
    ? pool.query(`SELECT COUNT(*) AS total FROM leads l WHERE ${fullWhere}`, fullParams)
    : Promise.resolve([[{ total: 0 }]]);

  const statusCountsPromise = (isPaginated && page === 1 && !['INSTALLER', 'BANKER'].includes(actorRoleCode))
    ? pool.query(
        `SELECT
           COUNT(*) AS all_count,
           COALESCE(SUM(CASE WHEN COALESCE(UPPER(l.client_status), 'ACTIVE') = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_client_count,
           COALESCE(SUM(CASE WHEN UPPER(l.client_status) = 'DECEASED' THEN 1 ELSE 0 END), 0) AS deceased_client_count,
           COALESCE(SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END), 0) AS completed_count,
           COALESCE(SUM(CASE WHEN (l.lifecycle_status = 'closed' OR (l.loss_reason IS NOT NULL AND TRIM(l.loss_reason) <> '')) AND l.conversion_status <> 'client' THEN 1 ELSE 0 END), 0) AS rejected_count,
           COALESCE(SUM(CASE WHEN l.approval_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
           COALESCE(SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END), 0) AS in_progress_count
         FROM leads l WHERE ${baseWhere}`,
        baseParams
      )
    : Promise.resolve([[null]]);

  const [[rows], [countRows], [scRows]] = await Promise.all([rowsPromise, countPromise, statusCountsPromise]);

  const [progress] = rows.length
    ? await pool.query('SELECT lead_id,stage_key,status FROM lead_workflow_progress WHERE lead_id IN (?)', [rows.map((r) => r.id)])
    : [[]];
  const groups = new Map();
  for (const p of progress) {
    if (!groups.has(p.lead_id)) groups.set(p.lead_id, []);
    groups.get(p.lead_id).push({ step_key: legacyKey(p.stage_key), is_completed: statusNumber(p.status) });
  }
  const data = rows.map((r) => ({ ...mobileLead(r), progress: groups.get(r.id) || [] }));

  const filteredTotal = isPaginated ? Number(countRows[0]?.total || 0) : data.length;
  const sc = scRows?.[0];
  const statusCounts = sc ? {
    all: Number(sc.all_count || 0),
    pending: Number(sc.pending_count || 0),
    active: Number(sc.in_progress_count || 0),
    in_progress: Number(sc.in_progress_count || 0),
    converted: Number(sc.completed_count || 0),
    completed: Number(sc.completed_count || 0),
    lost: Number(sc.rejected_count || 0),
    rejected: Number(sc.rejected_count || 0),
    active_client: Number(sc.active_client_count || 0),
    deceased_client: Number(sc.deceased_client_count || 0),
  } : undefined;

  if (isPaginated) {
    return res.json({
      status: true,
      total: filteredTotal,
      page,
      limit,
      has_more: offset + data.length < filteredTotal,
      data,
      ...(statusCounts ? { status_counts: statusCounts } : {}),
      ...(!skipHierarchy ? { hierarchy_users: hierarchyUsers, locked_hierarchy: lockedHierarchy } : {}),
    });
  }

  res.json({ status: true, total: data.length, data, leads: data, hierarchy_users: hierarchyUsers, locked_hierarchy: lockedHierarchy });
}

async function directClients(req, res) {
  const scopedUserIds = await visibleUserIds(req.user);
  const search = String(req.body?.search || req.query?.search || '').trim().toLowerCase();

  // 1. Client users in hierarchy
  const [users] = await pool.query(
    `SELECT u.id, u.name, u.email, u.phone, u.status, u.role_id, u.created_at, u.legacy_unique_id,
            up.username, up.personal_details, up.business_details, r.code AS role_code
     FROM users u
     LEFT JOIN user_profiles up ON up.user_id = u.id
     JOIN roles r ON r.id = u.role_id
     WHERE u.deleted_at IS NULL
       AND r.code = 'CLIENT'
       AND u.id IN (?)`,
    [scopedUserIds.length ? scopedUserIds : [0]]
  );

  // 2. Client leads in scope
  const access = await scope(req.user, 'l');
  const userIds = users.map(u => u.id);
  const userPhones = users.map(u => u.phone).filter(Boolean);

  let userWhere = '';
  const userParams = [];
  if (userIds.length) {
    userWhere += ' OR l.client_id IN (?)';
    userParams.push(userIds);
  }
  if (userPhones.length) {
    userWhere += ' OR l.phone IN (?)';
    userParams.push(userPhones);
  }

  const [clientLeads] = await pool.query(
    `SELECT l.*, s.name state, d.name district, c.name city, dc.name discom, q.approved_capacity
     FROM leads l
     LEFT JOIN geographic_states s ON s.id = l.state_id
     LEFT JOIN geographic_districts d ON d.id = l.district_id
     LEFT JOIN geographic_cities c ON c.id = l.city_id
     LEFT JOIN discoms dc ON dc.id = l.discom_id
     LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
     WHERE l.deleted_at IS NULL AND (
       l.conversion_status = 'client' 
       OR l.is_client = 1
       ${userWhere}
     ) AND (${access.sql})`,
    [...userParams, ...access.values]
  );

  const leadByClientId = new Map();
  const leadByPhone = new Map();
  for (const l of clientLeads) {
    if (l.client_id) leadByClientId.set(Number(l.client_id), l);
    if (l.phone) leadByPhone.set(String(l.phone), l);
  }

  const result = [];
  const handledPhones = new Set();
  const handledLeadIds = new Set();

  for (const u of users) {
    const l = leadByClientId.get(u.id) || (u.phone ? leadByPhone.get(u.phone) : null);
    if (u.phone) handledPhones.add(String(u.phone));
    if (l?.id) handledLeadIds.add(l.id);

    const personal = parseObject(u.personal_details);
    const business = parseObject(u.business_details);

    result.push({
      id: u.id,
      name: u.name || l?.name || 'Client',
      userName: u.username || u.phone || '',
      mobile: u.phone || l?.phone || '',
      email: u.email || l?.email || '',
      status: u.status === 'active' ? 1 : 0,
      role_id: u.role_id || 13,
      created_at: u.created_at || l?.created_at,
      user_address: personal.address || l?.address || '',
      state: l?.state || '',
      district: l?.district || '',
      city: l?.city || '',
      lead_id: l?.id || null,
      lead_name: l?.name || u.name,
      consumer_no: l?.consumer_no || personal.consumer_no || '',
      application_number: l?.application_number || '',
      support_capacity: l?.capacity || l?.approved_capacity || business.support_capacity || '',
      approved_capacity: l?.approved_capacity || '',
      project_cost: l?.project_cost || '',
      is_client: 1,
      discom: l?.discom || business.discom || '',
    });
  }

  for (const l of clientLeads) {
    if ((l.phone && handledPhones.has(String(l.phone))) || handledLeadIds.has(l.id)) continue;
    handledLeadIds.add(l.id);
    if (l.phone) handledPhones.add(String(l.phone));

    result.push({
      id: l.id,
      name: l.name || 'Client',
      userName: l.phone || `client-${l.id}`,
      mobile: l.phone || '',
      email: l.email || '',
      status: 1,
      role_id: 13,
      created_at: l.created_at,
      user_address: l.address || '',
      state: l.state || '',
      district: l.district || '',
      city: l.city || '',
      lead_id: l.id,
      lead_name: l.name,
      consumer_no: l.consumer_no || '',
      application_number: l.application_number || '',
      support_capacity: l.capacity || l.approved_capacity || '',
      approved_capacity: l.approved_capacity || '',
      project_cost: l.project_cost || '',
      is_client: 1,
      discom: l.discom || '',
    });
  }

  let finalClients = result;
  if (search) {
    finalClients = result.filter(c => 
      c.name?.toLowerCase().includes(search) ||
      c.mobile?.toLowerCase().includes(search) ||
      c.consumer_no?.toLowerCase().includes(search) ||
      c.application_number?.toLowerCase().includes(search) ||
      c.city?.toLowerCase().includes(search) ||
      c.district?.toLowerCase().includes(search) ||
      c.state?.toLowerCase().includes(search)
    );
  }

  res.json({
    status: true,
    message: 'Direct clients fetched successfully',
    total: finalClients.length,
    data: finalClients
  });
}

// Site GPS coordinates (moved to the Lead stage – same as the web "Site GPS Coordinates & Google Maps" card).
// Saved on the lead and mirrored to lead_installation_details, like the Document stage did before.
async function saveSiteCoordinates(connection, leadId, body) {
  if (body.latitude === undefined && body.longitude === undefined) return;
  const parse = (v, min, max, label) => {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) fail(`${label} must be between ${min} and ${max}`, 422);
    return Number(n.toFixed(8));
  };
  const lat = parse(body.latitude, -90, 90, 'Latitude');
  const lng = parse(body.longitude, -180, 180, 'Longitude');
  if ((lat === null) !== (lng === null)) fail('Please enter both Latitude and Longitude', 422);
  await connection.query('UPDATE leads SET latitude=?, longitude=? WHERE id=?', [lat, lng, leadId]);
  await connection.query(
    'INSERT INTO lead_installation_details (lead_id, latitude, longitude) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE latitude=VALUES(latitude), longitude=VALUES(longitude)',
    [leadId, lat, lng],
  );
}

// Same value format as the web Consumer Information form (lowercase enums, ids as numbers, trimmed text)
function normalizeLeadInput(input) {
  for (const k of ['new_meter_no', 'feeder_name', 'address', 'sub_district', 'consumer_no', 'email', 'zip_code']) {
    if (input[k] === undefined) continue;
    input[k] = input[k] === null ? '' : String(input[k]).trim();
  }
  if (input.new_meter_no) input.new_meter_no = input.new_meter_no.toUpperCase().slice(0, 100);
  if (input.feeder_name) input.feeder_name = input.feeder_name.slice(0, 150);
  for (const k of ['gender', 'bank_loan_required']) {
    if (input[k] !== undefined && input[k] !== null) input[k] = String(input[k]).trim().toLowerCase();
  }
  if (input.gender && !['male', 'female', 'other'].includes(input.gender)) delete input.gender;
  if (input.bank_loan_required && !['yes', 'no'].includes(input.bank_loan_required)) delete input.bank_loan_required;
  if (input.client_status !== undefined && input.client_status !== null) {
    input.client_status = String(input.client_status).trim().toUpperCase();
    if (!['ACTIVE', 'DECEASED'].includes(input.client_status)) delete input.client_status;
  }
  for (const k of ['state_id', 'district_id', 'city_id', 'discom_id']) {
    if (input[k] === undefined) continue;
    const n = Number(input[k]);
    if (input[k] === '' || input[k] === null || input[k] === 'null' || input[k] === 'undefined') input[k] = '';
    else if (Number.isInteger(n) && n > 0) input[k] = n;
    else delete input[k];
  }
  return input;
}

// Keep the customer's profile in step with the lead (the web save does the same)
async function syncClientProfile(connection, leadId) {
  try {
    const [[l]] = await connection.query('SELECT client_id,gender,address,zip_code,consumer_no,support_capacity,discom_id,bank_loan_required,state_id,district_id,city_id FROM leads WHERE id=?', [leadId]);
    if (!l || !l.client_id) return;
    await connection.query(`UPDATE user_profiles SET personal_details=JSON_SET(COALESCE(personal_details,JSON_OBJECT()),'$.gender',?,'$.address',?,'$.pincode',?,'$.consumerNo',?,'$.supportCapacity',?,'$.discomId',?,'$.bankLoanRequired',?),geography=JSON_SET(COALESCE(geography,JSON_OBJECT()),'$.stateIds',JSON_ARRAY(?),'$.districtIds',JSON_ARRAY(?),'$.cityIds',JSON_ARRAY(?)) WHERE user_id=?`,
      [l.gender, l.address, l.zip_code, l.consumer_no, l.support_capacity, l.discom_id, l.bank_loan_required, l.state_id, l.district_id, l.city_id, l.client_id]);
  } catch (err) {
    console.warn('[mobile] client profile sync skipped:', err.message);
  }
}

// State / district / city must be served (same list as the web dropdowns) and belong together
async function assertServedGeography(connection, input) {
  await assertServedSelection({ stateId: input.state_id, districtId: input.district_id, cityId: input.city_id }, connection);
}

async function leadUpdate(req,res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  if (!isSuper && !userPerms.includes('workflow.stage.lead') && !userPerms.includes('leads.edit') && req.user.role_code !== 'CLIENT') {
    return res.status(403).json({ status: false, message: 'You do not have permission to edit lead information.' });
  }
  const lead=await findLead(req,'id',req.params.id);
  if (req.user.role_code === 'CLIENT') {
    const [[leadProgress]] = await pool.query('SELECT status FROM lead_workflow_progress WHERE lead_id=? AND stage_key=?', [lead.id, 'lead']);
    if (leadProgress && (leadProgress.status === 'in_progress' || leadProgress.status === 'completed')) {
      return res.status(403).json({ status: false, message: 'Lead information has already been submitted and is currently under review.' });
    }
  }
  const input={...req.body};
  if(input.mobile) input.phone=input.mobile;
  if(input.pincode) input.zip_code=input.pincode;
  if(input.sub_district_id) input.sub_district=input.sub_district_id;
  if(input.discom && !input.discom_id) input.discom_id=input.discom;
  if(input.newMeterNo!==undefined && input.new_meter_no===undefined) input.new_meter_no=input.newMeterNo;
  if(input.feederName!==undefined && input.feeder_name===undefined) input.feeder_name=input.feederName;
  if(input.clientStatus!==undefined && input.client_status===undefined) input.client_status=input.clientStatus;
  normalizeLeadInput(input);
  await assertServedGeography(pool, input);
  if(input.consumer_no){
    const [[duplicate]]=await pool.query('SELECT id FROM leads WHERE consumer_no=? AND id<>? AND deleted_at IS NULL LIMIT 1',[input.consumer_no,lead.id]);
    if(duplicate) fail('Consumer number is already used by another lead',409);
  }
  // coordinates first: an invalid value stops the save before anything is written
  await saveSiteCoordinates(pool, lead.id, req.body);
  await updateFields(pool,'leads','id',lead.id,input,['name','phone','email','gender','address','client_status','state_id','district_id','city_id','sub_district','zip_code','consumer_no','new_meter_no','feeder_name','discom_id','bank_loan_required','support_capacity']);
  await syncClientProfile(pool, lead.id);
  if(lead.client_id) {
    if(input.name) {
      await pool.query('UPDATE users SET name = ? WHERE id = ?', [input.name, lead.client_id]);
      await pool.query(`UPDATE user_profiles SET personal_details = JSON_SET(COALESCE(personal_details, JSON_OBJECT()), '$.name', ?) WHERE user_id = ?`, [input.name, lead.client_id]).catch(() => {});
    }
    if(input.email) {
      await pool.query('UPDATE users SET email = ? WHERE id = ?', [input.email, lead.client_id]);
    }
  }
  await touchWorkflow(pool,lead.id,'lead',req.user.id,'Lead information updated');
  const [[fresh]]=await pool.query('SELECT * FROM leads WHERE id=?',[lead.id]);
  res.json({status:true,message:'Lead updated successfully',data:fresh?mobileLead(fresh):null});
}

async function communications(req,res) {
  const lead=await findLead(req,'id',req.params.leadId);
  const [rows]=await pool.query(`SELECT h.*,u.name sender_name,u.name updated_by FROM lead_workflow_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.lead_id=? AND h.note IS NOT NULL ORDER BY h.created_at DESC,h.id DESC`,[lead.id]);
  const data=rows.map(r=>({...r,step_key:legacyKey(r.stage_key),message:r.note,time:r.created_at,title:WORKFLOW_STAGES.find(s=>s.key===r.stage_key)?.label||r.stage_key,status:statusNumber(r.new_status),status_label:({completed:'Completed',in_progress:'In Progress',rejected:'Rejected'})[r.new_status]||'Pending'}));
  res.json({status:true,message:'Client workflow communications fetched successfully',data});
}

async function availableSerials(req,res) {
  if(!req.query.lead_owner) fail('lead_owner is required');
  const [[owner]]=await pool.query('SELECT id FROM users WHERE legacy_unique_id=? OR id=? ORDER BY (legacy_unique_id=?) DESC LIMIT 1',[req.query.lead_owner,req.query.lead_owner,req.query.lead_owner]);
  if(!owner) fail('Lead owner not found',404);
  const access=await scope(req.user);
  const [[visible]]=await pool.query(`SELECT l.id FROM leads l WHERE l.lead_owner_id=? AND l.deleted_at IS NULL AND ${access.sql} LIMIT 1`,[owner.id,...access.values]);
  if(!visible && Number(owner.id)!==Number(req.user.id) && !(await hasGlobalUserScope(req.user))) fail('Lead owner outside your hierarchy',403);
  const [serials]=await pool.query(`SELECT ps.id, ps.category_id, ps.serial_no, ps.pallet_no, ps.product_id, ps.status,
    COALESCE(p.warranty_years, CASE WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (ps.warranty_years = 25 OR ps.warranty_years IS NULL) THEN 10 ELSE ps.warranty_years END, 10) AS warranty_years,
    COALESCE(ps.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
    COALESCE(ps.warranty_value, p.warranty_value, ps.warranty_years) AS warranty_value,
    p.warranty_years AS product_warranty_years,
    ps.warranty_years AS serial_warranty_years,
    p.name product_name, c.name category_name, c.code category_code
    FROM product_serials ps JOIN products p ON p.id=ps.product_id
    LEFT JOIN product_categories c ON c.id=COALESCE(ps.category_id,p.category_id)
    WHERE ps.current_owner_id=? AND ps.status IN ('in_stock','assigned') ORDER BY ps.id DESC`,[owner.id]);
  const data={Inverter:[],Panel:[]},groups=new Map();
  for(const s of serials){const type=serialType(s);if(!type)continue;const key=`${type}:${s.product_id}`;
    if(!groups.has(key)){const group={product_id:s.product_id,product_name:s.product_name,category_id:s.category_id,category_name:s.category_name,serials_data:[]};groups.set(key,group);data[type].push(group);}
    groups.get(key).serials_data.push({
      id:s.id,
      serial_no:s.serial_no,
      pallet_id:s.pallet_no,
      warranty_years:s.warranty_years,
      warranty_unit:s.warranty_unit || 'years',
      warranty_value:s.warranty_value || s.warranty_years,
      warranty_label:(s.warranty_unit === 'months' ? `${s.warranty_value} Months` : `${s.warranty_value || s.warranty_years} Years`),
      status:'in_stock'
    });
  }
  res.json({status:true,message:'Available serials fetched successfully',data});
}

async function installationUpdate(req,res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  if (!isSuper && !userPerms.includes('workflow.stage.installation')) {
    return res.status(403).json({ status: false, message: 'You do not have permission to update installation details.' });
  }
  const lead=await findLead(req,'id',req.body.lead_id),input=req.body;
  const existingCap = input.existing_installed_capacity !== undefined ? input.existing_installed_capacity : (input.existing_capacity !== undefined ? input.existing_capacity : input.existingInstalledCapacity);
  if (existingCap !== undefined) {
    const norm = (existingCap === '' || existingCap === null || existingCap === 'null') ? null : existingCap;
    input.existing_installed_capacity = norm;
    input.existing_capacity = norm;
    input.existingInstalledCapacity = norm;
  }
  const isInstallerUser = req.user.role_code === 'INSTALLER';
  if (isInstallerUser) {
    input.installer_id = lead.installer_id || req.user.id;
  }
  const fields=['installer_id','installation_date','existing_installed_capacity','inverter_manufacturer','inverter_capacity','inverter_quantity','pv_manufacturer','pv_capacity','pv_quantity','net_meter_no','solar_meter_no','latitude','longitude'];
  const singleFileKeys=['geo_tagged_photo','dcr_file','work_completion_report','certificate_file','inverter_certificate'];
  const multiFileKeys=['panel_serial_photos','inverter_serial_photos','meter_serial_photos','panelSerialPhotos','inverterSerialPhotos','meterSerialPhotos'];

  if((req.files||[]).some(f=>!singleFileKeys.includes(f.fieldname.replace(/\[\d*\]$/,'')) && !multiFileKeys.includes(f.fieldname.replace(/\[\d*\]$/,'')))) fail('Unsupported installation document');
  const ids=value=>{if(value===undefined)return undefined;let result=value;if(typeof result==='string'){try{result=JSON.parse(result)}catch{result=[result]}}if(!Array.isArray(result)||result.some(x=>!Number.isSafeInteger(Number(x))||Number(x)<=0))fail('Invalid serial selection');return result.map(Number);};
  const rawInv=arrayField(input,'inverter_serial_ids'),rawPv=arrayField(input,'pv_serial_ids');
  const inv=ids(rawInv.length?rawInv:undefined),pv=ids(rawPv.length?rawPv:undefined),selected=[...(inv||[]),...(pv||[])];
  if(new Set(selected).size!==selected.length)fail('A serial cannot be selected more than once');
  for(const key of ['existing_installed_capacity','inverter_capacity','inverter_quantity','pv_capacity','pv_quantity','latitude','longitude']){
    if(input[key]!==undefined && input[key]!=='' && input[key]!==null && (!Number.isFinite(Number(input[key]))||(key.includes('capacity')||key.includes('quantity') ? Number(input[key])<0 : false)))fail(`Invalid ${key}`);
  }
  await transaction(async c=>{
    if(selected.length){
      const [serials]=await c.query(`SELECT DISTINCT s.*,p.name product_name,pc.name category_name FROM product_serials s
        JOIN products p ON p.id=s.product_id LEFT JOIN product_categories pc ON pc.id=COALESCE(s.category_id,p.category_id)
        JOIN invoice_item_serials iis ON iis.serial_id=s.id JOIN invoices i ON i.id=iis.invoice_id
        WHERE s.id IN (?) AND (i.lead_id=? OR (i.buyer_type='client' AND i.buyer_id=?)) AND i.status='issued'
        AND NOT EXISTS (SELECT 1 FROM credit_note_serials cs JOIN credit_notes cn ON cn.id=cs.credit_note_id WHERE cs.serial_id=s.id AND cn.invoice_id=i.id) FOR UPDATE`,[selected,lead.id,lead.id]);
      if(serials.length!==selected.length)fail('Select serials from an active client tax invoice for this lead');
      for(const s of serials){if(s.lead_id && Number(s.lead_id)!==Number(lead.id))fail('Serial already assigned to another lead');if((inv||[]).includes(s.id)&&serialType(s)!=='Inverter'||(pv||[]).includes(s.id)&&serialType(s)!=='Panel')fail('Serial belongs to the wrong product category');}
      if(inv && Number(input.inverter_quantity)!==inv.length)fail('Inverter quantity must match selected serials');
      if(pv && Number(input.pv_quantity)!==pv.length)fail('Panel quantity must match selected serials');
      await c.query("UPDATE product_serials SET lead_id=?,status='installed',updated_at=NOW() WHERE id IN (?)",[lead.id,selected]);
    }
    // Only modify serial selections actually supplied by the app; omitted fields preserve assignments.
    if(inv!==undefined||pv!==undefined){
      const [old]=await c.query(`SELECT s.*,p.name product_name,pc.name category_name FROM product_serials s JOIN products p ON p.id=s.product_id LEFT JOIN product_categories pc ON pc.id=COALESCE(s.category_id,p.category_id) WHERE s.lead_id=? FOR UPDATE`,[lead.id]);
      const removed=old.filter(s=>(serialType(s)==='Inverter'&&inv!==undefined&&!inv.includes(s.id))||(serialType(s)==='Panel'&&pv!==undefined&&!pv.includes(s.id))).map(s=>s.id);
      if(removed.length)await c.query("UPDATE product_serials SET lead_id=NULL,status='in_stock',updated_at=NOW() WHERE id IN (?)",[removed]);
    }

    const parsePhotos = (val) => {
      if (!val) return [];
      if (Array.isArray(val)) return val;
      if (typeof val === 'string') {
        try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch { return []; }
      }
      return [];
    };

    const [[existingInst]] = await c.query('SELECT panel_serial_photos, inverter_serial_photos, meter_serial_photos FROM lead_installation_details WHERE lead_id=? FOR UPDATE', [lead.id]);

    let currentPanelPhotos = parsePhotos(existingInst?.panel_serial_photos);
    let currentInverterPhotos = parsePhotos(existingInst?.inverter_serial_photos);
    let currentMeterPhotos = parsePhotos(existingInst?.meter_serial_photos);

    const deletedPanelIds = new Set([...arrayField(input, 'deleted_panel_serial_photo_ids'), ...arrayField(input, 'deletedPanelSerialPhotoIds')]);
    const deletedInverterIds = new Set([...arrayField(input, 'deleted_inverter_serial_photo_ids'), ...arrayField(input, 'deletedInverterSerialPhotoIds')]);
    const deletedMeterIds = new Set([...arrayField(input, 'deleted_meter_serial_photo_ids'), ...arrayField(input, 'deletedMeterSerialPhotoIds')]);

    const leadUploadDir = path.join(__dirname, '../../uploads/leads', String(lead.id));
    if (deletedPanelIds.size > 0) {
      currentPanelPhotos = currentPanelPhotos.filter(p => {
        if (deletedPanelIds.has(String(p.id)) || deletedPanelIds.has(String(p.storedName))) {
          if (p.storedName) {
            const fPath = path.join(leadUploadDir, path.basename(p.storedName));
            require('fs').rm(fPath, { force: true }, () => {});
          }
          return false;
        }
        return true;
      });
    }
    if (deletedInverterIds.size > 0) {
      currentInverterPhotos = currentInverterPhotos.filter(p => {
        if (deletedInverterIds.has(String(p.id)) || deletedInverterIds.has(String(p.storedName))) {
          if (p.storedName) {
            const fPath = path.join(leadUploadDir, path.basename(p.storedName));
            require('fs').rm(fPath, { force: true }, () => {});
          }
          return false;
        }
        return true;
      });
    }
    if (deletedMeterIds.size > 0) {
      currentMeterPhotos = currentMeterPhotos.filter(p => {
        if (deletedMeterIds.has(String(p.id)) || deletedMeterIds.has(String(p.storedName))) {
          if (p.storedName) {
            const fPath = path.join(leadUploadDir, path.basename(p.storedName));
            require('fs').rm(fPath, { force: true }, () => {});
          }
          return false;
        }
        return true;
      });
    }

    const singleDocFiles = [];
    fs.mkdirSync(leadUploadDir, { recursive: true });

    for (const file of req.files || []) {
      const targetPath = path.join(leadUploadDir, path.basename(file.path));
      if (path.resolve(file.path) !== path.resolve(targetPath)) {
        try {
          fs.renameSync(file.path, targetPath);
        } catch (err) {
          fs.copyFileSync(file.path, targetPath);
          try { fs.unlinkSync(file.path); } catch (_) {}
        }
        file.path = targetPath;
      }
      file.filename = path.basename(targetPath);

      const normField = file.fieldname.replace(/\[\d*\]$/, '');
      if (normField === 'panel_serial_photos' || normField === 'panelSerialPhotos') {
        currentPanelPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${lead.id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else if (normField === 'inverter_serial_photos' || normField === 'inverterSerialPhotos') {
        currentInverterPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${lead.id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else if (normField === 'meter_serial_photos' || normField === 'meterSerialPhotos') {
        currentMeterPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${lead.id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else {
        singleDocFiles.push(file);
      }
    }

    await c.query('INSERT IGNORE INTO lead_installation_details (lead_id,updated_by) VALUES (?,?)',[lead.id,req.user.id]);
    await updateFields(c,'lead_installation_details','lead_id',lead.id,{...input,updated_by:req.user.id},[...fields,'updated_by']);
    await c.query(
      'UPDATE lead_installation_details SET inverter_total_capacity=inverter_capacity*inverter_quantity,pv_total_capacity=pv_capacity*pv_quantity/1000,panel_serial_photos=?,inverter_serial_photos=?,meter_serial_photos=? WHERE lead_id=?',
      [JSON.stringify(currentPanelPhotos), JSON.stringify(currentInverterPhotos), JSON.stringify(currentMeterPhotos), lead.id]
    );
    await updateFields(c,'leads','id',lead.id,input,['installer_id','installation_date','existing_installed_capacity','net_meter_no','solar_meter_no','latitude','longitude']);
    if (singleDocFiles.length) {
      await saveDocuments(req,c,lead.id,singleDocFiles,'installation');
    }
    // Document deletion is explicitly requested by the form. Keep physical files recoverable.
    for(const key of singleFileKeys)if(input[`${key}_deleted`]==='1' && !(req.files||[]).some(f=>f.fieldname===key))await c.query("DELETE FROM lead_documents WHERE lead_id=? AND stage_key='installation' AND category_key=?",[lead.id,key]);
    await touchWorkflow(c,lead.id,'installation',req.user.id,'Installation details updated');
  });
  res.json({status:true,success:true,message:'Installation details saved successfully'});
}

async function systemDetails(req,res) {
  const targetLeadId = req.body?.lead_id || req.query?.lead_id || req.query?.id;
  const userPhone = req.body?.client_mobile || req.query?.client_mobile || req.user.phone || req.user.mobile || '';
  const userId = req.user.id;

  let lead = null;
  const access = await scope(req.user);

  if (targetLeadId) {
    const [rows] = await pool.query(
      `SELECT l.*, DATE_FORMAT(l.installation_date, '%Y-%m-%d') as lead_installation_date_formatted,
              s.name state, d.name district, c.name city, dc.name discom
       FROM leads l
       LEFT JOIN geographic_states s ON s.id = l.state_id
       LEFT JOIN geographic_districts d ON d.id = l.district_id
       LEFT JOIN geographic_cities c ON c.id = l.city_id
       LEFT JOIN discoms dc ON dc.id = l.discom_id
       WHERE (l.id = ? OR l.client_id = ?) AND l.deleted_at IS NULL AND ${access.sql} LIMIT 1`,
      [targetLeadId, targetLeadId, ...access.values]
    );
    lead = rows[0];
  }

  if (!lead && (userId || userPhone)) {
    const [rows] = await pool.query(
      `SELECT l.*, DATE_FORMAT(l.installation_date, '%Y-%m-%d') as lead_installation_date_formatted,
              s.name state, d.name district, c.name city, dc.name discom
       FROM leads l
       LEFT JOIN geographic_states s ON s.id = l.state_id
       LEFT JOIN geographic_districts d ON d.id = l.district_id
       LEFT JOIN geographic_cities c ON c.id = l.city_id
       LEFT JOIN discoms dc ON dc.id = l.discom_id
       WHERE (l.client_id = ? OR (l.phone IS NOT NULL AND l.phone <> '' AND l.phone = ?) OR l.id = ?)
         AND l.deleted_at IS NULL AND ${access.sql}
       ORDER BY (l.client_id = ?) DESC, (l.phone = ?) DESC, l.id DESC LIMIT 1`,
      [userId, userPhone, userId, ...access.values, userId, userPhone]
    );
    lead = rows[0];
  }

  if (!lead) {
    try {
      lead = await findLead(req, 'client_id', req.user.id);
    } catch (_) {
      lead = await findLead(req, 'phone', userPhone || req.user.phone);
    }
  }

  const [relatedUsers] = await pool.query('SELECT id FROM users WHERE phone=? OR id=?', [lead.phone || '', lead.client_id || 0]);
  const candidateIds = [...new Set([Number(lead.id), Number(lead.client_id), ...relatedUsers.map(u => Number(u.id))].filter(Boolean))];

  const [
    [qualifiedRows],
    [invoicedSerialsResult],
    [directSerialsResult],
    [docs],
    [installProgress],
    [clientInvoicesResult],
    [installDetailsResult]
  ] = await Promise.all([
    pool.query('SELECT approved_capacity, application_number, project_cost, sanctioned_load FROM lead_qualified_profiles WHERE lead_id=?',[lead.id]),
    pool.query(`
      SELECT DISTINCT s.id, s.category_id, s.serial_no, s.pallet_no,
             COALESCE(p.warranty_years, CASE WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (s.warranty_years = 25 OR s.warranty_years IS NULL) THEN 10 ELSE s.warranty_years END, 10) AS warranty_years,
             COALESCE(s.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
             COALESCE(s.warranty_value, p.warranty_value, s.warranty_years) AS warranty_value,
             p.warranty_years AS product_warranty_years,
             s.warranty_years AS serial_warranty_years,
             s.status, s.lead_id,
             p.name AS product_name, c.name AS category_name, c.code AS category_code,
             i.invoice_date, i.created_at AS invoice_created_at, i.invoice_no
      FROM invoice_item_serials iis
      JOIN invoices i ON i.id = iis.invoice_id
      JOIN product_serials s ON s.id = iis.serial_id
      JOIN products p ON p.id = s.product_id
      LEFT JOIN product_categories c ON c.id = COALESCE(s.category_id, p.category_id)
      WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
        AND i.status = 'issued'
        AND iis.serial_id NOT IN (
          SELECT cns.serial_id
          FROM credit_note_serials cns
          JOIN credit_notes cn ON cn.id = cns.credit_note_id
          WHERE cn.invoice_id = i.id
        )
      ORDER BY s.category_id, p.name, s.serial_no
    `, [candidateIds, candidateIds]),
    pool.query(`SELECT ps.id, ps.category_id, ps.serial_no, ps.pallet_no,
      COALESCE(p.warranty_years, CASE WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (ps.warranty_years = 25 OR ps.warranty_years IS NULL) THEN 10 ELSE ps.warranty_years END, 10) AS warranty_years,
      COALESCE(ps.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
      COALESCE(ps.warranty_value, p.warranty_value, ps.warranty_years) AS warranty_value,
      p.warranty_years AS product_warranty_years,
      ps.warranty_years AS serial_warranty_years,
      ps.status, ps.lead_id,
      p.name product_name, c.name category_name, c.code category_code,
      NULL AS invoice_date, NULL AS invoice_created_at, NULL AS invoice_no
      FROM product_serials ps JOIN products p ON p.id=ps.product_id LEFT JOIN product_categories c ON c.id=COALESCE(ps.category_id,p.category_id) WHERE ps.lead_id IN (?)`,[candidateIds]),
    pool.query("SELECT * FROM lead_documents WHERE lead_id=? AND stage_key='installation'",[lead.id]),
    pool.query("SELECT status, updated_at, created_at FROM lead_workflow_progress WHERE lead_id=? AND stage_key='installation'",[lead.id]),
    pool.query('SELECT id, invoice_no, invoice_date, created_at FROM client_invoices WHERE lead_id IN (?) ORDER BY id DESC LIMIT 1', [candidateIds]),
    pool.query('SELECT DATE_FORMAT(installation_date, "%Y-%m-%d") as formatted_installation_date, installation_date, updated_at, created_at FROM lead_installation_details WHERE lead_id IN (?) ORDER BY id DESC LIMIT 1', [candidateIds]),
  ]);

  const qualified = qualifiedRows?.[0] || {};
  const instDetail = installDetailsResult?.[0] || {};
  const progressRow = installProgress?.[0] || {};
  const isInstalled = (progressRow?.status === 'completed') || Boolean(lead.installation_date || instDetail.installation_date || instDetail.formatted_installation_date);

  const [[leadDateRows]] = await pool.query(
    "SELECT DATE_FORMAT(installation_date, '%Y-%m-%d') as f_date, installation_date FROM leads WHERE id IN (?) ORDER BY (id = ?) DESC LIMIT 1",
    [candidateIds, lead.id]
  );
  const legacyData = parseObject(lead.legacy_data);

  const exactInstallationDate = instDetail.formatted_installation_date
    || formatYMD(instDetail.installation_date)
    || leadDateRows?.f_date
    || formatYMD(leadDateRows?.installation_date)
    || formatYMD(lead.lead_installation_date_formatted)
    || formatYMD(lead.installation_date)
    || formatYMD(legacyData.installation_date)
    || null;

  const clientInvoice = clientInvoicesResult?.[0];
  const activeInvoiceDate = clientInvoice?.invoice_date || clientInvoice?.created_at || (invoicedSerialsResult || [])[0]?.invoice_date || (invoicedSerialsResult || [])[0]?.invoice_created_at || null;
  const activeInvoiceNo = clientInvoice?.invoice_no || (invoicedSerialsResult || [])[0]?.invoice_no || null;

  const serialsMap = new Map();
  for (const s of (invoicedSerialsResult || [])) serialsMap.set(s.id, s);
  for (const s of (directSerialsResult || [])) if (!serialsMap.has(s.id)) serialsMap.set(s.id, s);
  const serials = Array.from(serialsMap.values());
  const panels=serials.filter(s=>serialType(s)==='Panel'),inverters=serials.filter(s=>serialType(s)==='Inverter');
  const panelWarrantyYears = panels[0]?.warranty_years ? Number(panels[0].warranty_years) : 25;
  const panelWarranty = `${panelWarrantyYears} Years`;

  let calculatedWarrantyTillDate = null;
  if (activeInvoiceDate && panelWarrantyYears) {
    try {
      const bDate = new Date(activeInvoiceDate);
      if (!isNaN(bDate.getTime())) {
        const tDate = new Date(bDate.getTime());
        tDate.setFullYear(tDate.getFullYear() + panelWarrantyYears);
        calculatedWarrantyTillDate = tDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
      }
    } catch {}
  }

  let formattedInstallDate = null;
  if (exactInstallationDate) {
    try {
      const cleanStr = String(exactInstallationDate).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(cleanStr)) {
        const [y, m, d] = cleanStr.split(/[-T\s]/);
        const dt = new Date(Number(y), Number(m) - 1, Number(d));
        if (!isNaN(dt.getTime())) {
          formattedInstallDate = dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
      } else if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(cleanStr)) {
        const parts = cleanStr.split('/');
        const dt = new Date(Number(parts[2]), Number(parts[0]) - 1, Number(parts[1]));
        if (!isNaN(dt.getTime())) {
          formattedInstallDate = dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
      } else {
        const dt = new Date(cleanStr);
        if (!isNaN(dt.getTime())) {
          formattedInstallDate = dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
      }
    } catch {}
    if (!formattedInstallDate) {
      formattedInstallDate = String(exactInstallationDate).split('T')[0];
    }
  }

  if (!formattedInstallDate && isInstalled) {
    const fallbackTimestamp = instDetail.updated_at || progressRow.updated_at || lead.updated_at;
    if (fallbackTimestamp) {
      try {
        const d = new Date(fallbackTimestamp);
        if (!isNaN(d.getTime())) {
          formattedInstallDate = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
      } catch {}
    }
  }

  const finalInstallDate = formattedInstallDate || 'Pending';

  const appNumber = qualified?.application_number || lead.application_number || 'N/A';
  const discomName = lead.discom || lead.discom_name || 'N/A';
  const rawProjectCost = qualified?.project_cost || lead.project_cost || null;
  const formattedProjectCost = rawProjectCost != null && rawProjectCost !== ''
    ? (String(rawProjectCost).startsWith('₹') ? String(rawProjectCost) : `₹${Number(rawProjectCost).toLocaleString('en-IN')}`)
    : 'N/A';
  const leadCapacity = (qualified?.approved_capacity || lead.applied_capacity || lead.support_capacity)
    ? `${qualified?.approved_capacity || lead.applied_capacity || lead.support_capacity} kW`
    : '';

  let legacyIsClient = 0;
  try {
    const leg = typeof lead.legacy_data === 'string' ? JSON.parse(lead.legacy_data || '{}') : (lead.legacy_data || {});
    legacyIsClient = Number(leg.is_client || 0);
  } catch {}
  const isLeadApproved = lead.approval_status === 'approved';
  const isClientLead = isLeadApproved && (lead.conversion_status === 'client' || Number(lead.is_client) === 1 || legacyIsClient === 1);

  res.json({status:true,success:true,message:'System details fetched successfully',data:{
    location:[...new Set([lead.city,lead.district,lead.state].filter(Boolean))].join(', ') || 'N/A',
    discom: discomName,
    discom_name: discomName,
    discomName: discomName,
    application_number: appNumber,
    applicationNumber: appNumber,
    project_cost: rawProjectCost,
    projectCost: rawProjectCost,
    project_cost_formatted: formattedProjectCost,
    projectCostFormatted: formattedProjectCost,
    productType:'On-Grid Solar System',
    brand:'Duak Energy Pvt. Ltd.',
    capacity:leadCapacity,
    inverter:inverters[0]?.product_name||'N/A',
    installation_date:finalInstallDate,
    installationDate:finalInstallDate,
    installedDate:finalInstallDate,
    raw_installation_date:exactInstallationDate,
    warranty_till_date:calculatedWarrantyTillDate || (isInstalled ? 'Pending Bill' : 'Pending Installation'),
    warranty_till:calculatedWarrantyTillDate || (isInstalled ? 'Pending Bill' : 'Pending Installation'),
    warranty:calculatedWarrantyTillDate || (isInstalled ? (panelWarranty || '25 Years') : 'Pending Installation'),
    status:isInstalled?'Active':'Pending Installation',
    is_installed:isInstalled,
    is_client: isClientLead ? 1 : 0,
    isClient: isClientLead,
    is_verified: isClientLead ? 1 : 0,
    isVerified: isClientLead,
    verification_status: isClientLead ? 'verified' : 'pending',
    approval_status: lead.approval_status || 'pending',
    approvalStatus: lead.approval_status || 'pending',
    telemetry_status:isInstalled?'Live Telemetry':'Installation Pending',
    invoice_date:activeInvoiceDate,
    invoice_no:activeInvoiceNo,
    client_invoice: activeInvoiceNo ? { invoiceNo: activeInvoiceNo, invoiceDate: activeInvoiceDate } : null,
    panels:panels.map(s=>({
      serial_number:s.serial_no,
      pallet_id:s.pallet_no,
      warranty_years:s.warranty_years,
      invoice_date:s.invoice_date || activeInvoiceDate,
      invoice_no:s.invoice_no || activeInvoiceNo,
    })),
    inverters:inverters.map(s=>({
      serial_number:s.serial_no,
      product_name:s.product_name,
      warranty_years:s.warranty_years,
      invoice_date:s.invoice_date || activeInvoiceDate,
      invoice_no:s.invoice_no || activeInvoiceNo,
    })),
    pv_certificate:docUrl(req,docs.find(d=>d.category_key==='certificate_file')),
    inverter_certificate:docUrl(req,docs.find(d=>d.category_key==='inverter_certificate')),
  }});
}

async function settings(req) {
  const [rows]=await pool.query("SELECT setting_key,setting_value FROM app_settings WHERE category IN ('web','mobile')");
  const s=Object.fromEntries(rows.map(r=>[r.setting_key,r.setting_value]));
  const rawLogo = s.logoUrl || s.logo_url || s.logo || s.company_logo;
  const fullLogoUrl = rawLogo ? absoluteUploadUrl(req, rawLogo) : null;
  return {
    ...s,
    name: s.companyName || s.company_name || 'Duak Energy Pvt Ltd',
    company_name: s.companyName || s.company_name || 'Duak Energy Pvt Ltd',
    logo: fullLogoUrl,
    left_logo: fullLogoUrl,
    logoUrl: fullLogoUrl,
    logo_url: fullLogoUrl,
    support_phone: s.mobile || s.company_phone || '',
    support_email: s.email || s.company_email || ''
  };
}

async function hierarchy(req,res) {
  const ancestors=[],seenParents=new Set([Number(req.user.id)]);
  let parentId=req.user.parent_id;
  while(parentId && !seenParents.has(Number(parentId)) && ancestors.length<25){
    seenParents.add(Number(parentId));
    const [[parent]]=await pool.query(`SELECT u.id,u.parent_id,u.name,u.phone,r.name role,r.code role_code
      FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.deleted_at IS NULL LIMIT 1`,[parentId]);
    if(!parent)break;
    if(parent.role_code!=='ADMIN')ancestors.push(parent);
    parentId=parent.parent_id;
  }
  if(req.user.role_code==='CLIENT'){
    const [assigned]=await pool.query(`SELECT DISTINCT u.id,u.name,u.phone,r.name role,r.code role_code FROM leads l JOIN users u ON u.id=l.installer_id OR u.id=l.banker_id JOIN roles r ON r.id=u.role_id WHERE l.client_id=? AND l.deleted_at IS NULL`,[req.user.id]);
    ancestors.push(...assigned);
  }
  const s=await settings(req),seen=new Set();
  const hierarchyMembers=ancestors.filter(u=>{if(seen.has(u.id))return false;seen.add(u.id);return true}).map(u=>({id:u.id,name:u.name,role:u.role_code==='BANKER'?'Loan Person':u.role,mobile:u.phone?`+91 ${u.phone}`:'',roleType:u.role_code==='BANKER'?'loan_person':u.role.toLowerCase().replace(/[ -]/g,'_')}));
  res.json({status:true,message:'Hierarchy data fetched successfully',data:{hierarchyMembers,supportNumber:s.support_phone,supportEmail:[s.support_email,'duakcrm@gmail.com'].filter(Boolean)}});
}

async function roleUsers(req,res,roleCode) {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.email, u.legacy_unique_id, u.legacy_unique_id AS unique_id, r.name AS role_name, r.code AS role_code 
     FROM users u 
     JOIN roles r ON r.id = u.role_id 
     WHERE r.code = ? AND u.status = 'active' AND u.deleted_at IS NULL 
     ORDER BY u.name ASC`,
    [roleCode]
  );
  res.json(rows);
}

async function products(req,res) {
  const [rows]=await pool.query(`SELECT p.id,p.name,p.model_no,p.brand,p.watt_capacity,p.warranty_years,p.description,c.name category FROM products p LEFT JOIN product_categories c ON c.id=p.category_id WHERE p.is_active=1 ORDER BY p.created_at DESC`);
  // Catalog images are optional in the normalized database; do not fabricate URLs.
  const products=rows.map(r=>({...r,voltage:null,images:[]}));
  res.json({status:true,message:'Products fetched successfully',products,data:products});
}

async function ticketList(req,res) {
  const global = await hasGlobalUserScope(req.user);
  const isCustomer = req.user.role_code === 'CLIENT';

  let where = '1=1';
  let args = [];
  if (!global) {
    if (isCustomer) {
      where = '(t.client_id = ? OR t.client_id IN (SELECT id FROM leads WHERE (client_id = ? OR (phone = ? AND phone IS NOT NULL AND phone != "")) AND deleted_at IS NULL))';
      args = [req.user.id, req.user.id, req.user.phone || ''];
    } else {
      where = '(t.assigned_to = ? OR t.assigned_by = ?)';
      args = [req.user.id, req.user.id];
    }
  }
  const [rows]=await pool.query(`SELECT t.*,s.name status_name FROM tickets t LEFT JOIN ticket_statuses s ON s.id=t.status WHERE t.deleted_at IS NULL AND ${where} ORDER BY t.id DESC`,args);
  const [[history],[leads],[clientUsers]]=await Promise.all([
    rows.length?pool.query(`SELECT h.*,u.name sender FROM ticket_status_history h LEFT JOIN users u ON u.id=h.updated_by WHERE h.ticket_id IN (?) AND h.deleted_at IS NULL ORDER BY h.created_at,h.id`,[rows.map(r=>r.id)]):Promise.resolve([[]]),
    rows.length ? pool.query('SELECT * FROM leads WHERE (client_id IN (?) OR id IN (?)) AND deleted_at IS NULL ORDER BY id DESC', [rows.map(r => r.client_id), rows.map(r => r.client_id)]) : Promise.resolve([[]]),
    rows.length ? pool.query('SELECT id, name, phone FROM users WHERE id IN (?) AND deleted_at IS NULL', [rows.map(r => r.client_id)]) : Promise.resolve([[]]),
  ]);
  const byTicket = new Map(), byLeadId = new Map(), byLeadClientId = new Map(), byUser = new Map();
  for (const h of history) {
    if (!byTicket.has(h.ticket_id)) byTicket.set(h.ticket_id, []);
    byTicket.get(h.ticket_id).push({ id: h.id, from: h.sender || 'Unknown', message: h.new_notes || '', date: h.created_at });
  }
  for (const l of leads) {
    const ml = mobileLead(l);
    if (l.id && !byLeadId.has(l.id)) byLeadId.set(l.id, ml);
    if (l.client_id && !byLeadClientId.has(l.client_id)) byLeadClientId.set(l.client_id, ml);
  }
  for (const u of clientUsers) {
    byUser.set(u.id, u);
  }
  const data = rows.map((t) => {
    const lead = byLeadId.get(t.client_id) || byLeadClientId.get(t.client_id) || null;
    const user = byUser.get(t.client_id) || null;
    return {
      id: t.id,
      ticket_number: t.ticket_number || `TCKT-${t.id}`,
      title: t.subject || 'No Subject',
      subject: t.subject || 'No Subject',
      description: t.description || '',
      status: (t.status_name || 'Unknown').toLowerCase().replace(/ /g, '_'),
      status_name: t.status_name || 'Open',
      priority: t.priority || 'medium',
      attachment: t.attachment ? (t.attachment.startsWith('http') ? t.attachment : absoluteUploadUrl(req, t.attachment)) : null,
      created_at: t.created_at,
      updated_at: t.updated_at,
      messages: byTicket.get(t.id) || [],
      lead: lead,
      client_name: lead?.name || lead?.customer_name || user?.name || '-',
      client_phone: lead?.phone || lead?.mobile || user?.phone || '',
      assigned_to: t.assigned_to,
      assigned_by: t.assigned_by,
    };
  });
  res.json({ status: true, success: true, message: 'Tickets fetched successfully', data, tickets: data });
}

async function ticketUpdate(req,res) {
  const id = req.body?.ticket_id || req.body?.id || req.params?.id;
  if (!id) fail('ticket_id required');
  const ids = await visibleUserIds(req.user), global = await hasGlobalUserScope(req.user);
  const isCustomer = req.user.role_code === 'CLIENT';

  await transaction(async (c) => {
    const [[ticket]] = await c.query('SELECT * FROM tickets WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!ticket) fail('Ticket not found', 404);

    if (!global) {
      if (isCustomer) {
        const [[custCheck]] = await c.query(`
          SELECT 1 FROM tickets t
          LEFT JOIN leads l ON (l.id = t.client_id)
          WHERE t.id = ? AND (t.client_id = ? OR l.client_id = ? OR (l.phone = ? AND l.phone IS NOT NULL AND l.phone != ''))
          LIMIT 1
        `, [id, req.user.id, req.user.id, req.user.phone || '']);
        if (!custCheck) {
          fail('Ticket not found or outside your permissions', 403);
        }
      } else {
        // Non-customer employee/staff
        const isAssignedToUser = Number(ticket.assigned_to) === Number(req.user.id);
        const isAssignedByUser = Number(ticket.assigned_by) === Number(req.user.id);
        const isUpdatedByUser = Number(ticket.updated_by) === Number(req.user.id);
        const isUnassigned = !ticket.assigned_to;
        const isInHierarchy = ids.includes(Number(ticket.assigned_to)) || ids.includes(Number(ticket.client_id));

        let hasLeadAccess = false;
        if (!isAssignedToUser && !isAssignedByUser && !isUpdatedByUser && !isUnassigned && !isInHierarchy) {
          const access = await scope(req.user, 'l');
          const [[lead]] = await c.query(`
            SELECT l.id FROM leads l 
            WHERE (l.id = ? OR l.client_id = ?) AND l.deleted_at IS NULL AND ${access.sql} 
            LIMIT 1
          `, [ticket.client_id, ticket.client_id, ...access.values]);
          hasLeadAccess = Boolean(lead);
        }

        if (!isAssignedToUser && !isAssignedByUser && !isUpdatedByUser && !isUnassigned && !isInHierarchy && !hasLeadAccess) {
          fail('Ticket not found or outside your permissions', 403);
        }
      }
    }

    // Resolve status
    let value = req.body.status_id || req.body.status || req.body.newStatus || req.body.new_status;
    if (String(value).toLowerCase() === 'completed') value = 'resolved';
    let status = null;
    if (value) {
      if (/^\d+$/.test(String(value))) {
        const [[st]] = await c.query("SELECT id, name FROM ticket_statuses WHERE id = ? LIMIT 1", [Number(value)]);
        status = st;
      }
      if (!status) {
        const cleanVal = String(value).trim().toLowerCase();
        const slugVal = cleanVal.replace(/[\s-]+/g, '_');
        const [[st]] = await c.query(`
          SELECT id, name FROM ticket_statuses 
          WHERE LOWER(name) = ? OR LOWER(REPLACE(name, ' ', '_')) = ? OR LOWER(REPLACE(name, '-', '_')) = ?
          LIMIT 1
        `, [cleanVal, slugVal, slugVal]);
        status = st;
      }
    }
    if (!status) {
      status = { id: ticket.status, name: 'Open' };
    }
    // Customers can reply to tickets, but cannot alter ticket status
    if (isCustomer) {
      status = { id: ticket.status, name: ticket.status_name || 'Open' };
    }

    const notes = req.body.notes || req.body.new_notes || req.body.newNotes || req.body.remarks || req.body.message || '';
    const rawFollowUp = req.body.follow_up_date || req.body.followUpDate || req.body.next_follow_up || req.body.next_followup || req.body.nextFollowUp || null;
    let scheduledAt = null;
    if (rawFollowUp) {
      try {
        const d = new Date(rawFollowUp);
        if (!isNaN(d.getTime())) {
          scheduledAt = d.toISOString().slice(0, 19).replace('T', ' ');
        }
      } catch (_) {}
    }

    const newAssignedTo = ticket.assigned_to || (!isCustomer ? req.user.id : null);
    const newAssignedBy = ticket.assigned_by || (!isCustomer ? req.user.id : null);

    await c.query(`
      UPDATE tickets 
      SET status = ?, remarks = ?, next_follow_up = COALESCE(?, next_follow_up), assigned_to = ?, assigned_by = ?, updated_by = ?, updated_at = NOW() 
      WHERE id = ?
    `, [status.id, notes || ticket.remarks, scheduledAt, newAssignedTo, newAssignedBy, req.user.id, id]);

    await c.query(`
      INSERT INTO ticket_status_history (ticket_id, old_status, new_status, next_follow_up, updated_by, old_notes, new_notes) 
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [id, String(ticket.status), String(status.id), scheduledAt, req.user.id, ticket.remarks, notes || (isCustomer ? 'Customer reply posted' : 'Ticket status updated via app')]);

    // Create notification message for assigned user on ticket reply
    let recipientUserId = Number(newAssignedTo || ticket.assigned_to || ticket.assigned_by);
    if (!recipientUserId) {
      const [[adminUser]] = await c.query('SELECT id FROM users WHERE role_id = 1 AND deleted_at IS NULL LIMIT 1');
      if (adminUser) recipientUserId = Number(adminUser.id);
    }
    if (recipientUserId && recipientUserId !== Number(req.user.id) && notes) {
      const senderName = req.user.name || (isCustomer ? 'Customer' : 'User');
      const ticketNumber = ticket.ticket_number || `TKT-${ticket.id}`;
      const notifTitle = `New reply on ticket #${ticketNumber}`;
      const notifMsg = `${senderName}: ${String(notes).slice(0, 300)}`;
      const notifUrl = `/tickets?ticketId=${ticket.id}`;
      const eventKey = `ticket-reply:${ticket.id}:${Date.now()}`;

      try {
        await c.query(`
          INSERT INTO system_notifications (recipient_user_id, ticket_id, category, event_key, title, message, url, created_at)
          VALUES (?, ?, 'system', ?, ?, ?, ?, NOW())
        `, [recipientUserId, ticket.id, eventKey, notifTitle, notifMsg, notifUrl]);
      } catch (err) {
        console.warn('Ticket notification insert error:', err.message);
      }

      try {
        const { broadcastNotificationChange } = require('./notificationRealtime');
        await broadcastNotificationChange(req.app?.locals?.broadcast, [recipientUserId]);
      } catch (_) {}
    }
  });

  res.json({
    status: true,
    success: true,
    message: 'Ticket updated successfully',
    data: {
      id: Number(id),
    },
  });
}

async function notifications(req,res) {
  const [rows]=await pool.query(`SELECT n.*,l.id linked_lead_id,l.name lead_name,l.phone lead_phone FROM system_notifications n
    LEFT JOIN leads l ON l.id=n.lead_id AND l.deleted_at IS NULL WHERE n.recipient_user_id=? ORDER BY n.created_at DESC,n.id DESC`,[req.user.id]);
  res.json(rows.map(r=>({id:r.id,type:r.event_key||r.category||'info',title:r.title||'No Title',message:r.message||'',timestamp:r.created_at?new Date(r.created_at).toLocaleString('en-IN'):'',read:Boolean(r.read_at),priority:'medium',lead:r.linked_lead_id?{id:r.linked_lead_id,name:r.lead_name,mobile:r.lead_phone}:null})));
}

async function cartClient(req,connection=pool) {
  const id=Number(req.body?.client_id||req.user.id),ids=await visibleUserIds(req.user);
  if(!ids.includes(id))fail('Client outside your hierarchy',403);
  const [[client]]=await connection.query("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND r.code='CLIENT' AND u.status='active' AND u.deleted_at IS NULL",[id]);
  if(!client)fail('Client does not exist or is inactive.',404);
  return id;
}
async function cartCreate(req,res) {
  const clientId=await cartClient(req),productId=Number(req.body.product_id);
  const [[product]]=await pool.query('SELECT id FROM products WHERE id=? AND is_active=1',[productId]);
  if(!product)fail('Product not found',404);
  try{await pool.query('INSERT INTO mobile_carts (client_id,product_id,qty) VALUES (?,?,1)',[clientId,productId]);}
  catch(error){if(error.code==='ER_DUP_ENTRY')return res.json({status:false,message:'This product is already in the cart for this client.'});throw error;}
  res.json({status:true,message:'Item added to cart successfully'});
}
async function cartView(req,res) {
  const clientId=await cartClient(req);
  const [rows]=await pool.query('SELECT c.id,c.qty,p.id product_id,p.name,p.model_no,p.brand FROM mobile_carts c LEFT JOIN products p ON p.id=c.product_id WHERE c.client_id=? ORDER BY c.id',[clientId]);
  res.json({status:true,message:'Cart items fetched successfully',cart:rows.map(r=>({id:r.id,quantity:r.qty,product:r.product_id?{id:r.product_id,name:r.name,model:r.model_no,brand:r.brand}:null}))});
}
async function cartUpdate(req,res) {
  if(!['increment','decrement','remove'].includes(req.body.action))fail('Invalid cart action');
  const ids=await visibleUserIds(req.user);
  await transaction(async c=>{
    const [[cart]]=await c.query('SELECT * FROM mobile_carts WHERE id=? AND client_id IN (?) FOR UPDATE',[req.body.cart_id,ids]);
    if(!cart)fail('Cart item does not exist.',404);
    if(req.body.action==='remove'||req.body.action==='decrement'&&cart.qty<=1)await c.query('DELETE FROM mobile_carts WHERE id=?',[cart.id]);
    else await c.query('UPDATE mobile_carts SET qty=qty+? WHERE id=?',[req.body.action==='increment'?1:-1,cart.id]);
  });
  res.json({status:true,message:'Cart updated successfully.'});
}

async function createLead(req,res) {
  const permissions = await effectivePermissions(req.user);
  const roleCode = String(req.user.role_code || '').toUpperCase();
  const canCreateLead = permissions.includes('*') || permissions.includes('leads.create') || ['ADMIN', 'RM', 'DEALER', 'DISTRICT_DISTRIBUTOR', 'STATE_DISTRIBUTOR'].includes(roleCode);
  if (!canCreateLead) {
    return res.status(403).json({ status: false, message: 'You do not have permission to create leads.' });
  }

  const b=req.body,name=String(b.name||b.customer_name||'').trim(),phone=String(b.mobile||b.phone||'').trim();
  if(!name||!/^\d{10,15}$/.test(phone))fail('Name and a valid mobile number are required');
  const [[exists]]=await pool.query('SELECT id FROM leads WHERE phone=? UNION ALL SELECT id FROM users WHERE phone=? LIMIT 1',[phone,phone]);
  if(exists)return res.status(409).json({status:false,message:'Mobile number already exists in system.'});
  // Lead owner must only be the logged-in user's own unique ID / account
  const ownerId = req.user.id;
  const accountCreated=Number(b.create_account)===1;
  const data=await transaction(async c=>{
    let clientId=null;
    if(accountCreated){
      const [[role]]=await c.query("SELECT id FROM roles WHERE code='CLIENT'");
      const hash=await bcrypt.hash('12345678',10);
      const [user]=await c.query("INSERT INTO users (public_id,parent_id,role_id,name,phone,password_hash,status) VALUES (?,?,?,?,?,?,'active')",[crypto.randomUUID(),ownerId,role.id,name,phone,hash]);
      clientId=user.insertId;
      await c.query('INSERT INTO user_profiles (user_id,username,personal_details) VALUES (?,?,?)',[clientId,phone,JSON.stringify({name,mobile:phone})]);
    }
    const [result]=await c.query("INSERT INTO leads (public_id,name,phone,client_id,lead_owner_id,assigned_to_id,added_by,approval_status,lifecycle_status,conversion_status) VALUES (?,?,?,?,?,?,?,'pending','open','lead')",[crypto.randomUUID(),name,phone,clientId,ownerId,ownerId,req.user.id]);
    await c.query('INSERT INTO lead_workflow_progress (lead_id,stage_key,status) VALUES ?',[WORKFLOW_STAGES.map(s=>[result.insertId,s.key,'pending'])]);
    const leadInput={
      ...b,
      phone,
      zip_code: b.zip_code || b.pincode,
      sub_district: b.sub_district || b.sub_district_id,
      discom_id: b.discom_id || b.discom || undefined,
      new_meter_no: b.new_meter_no ?? b.newMeterNo,
      feeder_name: b.feeder_name ?? b.feederName,
    };
    normalizeLeadInput(leadInput);
    await assertServedGeography(c, leadInput);
    await updateFields(c,'leads','id',result.insertId,leadInput,['email','gender','address','state_id','district_id','city_id','sub_district','zip_code','consumer_no','new_meter_no','feeder_name','discom_id','support_capacity','bank_loan_required']);
    await syncClientProfile(c, result.insertId);
    await saveSiteCoordinates(c, result.insertId, req.body);
    const [[lead]]=await c.query('SELECT * FROM leads WHERE id=?',[result.insertId]);return mobileLead(lead);
  });
  res.status(201).json({status:true,message:`New lead '${name}' created successfully${accountCreated?' and client account created':''}.`,data,lead_id:data.id,account_created:accountCreated});
}

async function workflowStageUpdate(req, res) {
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || userPerms.includes('*');
  const stageKey = req.params.stageKey || req.body.stage_key || req.body.stage;
  const stage = WORKFLOW_STAGES.find(s => s.key === stageKey || legacyKey(s.key) === stageKey);
  if (!stage) return res.status(404).json({ status: false, message: 'Invalid workflow stage' });
  const isAllowed = isSuper || userPerms.includes(`workflow.stage.${stage.key}`) || userPerms.includes('leads.edit');
  if (!isAllowed) return res.status(403).json({ status: false, message: `Permission required for ${stage.label}` });

  const leadId = req.params.id || req.body.lead_id || req.body.id;
  const lead = await findLead(req, 'id', leadId);
  const { status, note } = req.body;
  const allowed = getWorkflowStatuses(stage.key);
  let normalizedStatus = status === 'in-progress' ? 'in_progress' : (status === 'new' ? 'pending' : status);
  if (normalizedStatus === 'complete' || normalizedStatus === 'approved') normalizedStatus = 'completed';
  if (!allowed.includes(normalizedStatus)) {
    return res.status(422).json({ status: false, message: `Allowed statuses for ${stage.label}: ${allowed.join(', ')}` });
  }

  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const [[current]] = await c.query('SELECT status FROM lead_workflow_progress WHERE lead_id=? AND stage_key=? FOR UPDATE', [lead.id, stage.key]);
    const oldStatus = current?.status || 'pending';
    await c.query(`INSERT INTO lead_workflow_progress (lead_id,stage_key,status,note,updated_by,completed_at)
      VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE status=VALUES(status),note=VALUES(note),updated_by=VALUES(updated_by),completed_at=VALUES(completed_at)`,
      [lead.id, stage.key, normalizedStatus, note || null, req.user.id, normalizedStatus === 'completed' ? new Date() : null]
    );
    if (stage.key === 'installation') {
      if (normalizedStatus === 'completed') {
        await c.query("UPDATE leads SET installation_date = COALESCE(installation_date, CURDATE()) WHERE id = ?", [lead.id]);
        await c.query("UPDATE lead_installation_details SET installation_date = COALESCE(installation_date, CURDATE()) WHERE lead_id = ?", [lead.id]);
      }
    }
    await c.query(`INSERT INTO lead_workflow_history (lead_id,stage_key,old_status,new_status,note,changed_by) VALUES (?,?,?,?,?,?)`,
      [lead.id, stage.key, oldStatus, normalizedStatus, note || null, req.user.id]
    );
    await c.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'workflow.updated', leadId: lead.id, stageKey: stage.key });
    res.json({ status: true, success: true, message: `${stage.label} updated successfully` });
  } catch (err) {
    await c.rollback();
    throw err;
  } finally {
    c.release();
  }
}

module.exports={scope,findLead,mobileLead,transaction,saveDocuments,updateFields,touchWorkflow,docUrl,categoryKey,legacyKey,statusNumber,workflowData,workflowSteps,workflowStageUpdate,documentUpload,bankUpdate,geoUpload,leadList,directClients,leadUpdate,communications,availableSerials,installationUpdate,systemDetails,settings,hierarchy,roleUsers,products,ticketList,ticketUpdate,notifications,cartCreate,cartView,cartUpdate,createLead};

