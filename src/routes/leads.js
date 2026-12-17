const crypto = require('crypto');
const { assertServedSelection } = require('../services/servedGeography');
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const { PDFDocument } = require('pdf-lib');
const bcrypt = require('bcryptjs');
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { toMysqlUtc } = require('../utils/scheduledDateTime');
const { broadcastNotificationChange } = require('../services/notificationRealtime');
const { authorize, effectivePermissions } = require('../middleware/authorize');
const { visibleUserIds, descendantIds, assertVisible, hasGlobalUserScope } = require('../services/visibility');
const audit = require('../services/audit');
const syncLeadBilling = require('../services/syncLeadBilling');
const { generateLeadDocument } = require('../services/remotePdfService');
const { resolveUploadPath } = require('../services/storage');
const { WORKFLOW_STAGES, workflowStageMap } = require('../services/workflowStages');
const { generateSurveyPdf } = require('../services/pdfGenerator');

const router = express.Router();
// Feeder (SUPERVISOR) used to be blocked here by role. Access now follows /permissions only:
// every route below still checks authorize('workflow.stage.<key>') / the stage permission itself.
const forbidSupervisorMutation = (_req, _res, next) => next();
// Document stage: Selfie Photo, PAN, Aadhaar, Electricity Bill & Consent Form are optional; Consent Form supports photo or PDF.
// bank_passbook stays accepted (optional) only so documents already uploaded from the web keep working.
const documentCategories = [
  {key:'selfie_photo',label:'Selfie Photo',required:false},
  {key:'pan',label:'PAN Card',required:false},
  {key:'aadhaar_front',label:'Aadhaar Front',required:false},
  {key:'aadhaar_back',label:'Aadhaar Back',required:false},
  {key:'electricity_bill',label:'Electricity Bill',required:false},
  {key:'consent_form',label:'Consent Form',required:false},
  {key:'bank_passbook',label:'Bank Passbook/Cancelled Cheque',required:false},
];
const categoryKeys = new Set(documentCategories.map(item => item.key));
const applicationDocumentCategories = [
  {key:'application_acknowledgement',label:'Application Acknowledgement',canGenerate:true},
  {key:'net_metering_agreement',label:'Net Metering Agreement',canGenerate:true},
  {key:'feasibility_document',label:'Feasibility Document',canGenerate:true},
  {key:'feasibility_report',label:'Feasibility Report',canGenerate:true},
  {key:'e_token',label:'E Token',canGenerate:false},
  {key:'bank_digital_approval_letter',label:'Bank Digital Approval Letter',canGenerate:false},
  {key:'invoice',label:'Invoice',canGenerate:false},
  {key:'quotation',label:'Quotation',canGenerate:true},
];
const applicationDocumentKeys=new Set(applicationDocumentCategories.map(x=>x.key));
const leadUploadRoot=path.join(__dirname,'../../uploads/leads');
fs.mkdirSync(leadUploadRoot, { recursive: true });

const documentUpload=multer({
  storage:multer.diskStorage({
    destination:(req,_file,done)=>{
      const leadId = Number(req.params.id || req.body?.lead_id || req.body?.leadId);
      const dir=path.join(leadUploadRoot,String(leadId || 'general'));
      fs.mkdirSync(dir,{recursive:true});
      done(null,dir);
    },
    filename:(_req,file,done)=>{
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
      done(null,`${crypto.randomUUID()}${ext}`);
    }
  }),
  limits:{fileSize:25*1024*1024,files:100},
  fileFilter:(_req,file,done)=>{
    const allowedExtensions = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.doc', '.docx'];
    const ext = path.extname(file.originalname).toLowerCase();
    const isImage = file.mimetype.startsWith('image/');
    const isDoc = ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'].includes(file.mimetype);
    if (isImage || isDoc || allowedExtensions.includes(ext)) {
      done(null, true);
    } else {
      done(Object.assign(new Error('Only PDF, JPG, PNG, WEBP, HEIC, DOC and DOCX files are allowed'),{status:422}));
    }
  },
});
const createSchema = z.object({ name: z.string().trim().min(2).max(255), phone: z.string().regex(/^\d{10}$/, 'Phone must contain exactly 10 digits'), leadOwnerId: z.coerce.number().int().positive(), createUserAccount: z.boolean().default(false) });
const readLegacyLeadData = (row) => {
  if (!row.legacy_source_id || !row.legacy_data) return null;
  try {
    return typeof row.legacy_data === 'string' ? JSON.parse(row.legacy_data) : row.legacy_data;
  } catch (_error) {
    return null;
  }
};
const computeIsClient = (row) => {
  if (row.conversion_status) return row.conversion_status === 'client';
  const legacy = readLegacyLeadData(row);
  return legacy ? Number(legacy.is_client) === 1 : Boolean(row.is_client || row.client_id);
};
const computeClosureOutcome = (row) => {
  if (row.lifecycle_status === 'closed' || row.loss_reason) return 'closed_lost';
  if (row.conversion_status === 'client') return 'closed_won';
  if (row.conversion_status) return null;
  const legacy = readLegacyLeadData(row);
  if (legacy) {
    if (Number(legacy.status) === 2) return 'closed_lost';
    if (Number(legacy.is_client) === 1) return 'closed_won';
    return 'open';
  }
  if (Boolean(row.is_client || row.client_id)) return 'closed_won';
  return 'open';
};

const getLeadLocation = (lead) => {
  if (lead.deleted_at) {
    return { page: 'trashed', pageLabel: 'Trashed Leads', route: '/leads' };
  }
  if (lead.approval_status === 'pending') {
    return { page: 'approval', pageLabel: 'Leads for Approval', route: '/leads/approval' };
  }
  if (lead.lifecycle_status === 'closed' || lead.conversion_status === 'client' || lead.loss_reason) {
    return { page: 'closure', pageLabel: 'Lead Closure', route: '/leads/closure' };
  }
  return { page: 'list', pageLabel: 'Lead List', route: '/leads' };
};

const mapLead = (row) => ({ id: row.id, legacyId: row.legacy_source_id, publicId: row.public_id, name: row.name, fatherName: row.father_name || '', phone: row.phone, email: row.email, address: row.address, clientStatus: (row.client_status || 'ACTIVE').toUpperCase(), approvalStatus: row.approval_status, lifecycleStatus: row.lifecycle_status, conversionStatus: row.conversion_status || (computeIsClient(row) ? 'client' : 'lead'), closureOutcome: computeClosureOutcome(row), approvalNotes: row.approval_notes, createdAt: row.created_at, submittedOn: row.submitted_on || null, approvedAt: row.approved_at, closedAt: row.closed_at, deletedAt: row.deleted_at, state: row.state_name, district: row.district_name, city: row.city_name, subDistrict: row.sub_district, zipCode: row.zip_code, zone: row.zone || '', circle: row.circle || '', division: row.division || '', feederName: row.feeder_name || '', roofAreaSqft: row.roof_area_sqft || '', roofOwnership: row.roof_ownership || '', registeredUnderMrc: row.registered_under_mrc || '', joinAs: row.join_as, consumerNo: row.consumer_no, newMeterNo: row.new_meter_no || '', latitude: row.latitude ?? null, longitude: row.longitude ?? null, statusOnPmPortal: row.status_on_pm_portal || '', discomId: row.discom_id, discomName: row.discom_name, supportCapacity: row.support_capacity, applicationNumber: row.application_number, sanctionedLoad: row.sanctioned_load, appliedCapacity: row.applied_capacity, installationDate: row.installation_date, projectCost: row.project_cost, adminMessage: row.admin_message, assignedTo: row.assigned_to_name || '', divisionMember: row.division_member_name || '', subDivisionMember: row.sub_division_member_name || '', feederMember: row.feeder_member_name || row.supervisor_name || '', supervisorId: row.supervisor_id || null, supervisorName: row.supervisor_name || row.feeder_member_name || '', supervisor: row.supervisor_name ? { id: row.supervisor_id, name: row.supervisor_name, phone: row.supervisor_phone } : null, bankerId: row.banker_id, installerId: row.installer_id, janSamarthId: row.jan_samarth_id, janSamarthIfsc: row.jan_samarth_ifsc, janSamarthBranch: row.jan_samarth_branch, janSamarthBank: row.jan_samarth_bank, subsidyAccountHolder: row.subsidy_account_holder, subsidyAccountNo: row.subsidy_account_no, subsidyIfsc: row.subsidy_ifsc, subsidyBranch: row.subsidy_branch, subsidyBank: row.subsidy_bank, loanAccountHolder: row.loan_account_holder, loanAccountNo: row.loan_account_no, loanIfsc: row.loan_ifsc, loanBranch: row.loan_branch, loanBank: row.loan_bank, netMeterNo: row.net_meter_no, solarMeterNo: row.solar_meter_no, netPhase: row.net_phase, solarPhase: row.solar_phase, netMakeOf: row.net_make_of, solarMakeOf: row.solar_make_of, subsidyApprovalDate: row.subsidy_approval_date, pmSubsidyApprovalDate: row.pm_subsidy_approval_date, cmSubsidyApprovalDate: row.cm_subsidy_approval_date, isClient: computeIsClient(row), lossReason: row.loss_reason, nextFollowUp: row.next_follow_up, paymentAmount: Number(row.payment_amount || 0), owner: { id: row.lead_owner_id, name: row.owner_name, phone: row.owner_phone, roleName: row.owner_role_name }, addedBy: row.added_by_name, clientId: row.client_id });
const selectLead = `l.id,l.legacy_source_id,l.public_id,l.name,l.father_name,l.phone,l.email,l.address,l.client_status,l.approval_status,l.lifecycle_status,l.conversion_status,COALESCE(NULLIF(TRIM(l.loss_reason),''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.notes'))),'null'), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.reason'))),'null')) AS loss_reason,l.approval_notes,l.created_at,l.submitted_on,l.approved_at,l.closed_at,l.deleted_at,l.state_id,l.district_id,l.city_id,l.sub_district,l.zip_code,l.zone,l.circle,l.division,l.feeder_name,l.roof_area_sqft,l.roof_ownership,l.registered_under_mrc,l.join_as,l.consumer_no,l.new_meter_no,l.latitude,l.longitude,l.status_on_pm_portal,l.discom_id,l.support_capacity,l.application_number,l.sanctioned_load,l.applied_capacity,l.installation_date,l.project_cost,l.admin_message,l.banker_id,l.installer_id,l.supervisor_id,l.jan_samarth_id,l.jan_samarth_ifsc,l.jan_samarth_branch,l.jan_samarth_bank,l.subsidy_account_holder,l.subsidy_account_no,l.subsidy_ifsc,l.subsidy_branch,l.subsidy_bank,l.loan_account_holder,l.loan_account_no,l.loan_ifsc,l.loan_branch,l.loan_bank,l.net_meter_no,l.solar_meter_no,l.net_phase,l.solar_phase,l.net_make_of,l.solar_make_of,l.subsidy_approval_date,l.pm_subsidy_approval_date,l.cm_subsidy_approval_date,l.is_client,l.client_id,l.lead_owner_id,l.added_by,l.next_follow_up,(SELECT COALESCE(SUM(lp.amount), 0) FROM lead_payments lp WHERE lp.lead_id = l.id) AS payment_amount,o.name owner_name,o.phone owner_phone,orr.name owner_role_name,a.name added_by_name,gs.name state_name,gd.name district_name,gc.name city_name,sup.name supervisor_name,sup.phone supervisor_phone`;
const closureLostSql = "l.lifecycle_status='closed'";
const closureWonSql = "l.lifecycle_status='open' AND l.conversion_status='client'";
async function ensureWorkflow(connection, leadId) {
  for (const stage of WORKFLOW_STAGES) await connection.query(
    'INSERT IGNORE INTO lead_workflow_progress (lead_id,stage_key,status) VALUES (?,?,?)',
    [leadId,stage.key,'pending'],
  );
}

async function visibleLeadIds(user, connection = pool, includeDeleted = false) {
  if (typeof connection === 'boolean') {
    includeDeleted = connection;
    connection = pool;
  }
  if (await hasGlobalUserScope(user, connection)) {
    const [rows] = await connection.query(`SELECT id FROM leads ${includeDeleted ? '' : 'WHERE deleted_at IS NULL'}`);
    return rows.map((row)=>row.id);
  }
  const userIds = await visibleUserIds(user, connection, includeDeleted);
  if (!userIds.length) return [];
  const placeholders=userIds.map(()=>'?').join(',');
  const [rows] = await connection.query(`SELECT id FROM leads ${includeDeleted ? 'WHERE' : 'WHERE deleted_at IS NULL AND'} (lead_owner_id IN (${placeholders}) OR added_by IN (${placeholders}) OR assigned_to_id IN (${placeholders}) OR supervisor_id IN (${placeholders}) OR installer_id IN (${placeholders}) OR banker_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = leads.id AND la.user_id IN (${placeholders})))`, [...userIds,...userIds,...userIds,...userIds,...userIds,...userIds,...userIds]);
  return rows.map((row)=>row.id);
}

router.get('/owners', authorize('leads.create'), asyncHandler(async(req,res)=>{
  const ids=await visibleUserIds(req.user); if(!ids.length)return res.json({items:[]});
  const [rows]=await pool.query(`SELECT u.id,u.legacy_source_id,u.legacy_unique_id,u.name,u.phone,r.code role_code,r.name role_name,r.rank role_rank,up.business_details->>'$.firm_name' firm_name FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.id IN (${ids.map(()=>'?').join(',')}) AND r.code<>'CLIENT' AND u.status='active' AND u.deleted_at IS NULL ORDER BY r.rank,u.name`,ids);
  res.json({items:rows});
}));

router.get('/filter-options', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const hasFullScope=await hasGlobalUserScope(req.user);
  const ids=hasFullScope?[]:await visibleUserIds(req.user);
  const emptyLocked = { circleId: '', divisionId: '', subDivisionId: '', supervisorId: '' };
  if(!hasFullScope&&!ids.length)return res.json({owners:[],circles:[],divisions:[],subDivisions:[],supervisors:[],installers:[],bankers:[],applications:[],sanctionedLoads:[],steps:WORKFLOW_STAGES,lockedHierarchy:emptyLocked});
  const userScope=hasFullScope?'':`AND u.id IN (${ids.map(()=>'?').join(',')})`;
  const leadPlaceholders=ids.map(()=>'?').join(',');
  const leadScope=hasFullScope?'':`AND (lead_owner_id IN (${leadPlaceholders}) OR added_by IN (${leadPlaceholders}) OR assigned_to_id IN (${leadPlaceholders}) OR supervisor_id IN (${leadPlaceholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = leads.id AND la.user_id IN (${leadPlaceholders})))`;
  const leadParams=hasFullScope?[]:[...ids,...ids,...ids,...ids,...ids];

  const chainUsers = [];
  const seenChainIds = new Set();
  let cursorId = req.user.id;
  for (let hop = 0; hop < 10 && cursorId; hop += 1) {
    const cid = Number(cursorId);
    if (!cid || seenChainIds.has(cid)) break;
    seenChainIds.add(cid);
    const [[uRow]] = await pool.query(
      `SELECT u.id, u.parent_id, u.legacy_source_id, u.legacy_unique_id, u.name, u.phone,
              r.code role_code, r.name role_name, r.rank role_rank, up.business_details->>'$.firm_name' firm_name
       FROM users u
       JOIN roles r ON r.id=u.role_id
       LEFT JOIN user_profiles up ON up.user_id=u.id
       WHERE u.id=? AND u.deleted_at IS NULL
       LIMIT 1`,
      [cid]
    );
    if (!uRow) break;
    chainUsers.push(uRow);
    cursorId = uRow.parent_id;
  }

  const lockedHierarchy = { ...emptyLocked };
  for (const cu of chainUsers) {
    if (cu.role_code === 'DISTRICT_DISTRIBUTOR' && !lockedHierarchy.circleId) {
      lockedHierarchy.circleId = String(cu.id);
    } else if (cu.role_code === 'DEALER' && !lockedHierarchy.divisionId) {
      lockedHierarchy.divisionId = String(cu.id);
    } else if (cu.role_code === 'RM' && !lockedHierarchy.subDivisionId) {
      lockedHierarchy.subDivisionId = String(cu.id);
    } else if (cu.role_code === 'SUPERVISOR' && !lockedHierarchy.supervisorId) {
      lockedHierarchy.supervisorId = String(cu.id);
    }
  }

  const [[people],[applications],[sanctionedLoads]]=await Promise.all([
    pool.query(`SELECT u.id,u.parent_id,u.legacy_source_id,u.legacy_unique_id,u.name,u.phone,r.code role_code,r.name role_name,r.rank role_rank,up.business_details->>'$.firm_name' firm_name FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.deleted_at IS NULL AND r.code NOT IN ('CLIENT', 'BANKER') ${userScope} ORDER BY r.rank,u.name`,ids),
    pool.query(`SELECT DISTINCT application_number value FROM leads WHERE deleted_at IS NULL ${leadScope} AND application_number IS NOT NULL AND application_number<>'' ORDER BY application_number LIMIT 500`,leadParams),
    pool.query(`
      SELECT 
        CAST(sanctioned_load AS DECIMAL(10,3)) as num_val,
        COUNT(*) as cnt
      FROM leads 
      WHERE deleted_at IS NULL ${leadScope} 
        AND sanctioned_load IS NOT NULL 
        AND TRIM(sanctioned_load) <> ''
        AND sanctioned_load REGEXP '^[0-9]*\\\\.?[0-9]+$'
      GROUP BY CAST(sanctioned_load AS DECIMAL(10,3))
      ORDER BY num_val
    `,leadParams),
  ]);

  const hierarchyMap = new Map();
  for (const u of [...people, ...chainUsers]) {
    if (u && u.id != null && !hierarchyMap.has(Number(u.id))) {
      hierarchyMap.set(Number(u.id), u);
    }
  }
  const hierarchyUsers = [...hierarchyMap.values()].sort((a, b) => (a.role_rank - b.role_rank) || String(a.name || '').localeCompare(String(b.name || '')));

  const cleanLoads = Array.from(new Set(sanctionedLoads.map((x) => String(Number(x.num_val))))).map((val) => ({
    value: val,
    label: `${val} kW`,
  }));
  res.json({
    owners:people,
    circles:hierarchyUsers.filter(x=>x.role_code==='DISTRICT_DISTRIBUTOR'),
    divisions:hierarchyUsers.filter(x=>x.role_code==='DEALER'),
    subDivisions:hierarchyUsers.filter(x=>x.role_code==='RM'),
    supervisors:hierarchyUsers.filter(x=>x.role_code==='SUPERVISOR'),
    installers:people.filter(x=>x.role_code==='INSTALLER'),
    bankers:people.filter(x=>x.role_code==='BANKER'),
    applications:applications.map(x=>x.value),
    sanctionedLoads:cleanLoads,
    steps:WORKFLOW_STAGES,
    lockedHierarchy,
  });
}));

router.get('/sample-options', authorize('leads.view'), asyncHandler(async(_req,res)=>{
  const [
    [states],
    [districts],
    [cities],
    [discoms],
    [paymentModes],
    [bankers],
    [installers],
  ] = await Promise.all([
    pool.query(`
      SELECT DISTINCT s.name FROM geographic_states s
      LEFT JOIN served_geographies sg ON sg.type='state' AND sg.source_id=s.id
      WHERE COALESCE(sg.is_active,1)=1 ORDER BY s.name
    `),
    pool.query(`
      SELECT DISTINCT d.name FROM geographic_districts d
      LEFT JOIN served_geographies ds ON ds.type='district' AND ds.source_id=d.id
      LEFT JOIN served_geographies ss ON ss.type='state' AND ss.source_id=d.state_id
      WHERE COALESCE(ds.is_active,1)=1 AND COALESCE(ss.is_active,1)=1 ORDER BY d.name
    `),
    pool.query(`
      SELECT DISTINCT c.name FROM geographic_cities c
      JOIN geographic_districts d ON d.id=c.district_id
      LEFT JOIN served_geographies ds ON ds.type='district' AND ds.source_id=d.id
      LEFT JOIN served_geographies ss ON ss.type='state' AND ss.source_id=d.state_id
      WHERE COALESCE(ds.is_active,1)=1 AND COALESCE(ss.is_active,1)=1 ORDER BY c.name
    `),
    pool.query('SELECT id, name, short_name FROM discoms WHERE is_active=1 ORDER BY id'),
    pool.query('SELECT name FROM payment_modes WHERE is_active=1 ORDER BY sort_order, name'),
    pool.query("SELECT u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='BANKER' AND u.status='active' AND u.deleted_at IS NULL ORDER BY u.name"),
    pool.query("SELECT u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='INSTALLER' AND u.status='active' AND u.deleted_at IS NULL ORDER BY u.name"),
  ]);

  res.json({
    states: states.map((s) => s.name).filter(Boolean),
    districts: districts.map((d) => d.name).filter(Boolean),
    cities: cities.map((c) => c.name).filter(Boolean),
    discoms: discoms.map((d) => d.short_name ? `${d.short_name} - ${d.name}` : d.name).filter(Boolean),
    paymentModes: paymentModes.map((p) => p.name).filter(Boolean),
    bankers: bankers.map((b) => b.name).filter(Boolean),
    installers: installers.map((i) => i.name).filter(Boolean),
  });
}));

router.get('/update-data-export', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);
  if (!hasFullScope && !visibleUsers.length) return res.json({ items: [] });

  const scopeClause = hasFullScope
    ? ''
    : `AND (l.lead_owner_id IN (${visibleUsers.map(()=>'?').join(',')}) OR l.added_by IN (${visibleUsers.map(()=>'?').join(',')}) OR l.assigned_to_id IN (${visibleUsers.map(()=>'?').join(',')}) OR l.supervisor_id IN (${visibleUsers.map(()=>'?').join(',')}))`;
  const scopeParams = hasFullScope ? [] : [...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers];

  const [rows] = await pool.query(
    `SELECT
       l.id, l.consumer_no, l.new_meter_no, l.name, l.father_name, l.phone, l.email, l.gender, l.address,
       gs.name AS state_name, gd.name AS district_name, gc.name AS city_name,
       l.sub_district, l.zip_code, l.zone, l.circle, l.division, l.feeder_name,
       l.roof_area_sqft, l.roof_ownership, l.registered_under_mrc,
       disc.name AS discom_name, disc.short_name AS discom_short_name,
       l.support_capacity, l.bank_loan_required, l.status_on_pm_portal,
       DATE_FORMAT(l.next_follow_up, '%Y-%m-%d') AS next_follow_up,
       l.admin_message,
       l.latitude, l.longitude,
       ldp.aadhaar_number, ldp.pan_number, ldp.electricity_number,
       ldp.account_no AS doc_account_no, ldp.ifsc_code AS doc_ifsc_code,
       ldp.bank_name AS doc_bank_name, ldp.branch_name AS doc_branch_name,
       lqp.document_verified, lqp.document_updated_pm, lqp.document_updated_cm, lqp.bank_loan_processed,
       DATE_FORMAT(lqp.feasibility_approval_date, '%Y-%m-%d') AS feasibility_approval_date,
       COALESCE(lqp.sanctioned_load, l.sanctioned_load) AS sanctioned_load,
       lqp.sub_division AS qualified_sub_division,
       COALESCE(lqp.approved_capacity, l.applied_capacity) AS approved_capacity,
       COALESCE(lqp.application_number, l.application_number) AS application_number,
       lqp.discom_user_id,
       COALESCE(lqp.project_cost, l.project_cost) AS project_cost,
       lqp.pm_subsidy_amount, lqp.cm_subsidy_amount,
       lqp.pm_subsidy_eligible, lqp.cm_subsidy_eligible, lqp.pm_subsidy_verified, lqp.cm_subsidy_verified,
       bnk.name AS banker_name,
       COALESCE(lqp.jan_samarth_id, l.jan_samarth_id) AS jan_samarth_id,
       COALESCE(lqp.jan_samarth_bank, l.jan_samarth_bank) AS jan_samarth_bank,
       l.jan_samarth_branch, l.jan_samarth_ifsc,
       l.subsidy_account_holder, l.subsidy_account_no, l.subsidy_ifsc, l.subsidy_branch, l.subsidy_bank,
       l.loan_account_holder, l.loan_account_no, l.loan_ifsc, l.loan_branch, l.loan_bank,
       inst.name AS installer_name,
       DATE_FORMAT(COALESCE(lid.installation_date, l.installation_date), '%Y-%m-%d') AS installation_date,
       COALESCE(lid.existing_installed_capacity, l.existing_installed_capacity) AS existing_installed_capacity,
       lid.inverter_manufacturer, lid.inverter_capacity, lid.inverter_quantity, lid.inverter_total_capacity,
       lid.pv_manufacturer, lid.pv_capacity, lid.pv_quantity, lid.pv_total_capacity,
       lid.latitude AS inst_latitude, lid.longitude AS inst_longitude,
       COALESCE(lid.net_meter_no, l.net_meter_no) AS net_meter_no,
       COALESCE(lid.solar_meter_no, l.solar_meter_no) AS solar_meter_no,
       l.net_phase, l.solar_phase, l.net_make_of, l.solar_make_of,
       DATE_FORMAT(l.pm_subsidy_approval_date, '%Y-%m-%d') AS pm_subsidy_approval_date,
       DATE_FORMAT(l.cm_subsidy_approval_date, '%Y-%m-%d') AS cm_subsidy_approval_date,
       DATE_FORMAT(l.subsidy_approval_date, '%Y-%m-%d') AS subsidy_approval_date
     FROM leads l
     LEFT JOIN geographic_states gs ON gs.id = l.state_id
     LEFT JOIN geographic_districts gd ON gd.id = l.district_id
     LEFT JOIN geographic_cities gc ON gc.id = l.city_id
     LEFT JOIN discoms disc ON disc.id = l.discom_id
     LEFT JOIN lead_document_profiles ldp ON ldp.lead_id = l.id
     LEFT JOIN lead_qualified_profiles lqp ON lqp.lead_id = l.id
     LEFT JOIN lead_installation_details lid ON lid.lead_id = l.id
     LEFT JOIN users bnk ON bnk.id = l.banker_id
     LEFT JOIN users inst ON inst.id = COALESCE(lid.installer_id, l.installer_id)
     WHERE l.deleted_at IS NULL ${scopeClause}
     ORDER BY l.id ASC`,
    scopeParams
  );

  if (!rows.length) return res.json({ items: [] });

  const leadIds = rows.map((r) => r.id);
  const placeholders = leadIds.map(() => '?').join(',');

  const [[progressRows], [paymentRows], [serialRows]] = await Promise.all([
    pool.query(`SELECT lead_id, stage_key, status, note FROM lead_workflow_progress WHERE lead_id IN (${placeholders})`, leadIds),
    pool.query(
      `SELECT lp.lead_id, pm.name AS payment_mode, lp.amount, lp.transaction_id,
              DATE_FORMAT(lp.payment_date, '%Y-%m-%d') AS payment_date, lp.description
       FROM lead_payments lp
       LEFT JOIN payment_modes pm ON pm.id = lp.payment_mode_id
       WHERE lp.lead_id IN (${placeholders})
       ORDER BY lp.id ASC`,
      leadIds
    ),
    pool.query(
      `SELECT ps.lead_id, ps.serial_no, p.name AS product_name, c.name AS category_name, c.code AS category_code
       FROM product_serials ps
       LEFT JOIN products p ON p.id = ps.product_id
       LEFT JOIN product_categories c ON c.id = COALESCE(ps.category_id, p.category_id)
       WHERE ps.lead_id IN (${placeholders})
       ORDER BY ps.id ASC`,
      leadIds
    ),
  ]);

  const progressMap = new Map();
  for (const pr of progressRows) {
    if (!progressMap.has(pr.lead_id)) progressMap.set(pr.lead_id, {});
    progressMap.get(pr.lead_id)[pr.stage_key] = { status: pr.status || 'pending', note: pr.note || '' };
  }

  const paymentMap = new Map();
  for (const pm of paymentRows) {
    const existing = paymentMap.get(pm.lead_id) || { totalAmount: 0, mode: '', txn: '', date: '', desc: '' };
    existing.totalAmount += Number(pm.amount || 0);
    if (pm.payment_mode) existing.mode = pm.payment_mode;
    if (pm.transaction_id) existing.txn = pm.transaction_id;
    if (pm.payment_date) existing.date = pm.payment_date;
    if (pm.description) existing.desc = pm.description;
    paymentMap.set(pm.lead_id, existing);
  }

  const serialMap = new Map();
  for (const sr of serialRows) {
    if (!serialMap.has(sr.lead_id)) serialMap.set(sr.lead_id, { inverter: [], pv: [] });
    const entry = serialMap.get(sr.lead_id);
    if (isInverterSerial(sr)) entry.inverter.push(sr.serial_no);
    else if (isPvSerial(sr)) entry.pv.push(sr.serial_no);
  }

  const toYesNo = (val) => (val === null || val === undefined ? '' : (Number(val) ? 'YES' : 'NO'));

  const items = rows.map((r) => {
    const prog = progressMap.get(r.id) || {};
    const pay = paymentMap.get(r.id);
    const ser = serialMap.get(r.id);
    const stageObj = {};
    for (const s of WORKFLOW_STAGES) {
      stageObj[`stage_${s.key}_status`] = prog[s.key]?.status || 'pending';
      stageObj[`stage_${s.key}_note`] = prog[s.key]?.note || '';
    }

    return {
      consumer_no: r.consumer_no || '',
      new_meter_no: r.new_meter_no || '',
      name: r.name || '',
      father_name: r.father_name || '',
      phone: r.phone || '',
      email: r.email || '',
      gender: r.gender || '',
      address: r.address || '',
      state: r.state_name || '',
      district: r.district_name || '',
      city: r.city_name || '',
      sub_district: r.sub_district || '',
      zip_code: r.zip_code || '',
      zone: r.zone || '',
      circle: r.circle || '',
      division: r.division || '',
      feeder_name: r.feeder_name || '',
      roof_area_sqft: r.roof_area_sqft || '',
      roof_ownership: r.roof_ownership || '',
      registered_under_mrc: r.registered_under_mrc || '',
      discom_name: r.discom_short_name ? `${r.discom_short_name} - ${r.discom_name}` : (r.discom_name || ''),
      support_capacity: r.support_capacity ?? '',
      bank_loan_required: r.bank_loan_required || '',
      status_on_pm_portal: r.status_on_pm_portal || '',
      next_follow_up: r.next_follow_up || '',
      admin_message: r.admin_message || '',
      aadhaar_number: r.aadhaar_number || '',
      pan_number: r.pan_number || '',
      electricity_number: r.electricity_number || '',
      doc_account_no: r.doc_account_no || '',
      doc_ifsc_code: r.doc_ifsc_code || '',
      doc_bank_name: r.doc_bank_name || '',
      doc_branch_name: r.doc_branch_name || '',
      latitude: r.latitude ?? '',
      longitude: r.longitude ?? '',
      document_verified: toYesNo(r.document_verified),
      document_updated_pm: toYesNo(r.document_updated_pm),
      document_updated_cm: toYesNo(r.document_updated_cm),
      bank_loan_processed: toYesNo(r.bank_loan_processed),
      feasibility_approval_date: r.feasibility_approval_date || '',
      sanctioned_load: r.sanctioned_load || '',
      qualified_sub_division: r.qualified_sub_division || '',
      approved_capacity: r.approved_capacity || '',
      application_number: r.application_number || '',
      discom_user_id: r.discom_user_id || '',
      project_cost: r.project_cost ?? '',
      pm_subsidy_amount: r.pm_subsidy_amount ?? '',
      cm_subsidy_amount: r.cm_subsidy_amount ?? '',
      banker_name: r.banker_name || '',
      jan_samarth_id: r.jan_samarth_id || '',
      jan_samarth_bank: r.jan_samarth_bank || '',
      jan_samarth_branch: r.jan_samarth_branch || '',
      jan_samarth_ifsc: r.jan_samarth_ifsc || '',
      subsidy_account_holder: r.subsidy_account_holder || '',
      subsidy_account_no: r.subsidy_account_no || '',
      subsidy_ifsc: r.subsidy_ifsc || '',
      subsidy_branch: r.subsidy_branch || '',
      subsidy_bank: r.subsidy_bank || '',
      loan_account_holder: r.loan_account_holder || '',
      loan_account_no: r.loan_account_no || '',
      loan_ifsc: r.loan_ifsc || '',
      loan_branch: r.loan_branch || '',
      loan_bank: r.loan_bank || '',
      payment_mode: pay?.mode || '',
      payment_amount: pay ? pay.totalAmount : '',
      payment_transaction_id: pay?.txn || '',
      payment_date: pay?.date || '',
      payment_description: pay?.desc || '',
      installer_name: r.installer_name || '',
      installation_date: r.installation_date || '',
      existing_installed_capacity: r.existing_installed_capacity ?? '',
      inverter_manufacturer: r.inverter_manufacturer || '',
      inverter_capacity: r.inverter_capacity ?? '',
      inverter_quantity: r.inverter_quantity ?? '',
      inverter_total_capacity: r.inverter_total_capacity ?? '',
      inverter_serial_numbers: ser?.inverter?.join(', ') || '',
      pv_manufacturer: r.pv_manufacturer || '',
      pv_capacity: r.pv_capacity ?? '',
      pv_quantity: r.pv_quantity ?? '',
      pv_total_capacity: r.pv_total_capacity ?? '',
      pv_serial_numbers: ser?.pv?.join(', ') || '',
      installation_latitude: r.inst_latitude ?? '',
      installation_longitude: r.inst_longitude ?? '',
      net_meter_no: r.net_meter_no || '',
      solar_meter_no: r.solar_meter_no || '',
      net_phase: r.net_phase || '',
      solar_phase: r.solar_phase || '',
      net_make_of: r.net_make_of || '',
      solar_make_of: r.solar_make_of || '',
      pm_subsidy_eligible: toYesNo(r.pm_subsidy_eligible),
      cm_subsidy_eligible: toYesNo(r.cm_subsidy_eligible),
      pm_subsidy_verified: toYesNo(r.pm_subsidy_verified),
      cm_subsidy_verified: toYesNo(r.cm_subsidy_verified),
      pm_subsidy_approval_date: r.pm_subsidy_approval_date || '',
      cm_subsidy_approval_date: r.cm_subsidy_approval_date || '',
      subsidy_approval_date: r.subsidy_approval_date || '',
      ...stageObj,
    };
  });

  res.json({ items });
}));

const parseBulkExcelDate = (val) => {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && val > 20000 && val < 80000) {
    const utcDays = Math.floor(val - 25569);
    const d = new Date(utcDays * 86400 * 1000);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const [, dd, mm, yyyy] = dmy;
    return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }
  return null;
};

const parseBulkYesNoFlag = (val) => {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const s = String(val).trim().toLowerCase();
  if (['yes', 'y', '1', 'true'].includes(s)) return 1;
  if (['no', 'n', '0', 'false'].includes(s)) return 0;
  return null;
};

const cleanKNo = (val) => String(val ?? '').trim().replace(/^['"]+|['"]+$/g, '');

router.post('/update-data/preview', authorize('leads.view'), asyncHandler(async (req, res) => {
  const inputRows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!inputRows.length) return res.status(422).json({ message: 'No rows provided in Excel' });

  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleIds = hasFullScope ? null : new Set(await visibleLeadIds(req.user));

  const kNos = Array.from(
    new Set(
      inputRows
        .map((r) => cleanKNo(r.consumerNo))
        .filter(Boolean),
    ),
  );

  const leadByKNo = new Map();
  if (kNos.length > 0) {
    const variants = Array.from(new Set([...kNos, ...kNos.map((k) => `'${k}`)]));
    const variantPlaceholders = variants.map(() => '?').join(',');
    const kNoPlaceholders = kNos.map(() => '?').join(',');
    const [existingLeads] = await pool.query(
      `SELECT l.id, l.name, l.phone, l.consumer_no, l.approval_status, l.lifecycle_status,
              gs.name AS state_name, gd.name AS district_name
       FROM leads l
       LEFT JOIN geographic_states gs ON gs.id = l.state_id
       LEFT JOIN geographic_districts gd ON gd.id = l.district_id
       WHERE l.deleted_at IS NULL AND (l.consumer_no IN (${variantPlaceholders}) OR TRIM(LEADING CHAR(39) FROM l.consumer_no) IN (${kNoPlaceholders}))
       ORDER BY l.id ASC`,
      [...variants, ...kNos],
    );
    for (const lead of existingLeads) {
      const key = cleanKNo(lead.consumer_no).toUpperCase();
      if (key && !leadByKNo.has(key)) {
        leadByKNo.set(key, lead);
      }
    }
  }

  const seenInFile = new Set();
  const items = [];
  let toUpdate = 0;
  let toCreate = 0;
  let invalid = 0;

  for (let i = 0; i < inputRows.length; i++) {
    const r = inputRows[i];
    const rowNumber = Number(r.rowNumber || i + 2);
    const kNo = cleanKNo(r.consumerNo);
    const data = r.data && typeof r.data === 'object' ? r.data : {};
    const fieldKeys = Object.keys(data).filter((k) => data[k] !== undefined && data[k] !== null && String(data[k]).trim() !== '');

    if (!kNo) {
      invalid++;
      items.push({
        rowNumber,
        consumerNo: '',
        action: 'invalid',
        reason: 'Missing K. No. (Consumer No.)',
        name: data.name || '',
        phone: data.phone || '',
        fieldsCount: fieldKeys.length,
        data,
      });
      continue;
    }

    const upperKey = kNo.toUpperCase();
    const isDuplicateInFile = seenInFile.has(upperKey);
    seenInFile.add(upperKey);

    const matched = leadByKNo.get(upperKey);
    if (matched) {
      if (visibleIds && !visibleIds.has(matched.id)) {
        invalid++;
        items.push({
          rowNumber,
          consumerNo: kNo,
          action: 'invalid',
          reason: 'Matched lead is outside your hierarchy scope',
          name: matched.name,
          phone: matched.phone,
          leadId: matched.id,
          fieldsCount: fieldKeys.length,
          data,
        });
        continue;
      }
      toUpdate++;
      items.push({
        rowNumber,
        consumerNo: kNo,
        action: 'update',
        leadId: matched.id,
        existingName: matched.name,
        existingPhone: matched.phone,
        location: [matched.district_name, matched.state_name].filter(Boolean).join(', '),
        approvalStatus: matched.approval_status,
        isDuplicateInFile,
        fieldsCount: fieldKeys.length,
        data,
      });
    } else {
      toCreate++;
      items.push({
        rowNumber,
        consumerNo: kNo,
        action: 'create',
        name: data.name || `Consumer ${kNo}`,
        phone: String(data.phone || '').replace(/\D/g, '').slice(-10),
        approvalStatus: 'pending',
        isDuplicateInFile,
        fieldsCount: fieldKeys.length,
        data,
      });
    }
  }

  res.json({
    summary: { total: items.length, toUpdate, toCreate, invalid },
    items,
  });
}));

router.post('/update-data/apply', authorize('leads.view'), asyncHandler(async (req, res) => {
  const inputRows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!inputRows.length) return res.status(422).json({ message: 'No rows to process' });

  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleIds = hasFullScope ? null : new Set(await visibleLeadIds(req.user));

  // Preload master lookup maps once
  const [
    [states],
    [districts],
    [cities],
    [discoms],
    [paymentModes],
    [bankers],
    [installers],
  ] = await Promise.all([
    pool.query('SELECT id, name FROM geographic_states'),
    pool.query('SELECT id, state_id, name FROM geographic_districts'),
    pool.query('SELECT id, district_id, name FROM geographic_cities'),
    pool.query('SELECT id, name, short_name FROM discoms'),
    pool.query('SELECT id, name FROM payment_modes'),
    pool.query("SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='BANKER' AND u.deleted_at IS NULL"),
    pool.query("SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='INSTALLER' AND u.deleted_at IS NULL"),
  ]);

  const stateMap = new Map(states.map((s) => [String(s.name).trim().toLowerCase(), s.id]));
  const districtMap = new Map(districts.map((d) => [String(d.name).trim().toLowerCase(), d.id]));
  const cityMap = new Map(cities.map((c) => [String(c.name).trim().toLowerCase(), c.id]));
  const discomMap = new Map();
  for (const d of discoms) {
    if (d.name) discomMap.set(String(d.name).trim().toLowerCase(), d.id);
    if (d.short_name) {
      discomMap.set(String(d.short_name).trim().toLowerCase(), d.id);
      if (d.name) discomMap.set(`${d.short_name} - ${d.name}`.trim().toLowerCase(), d.id);
    }
  }
  const paymentModeMap = new Map(paymentModes.map((p) => [String(p.name).trim().toLowerCase(), p.id]));
  const bankerMap = new Map(bankers.map((b) => [String(b.name).trim().toLowerCase(), b.id]));
  const installerMap = new Map(installers.map((i) => [String(i.name).trim().toLowerCase(), i.id]));

  const validStageSet = new Set(WORKFLOW_STAGES.map((s) => s.key));
  const validStatuses = new Set(['new', 'pending', 'in_progress', 'completed', 'rejected']);

  const connection = await pool.getConnection();
  let updatedCount = 0;
  let createdCount = 0;
  let skippedCount = 0;
  const errors = [];

  try {
    await connection.beginTransaction();

    for (let i = 0; i < inputRows.length; i++) {
      const row = inputRows[i];
      const rowNumber = Number(row.rowNumber || i + 2);
      const kNo = cleanKNo(row.consumerNo);
      const data = row.data && typeof row.data === 'object' ? row.data : {};

      if (!kNo) {
        skippedCount++;
        continue;
      }

      const hasVal = (k) => data[k] !== undefined && data[k] !== null && String(data[k]).trim() !== '';
      const strVal = (k, max = 255) => (hasVal(k) ? String(data[k]).trim().slice(0, max) : null);
      const numVal = (k) => {
        if (!hasVal(k)) return null;
        const n = Number(String(data[k]).replace(/,/g, '').trim());
        return Number.isFinite(n) ? n : null;
      };

      try {
        // Check if K. No. already exists in leads
        const [[existingLead]] = await connection.query(
          `SELECT id FROM leads WHERE deleted_at IS NULL AND (consumer_no = ? OR consumer_no = ? OR TRIM(LEADING CHAR(39) FROM consumer_no) = ?) ORDER BY id ASC LIMIT 1 FOR UPDATE`,
          [kNo, `'${kNo}`, kNo],
        );

        let leadId = existingLead?.id || null;
        const isExisting = Boolean(leadId);

        if (isExisting && visibleIds && !visibleIds.has(leadId)) {
          errors.push({ rowNumber, consumerNo: kNo, message: 'Lead is outside your hierarchy scope' });
          skippedCount++;
          continue;
        }

        // Map fields for `leads` table
        const leadUpdates = {};
        if (hasVal('name')) leadUpdates.name = strVal('name', 255);
        if (hasVal('father_name')) leadUpdates.father_name = strVal('father_name', 255);
        if (hasVal('phone')) {
          const cleanPhone = String(data.phone).replace(/\D/g, '').slice(-10);
          if (cleanPhone) leadUpdates.phone = cleanPhone;
        }
        if (hasVal('email')) leadUpdates.email = strVal('email', 255);
        if (hasVal('gender')) {
          const g = strVal('gender', 20).toLowerCase();
          if (['male', 'female', 'other'].includes(g)) leadUpdates.gender = g;
        }
        if (hasVal('address')) leadUpdates.address = String(data.address).trim();
        if (hasVal('state')) {
          const sid = stateMap.get(String(data.state).trim().toLowerCase());
          if (sid) leadUpdates.state_id = sid;
        }
        if (hasVal('district')) {
          const did = districtMap.get(String(data.district).trim().toLowerCase());
          if (did) leadUpdates.district_id = did;
        }
        if (hasVal('city')) {
          const cid = cityMap.get(String(data.city).trim().toLowerCase());
          if (cid) leadUpdates.city_id = cid;
        }
        if (hasVal('sub_district')) leadUpdates.sub_district = strVal('sub_district', 255);
        if (hasVal('zip_code')) leadUpdates.zip_code = strVal('zip_code', 10);
        if (hasVal('zone')) leadUpdates.zone = strVal('zone', 100);
        if (hasVal('circle')) leadUpdates.circle = strVal('circle', 100);
        if (hasVal('division')) leadUpdates.division = strVal('division', 100);
        if (hasVal('feeder_name')) leadUpdates.feeder_name = strVal('feeder_name', 150);
        if (hasVal('new_meter_no')) leadUpdates.new_meter_no = strVal('new_meter_no', 100);
        if (hasVal('roof_area_sqft')) leadUpdates.roof_area_sqft = strVal('roof_area_sqft', 100);
        if (hasVal('roof_ownership')) leadUpdates.roof_ownership = strVal('roof_ownership', 150);
        if (hasVal('registered_under_mrc')) {
          const mrc = parseBulkYesNoFlag(data.registered_under_mrc);
          leadUpdates.registered_under_mrc = mrc === 1 ? 'YES' : (mrc === 0 ? 'NO' : strVal('registered_under_mrc', 20));
        }
        if (hasVal('discom_name')) {
          const discId = discomMap.get(String(data.discom_name).trim().toLowerCase());
          if (discId) leadUpdates.discom_id = discId;
        }
        if (hasVal('support_capacity')) {
          const sc = numVal('support_capacity');
          if (sc !== null) leadUpdates.support_capacity = sc;
        }
        if (hasVal('bank_loan_required')) {
          const blr = parseBulkYesNoFlag(data.bank_loan_required);
          if (blr !== null) leadUpdates.bank_loan_required = blr === 1 ? 'yes' : 'no';
        }
        if (hasVal('status_on_pm_portal')) leadUpdates.status_on_pm_portal = strVal('status_on_pm_portal', 255);
        if (hasVal('next_follow_up')) {
          const nfu = parseBulkExcelDate(data.next_follow_up);
          if (nfu) leadUpdates.next_follow_up = `${nfu} 10:00:00`;
        }
        if (hasVal('admin_message')) leadUpdates.admin_message = String(data.admin_message).trim();
        if (hasVal('latitude')) {
          const lat = numVal('latitude');
          if (lat !== null) leadUpdates.latitude = lat;
        }
        if (hasVal('longitude')) {
          const lng = numVal('longitude');
          if (lng !== null) leadUpdates.longitude = lng;
        }
        if (hasVal('sanctioned_load')) leadUpdates.sanctioned_load = strVal('sanctioned_load', 255);
        if (hasVal('approved_capacity')) leadUpdates.applied_capacity = strVal('approved_capacity', 255);
        if (hasVal('application_number')) leadUpdates.application_number = strVal('application_number', 255);
        if (hasVal('project_cost')) {
          const pc = numVal('project_cost');
          if (pc !== null) leadUpdates.project_cost = pc;
        }
        if (hasVal('banker_name')) {
          const bid = bankerMap.get(String(data.banker_name).trim().toLowerCase()) || (Number.isInteger(Number(data.banker_name)) ? Number(data.banker_name) : null);
          if (bid) leadUpdates.banker_id = bid;
        }
        if (hasVal('jan_samarth_id')) leadUpdates.jan_samarth_id = strVal('jan_samarth_id', 255);
        if (hasVal('jan_samarth_bank')) leadUpdates.jan_samarth_bank = strVal('jan_samarth_bank', 255);
        if (hasVal('jan_samarth_branch')) leadUpdates.jan_samarth_branch = strVal('jan_samarth_branch', 255);
        if (hasVal('jan_samarth_ifsc')) leadUpdates.jan_samarth_ifsc = strVal('jan_samarth_ifsc', 255);
        if (hasVal('subsidy_account_holder')) leadUpdates.subsidy_account_holder = strVal('subsidy_account_holder', 255);
        if (hasVal('subsidy_account_no')) leadUpdates.subsidy_account_no = strVal('subsidy_account_no', 255);
        if (hasVal('subsidy_ifsc')) leadUpdates.subsidy_ifsc = strVal('subsidy_ifsc', 255);
        if (hasVal('subsidy_branch')) leadUpdates.subsidy_branch = strVal('subsidy_branch', 255);
        if (hasVal('subsidy_bank')) leadUpdates.subsidy_bank = strVal('subsidy_bank', 255);
        if (hasVal('loan_account_holder')) leadUpdates.loan_account_holder = strVal('loan_account_holder', 255);
        if (hasVal('loan_account_no')) leadUpdates.loan_account_no = strVal('loan_account_no', 255);
        if (hasVal('loan_ifsc')) leadUpdates.loan_ifsc = strVal('loan_ifsc', 255);
        if (hasVal('loan_branch')) leadUpdates.loan_branch = strVal('loan_branch', 255);
        if (hasVal('loan_bank')) leadUpdates.loan_bank = strVal('loan_bank', 255);
        if (hasVal('installer_name')) {
          const iid = installerMap.get(String(data.installer_name).trim().toLowerCase()) || (Number.isInteger(Number(data.installer_name)) ? Number(data.installer_name) : null);
          if (iid) leadUpdates.installer_id = iid;
        }
        if (hasVal('installation_date')) {
          const idate = parseBulkExcelDate(data.installation_date);
          if (idate) leadUpdates.installation_date = idate;
        }
        if (hasVal('existing_installed_capacity')) {
          const eic = numVal('existing_installed_capacity');
          if (eic !== null) leadUpdates.existing_installed_capacity = eic;
        }
        if (hasVal('net_meter_no')) leadUpdates.net_meter_no = strVal('net_meter_no', 100);
        if (hasVal('solar_meter_no')) leadUpdates.solar_meter_no = strVal('solar_meter_no', 100);
        if (hasVal('net_phase')) leadUpdates.net_phase = strVal('net_phase', 50);
        if (hasVal('solar_phase')) leadUpdates.solar_phase = strVal('solar_phase', 50);
        if (hasVal('net_make_of')) leadUpdates.net_make_of = strVal('net_make_of', 100);
        if (hasVal('solar_make_of')) leadUpdates.solar_make_of = strVal('solar_make_of', 100);
        if (hasVal('pm_subsidy_approval_date')) {
          const d = parseBulkExcelDate(data.pm_subsidy_approval_date);
          if (d) leadUpdates.pm_subsidy_approval_date = d;
        }
        if (hasVal('cm_subsidy_approval_date')) {
          const d = parseBulkExcelDate(data.cm_subsidy_approval_date);
          if (d) leadUpdates.cm_subsidy_approval_date = d;
        }
        if (hasVal('subsidy_approval_date')) {
          const d = parseBulkExcelDate(data.subsidy_approval_date);
          if (d) leadUpdates.subsidy_approval_date = d;
        }

        if (isExisting) {
          // UPDATE existing lead (never create a new row)
          const updateEntries = Object.entries(leadUpdates);
          if (updateEntries.length > 0) {
            const setClause = updateEntries.map(([col]) => `${col} = ?`).join(', ');
            await connection.query(
              `UPDATE leads SET ${setClause}, updated_at = NOW() WHERE id = ?`,
              [...updateEntries.map(([, val]) => val), leadId],
            );
          }
          updatedCount++;
        } else {
          // CREATE new lead with approval_status = 'pending' so it shows in Leads for Approval
          const insertData = {
            public_id: crypto.randomUUID(),
            consumer_no: kNo,
            name: leadUpdates.name || `Consumer ${kNo}`,
            phone: leadUpdates.phone || '',
            lead_owner_id: req.user.id,
            added_by: req.user.id,
            conversion_status: 'lead',
            approval_status: 'pending',
            lifecycle_status: 'open',
            join_as: 'Lead',
            ...leadUpdates,
          };
          const cols = Object.keys(insertData);
          const [created] = await connection.query(
            `INSERT INTO leads (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            cols.map((c) => insertData[c]),
          );
          leadId = created.insertId;
          createdCount++;
        }

        // Upsert lead_document_profiles if any document profile fields present
        const docCols = {};
        if (hasVal('aadhaar_number')) docCols.aadhaar_number = strVal('aadhaar_number', 12);
        if (hasVal('pan_number')) docCols.pan_number = strVal('pan_number', 10);
        if (hasVal('electricity_number')) docCols.electricity_number = strVal('electricity_number', 15);
        if (hasVal('doc_account_no')) docCols.account_no = strVal('doc_account_no', 20);
        if (hasVal('doc_ifsc_code')) docCols.ifsc_code = strVal('doc_ifsc_code', 11);
        if (hasVal('doc_bank_name')) docCols.bank_name = strVal('doc_bank_name', 50);
        if (hasVal('doc_branch_name')) docCols.branch_name = strVal('doc_branch_name', 50);

        if (Object.keys(docCols).length > 0) {
          docCols.updated_by = req.user.id;
          const cols = ['lead_id', ...Object.keys(docCols)];
          const vals = [leadId, ...Object.values(docCols)];
          const upd = Object.keys(docCols).map((c) => `${c}=VALUES(${c})`).join(', ');
          await connection.query(
            `INSERT INTO lead_document_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON DUPLICATE KEY UPDATE ${upd}`,
            vals,
          );
        }

        // Upsert lead_qualified_profiles if any qualified/subsidy fields present
        const qualCols = {};
        if (hasVal('document_verified')) { const v = parseBulkYesNoFlag(data.document_verified); if (v !== null) qualCols.document_verified = v; }
        if (hasVal('document_updated_pm')) { const v = parseBulkYesNoFlag(data.document_updated_pm); if (v !== null) qualCols.document_updated_pm = v; }
        if (hasVal('document_updated_cm')) { const v = parseBulkYesNoFlag(data.document_updated_cm); if (v !== null) qualCols.document_updated_cm = v; }
        if (hasVal('bank_loan_processed')) { const v = parseBulkYesNoFlag(data.bank_loan_processed); if (v !== null) qualCols.bank_loan_processed = v; }
        if (hasVal('feasibility_approval_date')) { const d = parseBulkExcelDate(data.feasibility_approval_date); if (d) qualCols.feasibility_approval_date = d; }
        if (hasVal('sanctioned_load')) { const n = numVal('sanctioned_load'); if (n !== null) qualCols.sanctioned_load = n; }
        if (hasVal('qualified_sub_division')) qualCols.sub_division = strVal('qualified_sub_division', 255);
        if (hasVal('approved_capacity')) { const n = numVal('approved_capacity'); if (n !== null) qualCols.approved_capacity = n; }
        if (hasVal('application_number')) qualCols.application_number = strVal('application_number', 100);
        if (hasVal('discom_user_id')) qualCols.discom_user_id = strVal('discom_user_id', 100);
        if (hasVal('jan_samarth_id')) qualCols.jan_samarth_id = strVal('jan_samarth_id', 150);
        if (hasVal('jan_samarth_bank')) qualCols.jan_samarth_bank = strVal('jan_samarth_bank', 255);
        if (hasVal('project_cost')) { const n = numVal('project_cost'); if (n !== null) qualCols.project_cost = n; }
        if (hasVal('pm_subsidy_amount')) { const n = numVal('pm_subsidy_amount'); if (n !== null) qualCols.pm_subsidy_amount = n; }
        if (hasVal('cm_subsidy_amount')) { const n = numVal('cm_subsidy_amount'); if (n !== null) qualCols.cm_subsidy_amount = n; }
        if (hasVal('pm_subsidy_eligible')) { const v = parseBulkYesNoFlag(data.pm_subsidy_eligible); if (v !== null) qualCols.pm_subsidy_eligible = v; }
        if (hasVal('cm_subsidy_eligible')) { const v = parseBulkYesNoFlag(data.cm_subsidy_eligible); if (v !== null) qualCols.cm_subsidy_eligible = v; }
        if (hasVal('pm_subsidy_verified')) { const v = parseBulkYesNoFlag(data.pm_subsidy_verified); if (v !== null) qualCols.pm_subsidy_verified = v; }
        if (hasVal('cm_subsidy_verified')) { const v = parseBulkYesNoFlag(data.cm_subsidy_verified); if (v !== null) qualCols.cm_subsidy_verified = v; }

        if (Object.keys(qualCols).length > 0) {
          qualCols.updated_by = req.user.id;
          const cols = ['lead_id', ...Object.keys(qualCols)];
          const vals = [leadId, ...Object.values(qualCols)];
          const upd = Object.keys(qualCols).map((c) => `${c}=VALUES(${c})`).join(', ');
          await connection.query(
            `INSERT INTO lead_qualified_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON DUPLICATE KEY UPDATE ${upd}`,
            vals,
          );
        }

        // Upsert lead_installation_details if any installation fields present
        const instCols = {};
        if (leadUpdates.installer_id) instCols.installer_id = leadUpdates.installer_id;
        if (leadUpdates.installation_date) instCols.installation_date = leadUpdates.installation_date;
        if (leadUpdates.existing_installed_capacity !== undefined) instCols.existing_installed_capacity = leadUpdates.existing_installed_capacity;
        if (hasVal('inverter_manufacturer')) instCols.inverter_manufacturer = strVal('inverter_manufacturer', 150);
        if (hasVal('inverter_capacity')) { const n = numVal('inverter_capacity'); if (n !== null) instCols.inverter_capacity = n; }
        if (hasVal('inverter_quantity')) { const n = numVal('inverter_quantity'); if (n !== null) instCols.inverter_quantity = Math.max(0, Math.round(n)); }
        if (hasVal('inverter_total_capacity')) { const n = numVal('inverter_total_capacity'); if (n !== null) instCols.inverter_total_capacity = n; }
        if (hasVal('pv_manufacturer')) instCols.pv_manufacturer = strVal('pv_manufacturer', 150);
        if (hasVal('pv_capacity')) { const n = numVal('pv_capacity'); if (n !== null) instCols.pv_capacity = n; }
        if (hasVal('pv_quantity')) { const n = numVal('pv_quantity'); if (n !== null) instCols.pv_quantity = Math.max(0, Math.round(n)); }
        if (hasVal('pv_total_capacity')) { const n = numVal('pv_total_capacity'); if (n !== null) instCols.pv_total_capacity = n; }
        if (hasVal('net_meter_no')) instCols.net_meter_no = strVal('net_meter_no', 100);
        if (hasVal('solar_meter_no')) instCols.solar_meter_no = strVal('solar_meter_no', 100);
        if (hasVal('installation_latitude')) { const n = numVal('installation_latitude'); if (n !== null) instCols.latitude = n; }
        if (hasVal('installation_longitude')) { const n = numVal('installation_longitude'); if (n !== null) instCols.longitude = n; }

        if (Object.keys(instCols).length > 0) {
          instCols.updated_by = req.user.id;
          const cols = ['lead_id', ...Object.keys(instCols)];
          const vals = [leadId, ...Object.values(instCols)];
          const upd = Object.keys(instCols).map((c) => `${c}=VALUES(${c})`).join(', ');
          await connection.query(
            `INSERT INTO lead_installation_details (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON DUPLICATE KEY UPDATE ${upd}`,
            vals,
          );
        }

        // Upsert payment if payment fields present
        const payAmount = numVal('payment_amount');
        if (payAmount !== null || hasVal('payment_mode') || hasVal('payment_transaction_id') || hasVal('payment_date') || hasVal('payment_description')) {
          const modeId = hasVal('payment_mode') ? (paymentModeMap.get(String(data.payment_mode).trim().toLowerCase()) || null) : null;
          const txnId = strVal('payment_transaction_id', 500);
          const pDate = parseBulkExcelDate(data.payment_date);
          const pDesc = hasVal('payment_description') ? String(data.payment_description).trim() : null;

          const [[existingPay]] = await connection.query('SELECT id, payment_mode_id, amount, transaction_id, payment_date, description FROM lead_payments WHERE lead_id = ? ORDER BY id DESC LIMIT 1', [leadId]);
          if (existingPay) {
            await connection.query(
              'UPDATE lead_payments SET payment_mode_id = COALESCE(?, payment_mode_id), amount = COALESCE(?, amount), transaction_id = COALESCE(?, transaction_id), payment_date = COALESCE(?, payment_date), description = COALESCE(?, description), updated_at = NOW() WHERE id = ?',
              [modeId, payAmount, txnId, pDate, pDesc, existingPay.id],
            );
          } else {
            await connection.query(
              'INSERT INTO lead_payments (lead_id, payment_mode_id, amount, transaction_id, payment_date, description, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
              [leadId, modeId, payAmount ?? 0, txnId, pDate, pDesc, req.user.id],
            );
          }
          await syncLeadBilling(connection, leadId);
        }

        // Upsert workflow stage statuses / notes if present
        for (const stageKey of validStageSet) {
          const statusKey = `stage_${stageKey}_status`;
          const noteKey = `stage_${stageKey}_note`;
          const rawStatus = hasVal(statusKey) ? String(data[statusKey]).trim().toLowerCase().replace(/\s+/g, '_') : null;
          const stageStatus = rawStatus && validStatuses.has(rawStatus) ? rawStatus : null;
          const stageNote = hasVal(noteKey) ? String(data[noteKey]).trim().slice(0, 1000) : null;

          if (stageStatus || stageNote !== null) {
            const [[prev]] = await connection.query('SELECT status FROM lead_workflow_progress WHERE lead_id = ? AND stage_key = ?', [leadId, stageKey]);
            const nextStatus = stageStatus || prev?.status || 'pending';
            await connection.query(
              `INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
               VALUES (?, ?, ?, ?, ?, IF(? = 'completed', NOW(), NULL))
               ON DUPLICATE KEY UPDATE
                 status = VALUES(status),
                 note = COALESCE(VALUES(note), note),
                 updated_by = VALUES(updated_by),
                 completed_at = IF(VALUES(status) = 'completed', COALESCE(completed_at, NOW()), NULL),
                 updated_at = NOW()`,
              [leadId, stageKey, nextStatus, stageNote, req.user.id, nextStatus],
            );
            if (stageStatus && prev?.status !== stageStatus) {
              await connection.query(
                'INSERT INTO lead_workflow_history (lead_id, stage_key, old_status, new_status, note, changed_by) VALUES (?, ?, ?, ?, ?, ?)',
                [leadId, stageKey, prev?.status || null, stageStatus, stageNote || 'Updated via Excel Upload', req.user.id],
              );
            }
          }
        }
      } catch (rowErr) {
        errors.push({ rowNumber, consumerNo: kNo, message: rowErr.message });
        skippedCount++;
      }
    }

    await audit(req.user.id, 'leads.bulk_update_data', 'lead', null, { updatedCount, createdCount, skippedCount }, req, connection);
    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'bulk.update_data' });

    res.json({
      success: true,
      updatedCount,
      createdCount,
      skippedCount,
      errors,
      message: `Processed successfully: ${updatedCount} updated, ${createdCount} new lead(s) created (Pending Approval).`,
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.get('/quick-search', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ items: [] });
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);
  if (!hasFullScope && !visibleUsers.length) return res.json({ items: [] });
  const isAdmin = hasFullScope;

  // Build owner scope clause
  const scopeClause = hasFullScope
    ? ''
    : `AND (l.lead_owner_id IN (${visibleUsers.map(()=>'?').join(',')}) OR l.added_by IN (${visibleUsers.map(()=>'?').join(',')}) OR l.assigned_to_id IN (${visibleUsers.map(()=>'?').join(',')}) OR l.supervisor_id IN (${visibleUsers.map(()=>'?').join(',')}))`;
  const scopeParams = hasFullScope ? [] : [...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers];

  const like = `%${q}%`;
  // Search active + trashed (admin sees trashed; non-admin only active)
  const trashedClause = isAdmin ? '' : 'AND l.deleted_at IS NULL';

  const [rows] = await pool.query(
    `SELECT l.id, l.name, l.phone, l.consumer_no, l.application_number,
            l.approval_status, l.lifecycle_status, l.conversion_status, l.deleted_at,
            l.lead_owner_id,
            COALESCE(o.name, a.name) AS owner_name,
            COALESCE(orr.name, arr.name) AS owner_role_name
     FROM leads l
     LEFT JOIN users o ON o.id = l.lead_owner_id
     LEFT JOIN roles orr ON orr.id = o.role_id
     LEFT JOIN users a ON a.id = l.added_by
     LEFT JOIN roles arr ON arr.id = a.role_id
     WHERE (l.name LIKE ? OR l.phone LIKE ? OR l.consumer_no LIKE ? OR l.application_number LIKE ?)
       ${trashedClause}
       ${scopeClause}
     ORDER BY l.deleted_at IS NOT NULL, l.id DESC
     LIMIT 10`,
    [like, like, like, like, ...scopeParams]
  );

  const computeSection = (row) => {
    if (row.deleted_at) return { label: 'Trashed', color: 'gray', path: '/leads', extra: 'trashed=1' };
    if (row.approval_status === 'pending') return { label: 'Pending Approval', color: 'orange', path: '/leads/approval', extra: '' };
    const isClosedLost = row.lifecycle_status === 'closed';
    const isClosedWon = row.lifecycle_status === 'open' && row.conversion_status === 'client';
    if (isClosedLost) return { label: 'Closed Lost', color: 'red', path: '/leads/closure', extra: '' };
    if (isClosedWon) return { label: 'Closed Won', color: 'green', path: '/users', extra: 'group=client' };
    return { label: 'Lead List', color: 'blue', path: '/leads', extra: '' };
  };

  const items = rows.map(row => {
    const section = computeSection(row);
    const searchParam = `search=${encodeURIComponent(q)}`;
    const extraParam = section.extra ? `&${section.extra}` : '';
    return {
      id: row.id,
      name: row.name,
      phone: row.phone,
      consumerNo: row.consumer_no || '',
      applicationNumber: row.application_number || '',
      leadOwnerName: row.owner_name || '',
      leadOwnerRole: row.owner_role_name || '',
      section: section.label,
      sectionColor: section.color,
      redirectUrl: `${section.path}?${searchParam}${extraParam}`,
    };
  });

  res.json({ items });
}));

router.get('/dashboard-analytics', authorize('leads.view'), asyncHandler(async (req, res) => {
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);

  if (!hasFullScope && !visibleUsers.length) {
    return res.json({
      summary: {
        totalLeads: 0,
        pendingApproval: 0,
        activeLeads: 0,
        closedLeads: 0,
        wonClients: 0,
        lostLeads: 0,
        trashedLeads: 0,
        totalAppliedCapacity: 0,
        totalSanctionedLoad: 0,
        conversionRate: 0,
      },
      activeMetrics: {
        activeLeadsCount: 0,
        pmSubsidyLeads: 0,
        pmSubsidyAmount: 0,
        cmSubsidyLeads: 0,
        cmSubsidyAmount: 0,
        totalSubsidyLeads: 0,
        totalSubsidyAmount: 0,
        pmRedeemPendingLeads: 0,
        cmRedeemPendingLeads: 0,
        totalRedeemPendingLeads: 0,
        fullPaymentLeads: 0,
        fullPaymentAmount: 0,
        fullPaymentCollected: 0,
        fullPaymentCost: 0,
        partialPaymentLeads: 0,
        partialPaymentAmount: 0,
        partialPaymentCollected: 0,
        partialPaymentCost: 0,
        noPaymentLeads: 0,
        totalPaymentReceived: 0,
        totalProjectCost: 0,
        installationDoneLeads: 0,
        installationPendingLeads: 0,
        collectionRate: 0,
        installationRate: 0,
      },
      states: [],
      stages: WORKFLOW_STAGES.map((s) => ({
        key: s.key,
        label: s.label,
        order: s.order,
        completed: 0,
        in_progress: 0,
        pending: 0,
        rejected: 0,
        new: 0,
        total: 0,
      })),
      stateStageMatrix: [],
      owners: [],
    });
  }

  const targetOwnerId = Number(req.query.leadOwnerId || req.query.userId);
  let effectiveUserIds = visibleUsers;
  let isFilteredByOwner = false;

  if (Number.isInteger(targetOwnerId) && targetOwnerId > 0) {
    if (!hasFullScope && !visibleUsers.includes(targetOwnerId)) {
      return res.status(403).json({ message: 'Selected user is outside your hierarchy' });
    }
    const downlineUserIds = await descendantIds(targetOwnerId, pool, false);
    effectiveUserIds = Array.isArray(downlineUserIds) && downlineUserIds.length > 0
      ? (hasFullScope ? downlineUserIds : downlineUserIds.filter((id) => visibleUsers.includes(Number(id))))
      : [targetOwnerId];
    isFilteredByOwner = true;
  }

  let baseScopeWhere = 'l.deleted_at IS NULL';
  let baseScopeParams = [];
  if (!hasFullScope) {
    const placeholders = visibleUsers.map(() => '?').join(',');
    baseScopeWhere += ` AND (l.lead_owner_id IN (${placeholders}) OR l.added_by IN (${placeholders}) OR l.assigned_to_id IN (${placeholders}) OR l.supervisor_id IN (${placeholders}) OR l.installer_id IN (${placeholders}) OR l.banker_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id IN (${placeholders})) OR EXISTS (SELECT 1 FROM lead_installation_details lid_scope WHERE lid_scope.lead_id = l.id AND lid_scope.installer_id IN (${placeholders})))`;
    baseScopeParams = [...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers, ...visibleUsers];
  }

  let funnelScopeWhere = 'l.deleted_at IS NULL';
  let funnelScopeParams = [];
  if (isFilteredByOwner || !hasFullScope) {
    const placeholders = effectiveUserIds.map(() => '?').join(',');
    funnelScopeWhere += ` AND (l.lead_owner_id IN (${placeholders}) OR l.added_by IN (${placeholders}) OR l.assigned_to_id IN (${placeholders}) OR l.supervisor_id IN (${placeholders}) OR l.installer_id IN (${placeholders}) OR l.banker_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id IN (${placeholders})) OR EXISTS (SELECT 1 FROM lead_installation_details lid_scope WHERE lid_scope.lead_id = l.id AND lid_scope.installer_id IN (${placeholders})))`;
    funnelScopeParams = [...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds];
  }

  // Fetch available owners in user's downline hierarchy for selector
  const ownerScope = hasFullScope ? '' : `AND u.id IN (${visibleUsers.map(() => '?').join(',')})`;
  const [owners] = await pool.query(`
    SELECT u.id, u.legacy_source_id, u.legacy_unique_id, u.name, u.phone, r.code role_code, r.name role_name, r.rank role_rank, up.business_details->>'$.firm_name' firm_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    WHERE u.status = 'active' AND u.deleted_at IS NULL AND r.code != 'CLIENT' ${ownerScope}
    ORDER BY r.rank, u.name
  `, hasFullScope ? [] : visibleUsers);

  // 1. Overall summary KPIs (uses baseScope so hierarchy user filter only affects stages)
  const [[overall]] = await pool.query(`
    SELECT 
      COUNT(*) as total_leads,
      COALESCE(SUM(CASE WHEN l.approval_status = 'pending' THEN 1 ELSE 0 END), 0) as pending_approval,
      COALESCE(SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END), 0) as active_leads,
      COALESCE(SUM(CASE WHEN l.lifecycle_status = 'closed' OR l.loss_reason IS NOT NULL THEN 1 ELSE 0 END), 0) as closed_leads,
      COALESCE(SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END), 0) as won_clients,
      COALESCE(SUM(CASE WHEN l.loss_reason IS NOT NULL THEN 1 ELSE 0 END), 0) as lost_leads,
      COALESCE(SUM(CAST(l.applied_capacity AS DECIMAL(10,2))), 0) as total_applied_capacity,
      COALESCE(SUM(CAST(l.sanctioned_load AS DECIMAL(10,2))), 0) as total_sanctioned_load
    FROM leads l
    WHERE ${baseScopeWhere}
  `, baseScopeParams);

  // 2. 11-Stage Sequential Workflow Funnel Progression (Filtered dynamically by selected downline user)
  const [activeLeadRows] = await pool.query(`
    SELECT l.id, l.state_id
    FROM leads l
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
  `, funnelScopeParams);

  const [stageProgressRows] = await pool.query(`
    SELECT 
      wp.lead_id,
      wp.stage_key,
      wp.status
    FROM lead_workflow_progress wp
    JOIN leads l ON l.id = wp.lead_id
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
  `, funnelScopeParams);

  const leadMap = {};
  const leadsByState = { all: [] };

  activeLeadRows.forEach((l) => {
    leadMap[l.id] = { state_id: l.state_id };
    leadsByState.all.push(l.id);
    const sId = l.state_id !== null && l.state_id !== undefined ? String(l.state_id) : '0';
    if (!leadsByState[sId]) leadsByState[sId] = [];
    leadsByState[sId].push(l.id);
  });

  stageProgressRows.forEach((r) => {
    if (leadMap[r.lead_id]) {
      leadMap[r.lead_id][r.stage_key] = r.status || 'pending';
    }
  });

  const computeFunnelStages = (leadIds) => {
    let currentEligible = [...leadIds];
    const initialPool = currentEligible.length;
    return WORKFLOW_STAGES.map((s, idx) => {
      const inputPool = currentEligible.length;
      const passedSet = new Set();
      let completedCount = 0;
      let pending = 0;
      let in_progress = 0;
      let rejected = 0;
      let newCount = 0;

      for (const leadId of currentEligible) {
        const st = leadMap[leadId]?.[s.key] || 'pending';
        if (st === 'completed') {
          completedCount++;
          passedSet.add(leadId);
        } else if (st === 'in_progress') {
          in_progress++;
          if (s.key === 'payment') {
            passedSet.add(leadId);
          }
        } else if (st === 'rejected') {
          rejected++;
        } else if (st === 'new') {
          newCount++;
        } else {
          pending++;
        }
      }

      const completed = completedCount;
      const passed = passedSet.size;
      const compPercent = inputPool > 0 ? Math.round((passed / inputPool) * 100) : 0;
      const overallPercent = initialPool > 0 ? Math.round((passed / initialPool) * 100) : 0;

      // Eligible leads for next step are strictly those who passed this step (completed, or in_progress for payment)
      currentEligible = Array.from(passedSet);

      return {
        key: s.key,
        label: s.label,
        order: idx,
        inputPool,
        total: inputPool,
        completed,
        passed,
        pending,
        in_progress,
        rejected,
        new: newCount,
        compPercent,
        overallPercent,
      };
    });
  };

  const sequentialStages = computeFunnelStages(leadsByState.all);

  const stateFunnels = {};
  for (const sId in leadsByState) {
    if (sId !== 'all') {
      stateFunnels[sId] = computeFunnelStages(leadsByState[sId]);
    }
  }

  // 3. State-wise Geographic Breakdown with Top Districts (Admin Only - never filtered by owner dropdown)
  let fullStatesData = [];
  if (hasFullScope) {
    const [stateRows] = await pool.query(`
      SELECT 
        COALESCE(gs.id, 0) as state_id,
        COALESCE(gs.name, 'Unassigned Territories') as state_name,
        COUNT(l.id) as total_leads,
        COALESCE(SUM(CASE WHEN l.approval_status = 'pending' THEN 1 ELSE 0 END), 0) as pending_approval,
        COALESCE(SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END), 0) as active_leads,
        COALESCE(SUM(CASE WHEN l.lifecycle_status = 'closed' OR l.loss_reason IS NOT NULL THEN 1 ELSE 0 END), 0) as closed_leads,
        COALESCE(SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END), 0) as converted_clients,
        COALESCE(SUM(CAST(l.applied_capacity AS DECIMAL(10,2))), 0) as state_applied_capacity
      FROM leads l
      LEFT JOIN geographic_states gs ON gs.id = l.state_id
      WHERE ${baseScopeWhere}
      GROUP BY COALESCE(gs.id, 0), gs.name
      ORDER BY total_leads DESC
    `, baseScopeParams);

    const [districtRows] = await pool.query(`
      SELECT 
        COALESCE(l.state_id, 0) as state_id,
        COALESCE(gd.id, 0) as district_id,
        COALESCE(gd.name, 'Other / Unassigned') as district_name,
        COALESCE(SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END), 0) as active_leads,
        COUNT(l.id) as total_leads
      FROM leads l
      LEFT JOIN geographic_districts gd ON gd.id = l.district_id
      WHERE ${baseScopeWhere} AND l.district_id IS NOT NULL
      GROUP BY COALESCE(l.state_id, 0), gd.id, gd.name
      HAVING active_leads > 0 OR total_leads > 0
      ORDER BY active_leads DESC, total_leads DESC
    `, baseScopeParams);

    const stateDistrictsMap = {};
    districtRows.forEach((d) => {
      const sId = d.state_id;
      if (!stateDistrictsMap[sId]) stateDistrictsMap[sId] = [];
      if (stateDistrictsMap[sId].length < 6) {
        stateDistrictsMap[sId].push({
          id: d.district_id,
          name: d.district_name,
          count: Number(d.active_leads || 0),
          totalCount: Number(d.total_leads || 0),
        });
      }
    });

    fullStatesData = stateRows.map((s) => ({
      stateId: s.state_id,
      stateName: s.state_name,
      totalLeads: Number(s.total_leads || 0),
      pendingApproval: Number(s.pending_approval || 0),
      activeLeads: Number(s.active_leads || 0),
      closedLeads: Number(s.closed_leads || 0),
      convertedClients: Number(s.converted_clients || 0),
      appliedCapacity: Number(s.state_applied_capacity || 0),
      districts: stateDistrictsMap[s.state_id] || [],
    }));
  }

  // 4. State vs Stage Cross-Tabulation (Active Pipeline)
  const [stateStageRows] = await pool.query(`
    SELECT 
      COALESCE(l.state_id, 0) as state_id,
      COALESCE(gs.name, 'Unassigned') as state_name,
      wp.stage_key,
      wp.status,
      COUNT(l.id) as count
    FROM leads l
    JOIN lead_workflow_progress wp ON wp.lead_id = l.id
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
    GROUP BY l.state_id, gs.name, wp.stage_key, wp.status
  `, funnelScopeParams);

  // 5. Approved Capacity / Kit Breakdown (Unified numeric kW with installation completed vs pending counts)
  const [capacityBreakdownRows] = await pool.query(`
    SELECT 
      CAST(ROUND(COALESCE(q.approved_capacity, l.applied_capacity), 1) AS DECIMAL(10,1)) as capacity,
      COUNT(l.id) as total_leads,
      COALESCE(SUM(CAST(COALESCE(q.approved_capacity, l.applied_capacity) AS DECIMAL(10,2))), 0) as total_kw,
      SUM(CASE 
        WHEN wp_inst.status = 'completed' 
        THEN 1 ELSE 0 
      END) as inst_completed,
      SUM(CASE 
        WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL)
          AND wp_inst.status = 'in_progress'
        THEN 1 ELSE 0 
      END) as inst_in_progress,
      SUM(CASE 
        WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL)
          AND (wp_inst.status IN ('pending', 'new') OR wp_inst.status IS NULL)
        THEN 1 ELSE 0 
      END) as inst_pending
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
    LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
      AND COALESCE(q.approved_capacity, l.applied_capacity) IS NOT NULL
      AND TRIM(COALESCE(q.approved_capacity, l.applied_capacity)) <> ''
      AND COALESCE(q.approved_capacity, l.applied_capacity) REGEXP '^[0-9]*\\.?[0-9]+$'
    GROUP BY CAST(ROUND(COALESCE(q.approved_capacity, l.applied_capacity), 1) AS DECIMAL(10,1))
    ORDER BY capacity ASC
  `, funnelScopeParams);

  // Unassigned capacity leads
  const [[unassignedRow]] = await pool.query(`
    SELECT 
      COUNT(l.id) as total_leads,
      SUM(CASE 
        WHEN wp_inst.status = 'completed' 
        THEN 1 ELSE 0 
      END) as inst_completed,
      SUM(CASE 
        WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL)
        THEN 1 ELSE 0 
      END) as inst_pending
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
    LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
      AND (
        COALESCE(q.approved_capacity, l.applied_capacity) IS NULL 
        OR TRIM(COALESCE(q.approved_capacity, l.applied_capacity)) = ''
        OR COALESCE(q.approved_capacity, l.applied_capacity) NOT REGEXP '^[0-9]*\\.?[0-9]+$'
      )
  `, funnelScopeParams);

  // 6. Active Leads Financials & Execution Intelligence (Subsidy, Project Cost vs Payments, Installation Status)
  const [[activeStatsRow]] = await pool.query(`
    SELECT 
      COUNT(DISTINCT l.id) AS active_leads_count,
      -- PM Subsidy 4 mutually exclusive states
      -- 1. Disbursed (Approval Date is set)
      COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN 1 ELSE 0 END), 0) AS pm_disbursed_leads,
      COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_disbursed_amount,
      -- 2. Eligible (Marked Eligible in Subsidy Stage = 1 & Not Disbursed)
      COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_eligible_leads,
      COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_eligible_amount,
      -- 3. Rejected / Not Eligible (Marked Not Eligible in Subsidy Stage = 0 & Not Disbursed)
      COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_not_eligible_leads,
      COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_not_eligible_amount,
      -- 4. Not Applied / Pending (Eligibility not set or no profile & Not Disbursed)
      COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_not_applied_leads,
      0 AS pm_not_applied_amount,

      -- CM Subsidy 4 mutually exclusive states
      -- 1. Disbursed (CM Approval Date is set)
      COALESCE(SUM(CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN 1 ELSE 0 END), 0) AS cm_disbursed_leads,
      COALESCE(SUM(CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_disbursed_amount,
      -- 2. Eligible (Marked Eligible in Subsidy Stage = 1 & Not Disbursed)
      COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_eligible_leads,
      COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_eligible_amount,
      -- 3. Rejected / Not Eligible (Marked Not Eligible in Subsidy Stage = 0 & Not Disbursed)
      COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_not_eligible_leads,
      COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_not_eligible_amount,
      -- 4. Not Applied / Pending (Eligibility not set or no profile & Not Disbursed)
      COALESCE(SUM(CASE WHEN (qp.cm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_not_applied_leads,
      0 AS cm_not_applied_amount,

      -- Combined Total Subsidies
      -- 1. Total Disbursed (PM or CM Approval Date set)
      COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL OR l.cm_subsidy_approval_date IS NOT NULL THEN 1 ELSE 0 END), 0) AS total_disbursed_leads,
      COALESCE(SUM((CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_disbursed_amount,
      -- 2. Total Eligible
      COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_eligible_leads,
      COALESCE(SUM((CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_eligible_amount,
      -- 3. Total Rejected
      COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_not_eligible_leads,
      COALESCE(SUM((CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_not_eligible_amount,
      -- 4. Total Not Applied
      COALESCE(SUM(CASE WHEN ((qp.pm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR ((qp.cm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_not_applied_leads,
      COALESCE(SUM((CASE WHEN (qp.pm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN (qp.cm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_not_applied_amount,

      -- Full Payment: Payment Stage Completed AND Collected Amount > 0
      COALESCE(SUM(CASE WHEN wp_pay.status = 'completed' AND COALESCE(p.paid, 0) > 0 THEN 1 ELSE 0 END), 0) AS full_payment_leads,
      COALESCE(SUM(CASE WHEN wp_pay.status = 'completed' AND COALESCE(p.paid, 0) > 0 THEN p.paid ELSE 0 END), 0) AS full_payment_amount,
      -- Partial Payment: Payment Stage NOT Completed (pending/in_progress) AND Collected Amount > 0
      COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND COALESCE(p.paid, 0) > 0 THEN 1 ELSE 0 END), 0) AS partial_payment_leads,
      COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND COALESCE(p.paid, 0) > 0 THEN p.paid ELSE 0 END), 0) AS partial_payment_amount,
      -- Need Focus / No Payment: Collected Amount = 0 or NULL (and Payment Stage not completed)
      COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND (COALESCE(p.paid, 0) = 0 OR p.paid IS NULL) THEN 1 ELSE 0 END), 0) AS no_payment_leads,
      COALESCE(SUM(p.paid), 0) AS total_payment_received,
      -- Installation Done (Only completed workflow stage)
      COALESCE(SUM(CASE WHEN wp_inst.status = 'completed' THEN 1 ELSE 0 END), 0) AS installation_done_leads,
      -- Installation In Review (Serials or Inverter/PV entered, but installation workflow not marked completed)
      COALESCE(SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND (COALESCE(serials.serial_cnt, 0) > 0 OR COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0) THEN 1 ELSE 0 END), 0) AS installation_in_review_leads,
      -- Installation Pending (Workflow not completed, no serials/materials allocated)
      COALESCE(SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND COALESCE(serials.serial_cnt, 0) = 0 AND COALESCE(lid.inverter_quantity, 0) = 0 AND COALESCE(lid.pv_quantity, 0) = 0 THEN 1 ELSE 0 END), 0) AS installation_pending_leads
    FROM leads l
    LEFT JOIN lead_qualified_profiles qp ON qp.lead_id = l.id
    LEFT JOIN lead_installation_details lid ON lid.lead_id = l.id
    LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
    LEFT JOIN lead_workflow_progress wp_pay ON wp_pay.lead_id = l.id AND wp_pay.stage_key = 'payment'
    LEFT JOIN lead_workflow_progress wp_disb ON wp_disb.lead_id = l.id AND wp_disb.stage_key = 'disbursed'
    LEFT JOIN (
      SELECT lead_id, SUM(amount) AS paid FROM lead_payments GROUP BY lead_id
    ) p ON p.lead_id = l.id
    LEFT JOIN (
      SELECT lead_id, COUNT(*) AS serial_cnt FROM product_serials WHERE lead_id IS NOT NULL GROUP BY lead_id
    ) serials ON serials.lead_id = l.id
    WHERE ${funnelScopeWhere}
      AND l.approval_status = 'approved'
      AND l.lifecycle_status = 'open'
      AND l.conversion_status IN ('lead','conversion_pending','reverted')
  `, funnelScopeParams);

  const tot = Number(overall?.total_leads || 0);
  const won = Number(overall?.won_clients || 0);
  const convRate = tot > 0 ? ((won / tot) * 100).toFixed(1) : '0.0';

  const activeCount = Number(activeStatsRow?.active_leads_count || 0);
  const instDone = Number(activeStatsRow?.installation_done_leads || 0);
  const instInReview = Number(activeStatsRow?.installation_in_review_leads || 0);
  const instPending = Number(activeStatsRow?.installation_pending_leads || Math.max(0, activeCount - instDone - instInReview));
  const totalPaid = Number(activeStatsRow?.total_payment_received || 0);
  const fullLeads = Number(activeStatsRow?.full_payment_leads || 0);
  const partialLeads = Number(activeStatsRow?.partial_payment_leads || 0);
  const paidLeadsCount = fullLeads + partialLeads;

  const activeMetrics = {
    activeLeadsCount: activeCount,
    // PM Subsidy
    // PM Subsidy
    pmDisbursedLeads: Number(activeStatsRow?.pm_disbursed_leads || 0),
    pmDisbursedAmount: Number(activeStatsRow?.pm_disbursed_amount || 0),
    pmRedeemedLeads: Number(activeStatsRow?.pm_disbursed_leads || 0),
    pmRedeemedAmount: Number(activeStatsRow?.pm_disbursed_amount || 0),
    pmEligibleLeads: Number(activeStatsRow?.pm_eligible_leads || 0),
    pmEligibleAmount: Number(activeStatsRow?.pm_eligible_amount || 0),
    pmNotEligibleLeads: Number(activeStatsRow?.pm_not_eligible_leads || 0),
    pmNotEligibleAmount: Number(activeStatsRow?.pm_not_eligible_amount || 0),
    pmRejectedLeads: Number(activeStatsRow?.pm_not_eligible_leads || 0),
    pmRejectedAmount: Number(activeStatsRow?.pm_not_eligible_amount || 0),
    pmAppliedLeads: Number(activeStatsRow?.pm_eligible_leads || 0),
    pmAppliedAmount: Number(activeStatsRow?.pm_eligible_amount || 0),
    pmNotAppliedLeads: Number(activeStatsRow?.pm_not_applied_leads || 0),
    pmNotAppliedAmount: Number(activeStatsRow?.pm_not_applied_amount || 0),
    pmSubsidyLeads: Number(activeStatsRow?.pm_disbursed_leads || 0),
    pmSubsidyAmount: Number(activeStatsRow?.pm_disbursed_amount || 0),
    pmInReviewLeads: Number(activeStatsRow?.pm_not_applied_leads || 0),
    pmInReviewAmount: Number(activeStatsRow?.pm_not_applied_amount || 0),
    pmPendingLeads: Number(activeStatsRow?.pm_not_applied_leads || 0),

    // CM Subsidy
    cmDisbursedLeads: Number(activeStatsRow?.cm_disbursed_leads || 0),
    cmDisbursedAmount: Number(activeStatsRow?.cm_disbursed_amount || 0),
    cmRedeemedLeads: Number(activeStatsRow?.cm_disbursed_leads || 0),
    cmRedeemedAmount: Number(activeStatsRow?.cm_disbursed_amount || 0),
    cmEligibleLeads: Number(activeStatsRow?.cm_eligible_leads || 0),
    cmEligibleAmount: Number(activeStatsRow?.cm_eligible_amount || 0),
    cmNotEligibleLeads: Number(activeStatsRow?.cm_not_eligible_leads || 0),
    cmNotEligibleAmount: Number(activeStatsRow?.cm_not_eligible_amount || 0),
    cmRejectedLeads: Number(activeStatsRow?.cm_not_eligible_leads || 0),
    cmRejectedAmount: Number(activeStatsRow?.cm_not_eligible_amount || 0),
    cmAppliedLeads: Number(activeStatsRow?.cm_eligible_leads || 0),
    cmAppliedAmount: Number(activeStatsRow?.cm_eligible_amount || 0),
    cmNotAppliedLeads: Number(activeStatsRow?.cm_not_applied_leads || 0),
    cmNotAppliedAmount: Number(activeStatsRow?.cm_not_applied_amount || 0),
    cmSubsidyLeads: Number(activeStatsRow?.cm_disbursed_leads || 0),
    cmSubsidyAmount: Number(activeStatsRow?.cm_disbursed_amount || 0),
    cmInReviewLeads: Number(activeStatsRow?.cm_not_applied_leads || 0),
    cmInReviewAmount: Number(activeStatsRow?.cm_not_applied_amount || 0),
    cmPendingLeads: Number(activeStatsRow?.cm_not_applied_leads || 0),

    // Total Combined Subsidies
    totalDisbursedLeads: Number(activeStatsRow?.total_disbursed_leads || 0),
    totalDisbursedAmount: Number(activeStatsRow?.total_disbursed_amount || 0),
    totalRedeemedLeads: Number(activeStatsRow?.total_disbursed_leads || 0),
    totalRedeemedAmount: Number(activeStatsRow?.total_disbursed_amount || 0),
    totalEligibleLeads: Number(activeStatsRow?.total_eligible_leads || 0),
    totalEligibleAmount: Number(activeStatsRow?.total_eligible_amount || 0),
    totalNotEligibleLeads: Number(activeStatsRow?.total_not_eligible_leads || 0),
    totalNotEligibleAmount: Number(activeStatsRow?.total_not_eligible_amount || 0),
    totalRejectedLeads: Number(activeStatsRow?.total_not_eligible_leads || 0),
    totalRejectedAmount: Number(activeStatsRow?.total_not_eligible_amount || 0),
    totalAppliedLeads: Number(activeStatsRow?.total_eligible_leads || 0),
    totalAppliedAmount: Number(activeStatsRow?.total_eligible_amount || 0),
    totalNotAppliedLeads: Number(activeStatsRow?.total_not_applied_leads || 0),
    totalNotAppliedAmount: Number(activeStatsRow?.total_not_applied_amount || 0),
    totalSubsidyLeads: Number(activeStatsRow?.total_disbursed_leads || 0),
    totalSubsidyAmount: Number(activeStatsRow?.total_disbursed_amount || 0),
    totalInReviewLeads: Number(activeStatsRow?.total_not_applied_leads || 0),
    totalPendingLeads: Number(activeStatsRow?.total_not_applied_leads || 0),

    fullPaymentLeads: fullLeads,
    fullPaymentAmount: Number(activeStatsRow?.full_payment_amount || 0),
    fullPaymentCollected: Number(activeStatsRow?.full_payment_amount || 0),
    partialPaymentLeads: partialLeads,
    partialPaymentAmount: Number(activeStatsRow?.partial_payment_amount || 0),
    partialPaymentCollected: Number(activeStatsRow?.partial_payment_amount || 0),
    noPaymentLeads: Number(activeStatsRow?.no_payment_leads || 0),
    totalPaymentReceived: totalPaid,
    totalPaidLeads: paidLeadsCount,
    installationDoneLeads: instDone,
    installationInReviewLeads: instInReview,
    installationPendingLeads: instPending,
    collectionRate: activeCount > 0 ? Number(((paidLeadsCount / activeCount) * 100).toFixed(1)) : 0,
    installationRate: activeCount > 0 ? Number(((instDone / activeCount) * 100).toFixed(1)) : 0,
  };

  res.json({
    summary: {
      totalLeads: tot,
      pendingApproval: Number(overall?.pending_approval || 0),
      activeLeads: Number(overall?.active_leads || 0),
      closedLeads: Number(overall?.closed_leads || 0),
      wonClients: won,
      lostLeads: Number(overall?.lost_leads || 0),
      totalAppliedCapacity: Number(overall?.total_applied_capacity || 0),
      totalSanctionedLoad: Number(overall?.total_sanctioned_load || 0),
      conversionRate: Number(convRate),
    },
    activeMetrics,
    capacityBreakdown: capacityBreakdownRows.map(r => {
      const capNum = parseFloat(r.capacity);
      const capLabel = Number.isInteger(capNum) ? `${capNum} kW` : `${capNum.toFixed(1)} kW`;
      const leads = Number(r.total_leads || 0);
      const done = Number(r.inst_completed || 0);
      const inProg = Number(r.inst_in_progress || 0);
      const pending = Number(r.inst_pending || 0);
      return {
        capacity: capNum,
        label: capLabel,
        totalLeads: leads,
        totalKw: Number(r.total_kw || 0),
        instCompleted: done,
        instInProgress: inProg,
        instPending: pending,
        completionPct: leads > 0 ? Math.round((done / leads) * 100) : 0,
      };
    }),
    unassignedCapacity: unassignedRow && Number(unassignedRow.total_leads || 0) > 0 ? {
      totalLeads: Number(unassignedRow.total_leads || 0),
      instCompleted: Number(unassignedRow.inst_completed || 0),
      instPending: Number(unassignedRow.inst_pending || 0),
    } : null,
    states: fullStatesData,
    stages: sequentialStages,
    stateFunnels,
    stateStageMatrix: stateStageRows,
    owners,
  });
}));

router.get('/dashboard-role-progress', authorize('leads.view'), asyncHandler(async (req, res) => {
  if (req.user.role_code !== 'ADMIN') {
    return res.status(403).json({ message: 'Admin access is required for the organization lead report' });
  }

  const [rows] = await pool.query(`
    SELECT
      u.id AS user_id,
      u.name AS user_name,
      u.status AS user_status,
      u.legacy_source_id,
      r.id AS role_id,
      r.code AS role_code,
      r.name AS role_name,
      r.rank AS role_rank,
      COALESCE(agg.total_leads, 0) AS total_leads,
      COALESCE(agg.owned_leads, 0) AS owned_leads,
      COALESCE(agg.assigned_leads, 0) AS assigned_leads,
      COALESCE(agg.pending_approval, 0) AS pending_approval,
      COALESCE(agg.active_leads, 0) AS active_leads,
      COALESCE(agg.closed_leads, 0) AS closed_leads,
      COALESCE(agg.converted_leads, 0) AS converted_leads,
      COALESCE(agg.lost_leads, 0) AS lost_leads,
      COALESCE(agg.completed_stages, 0) AS completed_stages,
      COALESCE(agg.tracked_stages, 0) AS tracked_stages
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN (
      SELECT
        ul.user_id,
        COUNT(*) AS total_leads,
        SUM(ul.is_owner) AS owned_leads,
        SUM(ul.is_assigned) AS assigned_leads,
        SUM(CASE WHEN l.approval_status = 'pending' THEN 1 ELSE 0 END) AS pending_approval,
        SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END) AS active_leads,
        SUM(CASE WHEN l.lifecycle_status = 'closed' OR l.loss_reason IS NOT NULL THEN 1 ELSE 0 END) AS closed_leads,
        SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END) AS converted_leads,
        SUM(CASE WHEN l.loss_reason IS NOT NULL THEN 1 ELSE 0 END) AS lost_leads,
        COALESCE(SUM(wp_agg.completed_stages), 0) AS completed_stages,
        COALESCE(SUM(wp_agg.tracked_stages), 0) AS tracked_stages
      FROM (
        SELECT user_id, lead_id, MAX(is_owner) AS is_owner, MAX(is_assigned) AS is_assigned
        FROM (
          SELECT l.lead_owner_id AS user_id, l.id AS lead_id, 1 AS is_owner, 0 AS is_assigned
          FROM leads l WHERE l.deleted_at IS NULL AND l.lead_owner_id IS NOT NULL
          UNION ALL
          SELECT l.assigned_to_id AS user_id, l.id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM leads l WHERE l.deleted_at IS NULL AND l.assigned_to_id IS NOT NULL
          UNION ALL
          SELECT u_leg.id AS user_id, l.id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM leads l JOIN users u_leg ON u_leg.legacy_source_id = l.legacy_assigned_to AND u_leg.deleted_at IS NULL
          WHERE l.deleted_at IS NULL AND l.assigned_to_id IS NULL AND l.legacy_assigned_to IS NOT NULL
          UNION ALL
          SELECT l.supervisor_id AS user_id, l.id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM leads l WHERE l.deleted_at IS NULL AND l.supervisor_id IS NOT NULL
          UNION ALL
          SELECT l.installer_id AS user_id, l.id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM leads l WHERE l.deleted_at IS NULL AND l.installer_id IS NOT NULL
          UNION ALL
          SELECT l.banker_id AS user_id, l.id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM leads l WHERE l.deleted_at IS NULL AND l.banker_id IS NOT NULL
          UNION ALL
          SELECT la.user_id AS user_id, la.lead_id AS lead_id, 0 AS is_owner, 1 AS is_assigned
          FROM lead_assignments la JOIN leads l ON l.id = la.lead_id AND l.deleted_at IS NULL
        ) raw_links
        GROUP BY user_id, lead_id
      ) ul
      JOIN leads l ON l.id = ul.lead_id
      LEFT JOIN (
        SELECT lead_id,
               SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_stages,
               COUNT(*) AS tracked_stages
        FROM lead_workflow_progress
        GROUP BY lead_id
      ) wp_agg ON wp_agg.lead_id = l.id
      GROUP BY ul.user_id
    ) agg ON agg.user_id = u.id
    WHERE u.deleted_at IS NULL AND r.code NOT IN ('CLIENT', 'SUPPLIER')
      AND (COALESCE(agg.total_leads, 0) > 0 OR u.status = 'active')
    ORDER BY
      r.rank ASC,
      CASE
        WHEN r.code = 'RM' THEN 0
        WHEN r.code = 'SUPERVISOR' THEN 1
        ELSE 2
      END ASC,
      r.name ASC,
      u.name ASC
  `);

  const roles = new Map();
  for (const row of rows) {
    const roleKey = row.role_code;
    if (!roles.has(roleKey)) {
      roles.set(roleKey, {
        roleId: Number(row.role_id),
        roleCode: roleKey,
        roleName: row.role_name,
        roleRank: Number(row.role_rank),
        users: [],
        totals: { users: 0, totalLeads: 0, ownedLeads: 0, assignedLeads: 0, pendingApproval: 0, activeLeads: 0, closedLeads: 0, convertedLeads: 0, lostLeads: 0 },
      });
    }

    const role = roles.get(roleKey);
    const user = {
      id: Number(row.user_id),
      name: row.user_name,
      status: row.user_status,
      totalLeads: Number(row.total_leads || 0),
      ownedLeads: Number(row.owned_leads || 0),
      assignedLeads: Number(row.assigned_leads || 0),
      pendingApproval: Number(row.pending_approval || 0),
      activeLeads: Number(row.active_leads || 0),
      closedLeads: Number(row.closed_leads || 0),
      convertedLeads: Number(row.converted_leads || 0),
      lostLeads: Number(row.lost_leads || 0),
      completedStages: Number(row.completed_stages || 0),
      trackedStages: Number(row.tracked_stages || 0),
      progressPercent: Number(row.tracked_stages || 0) > 0
        ? Math.round((Number(row.completed_stages || 0) / Number(row.tracked_stages || 0)) * 100)
        : 0,
    };
    role.users.push(user);
    role.totals.users += 1;
    for (const key of ['totalLeads', 'ownedLeads', 'assignedLeads', 'pendingApproval', 'activeLeads', 'closedLeads', 'convertedLeads', 'lostLeads']) {
      role.totals[key] += user[key];
    }
  }

  res.json({
    roles: [...roles.values()],
    workflowStageCount: WORKFLOW_STAGES.length,
  });
}));

router.get('/dashboard-overdue-followups', authorize('leads.view'), asyncHandler(async (req, res) => {
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);
  const targetOwnerId = Number(req.query.leadOwnerId || req.query.userId);
  let effectiveUserIds = visibleUsers;

  if (Number.isInteger(targetOwnerId) && targetOwnerId > 0) {
    if (!hasFullScope && !visibleUsers.includes(targetOwnerId)) {
      return res.status(403).json({ message: 'Selected user is outside your hierarchy' });
    }
    const downlineUserIds = await descendantIds(targetOwnerId, pool, false);
    effectiveUserIds = Array.isArray(downlineUserIds) && downlineUserIds.length > 0
      ? (hasFullScope ? downlineUserIds : downlineUserIds.filter((id) => visibleUsers.includes(Number(id))))
      : [targetOwnerId];
  }

  let leadScopeWhere = 'l.deleted_at IS NULL AND l.approval_status = "approved" AND l.lifecycle_status = "open"';
  let leadScopeParams = [];
  if (targetOwnerId > 0 || !hasFullScope) {
    const placeholders = effectiveUserIds.map(() => '?').join(',');
    leadScopeWhere += ` AND (l.lead_owner_id IN (${placeholders}) OR l.added_by IN (${placeholders}) OR l.assigned_to_id IN (${placeholders}) OR l.supervisor_id IN (${placeholders}) OR l.installer_id IN (${placeholders}) OR l.banker_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id IN (${placeholders})))`;
    leadScopeParams = [...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds, ...effectiveUserIds];
  }

  // Timeframe filter for leads ('1day' | 'today' | 'week' | 'month' | 'all')
  const leadTimeframe = req.query.leadTimeframe || '1day';
  let leadTimeWhere = 'COALESCE(lf.next_followup_at, l.next_follow_up) < NOW()';
  if (leadTimeframe === '1day') {
    leadTimeWhere = 'COALESCE(lf.next_followup_at, l.next_follow_up) <= DATE_SUB(NOW(), INTERVAL 1 DAY)';
  } else if (leadTimeframe === 'today') {
    leadTimeWhere = 'DATE(COALESCE(lf.next_followup_at, l.next_follow_up)) = CURDATE() AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW()';
  } else if (leadTimeframe === 'week') {
    leadTimeWhere = 'COALESCE(lf.next_followup_at, l.next_follow_up) >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW()';
  } else if (leadTimeframe === 'month') {
    leadTimeWhere = 'COALESCE(lf.next_followup_at, l.next_follow_up) >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW()';
  }

  // 1. Query Lead Overdue Follow-ups
  const [leadFollowupRows] = await pool.query(`
    SELECT 
      l.id, l.name, l.phone, l.join_as,
      o.name AS owner_name, o.phone AS owner_phone,
      COALESCE(atu.name, 'Unassigned') AS assigned_to_name,
      DATE_FORMAT(COALESCE(lf.next_followup_at, l.next_follow_up), '%d-%m-%Y %H:%i') AS next_follow_up,
      TIMESTAMPDIFF(MINUTE, COALESCE(lf.next_followup_at, l.next_follow_up), NOW()) AS minutes_overdue,
      TIMESTAMPDIFF(HOUR, COALESCE(lf.next_followup_at, l.next_follow_up), NOW()) AS hours_overdue,
      TIMESTAMPDIFF(DAY, COALESCE(lf.next_followup_at, l.next_follow_up), NOW()) AS days_overdue,
      COALESCE(lf.title, 'Follow-up') AS latest_title,
      COALESCE(lf.notes, '') AS latest_note,
      gs.name AS state_name,
      gd.name AS district_name
    FROM leads l
    LEFT JOIN (
      SELECT f.lead_id, f.title, f.notes, f.next_followup_at
      FROM lead_followups f
      INNER JOIN (
        SELECT lead_id, MAX(id) AS max_id
        FROM lead_followups
        WHERE next_followup_at IS NOT NULL
        GROUP BY lead_id
      ) latest ON latest.lead_id = f.lead_id AND latest.max_id = f.id
    ) lf ON lf.lead_id = l.id
    JOIN users o ON o.id = l.lead_owner_id
    LEFT JOIN users atu ON atu.id = l.assigned_to_id
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    WHERE ${leadScopeWhere}
      AND COALESCE(lf.next_followup_at, l.next_follow_up) IS NOT NULL
      AND ${leadTimeWhere}
    ORDER BY COALESCE(lf.next_followup_at, l.next_follow_up) ASC
    LIMIT 10
  `, leadScopeParams);

  // Summary counts for lead follow-ups by timeframe
  const [[leadCountsRow]] = await pool.query(`
    SELECT 
      COUNT(*) AS total_overdue,
      COALESCE(SUM(CASE WHEN COALESCE(lf.next_followup_at, l.next_follow_up) <= DATE_SUB(NOW(), INTERVAL 1 DAY) THEN 1 ELSE 0 END), 0) AS one_day_overdue,
      COALESCE(SUM(CASE WHEN DATE(COALESCE(lf.next_followup_at, l.next_follow_up)) = CURDATE() AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW() THEN 1 ELSE 0 END), 0) AS today_overdue,
      COALESCE(SUM(CASE WHEN COALESCE(lf.next_followup_at, l.next_follow_up) >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW() THEN 1 ELSE 0 END), 0) AS week_overdue,
      COALESCE(SUM(CASE WHEN COALESCE(lf.next_followup_at, l.next_follow_up) >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND COALESCE(lf.next_followup_at, l.next_follow_up) < NOW() THEN 1 ELSE 0 END), 0) AS month_overdue
    FROM leads l
    LEFT JOIN (
      SELECT f.lead_id, f.next_followup_at
      FROM lead_followups f
      INNER JOIN (
        SELECT lead_id, MAX(id) AS max_id
        FROM lead_followups
        WHERE next_followup_at IS NOT NULL
        GROUP BY lead_id
      ) latest ON latest.lead_id = f.lead_id AND latest.max_id = f.id
    ) lf ON lf.lead_id = l.id
    WHERE ${leadScopeWhere}
      AND COALESCE(lf.next_followup_at, l.next_follow_up) IS NOT NULL
      AND COALESCE(lf.next_followup_at, l.next_follow_up) < UTC_TIMESTAMP()
  `, leadScopeParams);

  // 2. Query Ticket Overdue Follow-ups
  const ticketTimeframe = req.query.ticketTimeframe || '1day';
  let ticketTimeWhere = 't.next_follow_up < NOW()';
  if (ticketTimeframe === '1day') {
    ticketTimeWhere = 't.next_follow_up <= DATE_SUB(NOW(), INTERVAL 1 DAY)';
  } else if (ticketTimeframe === 'today') {
    ticketTimeWhere = 'DATE(t.next_follow_up) = CURDATE() AND t.next_follow_up < NOW()';
  } else if (ticketTimeframe === 'week') {
    ticketTimeWhere = 't.next_follow_up >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND t.next_follow_up < NOW()';
  } else if (ticketTimeframe === 'month') {
    ticketTimeWhere = 't.next_follow_up >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND t.next_follow_up < NOW()';
  }

  let ticketScopeWhere = 't.deleted_at IS NULL';
  let ticketScopeParams = [];
  if (!hasFullScope) {
    ticketScopeWhere += ` AND (t.assigned_to IN (${visibleUsers.map(() => '?').join(',')}) OR t.assigned_by IN (${visibleUsers.map(() => '?').join(',')}))`;
    ticketScopeParams = [...visibleUsers, ...visibleUsers];
  }

  const [ticketFollowupRows] = await pool.query(`
    SELECT 
      t.id, t.ticket_number AS ticket_number, t.subject, t.priority, t.remarks,
      c.name AS client_name, c.phone AS client_phone,
      u.name AS assigned_user_name,
      ts.name AS status_name, ts.color AS status_color,
      DATE_FORMAT(t.next_follow_up, '%d-%m-%Y %H:%i') AS next_follow_up,
      TIMESTAMPDIFF(MINUTE, t.next_follow_up, NOW()) AS minutes_overdue,
      TIMESTAMPDIFF(HOUR, t.next_follow_up, NOW()) AS hours_overdue,
      TIMESTAMPDIFF(DAY, t.next_follow_up, NOW()) AS days_overdue
    FROM tickets t
    LEFT JOIN users client ON client.id = t.client_id
    LEFT JOIN users u ON u.id = t.assigned_to
    LEFT JOIN ticket_statuses ts ON ts.id = t.status
    WHERE ${ticketScopeWhere}
      AND t.next_follow_up IS NOT NULL
      AND ${ticketTimeWhere}
    ORDER BY t.next_follow_up ASC
    LIMIT 10
  `, ticketScopeParams);

  // Summary counts for tickets
  const [[ticketCountsRow]] = await pool.query(`
    SELECT 
      COUNT(*) AS total_overdue,
      COALESCE(SUM(CASE WHEN t.next_follow_up <= DATE_SUB(NOW(), INTERVAL 1 DAY) THEN 1 ELSE 0 END), 0) AS one_day_overdue,
      COALESCE(SUM(CASE WHEN DATE(t.next_follow_up) = CURDATE() AND t.next_follow_up < NOW() THEN 1 ELSE 0 END), 0) AS today_overdue,
      COALESCE(SUM(CASE WHEN t.next_follow_up >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND t.next_follow_up < NOW() THEN 1 ELSE 0 END), 0) AS week_overdue,
      COALESCE(SUM(CASE WHEN t.next_follow_up >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND t.next_follow_up < NOW() THEN 1 ELSE 0 END), 0) AS month_overdue
    FROM tickets t
    WHERE ${ticketScopeWhere}
      AND t.next_follow_up IS NOT NULL
      AND t.next_follow_up < UTC_TIMESTAMP()
  `, ticketScopeParams);

  res.json({
    leadFollowups: leadFollowupRows,
    leadCounts: {
      total: Number(leadCountsRow?.total_overdue || 0),
      oneDay: Number(leadCountsRow?.one_day_overdue || 0),
      today: Number(leadCountsRow?.today_overdue || 0),
      week: Number(leadCountsRow?.week_overdue || 0),
      month: Number(leadCountsRow?.month_overdue || 0),
    },
    ticketFollowups: ticketFollowupRows,
    ticketCounts: {
      total: Number(ticketCountsRow?.total_overdue || 0),
      oneDay: Number(ticketCountsRow?.one_day_overdue || 0),
      today: Number(ticketCountsRow?.today_overdue || 0),
      week: Number(ticketCountsRow?.week_overdue || 0),
      month: Number(ticketCountsRow?.month_overdue || 0),
    }
  });
}));

router.get('/', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const pageSizeParam = String(req.query.pageSize || '').trim().toLowerCase();
  const isAll = pageSizeParam === 'all';
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = isAll ? 100000 : Math.min(100000, Math.max(1, Number(req.query.pageSize || 20)));
  const offset = isAll ? 0 : (page - 1) * pageSize;
  const onlyTrashed = String(req.query.trashed || req.query.onlyTrashed || '') === '1';
  const hasFullScope=await hasGlobalUserScope(req.user);const visibleUsers=hasFullScope?[]:await visibleUserIds(req.user, pool, onlyTrashed);
  if(!hasFullScope&&!visibleUsers.length)return res.json({items:[],total:0,page:1,pageSize:20,pages:1,totalPages:1});
  const clauses=[]; const params=[];
  if (onlyTrashed) {
    clauses.push('l.deleted_at IS NOT NULL');
  } else {
    clauses.push('l.deleted_at IS NULL');
  }
  if(!hasFullScope){const placeholders=visibleUsers.map(()=>'?').join(',');clauses.push(`(l.lead_owner_id IN (${placeholders}) OR l.added_by IN (${placeholders}) OR l.assigned_to_id IN (${placeholders}) OR l.supervisor_id IN (${placeholders}) OR l.installer_id IN (${placeholders}) OR l.banker_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id IN (${placeholders})))`);params.push(...visibleUsers,...visibleUsers,...visibleUsers,...visibleUsers,...visibleUsers,...visibleUsers,...visibleUsers)}
  const search=String(req.query.search||'').trim();
  if(search){clauses.push('(l.name LIKE ? OR l.phone LIKE ? OR o.name LIKE ? OR l.consumer_no LIKE ? OR l.new_meter_no LIKE ? OR l.feeder_name LIKE ? OR l.application_number LIKE ? OR l.admin_message LIKE ? OR l.loss_reason LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, \'$.notes\')) LIKE ?)');params.push(...Array(10).fill(`%${search}%`))}
  let downlineSubtreeIds = [];
  if (req.query.leadOwnerId) {
    const ownerTargetId = Number(req.query.leadOwnerId);
    if (!isNaN(ownerTargetId) && ownerTargetId > 0) {
      const includeDownline = String(req.query.includeDownline || '') === '1' || String(req.query.includeDownline || '') === 'true';
      if (includeDownline) {
        downlineSubtreeIds = await descendantIds(ownerTargetId, pool, onlyTrashed);
      }
    }
  }

  if (req.query.memberUserId) {
    const memberTargetId = Number(req.query.memberUserId);
    if (!isNaN(memberTargetId) && memberTargetId > 0) {
      clauses.push('l.lead_owner_id = ?');
      params.push(memberTargetId);
    }
  } else if (req.query.leadOwnerId) {
    const ownerTargetId = Number(req.query.leadOwnerId);
    if (!isNaN(ownerTargetId) && ownerTargetId > 0) {
      const includeDownline = String(req.query.includeDownline || '') === '1' || String(req.query.includeDownline || '') === 'true';
      if (includeDownline) {
        if (downlineSubtreeIds.length === 1) {
          clauses.push('l.lead_owner_id = ?');
          params.push(downlineSubtreeIds[0]);
        } else if (downlineSubtreeIds.length > 1) {
          const ph = downlineSubtreeIds.map(() => '?').join(',');
          clauses.push(`l.lead_owner_id IN (${ph})`);
          params.push(...downlineSubtreeIds);
        } else {
          clauses.push('l.lead_owner_id = ?');
          params.push(ownerTargetId);
        }
      } else {
        clauses.push('l.lead_owner_id = ?');
        params.push(ownerTargetId);
      }
    }
  }

  if (req.query.ownerRole || req.query.roleCode) {
    const targetRole = String(req.query.ownerRole || req.query.roleCode).trim();
    if (targetRole && targetRole !== 'ALL' && targetRole !== 'all') {
      clauses.push('orr.code = ?');
      params.push(targetRole);
    }
  }
  if (req.query.portfolioUserId !== undefined && String(req.query.portfolioUserId).trim() !== '') {
    const portfolioUserId = Number(req.query.portfolioUserId);
    const portfolioKind = String(req.query.portfolioKind || 'all');
    if (!Number.isInteger(portfolioUserId) || portfolioUserId <= 0) {
      clauses.push('1 = 0');
    } else if (!hasFullScope && !visibleUsers.includes(portfolioUserId)) {
      return res.status(403).json({ message: 'Selected user is outside your hierarchy' });
    } else {
      if (!['all', 'owner', 'assigned'].includes(portfolioKind)) {
        return res.status(422).json({ message: 'Invalid portfolio filter' });
      }
      const [[portfolioUser]] = await pool.query(
        'SELECT legacy_source_id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [portfolioUserId],
      );
      if (!portfolioUser) {
        clauses.push('1 = 0');
      } else {
        const assignmentSql = portfolioUser.legacy_source_id
          ? '(l.assigned_to_id = ? OR l.supervisor_id = ? OR l.installer_id = ? OR l.banker_id = ? OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id = ?) OR (l.assigned_to_id IS NULL AND l.legacy_assigned_to = ?))'
          : '(l.assigned_to_id = ? OR l.supervisor_id = ? OR l.installer_id = ? OR l.banker_id = ? OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id = ?))';
        const assignmentParams = portfolioUser.legacy_source_id
          ? [portfolioUserId, portfolioUserId, portfolioUserId, portfolioUserId, portfolioUserId, portfolioUser.legacy_source_id]
          : [portfolioUserId, portfolioUserId, portfolioUserId, portfolioUserId, portfolioUserId];

        if (portfolioKind === 'owner') {
          clauses.push('l.lead_owner_id = ?');
          params.push(portfolioUserId);
        } else if (portfolioKind === 'assigned') {
          clauses.push(assignmentSql);
          params.push(...assignmentParams);
        } else {
          clauses.push(`(l.lead_owner_id = ? OR ${assignmentSql})`);
          params.push(portfolioUserId, ...assignmentParams);
        }
      }
    }
  }
  if(String(req.query.ownLeads||'')==='1' && !req.query.leadOwnerId){clauses.push('l.lead_owner_id=?');params.push(req.user.id)}
  if (req.query.installerId && String(req.query.installerId).trim() !== '' && req.query.installerId !== 'undefined' && req.query.installerId !== 'null') {
    const instIdNum = Number(req.query.installerId);
    if (Number.isInteger(instIdNum) && instIdNum > 0) {
      const [[instUser]] = await pool.query(
        'SELECT id, legacy_source_id FROM users WHERE (id = ? OR legacy_source_id = ?) AND deleted_at IS NULL LIMIT 1',
        [instIdNum, instIdNum]
      );
      const targetIds = [instIdNum];
      if (instUser) {
        if (instUser.id && !targetIds.includes(instUser.id)) targetIds.push(instUser.id);
        if (instUser.legacy_source_id && !targetIds.includes(instUser.legacy_source_id)) targetIds.push(instUser.legacy_source_id);
      }
      const ph = targetIds.map(() => '?').join(',');
      clauses.push(`(
        l.installer_id IN (${ph})
        OR CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.installer_id')) AS UNSIGNED) IN (${ph})
        OR EXISTS (SELECT 1 FROM lead_installation_details lid WHERE lid.lead_id = l.id AND lid.installer_id IN (${ph}))
      )`);
      params.push(...targetIds, ...targetIds, ...targetIds);
    }
  }
  if (req.query.bankerId && String(req.query.bankerId).trim() !== '' && req.query.bankerId !== 'undefined' && req.query.bankerId !== 'null') {
    const bnkIdNum = Number(req.query.bankerId);
    if (Number.isInteger(bnkIdNum) && bnkIdNum > 0) {
      const [[bnkUser]] = await pool.query(
        'SELECT id, legacy_source_id FROM users WHERE (id = ? OR legacy_source_id = ?) AND deleted_at IS NULL LIMIT 1',
        [bnkIdNum, bnkIdNum]
      );
      const targetIds = [bnkIdNum];
      if (bnkUser) {
        if (bnkUser.id && !targetIds.includes(bnkUser.id)) targetIds.push(bnkUser.id);
        if (bnkUser.legacy_source_id && !targetIds.includes(bnkUser.legacy_source_id)) targetIds.push(bnkUser.legacy_source_id);
      }
      const ph = targetIds.map(() => '?').join(',');
      clauses.push(`(
        l.banker_id IN (${ph})
        OR CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.banker_id')) AS UNSIGNED) IN (${ph})
      )`);
      params.push(...targetIds, ...targetIds);
    }
  }
  if(req.query.leadStep){
    const stageIdx = WORKFLOW_STAGES.findIndex(s => s.key === req.query.leadStep);
    if (stageIdx > 0) {
      const prevStages = WORKFLOW_STAGES.slice(0, stageIdx);
      prevStages.forEach(ps => {
        if (ps.key === 'payment') {
          clauses.push("EXISTS(SELECT 1 FROM lead_workflow_progress wp_prev WHERE wp_prev.lead_id=l.id AND wp_prev.stage_key=? AND wp_prev.status IN ('completed', 'in_progress'))");
        } else {
          clauses.push("EXISTS(SELECT 1 FROM lead_workflow_progress wp_prev WHERE wp_prev.lead_id=l.id AND wp_prev.stage_key=? AND wp_prev.status='completed')");
        }
        params.push(ps.key);
      });
    }
    if(req.query.stepStatus){
      clauses.push("EXISTS(SELECT 1 FROM lead_workflow_progress wp WHERE wp.lead_id=l.id AND wp.stage_key=? AND wp.status=?)");
      params.push(String(req.query.leadStep), String(req.query.stepStatus));
    } else {
      clauses.push("EXISTS(SELECT 1 FROM lead_workflow_progress wp WHERE wp.lead_id=l.id AND wp.stage_key=?)");
      params.push(String(req.query.leadStep));
    }
  } else if(req.query.stepStatus){
    clauses.push("EXISTS(SELECT 1 FROM lead_workflow_progress wp WHERE wp.lead_id=l.id AND wp.status=?)");
    params.push(String(req.query.stepStatus));
  }
  if (req.query.stateId && String(req.query.stateId).trim() !== '' && req.query.stateId !== 'undefined' && req.query.stateId !== 'null') {
    if (String(req.query.stateId).toLowerCase() === 'unassigned' || String(req.query.stateId) === '0') {
      clauses.push('(l.state_id IS NULL OR l.state_id = 0)');
    } else {
      const sIdNum = Number(req.query.stateId);
      if (Number.isInteger(sIdNum) && sIdNum > 0) {
        clauses.push('l.state_id = ?');
        params.push(sIdNum);
      }
    }
  }
  if (req.query.districtId && String(req.query.districtId).trim() !== '' && req.query.districtId !== 'undefined' && req.query.districtId !== 'null') {
    if (String(req.query.districtId).toLowerCase() === 'unassigned' || String(req.query.districtId) === '0') {
      clauses.push('(l.district_id IS NULL OR l.district_id = 0)');
    } else {
      const dIdNum = Number(req.query.districtId);
      if (Number.isInteger(dIdNum) && dIdNum > 0) {
        clauses.push('l.district_id = ?');
        params.push(dIdNum);
      }
    }
  }
  if (req.query.cityId && String(req.query.cityId).trim() !== '' && req.query.cityId !== 'undefined' && req.query.cityId !== 'null') {
    if (String(req.query.cityId).toLowerCase() === 'unassigned' || String(req.query.cityId) === '0') {
      clauses.push('(l.city_id IS NULL OR l.city_id = 0)');
    } else {
      const cIdNum = Number(req.query.cityId);
      if (Number.isInteger(cIdNum) && cIdNum > 0) {
        clauses.push('l.city_id = ?');
        params.push(cIdNum);
      }
    }
  }
  if (req.query.applicationNumber && String(req.query.applicationNumber).trim() !== '' && req.query.applicationNumber !== 'undefined' && req.query.applicationNumber !== 'null') {
    clauses.push('l.application_number = ?');
    params.push(String(req.query.applicationNumber).trim());
  }
  if (req.query.clientStatus && String(req.query.clientStatus).trim() !== '' && req.query.clientStatus !== 'undefined' && req.query.clientStatus !== 'null') {
    const cs = String(req.query.clientStatus).trim().toUpperCase();
    if (cs === 'ACTIVE' || cs === 'DECEASED') {
      clauses.push("COALESCE(UPPER(l.client_status), 'ACTIVE') = ?");
      params.push(cs);
    }
  }
  if (req.query.sanctionedLoad && String(req.query.sanctionedLoad).trim() !== '' && req.query.sanctionedLoad !== 'undefined' && req.query.sanctionedLoad !== 'null') {
    const rawLoad = String(req.query.sanctionedLoad).trim();
    if (/^[0-9]*\.?[0-9]+$/.test(rawLoad)) {
      clauses.push('CAST(l.sanctioned_load AS DECIMAL(10,3)) = CAST(? AS DECIMAL(10,3))');
      params.push(rawLoad);
    }
  }
  if (req.query.appliedCapacity && String(req.query.appliedCapacity).trim() !== '' && req.query.appliedCapacity !== 'undefined' && req.query.appliedCapacity !== 'null') {
    if (req.query.appliedCapacity === 'unassigned') {
      clauses.push(`(
        (SELECT lqp.approved_capacity FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id LIMIT 1) IS NULL 
        AND (l.applied_capacity IS NULL OR TRIM(l.applied_capacity) = '' OR l.applied_capacity NOT REGEXP '^[0-9]*\\\\.?[0-9]+$')
      )`);
    } else if (/^[0-9]*\.?[0-9]+$/.test(String(req.query.appliedCapacity).trim())) {
      clauses.push(`(
        ROUND(CAST(COALESCE(
          (SELECT lqp.approved_capacity FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id LIMIT 1),
          l.applied_capacity
        ) AS DECIMAL(10,2)), 1) = ROUND(?, 1)
      )`);
      params.push(String(req.query.appliedCapacity).trim());
    }
  }
  if(req.query.installationStatus){
    if(req.query.installationStatus === 'completed'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed'))");
    } else if(req.query.installationStatus === 'in_review'){
      clauses.push(`(
        (NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed'))
        AND (
          EXISTS(SELECT 1 FROM product_serials ps WHERE ps.lead_id=l.id)
          OR EXISTS(SELECT 1 FROM lead_installation_details lid WHERE lid.lead_id=l.id AND (COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0))
        )
      )`);
    } else if(req.query.installationStatus === 'pending'){
      clauses.push(`(
        (NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_i WHERE wp_i.lead_id=l.id AND wp_i.stage_key='installation' AND wp_i.status='completed'))
        AND NOT EXISTS(SELECT 1 FROM product_serials ps WHERE ps.lead_id=l.id)
        AND NOT EXISTS(SELECT 1 FROM lead_installation_details lid WHERE lid.lead_id=l.id AND (COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0))
      )`);
    }
  }
  if(req.query.subsidyType){
    const sType = String(req.query.subsidyType).trim().toLowerCase();
    if(sType === 'pm_disbursed' || sType === 'pm_redeemed' || sType === 'pm_verified' || sType === 'pm'){
      clauses.push("(COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL)");
    } else if(sType === 'pm_eligible' || sType === 'pm_applied'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL))");
    } else if(sType === 'pm_not_eligible' || sType === 'pm_rejected'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL))");
    } else if(sType === 'pm_not_applied' || sType === 'pm_pending'){
      clauses.push("(((NOT EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id)) OR (EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.pm_subsidy_eligible IS NULL))) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL)");
    } else if(sType === 'cm_disbursed' || sType === 'cm_redeemed' || sType === 'cm_verified' || sType === 'cm'){
      clauses.push("(l.cm_subsidy_approval_date IS NOT NULL)");
    } else if(sType === 'cm_eligible' || sType === 'cm_applied'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL))");
    } else if(sType === 'cm_not_eligible' || sType === 'cm_rejected'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL))");
    } else if(sType === 'cm_not_applied' || sType === 'cm_pending'){
      clauses.push("(((NOT EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id)) OR (EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND lqp.cm_subsidy_eligible IS NULL))) AND l.cm_subsidy_approval_date IS NULL)");
    } else if(sType === 'total_disbursed' || sType === 'total_redeemed' || sType === 'total_verified' || sType === 'total' || sType === 'any'){
      clauses.push("(COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL OR l.cm_subsidy_approval_date IS NOT NULL)");
    } else if(sType === 'total_eligible' || sType === 'total_applied'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND ((lqp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (lqp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL))))");
    } else if(sType === 'total_not_eligible' || sType === 'total_rejected'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND ((lqp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (lqp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL))))");
    } else if(sType === 'total_not_applied' || sType === 'total_pending' || sType === 'pending'){
      clauses.push("(((NOT EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id)) OR (EXISTS(SELECT 1 FROM lead_qualified_profiles lqp WHERE lqp.lead_id=l.id AND (lqp.pm_subsidy_eligible IS NULL OR lqp.cm_subsidy_eligible IS NULL)))) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL)");
    }
  }
  if(req.query.paymentStatus){
    if(req.query.paymentStatus === 'full'){
      clauses.push("(EXISTS(SELECT 1 FROM lead_workflow_progress wp_pay WHERE wp_pay.lead_id=l.id AND wp_pay.stage_key='payment' AND wp_pay.status='completed') AND (SELECT COALESCE(SUM(amount), 0) FROM lead_payments lp WHERE lp.lead_id=l.id) > 0)");
    } else if(req.query.paymentStatus === 'partial'){
      clauses.push("((NOT EXISTS(SELECT 1 FROM lead_workflow_progress wp_pay WHERE wp_pay.lead_id=l.id AND wp_pay.stage_key='payment' AND wp_pay.status='completed')) AND (SELECT COALESCE(SUM(amount), 0) FROM lead_payments lp WHERE lp.lead_id=l.id) > 0)");
    } else if(req.query.paymentStatus === 'none' || req.query.paymentStatus === 'unpaid' || req.query.paymentStatus === 'pending' || req.query.paymentStatus === 'need_focus'){
      clauses.push("(NOT EXISTS(SELECT 1 FROM lead_payments lp WHERE lp.lead_id=l.id AND lp.amount > 0))");
    }
  }
  if(/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.createdFrom||''))){clauses.push('l.created_at>=?');params.push(`${String(req.query.createdFrom)} 00:00:00`)}
  if(/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.createdTo||''))){clauses.push('l.created_at<DATE_ADD(?,INTERVAL 1 DAY)');params.push(`${String(req.query.createdTo)} 00:00:00`)}
  if(req.query.approvalStatus){clauses.push('l.approval_status=?');params.push(String(req.query.approvalStatus))}
  if(req.query.lifecycleStatus){clauses.push('l.lifecycle_status=?');params.push(String(req.query.lifecycleStatus))}
  if (req.query.portfolioStatus) {
    const portfolioStatus = String(req.query.portfolioStatus);
    const portfolioStatusSql = {
      pending_approval: "l.approval_status = 'pending'",
      active: "l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')",
      closed: '(l.lifecycle_status = \'closed\' OR l.loss_reason IS NOT NULL)',
      converted: "l.conversion_status = 'client'",
      lost: 'l.loss_reason IS NOT NULL',
    }[portfolioStatus];
    if (!portfolioStatusSql) return res.status(422).json({ message: 'Invalid portfolio status filter' });
    clauses.push(portfolioStatusSql);
  }
  if(req.query.listScope==='approval'){clauses.push("l.approval_status='pending'")}
  if(req.query.listScope==='lead'){
    if(!onlyTrashed){
      clauses.push("l.approval_status='approved' AND l.lifecycle_status='open' AND l.conversion_status IN ('lead','conversion_pending','reverted')");
    } else {
      clauses.push("l.approval_status='approved'");
    }
  }
  if(req.query.listScope==='closure'){clauses.push(closureLostSql)}
  if(req.query.closureOutcome==='closed_won'){clauses.push(closureWonSql)}
  if(req.query.closureOutcome==='closed_lost'){clauses.push(closureLostSql)}
  if(req.query.assignmentStatus==='assigned'){clauses.push('(l.assigned_to_id IS NOT NULL OR l.legacy_assigned_to IS NOT NULL)')}
  if(req.query.assignmentStatus==='unassigned'){clauses.push('(l.assigned_to_id IS NULL AND l.legacy_assigned_to IS NULL)')}
  const parsePositiveId = (val) => {
    if (val === undefined || val === null) return null;
    const s = String(val).trim();
    if (!s || s === 'undefined' || s === 'null') return null;
    const n = Number(s);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const hierarchyTargets = [
    parsePositiveId(req.query.circleId),
    parsePositiveId(req.query.divisionId),
    parsePositiveId(req.query.subDivisionId),
  ].filter(Boolean);

  if (hierarchyTargets.length > 0) {
    const subtrees = await Promise.all(hierarchyTargets.map((id) => descendantIds(id, pool, onlyTrashed)));
    // Skip any ancestor subtree when a stricter child target is already contained within it
    const activeSubtrees = subtrees.filter((tree, idx) => {
      for (let j = idx + 1; j < hierarchyTargets.length; j += 1) {
        if (tree.includes(hierarchyTargets[j])) return false;
      }
      return true;
    });
    for (const tree of activeSubtrees) {
      const targetIds = tree.length ? tree : [];
      if (!targetIds.length) continue;
      const ph = targetIds.map(() => '?').join(',');
      clauses.push(`(l.lead_owner_id IN (${ph}) OR l.assigned_to_id IN (${ph}) OR l.supervisor_id IN (${ph}) OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id IN (${ph})))`);
      params.push(...targetIds, ...targetIds, ...targetIds, ...targetIds);
    }
  }

  if (req.query.supervisorId && String(req.query.supervisorId).trim() !== '' && req.query.supervisorId !== 'undefined' && req.query.supervisorId !== 'null') {
    const supIdNum = Number(req.query.supervisorId);
    if (Number.isInteger(supIdNum) && supIdNum > 0) {
      clauses.push('(l.supervisor_id=? OR l.assigned_to_id=? OR l.lead_owner_id=? OR EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id AND la.user_id = ?))');
      params.push(supIdNum, supIdNum, supIdNum, supIdNum);
    }
  }
  if(req.query.supervisorAssignmentStatus==='assigned'){clauses.push('l.supervisor_id IS NOT NULL')}
  if(req.query.supervisorAssignmentStatus==='unassigned'){clauses.push('l.supervisor_id IS NULL')}
  const where=clauses.join(' AND '); 
  const needsRoleJoin = Boolean(search || req.query.ownerRole || req.query.roleCode);
  const countJoin = needsRoleJoin ? 'JOIN users o ON o.id=l.lead_owner_id JOIN roles orr ON orr.id=o.role_id' : '';
  const joins='JOIN users o ON o.id=l.lead_owner_id JOIN roles orr ON orr.id=o.role_id JOIN users a ON a.id=l.added_by LEFT JOIN users atu_id ON atu_id.id=l.assigned_to_id LEFT JOIN roles atu_r ON atu_r.id=atu_id.role_id LEFT JOIN users atu_legacy ON l.assigned_to_id IS NULL AND atu_legacy.legacy_source_id=l.legacy_assigned_to LEFT JOIN users sup ON sup.id=l.supervisor_id LEFT JOIN geographic_states gs ON gs.id=l.state_id LEFT JOIN geographic_districts gd ON gd.id=l.district_id LEFT JOIN geographic_cities gc ON gc.id=l.city_id';
  const [countResult,rowsResult]=await Promise.all([
    pool.query(`SELECT COUNT(*) total FROM leads l ${countJoin} WHERE ${where}`,params),
    pool.query(`SELECT ${selectLead},
      COALESCE(NULLIF((SELECT GROUP_CONCAT(DISTINCT u_la.name ORDER BY r_la.rank ASC, u_la.name ASC SEPARATOR ', ') FROM lead_assignments la JOIN users u_la ON u_la.id = la.user_id AND u_la.deleted_at IS NULL JOIN roles r_la ON r_la.id = u_la.role_id WHERE la.lead_id = l.id), ''), COALESCE(atu_id.name,atu_legacy.name)) assigned_to_name,
      COALESCE(NULLIF((SELECT GROUP_CONCAT(DISTINCT u_div.name ORDER BY u_div.name ASC SEPARATOR ', ') FROM lead_assignments la_div JOIN users u_div ON u_div.id = la_div.user_id AND u_div.deleted_at IS NULL JOIN roles r_div ON r_div.id = u_div.role_id WHERE la_div.lead_id = l.id AND r_div.code = 'DEALER'), ''), CASE WHEN atu_r.code = 'DEALER' THEN atu_id.name WHEN orr.code = 'DEALER' THEN o.name ELSE NULL END) AS division_member_name,
      COALESCE(NULLIF((SELECT GROUP_CONCAT(DISTINCT u_rm.name ORDER BY u_rm.name ASC SEPARATOR ', ') FROM lead_assignments la_rm JOIN users u_rm ON u_rm.id = la_rm.user_id AND u_rm.deleted_at IS NULL JOIN roles r_rm ON r_rm.id = u_rm.role_id WHERE la_rm.lead_id = l.id AND r_rm.code = 'RM'), ''), CASE WHEN atu_r.code = 'RM' THEN atu_id.name WHEN orr.code = 'RM' THEN o.name ELSE NULL END) AS sub_division_member_name,
      COALESCE(sup.name, NULLIF((SELECT GROUP_CONCAT(DISTINCT u_sup.name ORDER BY u_sup.name ASC SEPARATOR ', ') FROM lead_assignments la_sup JOIN users u_sup ON u_sup.id = la_sup.user_id AND u_sup.deleted_at IS NULL JOIN roles r_sup ON r_sup.id = u_sup.role_id WHERE la_sup.lead_id = l.id AND r_sup.code = 'SUPERVISOR'), ''), CASE WHEN atu_r.code = 'SUPERVISOR' THEN atu_id.name WHEN orr.code = 'SUPERVISOR' THEN o.name ELSE NULL END) AS feeder_member_name
      FROM leads l ${joins} WHERE ${where} ORDER BY l.id DESC LIMIT ? OFFSET ?`,[...params,pageSize,offset]),
  ]);
  const count=countResult[0][0],rows=rowsResult[0];
  const totalPages = isAll ? 1 : Math.ceil(count.total / pageSize);

  let roleCounts = [];
  try {
    const roleWhereClauses = clauses.filter(c => !c.includes('orr.code = ?'));
    const roleParams = [];
    let pIdx = 0;
    clauses.forEach((c) => {
      const qMarks = (c.match(/\?/g) || []).length;
      if (!c.includes('orr.code = ?')) {
        roleParams.push(...params.slice(pIdx, pIdx + qMarks));
      }
      pIdx += qMarks;
    });
    const roleWhere = roleWhereClauses.join(' AND ');
    const [rcRows] = await pool.query(
      `SELECT orr.code as role_code, orr.name as role_name, COUNT(*) as total
       FROM leads l
       JOIN users o ON o.id=l.lead_owner_id
       JOIN roles orr ON orr.id=o.role_id
       WHERE ${roleWhere}
       GROUP BY orr.code, orr.name
       ORDER BY total DESC`,
      roleParams
    );
    roleCounts = rcRows.map(r => ({ roleCode: r.role_code, roleName: r.role_name, count: Number(r.total) }));
  } catch (err) {
    console.error('Error fetching roleCounts:', err.message);
  }

  let teamMembers = [];
  if (downlineSubtreeIds.length > 0) {
    try {
      const [tmRows] = await pool.query(
        `SELECT u.id, u.name, u.phone, r.code as role_code, r.name as role_name, r.rank as role_rank
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.id IN (?) AND u.deleted_at IS NULL AND r.code != 'CLIENT'
         ORDER BY r.rank ASC, u.name ASC`,
        [downlineSubtreeIds]
      );
      teamMembers = tmRows.map(r => ({ id: r.id, name: r.name, phone: r.phone, roleCode: r.role_code, roleName: r.role_name }));
    } catch (err) {
      console.error('Error fetching teamMembers:', err.message);
    }
  }

  res.json({
    items: rows.map(mapLead),
    total: count.total,
    page: isAll ? 1 : page,
    pageSize: isAll ? count.total : pageSize,
    pages: totalPages,
    totalPages,
    roleCounts,
    teamMembers,
  });
}));

router.post('/', authorize('leads.create'), asyncHandler(async(req,res)=>{
  const input=createSchema.parse(req.body); await assertVisible(req.user,input.leadOwnerId); const connection=await pool.getConnection();
  try{await connection.beginTransaction();
    const [[owner]]=await connection.query("SELECT u.id,up.geography FROM users u LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL FOR UPDATE",[input.leadOwnerId]); if(!owner){const e=new Error('Lead owner is not active');e.status=422;throw e}
    const [[existingLead]]=await connection.query('SELECT id FROM leads WHERE phone=? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',[input.phone]); if(existingLead){const e=new Error('Phone number already exists in Leads');e.status=409;throw e}
    const [[existingUser]]=await connection.query('SELECT id FROM users WHERE phone=? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',[input.phone]); if(existingUser){const e=new Error('Phone number already exists in Users');e.status=409;throw e}
    let clientId=null;
    if(input.createUserAccount){const [[clientRole]]=await connection.query("SELECT id FROM roles WHERE code='CLIENT'");const hash=await bcrypt.hash('12345678',12);const [created]=await connection.query("INSERT INTO users (public_id,legacy_unique_id,parent_id,role_id,name,phone,password_hash,password_show,status,created_by) VALUES (?,?,?,?,?,?,?,'12345678','active',?)",[crypto.randomUUID(),input.phone,input.leadOwnerId,clientRole.id,input.name,input.phone,hash,req.user.id]);clientId=created.insertId;await connection.query('INSERT INTO user_profiles (user_id,username,personal_details,employment_details,business_details,geography) VALUES (?,?,JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT())',[clientId,input.phone])}
    const geography=typeof owner.geography==='string'?JSON.parse(owner.geography||'{}'):(owner.geography||{});const stateId=geography.stateIds?.[0]||null;const districtId=geography.districtIds?.[0]||null;const cityId=geography.cityIds?.[0]||null;
    // A login account is only an access credential for the new lead. It must not
    // convert the lead into a client; conversion happens through the dedicated
    // Convert to Client workflow after approval.
    const [createdLead]=await connection.query('INSERT INTO leads (public_id,name,phone,lead_owner_id,added_by,client_id,conversion_status,state_id,district_id,city_id,join_as) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[crypto.randomUUID(),input.name,input.phone,input.leadOwnerId,req.user.id,clientId,'lead',stateId,districtId,cityId,'Lead']);
    await audit(req.user.id,'lead.created','lead',createdLead.insertId,{userAccountCreated:Boolean(clientId)},req,connection);await connection.commit();req.app.locals.broadcast?.({type:'leads.changed',action:'created',leadId:createdLead.insertId});res.status(201).json({id:createdLead.insertId,message:'Lead created successfully',clientAccount:clientId?{username:input.phone,temporaryPassword:'12345678'}:null});
  }catch(error){await connection.rollback();if(error.code==='ER_DUP_ENTRY'){error.status=409;error.message='Phone number already in use'}throw error}finally{connection.release()}
}));

router.post('/authenticity-action', authorize('leads.approve'), asyncHandler(async(req,res)=>{
  const input=z.object({leadIds:z.array(z.coerce.number().int().positive()).min(1).max(100),action:z.enum(['verified','delete'])}).parse(req.body);
  const visibleIds=new Set(await visibleLeadIds(req.user)); if(input.leadIds.some((id)=>!visibleIds.has(id)))return res.status(403).json({message:'One or more leads are outside your hierarchy'});
  const connection=await pool.getConnection();
  try{await connection.beginTransaction();const placeholders=input.leadIds.map(()=>'?').join(',');
    const [leads]=await connection.query(`SELECT id,client_id FROM leads WHERE id IN (${placeholders}) AND approval_status='pending' AND deleted_at IS NULL FOR UPDATE`,input.leadIds);
    if(leads.length!==input.leadIds.length){const e=new Error('Only pending leads can be processed');e.status=409;throw e}
    if(input.action==='verified'){
      await connection.query(`UPDATE leads SET approval_status='approved',approved_by=?,approved_at=NOW() WHERE id IN (${placeholders})`,[req.user.id,...input.leadIds]);
      for (const leadId of input.leadIds) await ensureWorkflow(connection,leadId);
    }else{
      const clientIds = leads.map((lead) => lead.client_id).filter(Boolean);
      const phones = leads.map((lead) => lead.phone).filter(Boolean);
      if (phones.length) {
        const [phoneUsers] = await connection.query(
          `SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.phone IN (${phones.map(() => '?').join(',')}) AND r.code='CLIENT' AND u.deleted_at IS NULL`,
          phones
        );
        phoneUsers.forEach((pu) => {
          if (!clientIds.includes(pu.id)) clientIds.push(pu.id);
        });
      }

      // 1. Soft-delete the leads
      await connection.query(
        `UPDATE leads SET deleted_at = NOW() WHERE id IN (${placeholders})`,
        input.leadIds
      );

      // 2. Soft-delete / deactivate associated client accounts if any
      if (clientIds.length) {
        await connection.query(
          `UPDATE users SET status = 'inactive', deleted_at = NOW() WHERE id IN (${clientIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
          clientIds
        );
      }
    }
    await audit(req.user.id,input.action==='verified'?'lead.bulk_verified':'lead.bulk_trashed','lead',null,{leadIds:input.leadIds},req,connection);await connection.commit();req.app.locals.broadcast?.({type:'leads.changed',action:input.action==='verified'?'verified':'trashed',leadIds:input.leadIds});res.json({message:input.action==='verified'?`${input.leadIds.length} lead(s) verified successfully`:`${input.leadIds.length} lead(s) moved to trash successfully`});
  }catch(error){await connection.rollback();throw error}finally{connection.release()}
}));

router.post('/bulk-trash', authorize('leads.delete'), asyncHandler(async(req, res) => {
  const input = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1).max(100)
  }).parse(req.body);
  const visibleIds = new Set(await visibleLeadIds(req.user));
  if (input.leadIds.some((id) => !visibleIds.has(id))) {
    return res.status(403).json({ message: 'One or more leads are outside your hierarchy' });
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const placeholders = input.leadIds.map(() => '?').join(',');
    const [leads] = await connection.query(
      `SELECT id, client_id, phone FROM leads WHERE id IN (${placeholders}) AND deleted_at IS NULL FOR UPDATE`,
      input.leadIds
    );
    if (!leads.length) return res.status(404).json({ message: 'No matching active leads found to trash' });

    // 1. Soft-delete the leads
    await connection.query(
      `UPDATE leads SET deleted_at = NOW() WHERE id IN (${placeholders})`,
      input.leadIds
    );

    // 2. Soft-delete / deactivate associated client accounts if any
    const clientIds = leads.map((l) => l.client_id).filter(Boolean);
    const phones = leads.map((l) => l.phone).filter(Boolean);
    if (phones.length) {
      const [phoneUsers] = await connection.query(
        `SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.phone IN (${phones.map(() => '?').join(',')}) AND r.code='CLIENT' AND u.deleted_at IS NULL`,
        phones
      );
      phoneUsers.forEach((pu) => {
        if (!clientIds.includes(pu.id)) clientIds.push(pu.id);
      });
    }
    if (clientIds.length) {
      await connection.query(
        `UPDATE users SET status = 'inactive', deleted_at = NOW() WHERE id IN (${clientIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
        clientIds
      );
    }

    await audit(req.user.id, 'lead.trashed', 'lead', null, { leadIds: input.leadIds }, req, connection);
    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'trashed', leadIds: input.leadIds });
    res.json({ message: `${leads.length} lead(s) moved to trash successfully` });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.post('/restore', authorize('leads.delete'), asyncHandler(async(req, res) => {
  const input = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1).max(100)
  }).parse(req.body);
  const visibleIds = new Set(await visibleLeadIds(req.user, true));
  if (input.leadIds.some((id) => !visibleIds.has(id))) {
    return res.status(403).json({ message: 'One or more leads are outside your hierarchy' });
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const placeholders = input.leadIds.map(() => '?').join(',');
    const [leads] = await connection.query(
      `SELECT id, client_id, phone FROM leads WHERE id IN (${placeholders}) AND deleted_at IS NOT NULL FOR UPDATE`,
      input.leadIds
    );
    if (!leads.length) return res.status(404).json({ message: 'No matching trashed leads found to restore' });

    // 1. Restore the leads
    await connection.query(
      `UPDATE leads SET deleted_at = NULL WHERE id IN (${placeholders})`,
      input.leadIds
    );

    // 2. Restore associated client users if any
    const clientIds = leads.map((l) => l.client_id).filter(Boolean);
    const phones = leads.map((l) => l.phone).filter(Boolean);
    if (phones.length) {
      const [phoneUsers] = await connection.query(
        `SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.phone IN (${phones.map(() => '?').join(',')}) AND r.code='CLIENT'`,
        phones
      );
      phoneUsers.forEach((pu) => {
        if (!clientIds.includes(pu.id)) clientIds.push(pu.id);
      });
    }
    if (clientIds.length) {
      await connection.query(
        `UPDATE users SET status = 'active', deleted_at = NULL WHERE id IN (${clientIds.map(() => '?').join(',')})`,
        clientIds
      );
    }

    await audit(req.user.id, 'lead.restored', 'lead', null, { leadIds: input.leadIds }, req, connection);
    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'restored', leadIds: input.leadIds });
    res.json({ message: `${leads.length} lead(s) restored successfully` });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.post('/permanent-delete', authorize('leads.delete'), asyncHandler(async(req, res) => {
  const input = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).optional().default([]),
    phones: z.array(z.string()).optional().default([]),
    userIds: z.array(z.coerce.number().int().positive()).optional().default([])
  }).parse(req.body);

  if (!input.leadIds.length && !input.phones.length && !input.userIds.length) {
    return res.status(400).json({ message: 'Please provide leadIds, phones, or userIds to permanently delete' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [[adminUser]] = await connection.query(`SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='ADMIN' ORDER BY u.id ASC LIMIT 1`);
    const fallbackAdminId = adminUser ? adminUser.id : 1;

    const targetLeadIds = new Set(input.leadIds);
    const targetClientUserIds = new Set(input.userIds);
    const resolvedPhones = new Set(input.phones.map(p => String(p).trim()).filter(Boolean));

    // 1. If phones provided, locate matching leads and users
    if (resolvedPhones.size > 0) {
      const phoneArr = [...resolvedPhones];
      const pPlaceholders = phoneArr.map(() => '?').join(',');

      const [leadsByPhone] = await connection.query(
        `SELECT id, client_id, phone FROM leads WHERE phone IN (${pPlaceholders}) FOR UPDATE`,
        phoneArr
      );
      leadsByPhone.forEach(l => {
        targetLeadIds.add(l.id);
        if (l.client_id) targetClientUserIds.add(l.client_id);
      });

      const [usersByPhone] = await connection.query(
        `SELECT u.id, u.phone, r.code as role_code, u.deleted_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.phone IN (${pPlaceholders}) FOR UPDATE`,
        phoneArr
      );
      usersByPhone.forEach(u => {
        // Automatically purge client users or already soft-deleted users
        if (u.role_code === 'CLIENT' || u.deleted_at) {
          targetClientUserIds.add(u.id);
        }
      });
    }

    const finalLeadIds = [...targetLeadIds];
    if (finalLeadIds.length > 0) {
      const visibleIds = new Set(await visibleLeadIds(req.user, connection, true));
      if (finalLeadIds.some((id) => !visibleIds.has(id))) {
        await connection.rollback();
        return res.status(403).json({ message: 'One or more leads are outside your hierarchy' });
      }

      const lPlaceholders = finalLeadIds.map(() => '?').join(',');
      const [leads] = await connection.query(
        `SELECT id, client_id, phone FROM leads WHERE id IN (${lPlaceholders}) FOR UPDATE`,
        finalLeadIds
      );

      leads.forEach(l => {
        if (l.client_id) targetClientUserIds.add(l.client_id);
        if (l.phone) resolvedPhones.add(l.phone);
      });

      // Disassociate inventory serials & stock movements & invoices
      await connection.query(`UPDATE product_serials SET lead_id=NULL WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`UPDATE stock_movements SET lead_id=NULL WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`UPDATE invoices SET lead_id=NULL WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);

      // Delete all lead auxiliary records
      await connection.query(`DELETE FROM lead_assignments WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_assignment_history WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_conversion_requests WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_installation_details WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_payments WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_documents WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_document_profiles WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_qualified_profiles WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_followups WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_workflow_history WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM lead_workflow_progress WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);
      await connection.query(`DELETE FROM system_notifications WHERE lead_id IN (${lPlaceholders})`, finalLeadIds);

      // Permanently delete from leads table
      await connection.query(`DELETE FROM leads WHERE id IN (${lPlaceholders})`, finalLeadIds);

      // Remove physical lead document folders from disk safely
      for (const leadId of finalLeadIds) {
        const leadFolder = path.join(leadUploadRoot, String(leadId));
        if (fs.existsSync(leadFolder)) {
          try { fs.rmSync(leadFolder, { recursive: true, force: true }); } catch {}
        }
      }
    }

    // Purge associated client user accounts / deleted users
    const finalUserIds = [...targetClientUserIds];
    if (finalUserIds.length > 0) {
      const uPlaceholders = finalUserIds.map(() => '?').join(',');

      // Detach nullable FK references on surviving leads
      await connection.query(`UPDATE leads SET client_id=NULL WHERE client_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE leads SET banker_id=NULL WHERE banker_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE leads SET assigned_to_id=NULL WHERE assigned_to_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE leads SET approved_by=NULL WHERE approved_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE leads SET closed_by=NULL WHERE closed_by IN (${uPlaceholders})`, finalUserIds);

      // Reassign non-nullable FK references in leads to fallback admin
      await connection.query(`UPDATE leads SET added_by=? WHERE added_by IN (${uPlaceholders})`, [fallbackAdminId, ...finalUserIds]);
      await connection.query(`UPDATE leads SET lead_owner_id=? WHERE lead_owner_id IN (${uPlaceholders})`, [fallbackAdminId, ...finalUserIds]);

      // Auxiliary tables referencing users
      await connection.query(`UPDATE lead_documents SET uploaded_by=NULL WHERE uploaded_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_followups SET created_by=NULL WHERE created_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_conversion_requests SET requested_by=? WHERE requested_by IN (${uPlaceholders})`, [fallbackAdminId, ...finalUserIds]);
      await connection.query(`UPDATE lead_conversion_requests SET reviewed_by=NULL WHERE reviewed_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_qualified_profiles SET updated_by=NULL WHERE updated_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_document_profiles SET updated_by=NULL WHERE updated_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_workflow_history SET changed_by=NULL WHERE changed_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_workflow_progress SET updated_by=NULL WHERE updated_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE lead_installation_details SET installer_id=NULL WHERE installer_id IN (${uPlaceholders})`, finalUserIds);

      await connection.query(`UPDATE app_settings SET updated_by=NULL WHERE updated_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE served_geographies SET updated_by=NULL WHERE updated_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE user_menu_permissions SET assigned_by=NULL WHERE assigned_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE user_permission_overrides SET assigned_by=NULL WHERE assigned_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE users SET created_by=NULL WHERE created_by IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`UPDATE users SET parent_id=NULL WHERE parent_id IN (${uPlaceholders})`, finalUserIds);

      await connection.query(`DELETE FROM system_notifications WHERE recipient_user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_profiles WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_documents WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM profile_status_histories WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_menu_permissions WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_permission_overrides WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_notification_preferences WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM user_notification_reads WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM refresh_sessions WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM billing_number_counters WHERE user_id IN (${uPlaceholders})`, finalUserIds);
      await connection.query(`DELETE FROM audit_logs WHERE actor_user_id IN (${uPlaceholders})`, finalUserIds);

      await connection.query(`DELETE u FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id IN (${uPlaceholders}) AND (r.code='CLIENT' OR u.deleted_at IS NOT NULL)`, finalUserIds);

      // Delete user physical upload folders safely
      for (const uId of finalUserIds) {
        const userUploadDir = path.join(__dirname, '../../uploads/users', String(uId));
        if (fs.existsSync(userUploadDir)) {
          try { fs.rmSync(userUploadDir, { recursive: true, force: true }); } catch {}
        }
      }
    }

    await audit(req.user.id, 'lead.permanently_deleted', 'lead', null, {
      deletedLeadIds: finalLeadIds,
      deletedUserIds: finalUserIds,
      freedPhones: [...resolvedPhones]
    }, req, connection);

    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'permanently_deleted', leadIds: finalLeadIds });
    req.app.locals.broadcast?.({ type: 'users.changed', action: 'permanently_deleted', userIds: finalUserIds });

    res.json({
      success: true,
      message: `${finalLeadIds.length} lead(s) and ${finalUserIds.length} associated user(s) permanently deleted from database`,
      deletedLeadsCount: finalLeadIds.length,
      deletedUsersCount: finalUserIds.length,
      freedPhones: [...resolvedPhones]
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.post('/find-records', authorize('leads.view'), asyncHandler(async(req, res) => {
  const isGlobalUser = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  if (!isGlobalUser) {
    return res.status(403).json({ message: 'Only Admin and Admin employees can access Find/Create Records tool' });
  }
  const rawRecords = Array.isArray(req.body.records) 
    ? req.body.records 
    : (Array.isArray(req.body.rows) 
        ? req.body.rows 
        : (Array.isArray(req.body.applicationNumbers) ? req.body.applicationNumbers.map((num, i) => ({ applicationNumber: num, rowNumber: i + 1 })) : []));

  if (!rawRecords.length) {
    return res.json({
      summary: { total: 0, matched: 0, missing: 0, approval: 0, list: 0, closure: 0, trashed: 0 },
      results: [],
      records: []
    });
  }

  const searchKeysSet = new Set();
  const normalizedRecords = rawRecords.map((r, idx) => {
    const consNo = String(
      r.consumerNumber || r.consumerNo || r['Consumer Number'] || r['Consumer No'] || r['Consumer No.'] || r['K Number'] || r['K No'] || r['consumer_no'] || ''
    ).trim().replace(/^['"]/, '').replace(/['"]$/, '');
    const appNo = String(r.applicationNumber || r.appNo || r['Application Number'] || r['Application No'] || r['application_number'] || '').trim();
    const regNo = String(r.consumerRegistrationNumber || r['Consumer Registration Number'] || '').trim();
    const clientName = String(r.clientName || r.consumerName || r['Consumer Name'] || r['Client Name'] || r['Name'] || '').trim();
    const mobile = String(r.mobile || r.phone || r['Mobile No. of Consumer'] || r['Mobile'] || r['Phone'] || '').trim();
    const email = String(r.email || r['Email of Consumer'] || r['Email'] || '').trim();
    const address = String(r.address || r['Consumer Address'] || r['Address'] || '').trim();
    const district = String(r.district || r['District Name'] || r['District'] || '').trim();
    const state = String(r.state || r['State Name'] || r['State'] || '').trim();
    const scheme = String(r.scheme || r['Scheme (PM Surya Ghar/ Scheme 4/Scheme 5)'] || r['Scheme'] || '').trim();
    const currentStatus = String(r.currentStatus || r.excelStatus || r['Current Status of Application'] || r['Status'] || '').trim();
    const capacity = String(r.capacity || r.sanctionLoad || r['Sanction Load (kWp)'] || r['Proposed PV Capacity (kWp)'] || '').trim();
    const subDivision = String(r.subDivision || r['Sub Division Name'] || '').trim();
    const discom = String(r.discom || r['Discom Name'] || '').trim();
    const submittedDate = String(r.submittedDate || r['Application Submitted Date'] || '').trim();

    if (consNo) {
      searchKeysSet.add(consNo.toUpperCase());
      searchKeysSet.add(`'${consNo}`.toUpperCase());
    }
    if (appNo) searchKeysSet.add(appNo.toUpperCase());
    if (regNo) searchKeysSet.add(regNo.toUpperCase());

    return {
      rowNumber: r.rowNumber || idx + 1,
      consumerNumber: consNo,
      applicationNumber: appNo,
      consumerRegistrationNumber: regNo,
      clientName,
      mobile,
      email,
      address,
      district,
      state,
      scheme,
      currentStatus,
      capacity,
      subDivision,
      discom,
      submittedDate,
      raw: r
    };
  });

  const searchKeys = [...searchKeysSet];
  const foundLeadsMap = new Map();

  if (searchKeys.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < searchKeys.length; i += chunkSize) {
      const chunk = searchKeys.slice(i, i + chunkSize);
      const [rows] = await pool.query(
        `SELECT 
          l.id,
          l.public_id,
          l.name,
          l.phone,
          l.email,
          l.address,
          l.approval_status,
          l.lifecycle_status,
          l.conversion_status,
          l.loss_reason,
          l.deleted_at,
          l.consumer_no,
          l.application_number,
          l.sanctioned_load,
          l.applied_capacity,
          l.support_capacity,
          l.created_at,
          l.approved_at,
          l.closed_at,
          l.lead_owner_id,
          o.name AS owner_name,
          o.phone AS owner_phone,
          orr.name AS owner_role_name,
          gs.name AS state_name,
          gd.name AS district_name,
          gc.name AS city_name
        FROM leads l
        JOIN users o ON o.id = l.lead_owner_id
        JOIN roles orr ON orr.id = o.role_id
        LEFT JOIN geographic_states gs ON gs.id = l.state_id
        LEFT JOIN geographic_districts gd ON gd.id = l.district_id
        LEFT JOIN geographic_cities gc ON gc.id = l.city_id
        WHERE l.consumer_no IN (?)
           OR l.application_number IN (?)`,
        [chunk, chunk]
      );

      for (const row of rows) {
        if (row.consumer_no) {
          const cleanCons = String(row.consumer_no).trim().replace(/^['"]/, '').replace(/['"]$/, '').toUpperCase();
          if (cleanCons) foundLeadsMap.set(cleanCons, row);
          foundLeadsMap.set(String(row.consumer_no).trim().toUpperCase(), row);
        }
        if (row.application_number) {
          foundLeadsMap.set(String(row.application_number).trim().toUpperCase(), row);
        }
      }
    }
  }

  function getLeadLocation(lead) {
    if (lead.deleted_at) {
      return { page: 'trashed', pageLabel: 'Trashed Leads', route: '/leads' };
    }
    if (lead.approval_status === 'pending') {
      return { page: 'approval', pageLabel: 'Leads for Approval', route: '/leads/approval' };
    }
    if (lead.lifecycle_status === 'closed' || lead.conversion_status === 'client' || lead.loss_reason) {
      return { page: 'closure', pageLabel: 'Lead Closure', route: '/leads/closure' };
    }
    return { page: 'list', pageLabel: 'Lead List', route: '/leads' };
  }

  let totalMatched = 0;
  let totalMissing = 0;
  let inApproval = 0;
  let inList = 0;
  let inClosure = 0;
  let inTrashed = 0;

  const results = normalizedRecords.map((item) => {
    const consKey = item.consumerNumber ? item.consumerNumber.toUpperCase() : '';
    const appKey = item.applicationNumber ? item.applicationNumber.toUpperCase() : '';
    const regKey = item.consumerRegistrationNumber ? item.consumerRegistrationNumber.toUpperCase() : '';

    // Match by Consumer Number as primary key
    const lead = (consKey && foundLeadsMap.get(consKey)) || 
                 (!consKey && appKey && foundLeadsMap.get(appKey)) || 
                 (!consKey && !appKey && regKey && foundLeadsMap.get(regKey)) || 
                 null;

    if (lead) {
      totalMatched++;
      const loc = getLeadLocation(lead);
      if (loc.page === 'approval') inApproval++;
      else if (loc.page === 'list') inList++;
      else if (loc.page === 'closure') inClosure++;
      else if (loc.page === 'trashed') inTrashed++;

      return {
        excelRowNumber: item.rowNumber,
        rowNumber: item.rowNumber,
        application_number: item.applicationNumber || lead.application_number || '—',
        applicationNumber: item.applicationNumber || lead.application_number || '—',
        consumer_registration_no: item.consumerRegistrationNumber || '',
        consumerRegistrationNumber: item.consumerRegistrationNumber || '',
        consumer_no: item.consumerNumber || lead.consumer_no || '—',
        consumerNumber: item.consumerNumber || lead.consumer_no || '—',
        client_name: item.clientName || lead.name || '—',
        clientName: item.clientName || lead.name || '—',
        phone: item.mobile || lead.phone || '—',
        mobile: item.mobile || lead.phone || '—',
        email: item.email || lead.email || '',
        address: item.address || lead.address || '—',
        district_name: item.district || lead.district_name || '—',
        district: item.district || lead.district_name || '—',
        state_name: item.state || lead.state_name || '—',
        state: item.state || lead.state_name || '—',
        scheme: item.scheme,
        excelStatus: item.currentStatus,
        capacity: item.capacity || lead.sanctioned_load || '',
        subDivision: item.subDivision,
        discom: item.discom,
        submittedDate: item.submittedDate,
        isMatched: true,
        isFound: true,
        matchType: loc.page,
        location: loc.page,
        locationLabel: loc.pageLabel,
        locationRoute: loc.route,
        lead_id: lead.id,
        lead: {
          id: lead.id,
          publicId: lead.public_id,
          name: lead.name,
          phone: lead.phone,
          email: lead.email,
          address: lead.address,
          applicationNumber: lead.application_number,
          consumerNo: lead.consumer_no,
          page: loc.page,
          pageLabel: loc.pageLabel,
          approvalStatus: lead.approval_status,
          lifecycleStatus: lead.lifecycle_status,
          conversionStatus: lead.conversion_status,
          ownerName: lead.owner_name,
          ownerRole: lead.owner_role_name,
          district: lead.district_name,
          state: lead.state_name,
          createdAt: lead.created_at,
          url: `/leads/${lead.id}/workflow`
        }
      };
    } else {
      totalMissing++;
      return {
        excelRowNumber: item.rowNumber,
        rowNumber: item.rowNumber,
        application_number: item.applicationNumber || item.consumerRegistrationNumber || '—',
        applicationNumber: item.applicationNumber || item.consumerRegistrationNumber || '—',
        consumer_registration_no: item.consumerRegistrationNumber || '',
        consumerRegistrationNumber: item.consumerRegistrationNumber || '',
        consumer_no: item.consumerNumber || '—',
        consumerNumber: item.consumerNumber || '—',
        client_name: item.clientName || '—',
        clientName: item.clientName || '—',
        phone: item.mobile || '—',
        mobile: item.mobile || '—',
        email: item.email || '',
        address: item.address || '—',
        district_name: item.district || '—',
        district: item.district || '—',
        state_name: item.state || '—',
        state: item.state || '—',
        scheme: item.scheme,
        excelStatus: item.currentStatus,
        capacity: item.capacity,
        subDivision: item.subDivision,
        discom: item.discom,
        submittedDate: item.submittedDate,
        isMatched: false,
        isFound: false,
        matchType: 'missing',
        location: 'missing',
        locationLabel: 'Not in Database',
        locationRoute: null,
        lead_id: null,
        lead: null
      };
    }
  });

  res.json({
    summary: {
      total: normalizedRecords.length,
      matched: totalMatched,
      missing: totalMissing,
      approval: inApproval,
      list: inList,
      closure: inClosure,
      trashed: inTrashed
    },
    results,
    records: results
  });
}));

// --- SYNC LEADS WITH PM PORTAL: PREVIEW & VERIFY ---
router.post('/sync-pm-portal/preview', authorize('leads.view'), asyncHandler(async(req, res) => {
  const isGlobalUser = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  if (!isGlobalUser) {
    return res.status(403).json({ message: 'Only Admin and Admin employees can use Sync Leads with PM Portal tool' });
  }
  const rawRows = Array.isArray(req.body.rows) ? req.body.rows : (Array.isArray(req.body.records) ? req.body.records : []);
  if (!rawRows.length) {
    return res.json({
      summary: { total: 0, matched: 0, missing: 0, statusChanged: 0, unchanged: 0 },
      results: []
    });
  }

  const searchKeysSet = new Set();
  const normalizedRows = rawRows.map((r, idx) => {
    const consNo = String(
      r.consumerNo || r.consumerNumber || r['Consumer Number'] || r['Consumer No'] || r['Consumer No.'] || r['K Number'] || r['K No'] || r['CA Number'] || r['CA No'] || r['consumer_no'] || ''
    ).trim().replace(/^['"]/, '').replace(/['"]$/, '');
    const appNo = String(r.applicationNumber || r.appNo || r['Application Number'] || r['Application No'] || r['application_number'] || '').trim();
    const pmStatus = String(r.statusOnPmPortal || r.pmStatus || r.status || r['Status on PM Portal'] || r['PM Portal Status'] || r['Current Status of Application'] || r['Status'] || r['Portal Status'] || r['Remark'] || '').trim();
    const clientName = String(r.clientName || r.consumerName || r['Consumer Name'] || r['Client Name'] || r['Name'] || '').trim();

    if (consNo) {
      searchKeysSet.add(consNo.toUpperCase());
      searchKeysSet.add(`'${consNo}`.toUpperCase());
    }
    if (appNo) searchKeysSet.add(appNo.toUpperCase());

    return {
      rowNumber: r.rowNumber || idx + 1,
      consumerNo: consNo,
      applicationNumber: appNo,
      statusOnPmPortal: pmStatus,
      clientName,
      raw: r
    };
  });

  const searchKeys = [...searchKeysSet];
  const foundLeadsMap = new Map();

  if (searchKeys.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < searchKeys.length; i += chunkSize) {
      const chunk = searchKeys.slice(i, i + chunkSize);
      const [rows] = await pool.query(
        `SELECT 
          l.id,
          l.public_id,
          l.name,
          l.phone,
          l.email,
          l.approval_status,
          l.lifecycle_status,
          l.conversion_status,
          l.loss_reason,
          l.deleted_at,
          l.consumer_no,
          l.application_number,
          l.status_on_pm_portal,
          l.lead_owner_id,
          o.name AS owner_name,
          gs.name AS state_name,
          gd.name AS district_name
        FROM leads l
        JOIN users o ON o.id = l.lead_owner_id
        LEFT JOIN geographic_states gs ON gs.id = l.state_id
        LEFT JOIN geographic_districts gd ON gd.id = l.district_id
        WHERE l.consumer_no IN (?) OR l.application_number IN (?)`,
        [chunk, chunk]
      );

      for (const row of rows) {
        if (row.consumer_no) {
          const cleanCons = String(row.consumer_no).trim().replace(/^['"]/, '').replace(/['"]$/, '').toUpperCase();
          if (cleanCons) foundLeadsMap.set(cleanCons, row);
          foundLeadsMap.set(String(row.consumer_no).trim().toUpperCase(), row);
        }
        if (row.application_number) {
          foundLeadsMap.set(String(row.application_number).trim().toUpperCase(), row);
        }
      }
    }
  }

  let totalMatched = 0;
  let totalMissing = 0;
  let totalStatusChanged = 0;
  let totalUnchanged = 0;

  const results = normalizedRows.map((item) => {
    const consKey = item.consumerNo ? item.consumerNo.toUpperCase() : '';
    const appKey = item.applicationNumber ? item.applicationNumber.toUpperCase() : '';

    const lead = (consKey && foundLeadsMap.get(consKey)) || 
                 (appKey && foundLeadsMap.get(appKey)) || 
                 null;

    if (lead) {
      totalMatched++;
      const currentStatus = String(lead.status_on_pm_portal || '').trim();
      const newStatus = String(item.statusOnPmPortal || '').trim();
      const isChanged = Boolean(newStatus && newStatus.toLowerCase() !== currentStatus.toLowerCase());
      if (isChanged) totalStatusChanged++;
      else totalUnchanged++;

      const loc = getLeadLocation(lead);

      return {
        rowNumber: item.rowNumber,
        consumerNo: item.consumerNo || lead.consumer_no || '—',
        applicationNumber: item.applicationNumber || lead.application_number || '—',
        excelClientName: item.clientName,
        excelStatus: item.statusOnPmPortal,
        currentStatusOnPmPortal: currentStatus || '—',
        newStatusOnPmPortal: newStatus || '—',
        isMatched: true,
        isStatusChanged: isChanged,
        leadId: lead.id,
        location: loc.page,
        locationLabel: loc.pageLabel,
        locationRoute: loc.route,
        lead: {
          id: lead.id,
          publicId: lead.public_id,
          name: lead.name,
          phone: lead.phone,
          consumerNo: lead.consumer_no,
          applicationNumber: lead.application_number,
          statusOnPmPortal: currentStatus,
          page: loc.page,
          pageLabel: loc.pageLabel,
          ownerName: lead.owner_name,
          district: lead.district_name,
          state: lead.state_name,
          url: `/leads/${lead.id}/workflow`
        }
      };
    } else {
      totalMissing++;
      return {
        rowNumber: item.rowNumber,
        consumerNo: item.consumerNo || '—',
        applicationNumber: item.applicationNumber || '—',
        excelClientName: item.clientName || '—',
        excelStatus: item.statusOnPmPortal,
        currentStatusOnPmPortal: '—',
        newStatusOnPmPortal: item.statusOnPmPortal || '—',
        isMatched: false,
        isStatusChanged: false,
        leadId: null,
        location: 'missing',
        locationLabel: 'Not in Database',
        locationRoute: null,
        lead: null
      };
    }
  });

  res.json({
    summary: {
      total: results.length,
      matched: totalMatched,
      missing: totalMissing,
      statusChanged: totalStatusChanged,
      unchanged: totalUnchanged
    },
    results
  });
}));

// --- SYNC LEADS WITH PM PORTAL: BATCH UPDATE / APPLY ---
router.post('/sync-pm-portal/apply', authorize('leads.view'), asyncHandler(async(req, res) => {
  const isGlobalUser = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  if (!isGlobalUser) {
    return res.status(403).json({ message: 'Only Admin and Admin employees can update portal statuses' });
  }
  const updates = Array.isArray(req.body.updates) ? req.body.updates : (Array.isArray(req.body.items) ? req.body.items : (Array.isArray(req.body.rows) ? req.body.rows : []));
  if (!updates.length) {
    return res.status(422).json({ message: 'No records provided to sync' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    let updatedCount = 0;
    for (const item of updates) {
      const statusVal = String(item.statusOnPmPortal || item.newStatusOnPmPortal || item.newStatus || item.status || '').trim();
      const leadId = item.leadId ? Number(item.leadId) : null;
      const consumerNo = String(item.consumerNo || item.consumerNumber || '').trim().replace(/^['"]/, '').replace(/['"]$/, '');

      if (!statusVal || statusVal === '—') continue;

      if (leadId) {
        const [res] = await connection.query(
          'UPDATE leads SET status_on_pm_portal = ?, updated_at = NOW() WHERE id = ?',
          [statusVal, leadId]
        );
        if (res.affectedRows > 0) updatedCount++;
      } else if (consumerNo && consumerNo !== '—') {
        const [res] = await connection.query(
          "UPDATE leads SET status_on_pm_portal = ?, updated_at = NOW() WHERE TRIM(LEADING \"'\" FROM consumer_no) = ? OR consumer_no = ?",
          [statusVal, consumerNo, consumerNo]
        );
        if (res.affectedRows > 0) updatedCount += res.affectedRows;
      }
    }

    await audit(req.user.id, 'lead.pm_portal_synced', 'lead', null, { totalUpdated: updatedCount, totalProvided: updates.length }, req, connection);
    await connection.commit();

    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'pm_portal_synced', count: updatedCount });

    res.json({
      success: true,
      message: `Successfully updated PM Portal status for ${updatedCount} lead(s)`,
      updatedCount,
      totalProvided: updates.length
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.post('/check-missing-records', authorize('leads.create'), asyncHandler(async (req, res) => {
  const rawRecords = Array.isArray(req.body.records) ? req.body.records : (Array.isArray(req.body.rows) ? req.body.rows : []);

  if (!rawRecords.length) {
    return res.json({
      summary: {
        totalRows: 0,
        uniqueCount: 0,
        matchedActiveCount: 0,
        matchedDeletedCount: 0,
        matchedUserCount: 0,
        invalidPhoneCount: 0,
      },
      records: []
    });
  }

  // 1. Normalize and extract phone numbers and consumer numbers
  const phoneSet = new Set();
  const consumerSet = new Set();
  const phoneOccurrences = new Map();

  const normalizedRows = rawRecords.map((r, idx) => {
    // Clean mobile number (strip non-digits)
    const rawMobile = String(
      r.mobile || r.phone || r['MOBILE NO'] || r['Mobile No'] || r['Mobile No.'] || r['Mobile Number'] || r['Mobile'] || r['Phone'] || ''
    ).trim();

    const digitsOnly = rawMobile.replace(/\D/g, '');
    let cleanPhone = '';
    if (digitsOnly.length === 10 && /^[6-9]\d{9}$/.test(digitsOnly)) {
      cleanPhone = digitsOnly;
    } else if (digitsOnly.length > 10) {
      const last10 = digitsOnly.slice(-10);
      if (/^[6-9]\d{9}$/.test(last10)) {
        cleanPhone = last10;
      }
    }

    const consNo = String(
      r.consumerNumber || r.consumerNo || r['Consumer Number'] || r['Consumer No'] || r['Consumer No.'] || r['consumer_no'] || ''
    ).trim().replace(/^['"]/, '').replace(/['"]$/, '');

    const regNo = String(
      r.consumerRegistrationNumber || r.consumerRegNo || r['Consumer Registration Number'] || r['Consumer Reg No'] || r['Registration Number'] || ''
    ).trim();

    const clientName = String(
      r.clientName || r.consumerName || r['Client Name'] || r['Consumer Name'] || r['Name'] || ''
    ).trim();

    const state = String(r.state || r.stateName || r['State Name'] || r['State'] || '').trim();
    const district = String(r.district || r.districtName || r['District Name'] || r['District'] || '').trim();

    if (cleanPhone) {
      phoneSet.add(cleanPhone);
      if (!phoneOccurrences.has(cleanPhone)) {
        phoneOccurrences.set(cleanPhone, []);
      }
      phoneOccurrences.get(cleanPhone).push(r.rowNumber || idx + 1);
    }
    if (consNo) consumerSet.add(consNo);

    return {
      rowNumber: r.rowNumber || idx + 1,
      rawMobile,
      phone: cleanPhone,
      consumerNumber: consNo,
      consumerRegistrationNumber: regNo,
      applicationNumber: r.applicationNumber || '',
      clientName,
      state,
      stateId: r.stateId || null,
      district,
      districtId: r.districtId || null,
      isValidPhone: Boolean(cleanPhone),
      rawRow: r
    };
  });

  const phoneList = [...phoneSet];
  const consumerList = [...consumerSet];

  const leadsPhoneMap = new Map();
  const usersPhoneMap = new Map();
  const consumerMap = new Map();

  // 2. Query Leads Table by Phone Number
  if (phoneList.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < phoneList.length; i += chunkSize) {
      const chunk = phoneList.slice(i, i + chunkSize);
      const [leadsRows] = await pool.query(`
        SELECT 
          l.id,
          l.name,
          l.phone,
          l.consumer_no,
          l.application_number,
          l.approval_status,
          l.lifecycle_status,
          l.conversion_status,
          l.deleted_at,
          l.created_at,
          o.name as owner_name,
          r.name as owner_role
        FROM leads l
        JOIN users o ON o.id = l.lead_owner_id
        JOIN roles r ON r.id = o.role_id
        WHERE l.phone IN (?)
      `, [chunk]);

      for (const row of leadsRows) {
        if (!leadsPhoneMap.has(row.phone)) {
          leadsPhoneMap.set(row.phone, []);
        }
        leadsPhoneMap.get(row.phone).push(row);
      }

      // Query Users Table by Phone Number
      const [usersRows] = await pool.query(`
        SELECT 
          u.id,
          u.name,
          u.phone,
          u.status,
          u.deleted_at,
          r.code as role_code,
          r.name as role_name
        FROM users u
        JOIN roles r ON r.id = u.role_id
        WHERE u.phone IN (?)
      `, [chunk]);

      for (const row of usersRows) {
        if (!usersPhoneMap.has(row.phone)) {
          usersPhoneMap.set(row.phone, []);
        }
        usersPhoneMap.get(row.phone).push(row);
      }
    }
  }

  // 3. Query Leads Table by Consumer Number
  if (consumerList.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < consumerList.length; i += chunkSize) {
      const chunk = consumerList.slice(i, i + chunkSize);
      const [consRows] = await pool.query(`
        SELECT 
          l.id,
          l.name,
          l.phone,
          l.consumer_no,
          l.approval_status,
          l.deleted_at,
          o.name as owner_name
        FROM leads l
        JOIN users o ON o.id = l.lead_owner_id
        WHERE l.consumer_no IN (?)
      `, [chunk]);

      for (const row of consRows) {
        const cleanCons = String(row.consumer_no).trim().replace(/^['"]/, '').replace(/['"]$/, '');
        if (cleanCons) consumerMap.set(cleanCons, row);
      }
    }
  }

  // 4. Categorize & Enrich Each Row
  let uniqueCount = 0;
  let matchedActiveCount = 0;
  let matchedDeletedCount = 0;
  let matchedUserCount = 0;
  let invalidPhoneCount = 0;
  let duplicateSheetCount = 0;

  const processedRecords = normalizedRows.map((item) => {
    const matchedLeads = item.phone ? (leadsPhoneMap.get(item.phone) || []) : [];
    const matchedUsers = item.phone ? (usersPhoneMap.get(item.phone) || []) : [];
    const matchedConsLead = item.consumerNumber ? consumerMap.get(item.consumerNumber) : null;

    // Check if matched in active leads
    const activeLead = matchedLeads.find(l => !l.deleted_at) || (matchedConsLead && !matchedConsLead.deleted_at ? matchedConsLead : null);
    // Check if matched in deleted leads
    const deletedLead = matchedLeads.find(l => l.deleted_at) || (matchedConsLead && matchedConsLead.deleted_at ? matchedConsLead : null);
    // Check if matched in active users
    const activeUser = matchedUsers.find(u => !u.deleted_at);
    // Check if matched in deleted users
    const deletedUser = matchedUsers.find(u => u.deleted_at);

    if (activeLead) {
      matchedActiveCount++;
      const stageText = activeLead.approval_status === 'pending' ? 'In Approval' : activeLead.lifecycle_status === 'closed' ? 'Closed' : 'Active Lead';
      return {
        ...item,
        status: 'matched_active',
        statusLabel: 'Matched in Active Leads',
        badgeColor: 'amber',
        isUnique: false,
        leadId: activeLead.id,
        matchDetails: `Lead #${activeLead.id} (${activeLead.name}) · Owner: ${activeLead.owner_name} (${stageText})`,
        matchedLead: activeLead,
        matchedUser: null
      };
    }

    if (deletedLead) {
      matchedDeletedCount++;
      const delDate = deletedLead.deleted_at ? new Date(deletedLead.deleted_at).toLocaleDateString('en-IN') : '';
      return {
        ...item,
        status: 'matched_deleted',
        statusLabel: 'Matched in Trashed Leads',
        badgeColor: 'red',
        isUnique: false,
        leadId: deletedLead.id,
        userId: deletedUser ? deletedUser.id : null,
        matchDetails: `Deleted Lead #${deletedLead.id} (${deletedLead.name}) · Deleted on ${delDate}`,
        matchedLead: deletedLead,
        matchedUser: deletedUser || null
      };
    }

    if (activeUser) {
      matchedUserCount++;
      return {
        ...item,
        status: 'matched_user',
        statusLabel: 'Matched Existing User',
        badgeColor: 'purple',
        isUnique: false,
        userId: activeUser.id,
        matchDetails: `Registered User: ${activeUser.name} (${activeUser.role_name})`,
        matchedLead: null,
        matchedUser: activeUser
      };
    }

    if (deletedUser) {
      matchedDeletedCount++;
      const delDate = deletedUser.deleted_at ? new Date(deletedUser.deleted_at).toLocaleDateString('en-IN') : '';
      return {
        ...item,
        status: 'matched_deleted',
        statusLabel: 'Matched in Trashed Users',
        badgeColor: 'red',
        isUnique: false,
        userId: deletedUser.id,
        matchDetails: `Deleted User #${deletedUser.id} (${deletedUser.name} · ${deletedUser.role_name}) · Deleted on ${delDate}`,
        matchedLead: null,
        matchedUser: deletedUser
      };
    }

    if (!item.isValidPhone) {
      invalidPhoneCount++;
      return {
        ...item,
        status: 'invalid',
        statusLabel: 'Invalid / Blank Phone',
        badgeColor: 'gray',
        isUnique: false,
        matchDetails: item.rawMobile ? `Invalid format: ${item.rawMobile}` : 'Mobile number missing',
        matchedLead: null,
        matchedUser: null
      };
    }

    // Check if duplicate mobile within sheet
    const dupRows = item.phone ? (phoneOccurrences.get(item.phone) || []) : [];
    if (dupRows.length > 1) {
      duplicateSheetCount++;
      return {
        ...item,
        status: 'duplicate_sheet',
        statusLabel: 'Duplicate Mobile in Sheet',
        badgeColor: 'rose',
        isUnique: false,
        duplicateRows: dupRows,
        matchDetails: `Duplicate in uploaded sheet: Appears in Rows ${dupRows.join(', ')}`,
        matchedLead: null,
        matchedUser: null
      };
    }

    // Completely Unique New Record
    uniqueCount++;
    return {
      ...item,
      status: 'unique',
      statusLabel: 'Unique (Ready to Create)',
      badgeColor: 'green',
      isUnique: true,
      matchDetails: 'No duplicate found in active/deleted leads or user accounts',
      matchedLead: null,
      matchedUser: null
    };
  });

  res.json({
    summary: {
      totalRows: normalizedRows.length,
      uniqueCount,
      matchedActiveCount,
      matchedDeletedCount,
      matchedUserCount,
      invalidPhoneCount,
      duplicateSheetCount
    },
    records: processedRecords
  });
}));

router.post('/create-missing-leads', authorize('leads.create'), asyncHandler(async (req, res) => {
  const isGlobalUser = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  if (!isGlobalUser) {
    return res.status(403).json({ message: 'Only Admin and Admin employees can create missing leads from records' });
  }
  const rows = Array.isArray(req.body.rows) ? req.body.rows : (Array.isArray(req.body.records) ? req.body.records : []);
  if (!rows.length) {
    return res.status(400).json({ message: 'No records provided to create' });
  }

  const requestedOwnerId = req.body.leadOwnerId ? Number(req.body.leadOwnerId) : req.user.id;
  await assertVisible(req.user, requestedOwnerId);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Get lead owner details
    const [[owner]] = await connection.query(
      "SELECT u.id, up.geography FROM users u LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL FOR UPDATE",
      [requestedOwnerId]
    );
    if (!owner) {
      const e = new Error('Lead owner is not active');
      e.status = 422;
      throw e;
    }

    // 2. Get Client role
    const [[clientRole]] = await connection.query("SELECT id FROM roles WHERE code='CLIENT'");
    if (!clientRole) {
      const e = new Error('Client role not found');
      e.status = 500;
      throw e;
    }

    const defaultPasswordHash = await bcrypt.hash('12345678', 12);
    const createdLeads = [];
    const skippedRows = [];
    const seenPhonesInBatch = new Set();
    const seenConsumersInBatch = new Set();

    for (const item of rows) {
      const rawPhone = String(item.phone || item.mobile || '').replace(/\D/g, '');
      const phone = rawPhone.length === 10 ? rawPhone : (rawPhone.length > 10 ? rawPhone.slice(-10) : '');
      const consNo = String(item.consumerNumber || item.consumerNo || '').trim().replace(/^['"]/, '').replace(/['"]$/, '');
      const regNo = String(item.consumerRegistrationNumber || item.consumerRegNo || item.applicationNumber || '').trim().replace(/^['"]/, '').replace(/['"]$/, '');
      const stateId = item.stateId ? Number(item.stateId) : null;
      const districtId = item.districtId ? Number(item.districtId) : null;
      const clientName = String(item.clientName || item.name || '').trim() || (phone ? `Lead - ${phone}` : 'New Lead');

      // Validate required fields
      if (!phone || phone.length !== 10 || !consNo || !regNo || !stateId || !districtId) {
        skippedRows.push({
          phone,
          consumerNumber: consNo,
          reason: 'Missing required fields (10-digit mobile, consumer #, registration #, state, or district)'
        });
        continue;
      }

      // Check for duplicate phone within current batch
      if (seenPhonesInBatch.has(phone)) {
        skippedRows.push({
          phone,
          consumerNumber: consNo,
          reason: `Duplicate mobile ${phone} in upload batch (already processed in earlier row)`
        });
        continue;
      }

      // Check for duplicate consumer number within current batch
      if (consNo && seenConsumersInBatch.has(consNo)) {
        skippedRows.push({
          phone,
          consumerNumber: consNo,
          reason: `Duplicate consumer number ${consNo} in upload batch (already processed in earlier row)`
        });
        continue;
      }

      // Check for duplicate lead by phone in database (both active and trashed)
      const [[existingLead]] = await connection.query(
        'SELECT id, deleted_at FROM leads WHERE phone=? LIMIT 1 FOR UPDATE',
        [phone]
      );
      if (existingLead) {
        skippedRows.push({
          phone,
          consumerNumber: consNo,
          reason: existingLead.deleted_at
            ? `Mobile ${phone} already exists in Trashed Leads (Lead #${existingLead.id} - must be purged first)`
            : `Mobile ${phone} already exists in Active Leads (Lead #${existingLead.id})`
        });
        continue;
      }

      // Check if consumer number already exists in active leads
      if (consNo) {
        const [[existingCons]] = await connection.query(
          'SELECT id, deleted_at FROM leads WHERE consumer_no=? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [consNo]
        );
        if (existingCons) {
          skippedRows.push({
            phone,
            consumerNumber: consNo,
            reason: `Consumer number ${consNo} already exists in Leads (Lead #${existingCons.id})`
          });
          continue;
        }
      }

      // Check if user account already exists with this phone
      const [[existingUser]] = await connection.query(
        'SELECT id, deleted_at FROM users WHERE phone=? LIMIT 1 FOR UPDATE',
        [phone]
      );
      if (existingUser) {
        skippedRows.push({
          phone,
          consumerNumber: consNo,
          reason: `Mobile ${phone} already registered to an existing User Account (#${existingUser.id})`
        });
        continue;
      }

      seenPhonesInBatch.add(phone);
      if (consNo) seenConsumersInBatch.add(consNo);

      let clientId = null;
      if (existingUser) {
        clientId = existingUser.id;
      } else {
        // Create Client User Account with username = phone and default password = 12345678
        const [createdUser] = await connection.query(
          "INSERT INTO users (public_id, legacy_unique_id, parent_id, role_id, name, phone, password_hash, password_show, status, created_by) VALUES (?,?,?,?,?,?,?,'12345678','active',?)",
          [crypto.randomUUID(), phone, requestedOwnerId, clientRole.id, clientName, phone, defaultPasswordHash, req.user.id]
        );
        clientId = createdUser.insertId;
        await connection.query(
          'INSERT INTO user_profiles (user_id, username, personal_details, employment_details, business_details, geography) VALUES (?,?,JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT(),JSON_OBJECT())',
          [clientId, phone]
        );
      }

      // Insert Lead in leads table in pending approval status
      const [createdLead] = await connection.query(
        `INSERT INTO leads (
          public_id, name, phone, lead_owner_id, added_by, client_id, conversion_status,
          state_id, district_id, consumer_no, application_number, join_as, approval_status, lifecycle_status, is_client
        ) VALUES (?,?,?,?,?,?, 'lead', ?,?,?,?, 'Lead', 'pending', 'open', 0)`,
        [
          crypto.randomUUID(),
          clientName,
          phone,
          requestedOwnerId,
          req.user.id,
          clientId,
          stateId,
          districtId,
          consNo,
          regNo
        ]
      );

      const newLeadId = createdLead.insertId;
      await audit(req.user.id, 'lead.created', 'lead', newLeadId, { source: 'create_missing_records', userAccountCreated: Boolean(clientId) }, req, connection);

      createdLeads.push({
        id: newLeadId,
        leadId: newLeadId,
        phone,
        consumerNumber: consNo,
        consumerRegistrationNumber: regNo,
        clientName,
        stateId,
        districtId,
        clientId,
        userCreated: !existingUser
      });
    }

    await connection.commit();

    if (createdLeads.length > 0) {
      req.app.locals.broadcast?.({ type: 'leads.changed', action: 'bulk_created', count: createdLeads.length });
    }

    res.status(201).json({
      success: true,
      message: `Successfully created ${createdLeads.length} lead(s) and user account(s)`,
      createdCount: createdLeads.length,
      skippedCount: skippedRows.length,
      createdLeads,
      skippedRows,
      defaultPassword: '12345678'
    });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}));

router.get('/:id/lead-information', authorize('workflow.stage.lead'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id);const ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query(`SELECT l.id,l.name,l.father_name,l.consumer_no,l.new_meter_no,l.email,l.gender,l.address,l.client_status,l.state_id,l.district_id,l.city_id,l.sub_district,l.zip_code,l.zone,l.circle,l.division,l.feeder_name,l.roof_area_sqft,l.roof_ownership,l.registered_under_mrc,l.support_capacity,l.discom_id,l.bank_loan_required,l.latitude,l.longitude,lid.latitude AS inst_lat,lid.longitude AS inst_lng FROM leads l LEFT JOIN lead_installation_details lid ON lid.lead_id=l.id WHERE l.id=? AND l.deleted_at IS NULL`,[id]);if(!lead)return res.status(404).json({message:'Lead not found'});
  lead.client_status=(lead.client_status||'ACTIVE').toUpperCase();
  lead.latitude=lead.latitude!==null&&lead.latitude!==undefined?Number(lead.latitude):(lead.inst_lat!==null&&lead.inst_lat!==undefined?Number(lead.inst_lat):null);
  lead.longitude=lead.longitude!==null&&lead.longitude!==undefined?Number(lead.longitude):(lead.inst_lng!==null&&lead.inst_lng!==undefined?Number(lead.inst_lng):null);
  delete lead.inst_lat;delete lead.inst_lng;
  const [discoms]=await pool.query('SELECT id,state,name,short_name FROM discoms WHERE is_active=TRUE ORDER BY state,name');res.json({item:lead,discoms});
}));

router.put('/:id/lead-information', forbidSupervisorMutation, authorize('workflow.stage.lead'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id);const ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const optionalText=(max)=>z.string().trim().max(max).nullish().transform(v=>v||null);
  const optionalPositiveInt=()=>z.union([z.coerce.number().int().positive(),z.literal(''),z.literal(0),z.null()]).nullish().transform(v=>v===''||v===0||v===null||v===undefined?null:Number(v));
  const optionalEnum=(vals)=>z.union([z.enum(vals),z.literal('')]).nullish().transform(v=>v||null);
  const optionalCoord=(min,max,label)=>z.union([z.coerce.number().min(min,`${label} must be between ${min} and ${max}`).max(max,`${label} must be between ${min} and ${max}`),z.literal(''),z.null()]).nullish().transform(v=>v===''||v===null||v===undefined?null:Number(v));
  const input=z.object({name:z.string().trim().min(2).max(255),fatherName:optionalText(255),consumerNo:optionalText(100),newMeterNo:optionalText(100),gender:optionalEnum(['male','female','other']),email:z.union([z.string().trim().email(),z.literal('')]).nullish().transform(v=>v||null),address:optionalText(1000),clientStatus:z.union([z.enum(['ACTIVE','DECEASED','active','deceased']),z.literal('')]).nullish().transform(v=>v?String(v).trim().toUpperCase():null),stateId:optionalPositiveInt(),districtId:optionalPositiveInt(),cityId:optionalPositiveInt(),subDistrict:optionalText(255),zipCode:z.union([z.string().regex(/^\d{6}$/),z.literal('')]).nullish().transform(v=>v||null),zone:optionalText(100),circle:optionalText(100),division:optionalText(100),feederName:optionalText(150),roofAreaSqft:optionalText(100),roofOwnership:optionalText(150),registeredUnderMrc:optionalText(20),supportCapacity:z.union([z.coerce.number().min(0).max(999999),z.literal('')]).nullish().transform(v=>v===''?null:v),discomId:optionalPositiveInt(),bankLoanRequired:optionalEnum(['yes','no']),latitude:optionalCoord(-90,90,'Latitude'),longitude:optionalCoord(-180,180,'Longitude')}).parse(req.body);
  await assertServedSelection({stateId:input.stateId,districtId:input.districtId,cityId:input.cityId});
  const connection=await pool.getConnection();try{await connection.beginTransaction();const [[lead]]=await connection.query('SELECT client_id,father_name,client_status,new_meter_no,zone,circle,division,feeder_name,roof_area_sqft,roof_ownership,registered_under_mrc,latitude,longitude FROM leads WHERE id=? AND deleted_at IS NULL FOR UPDATE',[id]);if(!lead)return res.status(404).json({message:'Lead not found'});
    if(input.consumerNo){const [[duplicate]]=await connection.query('SELECT id FROM leads WHERE consumer_no=? AND id<>? AND deleted_at IS NULL LIMIT 1',[input.consumerNo,id]);if(duplicate){const e=new Error('Consumer number is already used by another lead');e.status=409;throw e}}
    if(lead.client_id&&input.email){const [[duplicateUser]]=await connection.query('SELECT id FROM users WHERE email=? AND id<>? AND deleted_at IS NULL LIMIT 1',[input.email,lead.client_id]);if(duplicateUser){const e=new Error('Email is already used by another user');e.status=409;throw e}}
    const nextLat=req.body.latitude!==undefined?input.latitude:lead.latitude;
    const nextLng=req.body.longitude!==undefined?input.longitude:lead.longitude;
    const nextClientStatus = input.clientStatus || (lead.client_status || 'ACTIVE').toUpperCase();
    await connection.query(`UPDATE leads SET name=?,father_name=?,consumer_no=?,new_meter_no=?,email=?,gender=?,address=?,client_status=?,state_id=?,district_id=?,city_id=?,sub_district=?,zip_code=?,zone=?,circle=?,division=?,feeder_name=?,roof_area_sqft=?,roof_ownership=?,registered_under_mrc=?,support_capacity=?,discom_id=?,bank_loan_required=?,latitude=?,longitude=? WHERE id=?`,[input.name,req.body.fatherName!==undefined?input.fatherName:lead.father_name,input.consumerNo,req.body.newMeterNo!==undefined?input.newMeterNo:lead.new_meter_no,input.email,input.gender,input.address,nextClientStatus,input.stateId||null,input.districtId||null,input.cityId||null,input.subDistrict,input.zipCode,req.body.zone!==undefined?input.zone:lead.zone,req.body.circle!==undefined?input.circle:lead.circle,req.body.division!==undefined?input.division:lead.division,req.body.feederName!==undefined?input.feederName:lead.feeder_name,req.body.roofAreaSqft!==undefined?input.roofAreaSqft:lead.roof_area_sqft,req.body.roofOwnership!==undefined?input.roofOwnership:lead.roof_ownership,req.body.registeredUnderMrc!==undefined?input.registeredUnderMrc:lead.registered_under_mrc,input.supportCapacity,input.discomId||null,input.bankLoanRequired,nextLat,nextLng,id]);
    if(req.body.latitude!==undefined||req.body.longitude!==undefined){await connection.query('UPDATE lead_installation_details SET latitude=?, longitude=? WHERE lead_id=?',[nextLat,nextLng,id]);}
    if(lead.client_id){await connection.query('UPDATE users SET name=?,email=COALESCE(?,email) WHERE id=?',[input.name,input.email,lead.client_id]);await connection.query(`UPDATE user_profiles SET personal_details=JSON_SET(COALESCE(personal_details,JSON_OBJECT()),'$.father_name',?,'$.gender',?,'$.address',?,'$.pincode',?,'$.consumerNo',?,'$.supportCapacity',?,'$.discomId',?,'$.bankLoanRequired',?),geography=JSON_SET(COALESCE(geography,JSON_OBJECT()),'$.stateIds',JSON_ARRAY(?),'$.districtIds',JSON_ARRAY(?),'$.cityIds',JSON_ARRAY(?)) WHERE user_id=?`,[req.body.fatherName!==undefined?input.fatherName:lead.father_name,input.gender,input.address,input.zipCode,input.consumerNo,input.supportCapacity,input.discomId,input.bankLoanRequired,input.stateId||null,input.districtId||null,input.cityId||null,lead.client_id])}
    await audit(req.user.id,'lead.information_updated','lead',id,{stageKey:'lead'},req,connection);await connection.commit();req.app.locals.broadcast?.({type:'leads.changed',action:'information.updated',leadId:id});res.json({message:'Consumer information saved successfully'});
  }catch(error){await connection.rollback();throw error}finally{connection.release()}
}));

router.get('/:id/documents',authorize('workflow.stage.document'),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[leadRow]]=await pool.query('SELECT l.latitude,l.longitude,lid.latitude AS inst_lat,lid.longitude AS inst_lng FROM leads l LEFT JOIN lead_installation_details lid ON lid.lead_id=l.id WHERE l.id=?',[id]);
  const lat=leadRow?.latitude!==null&&leadRow?.latitude!==undefined?Number(leadRow.latitude):(leadRow?.inst_lat!==null&&leadRow?.inst_lat!==undefined?Number(leadRow.inst_lat):null);
  const lng=leadRow?.longitude!==null&&leadRow?.longitude!==undefined?Number(leadRow.longitude):(leadRow?.inst_lng!==null&&leadRow?.inst_lng!==undefined?Number(leadRow.inst_lng):null);
  const [[profile]]=await pool.query('SELECT aadhaar_number aadhaarNumber,pan_number panNumber,electricity_number electricityNumber,account_no accountNo,ifsc_code ifscCode,bank_name bankName,branch_name branchName FROM lead_document_profiles WHERE lead_id=?',[id]);
  const [documents]=await pool.query("SELECT id,category_key categoryKey,original_name originalName,stored_name storedName,legacy_path legacyPath,mime_type mimeType,size_bytes sizeBytes,created_at uploadedAt FROM lead_documents WHERE lead_id=? AND stage_key='document' ORDER BY id",[id]);
  const byCategory=Object.fromEntries(documents.map(item=>{const normalizedKey=(item.categoryKey==='bank_passbook_cheque'||item.categoryKey==='bank_passbook_cancelled_cheque')?'bank_passbook':item.categoryKey;const candidate=item.storedName?resolveUploadPath(`leads/${id}/${path.basename(item.storedName)}`):resolveUploadPath(item.legacyPath);return [normalizedKey,{id:item.id,categoryKey:normalizedKey,originalName:item.originalName,mimeType:item.mimeType,sizeBytes:item.sizeBytes,uploadedAt:item.uploadedAt,available:Boolean(candidate&&fs.existsSync(candidate)),fileUrl:`/leads/${id}/documents/${item.id}/file`}]}))
  res.json({
    profile:{
      ...(profile||{}),
      latitude:lat,
      longitude:lng
    },
    categories:documentCategories.map(item=>({...item,document:byCategory[item.key]||null}))
  });
}));

router.put('/:id/documents', forbidSupervisorMutation, authorize('workflow.stage.document'),documentUpload.any(),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id)){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});return res.status(403).json({message:'Lead is outside your hierarchy'})}
  const optional=(max,pattern,message)=>z.union([z.string().trim().max(max).refine(v=>!v||!pattern||pattern.test(v),message),z.undefined()]).transform(v=>v||null);
  const nullableNum=()=>z.union([z.coerce.number(),z.literal(''),z.null()]).nullish().transform(v=>v===''||v===null||v===undefined?null:Number(v));
  const input=z.object({
    aadhaarNumber:optional(12,/^\d{12}$/,'Aadhaar must contain 12 digits'),
    panNumber:optional(10,/^[A-Z]{5}\d{4}[A-Z]$/,'Enter a valid PAN number'),
    electricityNumber:optional(15,/^\d{8,15}$/,'Electricity number must contain 8 to 15 digits'),
    accountNo:optional(20,/^\d{9,20}$/,'Account number must contain 9 to 20 digits'),
    ifscCode:optional(11,/^[A-Z]{4}0[A-Z0-9]{6}$/,'Enter a valid IFSC code'),
    bankName:optional(50),
    branchName:optional(50),
    latitude:nullableNum(),
    longitude:nullableNum(),
    categories:z.string().default('[]').transform(value=>JSON.parse(value))
  }).parse({...req.body,panNumber:String(req.body.panNumber||'').toUpperCase(),ifscCode:String(req.body.ifscCode||'').toUpperCase()});
  if(!Array.isArray(input.categories)||input.categories.length!==(req.files||[]).length||input.categories.some(key=>!categoryKeys.has(key)))throw Object.assign(new Error('Invalid document categories'),{status:422});
  const connection=await pool.getConnection(),newPaths=(req.files||[]).map(x=>x.path),oldPaths=[];
  try{await connection.beginTransaction();
    await connection.query(`INSERT INTO lead_document_profiles (lead_id,aadhaar_number,pan_number,electricity_number,account_no,ifsc_code,bank_name,branch_name,updated_by) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE aadhaar_number=VALUES(aadhaar_number),pan_number=VALUES(pan_number),electricity_number=VALUES(electricity_number),account_no=VALUES(account_no),ifsc_code=VALUES(ifsc_code),bank_name=VALUES(bank_name),branch_name=VALUES(branch_name),updated_by=VALUES(updated_by)`,[id,input.aadhaarNumber,input.panNumber,input.electricityNumber,input.accountNo,input.ifscCode,input.bankName,input.branchName,req.user.id]);
    if(req.body.latitude!==undefined||req.body.longitude!==undefined){
      await connection.query('UPDATE leads SET latitude=?, longitude=? WHERE id=?',[input.latitude,input.longitude,id]);
      await connection.query('UPDATE lead_installation_details SET latitude=?, longitude=? WHERE lead_id=?',[input.latitude,input.longitude,id]);
    }
    for(let index=0;index<(req.files||[]).length;index++){const file=req.files[index],category=input.categories[index];const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='document' AND category_key=? FOR UPDATE",[id,category]);if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));await connection.query(`INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'document',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,[id,category,file.originalname,file.filename,file.mimetype,file.size,req.user.id])}
    const [existing]=await connection.query("SELECT category_key FROM lead_documents WHERE lead_id=? AND stage_key='document'",[id]);const existingKeys=new Set(existing.map(x=>x.category_key));const missing=documentCategories.filter(x=>x.required&&!existingKeys.has(x.key)).map(x=>x.label);if(missing.length)throw Object.assign(new Error(`Upload required documents: ${missing.join(', ')}`),{status:422});
    await audit(req.user.id,'lead.documents_updated','lead',id,{stageKey:'document',uploaded:input.categories},req,connection);await connection.commit();for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});req.app.locals.broadcast?.({type:'leads.changed',action:'documents.updated',leadId:id});res.json({message:'Document details saved successfully'});
  }catch(error){await connection.rollback();for(const filePath of newPaths)fs.rm(filePath,{force:true},()=>{});throw error}finally{connection.release()}
}));

router.get('/:id/documents/:documentId/file',authorize('workflow.stage.document'),asyncHandler(async(req,res)=>{const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});const [[doc]]=await pool.query('SELECT original_name,stored_name,legacy_path,mime_type FROM lead_documents WHERE id=? AND lead_id=?',[Number(req.params.documentId),id]);if(!doc)return res.status(404).json({message:'Document not found'});const filePath=doc.stored_name?resolveUploadPath(`leads/${id}/${path.basename(doc.stored_name)}`):resolveUploadPath(doc.legacy_path);if(!filePath||!fs.existsSync(filePath))return res.status(404).json({message:'Document file is unavailable'});res.type(doc.mime_type||'application/octet-stream');res.setHeader('Content-Disposition',`inline; filename="${path.basename(doc.original_name).replace(/["\r\n]/g,'')}"`);res.sendFile(filePath)}));

router.delete('/:id/documents/:documentId', forbidSupervisorMutation, authorize('workflow.stage.document'),asyncHandler(async(req,res)=>{const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});const [[doc]]=await pool.query('SELECT stored_name,category_key FROM lead_documents WHERE id=? AND lead_id=?',[Number(req.params.documentId),id]);if(!doc)return res.status(404).json({message:'Document not found'});await pool.query('DELETE FROM lead_documents WHERE id=? AND lead_id=?',[Number(req.params.documentId),id]);if(doc.stored_name)fs.rm(path.join(leadUploadRoot,String(id),path.basename(doc.stored_name)),{force:true},()=>{});await audit(req.user.id,'lead.document_deleted','lead',id,{category:doc.category_key},req);req.app.locals.broadcast?.({type:'leads.changed',action:'document.deleted',leadId:id});res.status(204).end()}));

router.get('/:id/qualified',authorize('workflow.stage.qualified'),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[row]]=await pool.query(`
    SELECT 
      qp.*, 
      DATE_FORMAT(qp.feasibility_approval_date, "%Y-%m-%d") as feasibility_approval_date_formatted,
      l.application_number as lead_app_no, 
      l.sanctioned_load as lead_sanctioned_load, 
      l.applied_capacity as lead_applied_capacity, 
      l.project_cost as lead_project_cost, 
      l.legacy_data 
    FROM leads l 
    LEFT JOIN lead_qualified_profiles qp ON qp.lead_id=l.id 
    WHERE l.id=?
  `,[id]);
  const legacy = typeof row?.legacy_data === 'string' ? (()=>{ try { return JSON.parse(row.legacy_data || '{}'); } catch { return {}; } })() : (row?.legacy_data || {});
  const profile = row ? {
    documentVerified: Boolean(row.document_verified),
    documentUpdatedPm: Boolean(row.document_updated_pm),
    documentUpdatedCm: Boolean(row.document_updated_cm),
    bankLoanProcessed: Boolean(row.bank_loan_processed),
    feasibilityApprovalDate: row.feasibility_approval_date_formatted || (legacy.feasibility_approval_date ? String(legacy.feasibility_approval_date).slice(0, 10) : ''),
    sanctionedLoad: row.sanctioned_load != null ? Number(row.sanctioned_load) : (row.lead_sanctioned_load != null ? Number(row.lead_sanctioned_load) : ''),
    subDivision: row.sub_division || legacy.sub_division || '',
    approvedCapacity: row.approved_capacity != null ? Number(row.approved_capacity) : (row.lead_applied_capacity != null ? Number(row.lead_applied_capacity) : ''),
    applicationNumber: row.application_number || row.lead_app_no || legacy.application_number || '',
    discomUserId: row.discom_user_id || legacy.discom_user_id || '',
    janSamarthId: row.jan_samarth_id || legacy.jan_samarth_id || '',
    janSamarthBank: row.jan_samarth_bank || legacy.jan_samarth_bank || '',
    projectCost: row.project_cost != null ? Number(row.project_cost) : (row.lead_project_cost != null ? Number(row.lead_project_cost) : ''),
    pmSubsidyAmount: row.pm_subsidy_amount != null ? Number(row.pm_subsidy_amount) : '',
    cmSubsidyAmount: row.cm_subsidy_amount != null ? Number(row.cm_subsidy_amount) : '',
  } : {};
  const [rows]=await pool.query("SELECT id,category_key categoryKey,original_name originalName,stored_name storedName,legacy_path legacyPath,mime_type mimeType,size_bytes sizeBytes,created_at uploadedAt FROM lead_documents WHERE lead_id=? AND stage_key='qualified'",[id]);
  const documents={};for(const item of rows){const candidate=item.storedName?resolveUploadPath(`leads/${id}/${path.basename(item.storedName)}`):resolveUploadPath(item.legacyPath);documents[item.categoryKey]={id:item.id,originalName:item.originalName,mimeType:item.mimeType,sizeBytes:item.sizeBytes,uploadedAt:item.uploadedAt,available:Boolean(candidate&&fs.existsSync(candidate)),fileUrl:`/leads/${id}/documents/${item.id}/file`}}
  res.json({profile,documents});
}));

router.put('/:id/qualified', forbidSupervisorMutation, authorize('workflow.stage.qualified'),documentUpload.any(),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id)){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});return res.status(403).json({message:'Lead is outside your hierarchy'})}
  const nullableText=max=>z.string().trim().max(max).optional().transform(v=>v||null),nullableNumber=max=>z.union([z.coerce.number().min(0).max(max),z.literal(''),z.undefined()]).transform(v=>v===''||v===undefined?null:v);
  const input=z.object({
    documentVerified:z.enum(['0','1']).transform(v=>Number(v)),
    documentUpdatedPm:z.enum(['0','1']).transform(v=>Number(v)),
    documentUpdatedCm:z.enum(['0','1']).transform(v=>Number(v)),
    bankLoanProcessed:z.enum(['0','1']).transform(v=>Number(v)),
    feasibilityApprovalDate:z.string().trim().optional().nullable().transform(v => {
      if (!v) return null;
      const match = v.match(/^(\d{4}-\d{2}-\d{2})/);
      return match ? match[1] : null;
    }),
    sanctionedLoad:nullableNumber(999999),
    subDivision:nullableText(255),
    approvedCapacity:nullableNumber(999999),
    applicationNumber:nullableText(100),
    discomUserId:nullableText(100),
    janSamarthId:nullableText(150),
    janSamarthBank:nullableText(255),
    projectCost:nullableNumber(9999999999999),
    pmSubsidyAmount:nullableNumber(9999999999999),
    cmSubsidyAmount:nullableNumber(9999999999999)
  }).parse(req.body);
  const fieldMap={quotation:'quotation',pmSubsidyDocument:'pm_subsidy_document',cmSubsidyDocument:'cm_subsidy_document'};if((req.files||[]).some(file=>!fieldMap[file.fieldname]))throw Object.assign(new Error('Invalid qualified document field'),{status:422});
  const connection=await pool.getConnection(),newPaths=(req.files||[]).map(x=>x.path),oldPaths=[];
  try{await connection.beginTransaction();await connection.query(`INSERT INTO lead_qualified_profiles (lead_id,document_verified,document_updated_pm,document_updated_cm,bank_loan_processed,feasibility_approval_date,sanctioned_load,sub_division,approved_capacity,application_number,discom_user_id,jan_samarth_id,jan_samarth_bank,project_cost,pm_subsidy_amount,cm_subsidy_amount,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE document_verified=VALUES(document_verified),document_updated_pm=VALUES(document_updated_pm),document_updated_cm=VALUES(document_updated_cm),bank_loan_processed=VALUES(bank_loan_processed),feasibility_approval_date=VALUES(feasibility_approval_date),sanctioned_load=VALUES(sanctioned_load),sub_division=VALUES(sub_division),approved_capacity=VALUES(approved_capacity),application_number=VALUES(application_number),discom_user_id=VALUES(discom_user_id),jan_samarth_id=VALUES(jan_samarth_id),jan_samarth_bank=VALUES(jan_samarth_bank),project_cost=VALUES(project_cost),pm_subsidy_amount=VALUES(pm_subsidy_amount),cm_subsidy_amount=VALUES(cm_subsidy_amount),updated_by=VALUES(updated_by)`,[id,input.documentVerified,input.documentUpdatedPm,input.documentUpdatedCm,input.bankLoanProcessed,input.feasibilityApprovalDate,input.sanctionedLoad,input.subDivision,input.approvedCapacity,input.applicationNumber,input.discomUserId,input.janSamarthId,input.janSamarthBank,input.projectCost,input.pmSubsidyAmount,input.cmSubsidyAmount,req.user.id]);
    await connection.query('UPDATE leads SET sanctioned_load=?,applied_capacity=?,application_number=?,project_cost=? WHERE id=?',[input.sanctionedLoad,input.approvedCapacity,input.applicationNumber,input.projectCost,id]);
    for(const file of req.files||[]){const category=fieldMap[file.fieldname];const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='qualified' AND category_key=? FOR UPDATE",[id,category]);if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));await connection.query(`INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'qualified',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,[id,category,file.originalname,file.filename,file.mimetype,file.size,req.user.id])}
    await audit(req.user.id,'lead.qualified_updated','lead',id,{uploaded:(req.files||[]).map(x=>fieldMap[x.fieldname])},req,connection);await connection.commit();for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});req.app.locals.broadcast?.({type:'leads.changed',action:'qualified.updated',leadId:id});res.json({success:true,message:(req.files||[]).length?'Documents uploaded and verification details updated successfully':'Verification details updated successfully'});
  }catch(error){await connection.rollback();for(const filePath of newPaths)fs.rm(filePath,{force:true},()=>{});throw error}finally{connection.release()}
}));

router.post('/:id/qualified/generate-quotation', forbidSupervisorMutation, authorize('workflow.stage.qualified'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const [[lead]] = await pool.query(`
    SELECT
      l.id, l.name, l.phone,
      COALESCE(l.email, u.email, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.email')), '') as email,
      COALESCE(l.consumer_no, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.consumer_no')), '') as consumer_no,
      COALESCE(l.address, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.address')), '') as address,
      COALESCE(l.sub_district, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.sub_district_id')), '') as sub_district,
      COALESCE(l.zip_code, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.zip_code')), '') as zip_code,
      COALESCE(l.applied_capacity, l.support_capacity, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.support_capacity')), JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.applied_capacity')), '') as applied_capacity,
      COALESCE(q.application_number, l.application_number, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.application_number')), '') as application_number,
      COALESCE(q.approved_capacity, l.applied_capacity, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.approved_capacity')), '') as approved_capacity,
      COALESCE(q.project_cost, l.project_cost, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.project_cost')), '') as project_cost,
      COALESCE(q.sanctioned_load, l.sanctioned_load, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.sanctioned_load')), '') as sanctioned_load,
      COALESCE(q.jan_samarth_id, l.jan_samarth_id, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.jan_samarth_id')), '') as jan_samarth_id,
      COALESCE(q.jan_samarth_bank, l.jan_samarth_bank, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.bank_name')), '') as jan_samarth_bank,
      q.pm_subsidy_amount, q.cm_subsidy_amount,
      gs.name as state_name, gc.name as city_name, gd.name as district_name
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
    LEFT JOIN users u ON u.id = l.client_id
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_cities gc ON gc.id = l.city_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    WHERE l.id = ?
  `, [id]);

  if (!lead) return res.status(404).json({ message: 'Lead not found' });
  if (!Number(lead.project_cost)) {
    return res.status(422).json({ message: 'Enter and save project cost before generating quotation' });
  }
  if (!Number(lead.approved_capacity)) {
    return res.status(422).json({ message: 'Enter and save a valid Approved Capacity before generating quotation' });
  }

  const { buffer, filename } = await generateLeadDocument('quotation', lead);

  const dir = path.join(leadUploadRoot, String(id));
  fs.mkdirSync(dir, { recursive: true });

  const stored = `quotation-${crypto.randomUUID()}.pdf`;
  const filePath = path.join(dir, stored);
  fs.writeFileSync(filePath, buffer);

  const [[old]] = await pool.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='qualified' AND category_key='quotation'", [id]);
  await pool.query(`
    INSERT INTO lead_documents (
      lead_id, stage_key, category_key, original_name, stored_name, mime_type, size_bytes, uploaded_by
    ) VALUES (?,'qualified','quotation','Quotation.pdf',?,'application/pdf',?,?)
    ON DUPLICATE KEY UPDATE
      original_name=VALUES(original_name),
      stored_name=VALUES(stored_name),
      legacy_path=NULL,
      mime_type=VALUES(mime_type),
      size_bytes=VALUES(size_bytes),
      uploaded_by=VALUES(uploaded_by),
      updated_at=NOW()
  `, [id, stored, buffer.length, req.user.id]);

  if (old?.stored_name) fs.rm(path.join(dir, path.basename(old.stored_name)), { force: true }, () => {});
  await audit(req.user.id, 'lead.quotation_generated', 'lead', id, { projectCost: lead.project_cost }, req);
  req.app.locals.broadcast?.({ type: 'leads.changed', action: 'qualified.updated', leadId: id });

  res.json({ success: true, message: 'Official Solar Proposal & Quotation generated successfully' });
}));

const documentCategoryLabelMap = {
  aadhaar_front: 'Aadhaar Front',
  'Aadhaar Front': 'Aadhaar Front',
  aadhaar_back: 'Aadhaar Back',
  'Aadhaar Back': 'Aadhaar Back',
  pan: 'PAN Card',
  'PAN Card': 'PAN Card',
  electricity_bill: 'Electricity Bill',
  'Electricity Bill': 'Electricity Bill',
  bank_passbook: 'Bank Passbook / Cancelled Cheque',
  'Bank Passbook/Cancelled Cheque': 'Bank Passbook / Cancelled Cheque',
  selfie_photo: 'Selfie Photo',
  consent_form: 'Consent Form',
  'Selfie Photo': 'Selfie Photo',
  pm_subsidy_document: 'PM Subsidy Document',
  'PM Subsidy Document': 'PM Subsidy Document',
  cm_subsidy_document: 'CM Subsidy Document',
  'CM Subsidy Document': 'CM Subsidy Document',
  quotation: 'Quotation',
  Quotation: 'Quotation',
  application_acknowledgement: 'Application Acknowledgement',
  'Application Acknowledgement': 'Application Acknowledgement',
  net_metering_agreement: 'Net Metering Agreement',
  'Net Metering Agreement': 'Net Metering Agreement',
  feasibility_document: 'Feasibility Document',
  'Feasibility Document': 'Feasibility Document',
  feasibility_report: 'Feasibility Report',
  'Feasibility Report': 'Feasibility Report',
  e_token: 'E Token',
  'E Token': 'E Token',
  bank_digital_approval_letter: 'Bank Digital Approval Letter',
  'Bank Digital Approval Letter': 'Bank Digital Approval Letter',
  invoice: 'Invoice',
  Invoice: 'Invoice',
};

const mapStoredDocument = (id, item) => {
  const storedName = item.storedName ?? item.stored_name,
    legacyPath = item.legacyPath ?? item.legacy_path;
  const categoryKey = item.categoryKey ?? item.category_key;
  const candidate = storedName
    ? resolveUploadPath(`leads/${id}/${path.basename(storedName)}`)
    : resolveUploadPath(legacyPath);
  return {
    id: item.id,
    categoryKey,
    categoryLabel: documentCategoryLabelMap[categoryKey] || (categoryKey ? String(categoryKey).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : 'Document'),
    originalName: item.originalName ?? item.original_name,
    mimeType: item.mimeType ?? item.mime_type,
    sizeBytes: item.sizeBytes ?? item.size_bytes,
    uploadedAt: item.uploadedAt ?? item.created_at,
    available: Boolean(candidate && fs.existsSync(candidate)),
    fileUrl: `/leads/${id}/documents/${item.id}/file`,
  };
};

router.get('/:id/application-documents',authorize('workflow.stage.bank_documents'),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [rows]=await pool.query("SELECT id,stage_key stageKey,category_key categoryKey,original_name originalName,stored_name storedName,legacy_path legacyPath,mime_type mimeType,size_bytes sizeBytes,created_at uploadedAt FROM lead_documents WHERE lead_id=? AND (stage_key='bank_documents' OR stage_key='document' OR stage_key='qualified') ORDER BY id",[id]);
  const editable={},references=[];for(const row of rows){const item=mapStoredDocument(id,row);if(row.stageKey==='bank_documents')editable[row.categoryKey]=item;else references.push({...item,sourceStage:row.stageKey})}
  res.json({categories:applicationDocumentCategories.map(item=>({...item,document:editable[item.key]||null})),references});
}));

router.put('/:id/application-documents', forbidSupervisorMutation, authorize('workflow.stage.bank_documents'),documentUpload.any(),asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  let categories;try{categories=JSON.parse(req.body.categories||'[]')}catch{throw Object.assign(new Error('Invalid document categories'),{status:422})}
  if(!Array.isArray(categories)||categories.length!==(req.files||[]).length||categories.some(key=>!applicationDocumentKeys.has(key)))throw Object.assign(new Error('Invalid application document upload'),{status:422});
  const connection=await pool.getConnection(),oldPaths=[];try{await connection.beginTransaction();
    for(let index=0;index<(req.files||[]).length;index++){const file=req.files[index],category=categories[index];const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='bank_documents' AND category_key=? FOR UPDATE",[id,category]);if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));await connection.query(`INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'bank_documents',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,[id,category,file.originalname,file.filename,file.mimetype,file.size,req.user.id])}
    await audit(req.user.id,'lead.application_documents_updated','lead',id,{uploaded:categories},req,connection);await connection.commit();for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});req.app.locals.broadcast?.({type:'leads.changed',action:'application_documents.updated',leadId:id});res.json({message:categories.length?'Application documents uploaded successfully':'No documents selected'});
  }catch(error){await connection.rollback();throw error}finally{connection.release()}
}));

router.post('/:id/application-documents/:category/generate', forbidSupervisorMutation, authorize('workflow.stage.bank_documents'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const category = req.params.category;
  const definition = applicationDocumentCategories.find(x => x.key === category && x.canGenerate);
  const ids = await visibleLeadIds(req.user);

  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });
  if (!definition) return res.status(404).json({ message: 'This document cannot be generated' });

  const [[data]] = await pool.query(`
    SELECT
      l.id, l.name, l.phone,
      COALESCE(l.email, u.email, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.email')), '') as email,
      COALESCE(l.consumer_no, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.consumer_no')), '') as consumer_no,
      COALESCE(l.address, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.address')), '') as address,
      COALESCE(l.sub_district, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.sub_district_id')), '') as sub_district,
      COALESCE(l.zip_code, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.zip_code')), '') as zip_code,
      COALESCE(q.sanctioned_load, l.sanctioned_load, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.sanctioned_load')), '') as sanctioned_load,
      COALESCE(l.applied_capacity, l.support_capacity, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.support_capacity')), JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.applied_capacity')), '') as applied_capacity,
      COALESCE(q.application_number, l.application_number, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.application_number')), '') as application_number,
      COALESCE(q.approved_capacity, l.applied_capacity, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.approved_capacity')), '') as approved_capacity,
      COALESCE(q.project_cost, l.project_cost, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.project_cost')), '') as project_cost,
      COALESCE(q.feasibility_approval_date, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.feasibility_approval_date')), '') as feasibility_approval_date,
      COALESCE(q.sub_division, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.sub_division')), '') as sub_division,
      COALESCE(q.discom_user_id, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.discom_user_id')), l.discom_id, '') as discom_user_id,
      COALESCE(q.jan_samarth_id, l.jan_samarth_id, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.jan_samarth_id')), '') as jan_samarth_id,
      COALESCE(q.jan_samarth_bank, l.jan_samarth_bank, JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.bank_name')), '') as jan_samarth_bank,
      q.pm_subsidy_amount, q.cm_subsidy_amount,
      d.name as discom_name, d.short_name as discom_short_name, d.administrator as discom_administrator, l.discom_id,
      gs.name as state_name, gc.name as city_name, gd.name as district_name
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
    LEFT JOIN users u ON u.id = l.client_id
    LEFT JOIN discoms d ON d.id = l.discom_id AND d.is_active=TRUE
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_cities gc ON gc.id = l.city_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    WHERE l.id = ?
  `, [id]);

  if (!data) return res.status(404).json({ message: 'Lead not found' });

  if (category === 'quotation' && !Number(data.project_cost)) {
    return res.status(422).json({ message: 'Enter and save project cost in Qualified stage before generating quotation' });
  }
  if (category === 'quotation' && !Number(data.approved_capacity)) {
    return res.status(422).json({ message: 'Enter and save a valid Approved Capacity in Qualified stage before generating quotation' });
  }

  if (category !== 'quotation') {
    const missing = [['feasibility_approval_date', 'feasibility approval date'], ['sanctioned_load', 'sanctioned load'], ['sub_division', 'sub-division'], ['discom_name', 'DISCOM'], ['application_number', 'application number'], ['consumer_no', 'consumer number']].filter(([key]) => !data[key]).map(([, label]) => label);
    if (missing.length) {
      return res.status(422).json({ message: `Complete these details first: ${missing.join(', ')}` });
    }
  }

  const { buffer } = await generateLeadDocument(category, data);

  const dir = path.join(leadUploadRoot, String(id));
  fs.mkdirSync(dir, { recursive: true });

  const stored = `${category}-${crypto.randomUUID()}.pdf`;
  fs.writeFileSync(path.join(dir, stored), buffer);

  const [[old]] = await pool.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='bank_documents' AND category_key=?", [id, category]);
  await pool.query(`
    INSERT INTO lead_documents (
      lead_id, stage_key, category_key, original_name, stored_name, mime_type, size_bytes, uploaded_by
    ) VALUES (?,'bank_documents',?,?,?,'application/pdf',?,?)
    ON DUPLICATE KEY UPDATE
      original_name=VALUES(original_name),
      stored_name=VALUES(stored_name),
      legacy_path=NULL,
      mime_type=VALUES(mime_type),
      size_bytes=VALUES(size_bytes),
      uploaded_by=VALUES(uploaded_by),
      updated_at=NOW()
  `, [id, category, `${definition.label}.pdf`, stored, buffer.length, req.user.id]);

  if (old?.stored_name) fs.rm(path.join(dir, path.basename(old.stored_name)), { force: true }, () => {});
  await audit(req.user.id, 'lead.application_document_generated', 'lead', id, { category }, req);
  req.app.locals.broadcast?.({ type: 'leads.changed', action: 'application_document.generated', leadId: id });

  res.json({ message: `${definition.label} generated successfully` });
}));

router.get('/:id/bank-loan-process', authorize('workflow.stage.bank_loan_process'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query(`SELECT id,bank_loan_required bankLoanRequired,banker_id bankerId,jan_samarth_id janSamarthId,jan_samarth_ifsc janSamarthIfsc,jan_samarth_branch janSamarthBranch,jan_samarth_bank janSamarthBank,subsidy_account_holder subsidyAccountHolder,subsidy_account_no subsidyAccountNo,subsidy_ifsc subsidyIfsc,subsidy_branch subsidyBranch,subsidy_bank subsidyBank,loan_account_holder loanAccountHolder,loan_account_no loanAccountNo,loan_ifsc loanIfsc,loan_branch loanBranch,loan_bank loanBank FROM leads WHERE id=? AND deleted_at IS NULL`,[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  const [bankers]=await pool.query(`SELECT u.id,u.name,u.phone,u.legacy_unique_id legacyUniqueId,r.name role_name FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='BANKER' AND u.status='active' AND u.deleted_at IS NULL ORDER BY u.name`);
  const [docRows]=await pool.query("SELECT id,stage_key stageKey,category_key categoryKey,original_name originalName,stored_name storedName,legacy_path legacyPath,mime_type mimeType,size_bytes sizeBytes,created_at uploadedAt FROM lead_documents WHERE lead_id=? AND stage_key='bank_loan_process'",[id]);
  const documents={};for(const doc of docRows){documents[doc.categoryKey]=mapStoredDocument(id,doc)}
  res.json({profile:lead,bankers,documents});
}));

router.put('/:id/bank-loan-process', forbidSupervisorMutation, authorize('workflow.stage.bank_loan_process'), documentUpload.any(), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id)){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});return res.status(403).json({message:'Lead is outside your hierarchy'})}
  const nullableText=max=>z.string().trim().max(max).optional().transform(v=>v||null);
  const input=z.object({
    bankerId:z.union([z.coerce.number().int().positive(),z.literal(''),z.null()]).nullish().transform(v=>v===''||v===undefined||v===null?null:Number(v)),
    janSamarthId:nullableText(150),
    janSamarthIfsc:nullableText(50),
    janSamarthBranch:nullableText(255),
    janSamarthBank:nullableText(255),
    subsidyAccountHolder:nullableText(255),
    subsidyAccountNo:nullableText(100),
    subsidyIfsc:nullableText(50),
    subsidyBranch:nullableText(255),
    subsidyBank:nullableText(255),
    loanAccountHolder:nullableText(255),
    loanAccountNo:nullableText(100),
    loanIfsc:nullableText(50),
    loanBranch:nullableText(255),
    loanBank:nullableText(255),
  }).parse({
    ...req.body,
    janSamarthIfsc:req.body.janSamarthIfsc?String(req.body.janSamarthIfsc).toUpperCase():undefined,
    subsidyIfsc:req.body.subsidyIfsc?String(req.body.subsidyIfsc).toUpperCase():undefined,
    loanIfsc:req.body.loanIfsc?String(req.body.loanIfsc).toUpperCase():undefined,
  });
  const fileMap={subsidy_cheque:'subsidy_cheque',subsidyCheque:'subsidy_cheque',loan_cheque:'loan_cheque',loanCheque:'loan_cheque'};
  if((req.files||[]).some(file=>!fileMap[file.fieldname])){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});throw Object.assign(new Error('Invalid cheque document field'),{status:422})}
  const connection=await pool.getConnection(),newPaths=(req.files||[]).map(x=>x.path),oldPaths=[];
  try{
    await connection.beginTransaction();
    await connection.query(
      `UPDATE leads SET banker_id=?,jan_samarth_id=?,jan_samarth_ifsc=?,jan_samarth_branch=?,jan_samarth_bank=?,subsidy_account_holder=?,subsidy_account_no=?,subsidy_ifsc=?,subsidy_branch=?,subsidy_bank=?,loan_account_holder=?,loan_account_no=?,loan_ifsc=?,loan_branch=?,loan_bank=? WHERE id=?`,
      [input.bankerId,input.janSamarthId,input.janSamarthIfsc,input.janSamarthBranch,input.janSamarthBank,input.subsidyAccountHolder,input.subsidyAccountNo,input.subsidyIfsc,input.subsidyBranch,input.subsidyBank,input.loanAccountHolder,input.loanAccountNo,input.loanIfsc,input.loanBranch,input.loanBank,id]
    );
    for(const file of req.files||[]){
      const category=fileMap[file.fieldname];
      const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='bank_loan_process' AND category_key=? FOR UPDATE",[id,category]);
      if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));
      await connection.query(
        `INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'bank_loan_process',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,
        [id,category,file.originalname,file.filename,file.mimetype,file.size,req.user.id]
      );
    }
    const [[currentProgress]] = await connection.query("SELECT status FROM lead_workflow_progress WHERE lead_id=? AND stage_key='bank_loan_process'", [id]);
    const oldStatus = currentProgress?.status || 'pending';
    const newStatus = oldStatus === 'completed' ? 'completed' : 'in_progress';
    await connection.query(
      `INSERT INTO lead_workflow_progress (lead_id,stage_key,status,note,updated_by)
       VALUES (?,'bank_loan_process',?,NULL,?)
       ON DUPLICATE KEY UPDATE status=VALUES(status),note=NULL,updated_by=VALUES(updated_by),updated_at=NOW()`,
      [id, newStatus, req.user.id]
    );
    await connection.query(
      `INSERT INTO lead_workflow_history (lead_id,stage_key,old_status,new_status,note,changed_by)
       VALUES (?,'bank_loan_process',?,?,?,?)`,
      [id, oldStatus, newStatus, 'Bank details updated', req.user.id]
    );
    await audit(req.user.id,'lead.bank_loan_process_updated','lead',id,{uploaded:(req.files||[]).map(x=>fileMap[x.fieldname])},req,connection);
    await connection.commit();
    for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});
    req.app.locals.broadcast?.({type:'leads.changed',action:'bank_loan_process.updated',leadId:id});
    res.json({success:true,message:(req.files||[]).length?'Bank details and cheques saved successfully':'Bank details saved successfully'});
  }catch(error){
    await connection.rollback();
    for(const filePath of newPaths)fs.rm(filePath,{force:true},()=>{});
    throw error;
  }finally{
    connection.release();
  }
}));

router.get('/:id/payments', authorize('workflow.stage.payment'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [modes]=await pool.query('SELECT id,name FROM payment_modes WHERE is_active=TRUE ORDER BY sort_order,name');
  const [rows]=await pool.query(`SELECT p.id,p.lead_id,p.payment_mode_id,pm.name payment_mode_name,p.amount,p.transaction_id,DATE_FORMAT(p.payment_date,'%Y-%m-%d') payment_date,p.description,p.created_at,p.updated_at,u.name updated_by_name FROM lead_payments p LEFT JOIN payment_modes pm ON pm.id=p.payment_mode_id LEFT JOIN users u ON u.id=p.created_by WHERE p.lead_id=? ORDER BY p.payment_date ASC, p.id ASC`,[id]);
  const totalAmount=rows.reduce((sum,r)=>sum+Number(r.amount||0),0);
  res.json({payments:rows.map(r=>({id:r.id,paymentModeId:r.payment_mode_id,paymentModeName:r.payment_mode_name,amount:Number(r.amount||0),transactionId:r.transaction_id||'',paymentDate:r.payment_date||'',description:r.description||'',updatedByName:r.updated_by_name||''})),paymentModes:modes,totalAmount});
}));

router.put('/:id/payments', forbidSupervisorMutation, authorize('workflow.stage.payment'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const paymentSchema=z.object({
    payments:z.array(z.object({
      id:z.coerce.number().optional(),
      paymentModeId:z.union([z.coerce.number().int().positive(),z.literal(''),z.null()]).nullish().transform(v=>v?Number(v):null),
      amount:z.coerce.number().min(0),
      transactionId:z.string().trim().max(500).nullish().transform(v=>v||null),
      paymentDate:z.string().trim().nullish().transform(v=>v||null),
      description:z.string().trim().nullish().transform(v=>v||null),
    })),
  });
  const input=paymentSchema.parse(req.body);
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    await connection.query('DELETE FROM lead_payments WHERE lead_id=?',[id]);
    for(const p of input.payments){
      await connection.query(
        'INSERT INTO lead_payments (lead_id,payment_mode_id,amount,transaction_id,payment_date,description,created_by) VALUES (?,?,?,?,?,?,?)',
        [id,p.paymentModeId,p.amount,p.transactionId,p.paymentDate,p.description,req.user.id]
      );
    }
    await syncLeadBilling(connection,id);
    await audit(req.user.id,'lead.payments_updated','lead',id,{count:input.payments.length},req,connection);
    await connection.commit();
    req.app.locals.broadcast?.({type:'leads.changed',action:'payments.updated',leadId:id});
    res.json({success:true,message:'Payment details saved successfully'});
  }catch(error){
    await connection.rollback();
    throw error;
  }finally{
    connection.release();
  }
}));

router.get('/:id/discom-stage', authorize('workflow.stage.discom'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query(`SELECT l.id,l.name,l.phone,l.consumer_no,l.application_number,l.sanctioned_load,l.applied_capacity,l.support_capacity,qp.sub_division,qp.discom_user_id,d.name discom_name FROM leads l LEFT JOIN lead_qualified_profiles qp ON qp.lead_id=l.id LEFT JOIN discoms d ON d.id=l.discom_id AND d.is_active=TRUE WHERE l.id=?`,[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  const [appDocs]=await pool.query("SELECT id,category_key,original_name,stored_name,legacy_path,mime_type,size_bytes,created_at FROM lead_documents WHERE lead_id=? AND stage_key IN ('bank_documents','document')", [id]);
  const docMap=new Map(appDocs.map(d=>[d.category_key,mapStoredDocument(id,d)]));
  const checklist=[
    {key:'application_acknowledgement',label:'Application Acknowledgement',stage:'bank_documents',doc:docMap.get('application_acknowledgement')||null},
    {key:'feasibility_document',label:'Feasibility Document',stage:'bank_documents',doc:docMap.get('feasibility_document')||null},
    {key:'net_metering_agreement',label:'Net Metering Agreement',stage:'bank_documents',doc:docMap.get('net_metering_agreement')||null},
    {key:'e_token',label:'E Token',stage:'bank_documents',doc:docMap.get('e_token')||null},
    {key:'quotation',label:'Quotation',stage:'bank_documents',doc:docMap.get('quotation')||null},
    {key:'aadhaar_front',label:'Aadhaar Front',stage:'document',doc:docMap.get('aadhaar_front')||null},
    {key:'aadhaar_back',label:'Aadhaar Back',stage:'document',doc:docMap.get('aadhaar_back')||null},
    {key:'bank_passbook',label:'Bank Passbook / Cheque',stage:'document',doc:docMap.get('bank_passbook')||null},
  ];
  res.json({lead,checklist});
}));

const isInverterSerial = (row) => {
  if (!row) return false;
  const catCode = String(row.category_code || row.cat_code || '').toLowerCase();
  const catName = String(row.category_name || row.cat_name || '').toLowerCase();
  const prodName = String(row.product_name || row.p_name || '').toLowerCase();
  if (catCode.includes('inverter') || catCode.includes('inverteer')) return true;
  if (catName.includes('inverter') || catName.includes('inverteer')) return true;
  if (prodName.includes('inverter') || prodName.includes('inverteer')) return true;
  return false;
};

const isPvSerial = (row) => {
  if (!row) return false;
  if (isInverterSerial(row)) return false;
  const catCode = String(row.category_code || row.cat_code || '').toLowerCase();
  const catName = String(row.category_name || row.cat_name || '').toLowerCase();
  const prodName = String(row.product_name || row.p_name || '').toLowerCase();
  if (catCode.includes('panel') || catCode.includes('pv') || catCode.includes('module') || catCode.includes('solar_panel')) return true;
  if (catName.includes('panel') || catName.includes('pv') || catName.includes('module') || catName.includes('solar panel') || catName.includes('solar')) return true;
  if (prodName.includes('panel') || prodName.includes('pv') || prodName.includes('module') || prodName.includes('mono') || prodName.includes('poly') || prodName.includes('topcon') || prodName.includes('bifacial') || prodName.includes('dcr')) return true;
  return false;
};

router.get('/:id/installation', authorize('workflow.stage.installation'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query(`SELECT l.installer_id,l.lead_owner_id,l.latitude,l.longitude,DATE_FORMAT(l.installation_date,'%Y-%m-%d') installation_date,l.legacy_data,l.client_id,l.phone,d.name discom_name
    FROM leads l LEFT JOIN discoms d ON d.id=l.discom_id AND d.is_active=TRUE WHERE l.id=?`,[id]);
  const [[instDetails]]=await pool.query('SELECT * FROM lead_installation_details WHERE lead_id=?',[id]);
  const [installers]=await pool.query("SELECT u.id, u.name, u.phone, u.legacy_unique_id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='INSTALLER' AND u.status='active' AND u.deleted_at IS NULL ORDER BY u.name");
  const [docs]=await pool.query("SELECT * FROM lead_documents WHERE lead_id=? AND stage_key='installation'",[id]);

  const [relatedUsers] = await pool.query('SELECT id FROM users WHERE phone=? OR id=?', [lead?.phone || '', lead?.client_id || 0]);
  const candidateIds = [...new Set([id, Number(lead?.client_id), ...relatedUsers.map(u => Number(u.id))].filter(Boolean))];

  // Fetch active unreturned serials from issued client tax invoices for this lead
  const [invoicedSerials]=await pool.query(`
    SELECT s.id, s.category_id, s.serial_no, s.pallet_no,
           COALESCE(
             p.warranty_years,
             CASE
               WHEN (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverter%') AND (s.warranty_years = 25 OR s.warranty_years IS NULL) THEN 10
               ELSE s.warranty_years
             END,
             10
           ) AS warranty_years,
           COALESCE(s.warranty_unit, p.warranty_unit, 'years') AS warranty_unit,
           COALESCE(s.warranty_value, p.warranty_value, s.warranty_years) AS warranty_value,
           p.warranty_years AS product_warranty_years,
           s.warranty_years AS serial_warranty_years,
           s.status, s.lead_id,
           p.name AS product_name, c.name AS category_name, c.code AS category_code,
           i.id as invoice_id, i.invoice_no, i.invoice_date, i.created_at as invoice_created_at
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    JOIN product_serials s ON s.id = iis.serial_id
    JOIN products p ON p.id = s.product_id
    LEFT JOIN product_categories c ON c.id = COALESCE(p.category_id, s.category_id)
    WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
      AND i.status = 'issued'
      AND iis.serial_id NOT IN (
        SELECT cns.serial_id
        FROM credit_note_serials cns
        JOIN credit_notes cn ON cn.id = cns.credit_note_id
        WHERE cn.invoice_id = i.id
      )
    ORDER BY s.category_id, p.name, s.serial_no
  `, [candidateIds, candidateIds]);

  const [clientInvoices]=await pool.query(`
    SELECT i.id, i.invoice_no, i.invoice_date, i.created_at,
      COALESCE((SELECT SUM(ii.quantity) FROM invoice_items ii WHERE ii.invoice_id = i.id), 0) AS total_qty,
      COALESCE((
        SELECT SUM(cni.quantity) 
        FROM credit_note_items cni 
        JOIN credit_notes cn ON cn.id = cni.credit_note_id 
        WHERE cn.invoice_id = i.id
      ), 0) AS credited_qty
    FROM invoices i
    WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
      AND i.status = 'issued'
    ORDER BY i.id DESC
  `, [candidateIds, candidateIds]);

  const activeClientInvoice = clientInvoices.find(inv => Number(inv.total_qty) > Number(inv.credited_qty) || invoicedSerials.some(s => s.invoice_id === inv.id));
  const hasClientInvoice = Boolean(activeClientInvoice);
  const serials = hasClientInvoice ? invoicedSerials : [];

  const parsePhotos = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      try { const parsed = JSON.parse(val); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    }
    return [];
  };

  const formatYMD = (val) => {
    if (!val) return '';
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
      const matchDMY = trimmed.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
      if (matchDMY) return `${matchDMY[3]}-${matchDMY[2]}-${matchDMY[1]}`;
      const d = new Date(trimmed);
      if (!isNaN(d.getTime())) {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
      }
      return trimmed.split('T')[0];
    }
    if (val instanceof Date) {
      if (isNaN(val.getTime())) return '';
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(val);
    }
    return String(val);
  };

  const docMap={};
  for(const d of docs)docMap[d.category_key]=mapStoredDocument(id,d);
  res.json({
    installerId: lead?.installer_id || instDetails?.installer_id || null,
    installationDate: formatYMD(lead?.installation_date || instDetails?.installation_date) || '',
    discomName: lead?.discom_name || '',
    existingInstalledCapacity: instDetails?.existing_installed_capacity ?? lead?.existing_installed_capacity ?? readLegacyLeadData(lead)?.existing_installed_capacity ?? '',
    existing_installed_capacity: instDetails?.existing_installed_capacity ?? lead?.existing_installed_capacity ?? readLegacyLeadData(lead)?.existing_installed_capacity ?? '',
    existing_capacity: instDetails?.existing_installed_capacity ?? lead?.existing_installed_capacity ?? readLegacyLeadData(lead)?.existing_installed_capacity ?? '',
    inverterManufacturer: instDetails?.inverter_manufacturer || '',
    inverterCapacity: instDetails?.inverter_capacity ? Number(instDetails.inverter_capacity) : '',
    inverterQuantity: instDetails?.inverter_quantity ? Number(instDetails.inverter_quantity) : '',
    inverterTotalCapacity: instDetails?.inverter_total_capacity ? Number(instDetails.inverter_total_capacity) : '',
    pvManufacturer: instDetails?.pv_manufacturer || '',
    pvCapacity: instDetails?.pv_capacity ? Number(instDetails.pv_capacity) : '',
    pvQuantity: instDetails?.pv_quantity ? Number(instDetails.pv_quantity) : '',
    pvTotalCapacity: instDetails?.pv_total_capacity ? Number(instDetails.pv_total_capacity) : '',
    panelSerialPhotos: parsePhotos(instDetails?.panel_serial_photos),
    inverterSerialPhotos: parsePhotos(instDetails?.inverter_serial_photos),
    meterSerialPhotos: parsePhotos(instDetails?.meter_serial_photos),
    netMeterNo: instDetails?.net_meter_no || lead?.net_meter_no || '',
    solarMeterNo: instDetails?.solar_meter_no || lead?.solar_meter_no || '',
    latitude: instDetails?.latitude !== null && instDetails?.latitude !== undefined ? Number(instDetails.latitude) : (lead?.latitude !== null && lead?.latitude !== undefined ? Number(lead.latitude) : null),
    longitude: instDetails?.longitude !== null && instDetails?.longitude !== undefined ? Number(instDetails.longitude) : (lead?.longitude !== null && lead?.longitude !== undefined ? Number(lead.longitude) : null),
    installers,
    documents: docMap,
    hasClientInvoice,
    clientInvoice: hasClientInvoice ? {
      id: activeClientInvoice.id,
      invoiceNo: activeClientInvoice.invoice_no,
      invoiceDate: activeClientInvoice.invoice_date || activeClientInvoice.created_at,
    } : null,
    inverterSerials: serials.filter(isInverterSerial),
    pvSerials: serials.filter(isPvSerial),
    selectedInverterSerialIds: serials.filter(x=>isInverterSerial(x)&&(Number(x.lead_id)===id||x.status==='installed')).map(x=>x.id),
    selectedPvSerialIds: serials.filter(x=>isPvSerial(x)&&(Number(x.lead_id)===id||x.status==='installed')).map(x=>x.id),
  });
}));

router.put('/:id/installation', forbidSupervisorMutation, authorize('workflow.stage.installation'), documentUpload.any(), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id)){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});return res.status(403).json({message:'Lead is outside your hierarchy'})}
  if (req.body.existingInstalledCapacity === undefined) {
    if (req.body.existing_installed_capacity !== undefined) req.body.existingInstalledCapacity = req.body.existing_installed_capacity;
    else if (req.body.existing_capacity !== undefined) req.body.existingInstalledCapacity = req.body.existing_capacity;
  }
  const nullableText=max=>z.string().trim().max(max).optional().transform(v=>v||null);
  const nullableNum=()=>z.union([z.coerce.number(),z.literal(''),z.null()]).nullish().transform(v=>v===''||v===null||v===undefined?null:Number(v));
  const serialIds=value=>{if(value===undefined||value===null||value==='')return[];let parsed=value;if(typeof value==='string'){try{parsed=JSON.parse(value)}catch{throw Object.assign(new Error('Invalid serial selection'),{status:422})}}return z.array(z.coerce.number().int().positive()).max(500).parse(parsed)};
  const photoIdsSchema=value=>{if(value===undefined||value===null||value==='')return[];let parsed=value;if(typeof value==='string'){try{parsed=JSON.parse(value)}catch{parsed=[value]}}if(!Array.isArray(parsed))parsed=[parsed];return parsed.map(String).filter(Boolean)};

  const input=z.object({
    installerId:z.union([z.coerce.number().int().positive(),z.literal(''),z.null()]).nullish().transform(v=>v?Number(v):null),
    installationDate:nullableText(30),
    existingInstalledCapacity:nullableNum(),
    inverterManufacturer:nullableText(150),
    inverterCapacity:nullableNum(),
    inverterQuantity:z.union([z.coerce.number().int().min(0),z.literal('')]).nullish().transform(v=>v?Number(v):0),
    pvManufacturer:nullableText(150),
    pvCapacity:nullableNum(),
    pvQuantity:z.union([z.coerce.number().int().min(0),z.literal('')]).nullish().transform(v=>v?Number(v):0),
    inverterSerialIds:z.any().optional().transform(serialIds),
    pvSerialIds:z.any().optional().transform(serialIds),
    netMeterNo:nullableText(100),
    solarMeterNo:nullableText(100),
    latitude:nullableNum(),
    longitude:nullableNum(),
    deletedPanelSerialPhotoIds:z.any().optional().transform(photoIdsSchema),
    deletedInverterSerialPhotoIds:z.any().optional().transform(photoIdsSchema),
    deletedMeterSerialPhotoIds:z.any().optional().transform(photoIdsSchema),
  }).parse(req.body);

  const isInstallerUser = req.user.role_code === 'INSTALLER' || Number(req.user.role_id) === 6 || Number(req.user.role_id) === 8;
  if (isInstallerUser) {
    const [[leadInst]] = await pool.query('SELECT installer_id FROM leads WHERE id=?', [id]);
    input.installerId = leadInst?.installer_id || req.user.id;
  }

  const [[leadRow]] = await pool.query('SELECT client_id, phone FROM leads WHERE id=?', [id]);
  const [relatedUsers] = await pool.query('SELECT id FROM users WHERE phone=? OR id=?', [leadRow?.phone || '', leadRow?.client_id || 0]);
  const candidateIds = [...new Set([id, Number(leadRow?.client_id), ...relatedUsers.map(u => Number(u.id))].filter(Boolean))];

  const [invoicedSerials]=await pool.query(`
    SELECT s.id, s.category_id, s.serial_no, s.status, s.lead_id, i.id as invoice_id
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    JOIN product_serials s ON s.id = iis.serial_id
    WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
      AND i.status = 'issued'
      AND iis.serial_id NOT IN (
        SELECT cns.serial_id
        FROM credit_note_serials cns
        JOIN credit_notes cn ON cn.id = cns.credit_note_id
        WHERE cn.invoice_id = i.id
      )
  `, [candidateIds, candidateIds]);

  const [clientInvoices]=await pool.query(`
    SELECT i.id, i.invoice_no,
      COALESCE((SELECT SUM(ii.quantity) FROM invoice_items ii WHERE ii.invoice_id = i.id), 0) AS total_qty,
      COALESCE((
        SELECT SUM(cni.quantity) 
        FROM credit_note_items cni 
        JOIN credit_notes cn ON cn.id = cni.credit_note_id 
        WHERE cn.invoice_id = i.id
      ), 0) AS credited_qty
    FROM invoices i
    WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
      AND i.status = 'issued'
    ORDER BY i.id DESC
  `, [candidateIds, candidateIds]);

  const activeClientInvoice = clientInvoices.find(inv => Number(inv.total_qty) > Number(inv.credited_qty) || invoicedSerials.some(s => s.invoice_id === inv.id));

  if((input.inverterSerialIds.length||input.pvSerialIds.length)&&!activeClientInvoice) {
    return res.status(422).json({message:'Generate an active client tax invoice for this lead before assigning installation serials'});
  }

  const invTotal = (input.inverterCapacity && input.inverterQuantity) ? (input.inverterCapacity * input.inverterQuantity) : null;
  const pvTotal = (input.pvCapacity && input.pvQuantity) ? ((input.pvCapacity * input.pvQuantity) / 1000) : null;
  if(activeClientInvoice&&input.inverterQuantity>0&&input.inverterSerialIds.length!==input.inverterQuantity) {
    return res.status(422).json({message:`Select exactly ${input.inverterQuantity} inverter serial(s)`});
  }
  if(activeClientInvoice&&input.pvQuantity>0&&input.pvSerialIds.length!==input.pvQuantity) {
    return res.status(422).json({message:`Select exactly ${input.pvQuantity} PV module serial(s)`});
  }

  const connection=await pool.getConnection(), oldPaths=[], newPaths=(req.files||[]).map(x=>x.path);
  try{
    await connection.beginTransaction();
    if(activeClientInvoice){
      const allSelected=[...new Set([...input.inverterSerialIds,...input.pvSerialIds])];
      if(allSelected.length!==input.inverterSerialIds.length+input.pvSerialIds.length) {
        throw Object.assign(new Error('A serial cannot be selected more than once'),{status:422});
      }
      if(allSelected.length){
        const [validInvoiced]=await connection.query(`
          SELECT s.id, s.category_id, s.serial_no, s.current_owner_id, s.status, s.lead_id,
                 p.name AS product_name, c.name AS category_name, c.code AS category_code
          FROM invoice_item_serials iis
          JOIN invoices i ON i.id = iis.invoice_id
          JOIN product_serials s ON s.id = iis.serial_id
          JOIN products p ON p.id = s.product_id
          LEFT JOIN product_categories c ON c.id = COALESCE(s.category_id, p.category_id)
          WHERE (i.lead_id IN (?) OR (i.buyer_type = 'client' AND i.buyer_id IN (?)))
            AND i.status = 'issued'
            AND s.id IN (?)
            AND iis.serial_id NOT IN (
              SELECT cns.serial_id
              FROM credit_note_serials cns
              JOIN credit_notes cn ON cn.id = cns.credit_note_id
              WHERE cn.invoice_id = i.id
            )
          FOR UPDATE
        `, [candidateIds, candidateIds, allSelected]);

        if(validInvoiced.length!==allSelected.length) {
          throw Object.assign(new Error('One or more selected serials are not part of the active client tax invoice or have been returned'),{status:422});
        }
        for(const row of validInvoiced){
          const isInv = isInverterSerial(row);
          const isPv = isPvSerial(row);
          const isSelectedAsInv = input.inverterSerialIds.includes(Number(row.id));
          const isSelectedAsPv = input.pvSerialIds.includes(Number(row.id));

          if(isSelectedAsInv && !isInv) {
            throw Object.assign(new Error(`Serial ${row.serial_no} belongs to the wrong product category`),{status:422});
          }
          if(isSelectedAsPv && !isPv) {
            throw Object.assign(new Error(`Serial ${row.serial_no} belongs to the wrong product category`),{status:422});
          }
          if(!isSelectedAsInv && !isSelectedAsPv) {
            throw Object.assign(new Error(`Serial ${row.serial_no} is not selected in installation`),{status:422});
          }
        }
        const [previousRows]=await connection.query(`
          SELECT ps.id, ps.category_id, p.name AS product_name, c.name AS category_name, c.code AS category_code
          FROM product_serials ps
          LEFT JOIN products p ON p.id = ps.product_id
          LEFT JOIN product_categories c ON c.id = COALESCE(ps.category_id, p.category_id)
          WHERE ps.lead_id=? AND ps.status='installed'
          FOR UPDATE
        `,[id]);
        const previous = previousRows.filter(r => isInverterSerial(r) || isPvSerial(r));
        const removed=previous.map(x=>x.id).filter(serialId=>!allSelected.includes(Number(serialId)));
        if(removed.length) {
          await connection.query("UPDATE product_serials SET status='in_stock',lead_id=NULL,remarks='Removed from installation',updated_at=NOW() WHERE id IN (?)",[removed]);
        }
        await connection.query("UPDATE product_serials SET status='installed',lead_id=?,remarks='Assigned in installation workflow',updated_at=NOW() WHERE id IN (?)",[id,allSelected]);
      } else {
        const [previousRows]=await connection.query(`
          SELECT ps.id, ps.category_id, p.name AS product_name, c.name AS category_name, c.code AS category_code
          FROM product_serials ps
          LEFT JOIN products p ON p.id = ps.product_id
          LEFT JOIN product_categories c ON c.id = COALESCE(ps.category_id, p.category_id)
          WHERE ps.lead_id=? AND ps.status='installed'
          FOR UPDATE
        `,[id]);
        const previous = previousRows.filter(r => isInverterSerial(r) || isPvSerial(r));
        if(previous.length) {
          await connection.query("UPDATE product_serials SET status='in_stock',lead_id=NULL,remarks='Removed from installation',updated_at=NOW() WHERE id IN (?)",[previous.map(x=>x.id)]);
        }
      }
    } else {
      const [previousRows]=await connection.query(`
        SELECT ps.id, ps.category_id, p.name AS product_name, c.name AS category_name, c.code AS category_code
        FROM product_serials ps
        LEFT JOIN products p ON p.id = ps.product_id
        LEFT JOIN product_categories c ON c.id = COALESCE(ps.category_id, p.category_id)
        WHERE ps.lead_id=? AND ps.status='installed'
        FOR UPDATE
      `,[id]);
      const previous = previousRows.filter(r => isInverterSerial(r) || isPvSerial(r));
      if(previous.length) {
        await connection.query("UPDATE product_serials SET status='in_stock',lead_id=NULL,remarks='Removed from installation - invoice reverted',updated_at=NOW() WHERE id IN (?)",[previous.map(x=>x.id)]);
      }
    }

    const parsePhotos = (val) => {
      if (!val) return [];
      if (Array.isArray(val)) return val;
      if (typeof val === 'string') {
        try { const parsed = JSON.parse(val); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
      }
      return [];
    };

    const [[existingInst]] = await connection.query(
      'SELECT panel_serial_photos, inverter_serial_photos, meter_serial_photos FROM lead_installation_details WHERE lead_id=? FOR UPDATE',
      [id]
    );

    let currentPanelPhotos = parsePhotos(existingInst?.panel_serial_photos);
    let currentInverterPhotos = parsePhotos(existingInst?.inverter_serial_photos);
    let currentMeterPhotos = parsePhotos(existingInst?.meter_serial_photos);

    const parseIdList = (val) => {
      if (!val) return [];
      if (Array.isArray(val)) return val.map(String);
      if (typeof val === 'string') {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed)) return parsed.map(String);
        } catch {}
        return val.split(',').map(s => s.trim()).filter(Boolean);
      }
      return [String(val)];
    };

    const deletedPanelIds = new Set(parseIdList(input.deletedPanelSerialPhotoIds || input.deleted_panel_serial_photo_ids));
    const deletedInverterIds = new Set(parseIdList(input.deletedInverterSerialPhotoIds || input.deleted_inverter_serial_photo_ids));
    const deletedMeterIds = new Set(parseIdList(input.deletedMeterSerialPhotoIds || input.deleted_meter_serial_photo_ids));

    if (deletedPanelIds.size > 0) {
      currentPanelPhotos = currentPanelPhotos.filter(p => {
        if (deletedPanelIds.has(String(p.id)) || deletedPanelIds.has(String(p.storedName))) {
          if (p.storedName) oldPaths.push(path.join(leadUploadRoot, String(id), path.basename(p.storedName)));
          return false;
        }
        return true;
      });
    }

    if (deletedInverterIds.size > 0) {
      currentInverterPhotos = currentInverterPhotos.filter(p => {
        if (deletedInverterIds.has(String(p.id)) || deletedInverterIds.has(String(p.storedName))) {
          if (p.storedName) oldPaths.push(path.join(leadUploadRoot, String(id), path.basename(p.storedName)));
          return false;
        }
        return true;
      });
    }

    if (deletedMeterIds.size > 0) {
      currentMeterPhotos = currentMeterPhotos.filter(p => {
        if (deletedMeterIds.has(String(p.id)) || deletedMeterIds.has(String(p.storedName))) {
          if (p.storedName) oldPaths.push(path.join(leadUploadRoot, String(id), path.basename(p.storedName)));
          return false;
        }
        return true;
      });
    }

    const installationSingleDocCategories={
      geoTaggedPhoto:'geo_tagged_photo',
      geo_tagged_photo:'geo_tagged_photo',
      dcrFile:'dcr_file',
      dcr_file:'dcr_file',
      certificateFile:'certificate_file',
      certificate_file:'certificate_file',
      workCompletionReport:'work_completion_report',
      work_completion_report:'work_completion_report',
      inverterCertificate:'inverter_certificate',
      inverter_certificate:'inverter_certificate'
    };

    for(const file of req.files||[]){
      const normField = file.fieldname.replace(/\[\d*\]$/, '');
      const isImg = file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(file.originalname);
      if (normField === 'panelSerialPhotos' || normField === 'panel_serial_photos') {
        if (!isImg) {
          throw Object.assign(new Error('Panel Serial Photo must be an image'), { status: 422 });
        }
        currentPanelPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else if (normField === 'inverterSerialPhotos' || normField === 'inverter_serial_photos') {
        if (!isImg) {
          throw Object.assign(new Error('Inverter Serial Photo must be an image'), { status: 422 });
        }
        currentInverterPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else if (normField === 'meterSerialPhotos' || normField === 'meter_serial_photos') {
        if (!isImg) {
          throw Object.assign(new Error('Meter Serial Photo must be an image'), { status: 422 });
        }
        currentMeterPhotos.push({
          id: crypto.randomUUID(),
          originalName: file.originalname,
          storedName: file.filename,
          url: `/uploads/leads/${id}/${file.filename}`,
          mimeType: file.mimetype || 'image/jpeg',
          sizeBytes: file.size,
          uploadedAt: new Date().toISOString()
        });
      } else {
        const category = installationSingleDocCategories[normField];
        if(!category) throw Object.assign(new Error(`Unsupported installation document: ${file.fieldname}`),{status:422});
        if(category==='geo_tagged_photo'&&!isImg) throw Object.assign(new Error('Geo Tagged Photo must be an image'),{status:422});
        const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='installation' AND category_key=? FOR UPDATE",[id,category]);
        if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));
        await connection.query(
          `INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'installation',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,
          [id,category,file.originalname,file.filename,file.mimetype || 'application/octet-stream',file.size,req.user.id]
        );
      }
    }

    await connection.query(
      'UPDATE leads SET installer_id=?, installation_date=?, existing_installed_capacity=?, net_meter_no=COALESCE(?, net_meter_no), solar_meter_no=COALESCE(?, solar_meter_no), latitude=COALESCE(?, latitude), longitude=COALESCE(?, longitude) WHERE id=?',
      [input.installerId, input.installationDate, input.existingInstalledCapacity, input.netMeterNo, input.solarMeterNo, input.latitude, input.longitude, id]
    );

    await connection.query(
      `INSERT INTO lead_installation_details (
        lead_id, installer_id, installation_date, existing_installed_capacity, inverter_manufacturer, inverter_capacity, inverter_quantity, inverter_total_capacity,
        pv_manufacturer, pv_capacity, pv_quantity, pv_total_capacity, panel_serial_photos, inverter_serial_photos, meter_serial_photos, net_meter_no, solar_meter_no, latitude, longitude, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE
        installer_id = VALUES(installer_id),
        installation_date = VALUES(installation_date),
        existing_installed_capacity = VALUES(existing_installed_capacity),
        inverter_manufacturer = VALUES(inverter_manufacturer),
        inverter_capacity = VALUES(inverter_capacity),
        inverter_quantity = VALUES(inverter_quantity),
        inverter_total_capacity = VALUES(inverter_total_capacity),
        pv_manufacturer = VALUES(pv_manufacturer),
        pv_capacity = VALUES(pv_capacity),
        pv_quantity = VALUES(pv_quantity),
        pv_total_capacity = VALUES(pv_total_capacity),
        panel_serial_photos = VALUES(panel_serial_photos),
        inverter_serial_photos = VALUES(inverter_serial_photos),
        meter_serial_photos = VALUES(meter_serial_photos),
        net_meter_no = COALESCE(VALUES(net_meter_no), net_meter_no),
        solar_meter_no = COALESCE(VALUES(solar_meter_no), solar_meter_no),
        latitude = COALESCE(VALUES(latitude), latitude),
        longitude = COALESCE(VALUES(longitude), longitude),
        updated_by = VALUES(updated_by),
        updated_at = NOW()`,
      [
        id, input.installerId, input.installationDate, input.existingInstalledCapacity, input.inverterManufacturer, input.inverterCapacity, input.inverterQuantity, invTotal,
        input.pvManufacturer, input.pvCapacity, input.pvQuantity, pvTotal,
        JSON.stringify(currentPanelPhotos), JSON.stringify(currentInverterPhotos), JSON.stringify(currentMeterPhotos),
        input.netMeterNo, input.solarMeterNo, input.latitude, input.longitude, req.user.id
      ]
    );

    await audit(req.user.id,'lead.installation_updated','lead',id,{uploaded:(req.files||[]).length},req,connection);
    await connection.commit();
    for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});
    req.app.locals.broadcast?.({type:'leads.changed',action:'installation.updated',leadId:id});
    res.json({success:true,message:'Installation details saved successfully'});
  }catch(error){
    await connection.rollback();
    for(const filePath of newPaths)fs.rm(filePath,{force:true},()=>{});
    throw error;
  }finally{
    connection.release();
  }
}));

router.delete('/:id/installation/photos/:photoId', forbidSupervisorMutation, authorize('workflow.stage.installation'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id);
  const photoId=String(req.params.photoId);
  const ids=await visibleLeadIds(req.user);
  if(!ids.includes(id)) return res.status(403).json({message:'Lead is outside your hierarchy'});

  const [[instDetails]]=await pool.query('SELECT panel_serial_photos, inverter_serial_photos, meter_serial_photos FROM lead_installation_details WHERE lead_id=?',[id]);
  if(!instDetails) return res.status(404).json({message:'Installation record not found'});

  const parsePhotos = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      try { const parsed = JSON.parse(val); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    }
    return [];
  };

  let panelPhotos = parsePhotos(instDetails.panel_serial_photos);
  let inverterPhotos = parsePhotos(instDetails.inverter_serial_photos);
  let meterPhotos = parsePhotos(instDetails.meter_serial_photos);
  let deletedPhoto = null;

  const filterPhoto = (list) => {
    return list.filter(p => {
      if (String(p.id) === photoId || String(p.storedName) === photoId) {
        deletedPhoto = p;
        return false;
      }
      return true;
    });
  };

  const newPanel = filterPhoto(panelPhotos);
  const newInverter = filterPhoto(inverterPhotos);
  const newMeter = filterPhoto(meterPhotos);

  if(!deletedPhoto) {
    return res.status(404).json({message:'Photo not found'});
  }

  await pool.query(
    'UPDATE lead_installation_details SET panel_serial_photos=?, inverter_serial_photos=?, meter_serial_photos=?, updated_at=NOW() WHERE lead_id=?',
    [JSON.stringify(newPanel), JSON.stringify(newInverter), JSON.stringify(newMeter), id]
  );

  if(deletedPhoto.storedName) {
    const filePath = path.join(leadUploadRoot, String(id), path.basename(deletedPhoto.storedName));
    fs.rm(filePath, {force:true}, ()=>{});
  }

  req.app.locals.broadcast?.({type:'leads.changed',action:'installation.photo_deleted',leadId:id});
  res.json({success:true,message:'Photo deleted successfully'});
}));

router.post('/:id/installation/generate-work-completion-report', forbidSupervisorMutation, authorize('workflow.stage.installation'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[data]]=await pool.query(`SELECT l.*,COALESCE(q.application_number,l.application_number) application_number,COALESCE(q.sanctioned_load,l.sanctioned_load) sanctioned_load,q.approved_capacity,q.sub_division,q.discom_user_id,d.name discom_name,gs.name state_name,gd.name district_name,gc.name city_name,i.existing_installed_capacity,i.inverter_manufacturer,i.inverter_capacity,i.inverter_quantity,i.inverter_total_capacity,i.pv_manufacturer,i.pv_capacity,i.pv_quantity,i.pv_total_capacity,
    COALESCE(
      (SELECT GROUP_CONCAT(s.serial_no ORDER BY s.id SEPARATOR ', ')
       FROM invoice_item_serials iis
       JOIN invoices inv ON inv.id=iis.invoice_id
       JOIN product_serials s ON s.id=iis.serial_id
       JOIN products p ON p.id=s.product_id
       LEFT JOIN product_categories c ON c.id=COALESCE(s.category_id, p.category_id)
       WHERE (inv.lead_id=l.id OR (inv.buyer_type='client' AND inv.buyer_id=l.id))
         AND inv.status='issued'
         AND (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverteer%' OR LOWER(p.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverteer%')
         AND iis.serial_id NOT IN (
           SELECT cns.serial_id
           FROM credit_note_serials cns
           JOIN credit_notes cn ON cn.id=cns.credit_note_id
           WHERE cn.invoice_id=inv.id
         )),
      (SELECT GROUP_CONCAT(ps.serial_no ORDER BY ps.id SEPARATOR ', ')
       FROM product_serials ps
       JOIN products p ON p.id=ps.product_id
       LEFT JOIN product_categories c ON c.id=COALESCE(ps.category_id, p.category_id)
       WHERE ps.lead_id=l.id 
         AND (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverteer%' OR LOWER(p.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverteer%')
         AND ps.status='installed')
    ) AS inverter_serial_no
    FROM leads l LEFT JOIN lead_qualified_profiles q ON q.lead_id=l.id LEFT JOIN lead_installation_details i ON i.lead_id=l.id LEFT JOIN discoms d ON d.id=l.discom_id AND d.is_active=TRUE LEFT JOIN geographic_states gs ON gs.id=l.state_id LEFT JOIN geographic_districts gd ON gd.id=l.district_id LEFT JOIN geographic_cities gc ON gc.id=l.city_id WHERE l.id=?`,[id]);
  if(!data)return res.status(404).json({message:'Lead not found'});
  const missing=[['installation_date','installation date'],['consumer_no','consumer number'],['application_number','application number']].filter(([key])=>!data[key]).map(([,label])=>label);
  if(missing.length)return res.status(422).json({message:`Complete these installation details first: ${missing.join(', ')}`});
  const {buffer}=await generateLeadDocument('work_completion_report',data);
  const dir=path.join(leadUploadRoot,String(id));fs.mkdirSync(dir,{recursive:true});const stored=`work-completion-report-${crypto.randomUUID()}.pdf`;fs.writeFileSync(path.join(dir,stored),buffer);
  const [[old]]=await pool.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='installation' AND category_key='work_completion_report'",[id]);
  await pool.query(`INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'installation','work_completion_report','Work Completion Report.pdf',?,'application/pdf',?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,[id,stored,buffer.length,req.user.id]);
  if(old?.stored_name)fs.rm(path.join(dir,path.basename(old.stored_name)),{force:true},()=>{});
  await audit(req.user.id,'lead.work_completion_report_generated','lead',id,null,req);req.app.locals.broadcast?.({type:'leads.changed',action:'installation.document_generated',leadId:id});
  res.json({success:true,message:'Work Completion Report generated successfully'});
}));

router.get('/:id/project-commissioning', authorize('workflow.stage.project_commissioning'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query('SELECT net_meter_no, solar_meter_no, net_phase, solar_phase, net_make_of, solar_make_of FROM leads WHERE id=?',[id]);
  const [docs]=await pool.query("SELECT * FROM lead_documents WHERE lead_id=? AND stage_key='project_commissioning'",[id]);
  const docMap={};
  for(const d of docs)docMap[d.category_key]=mapStoredDocument(id,d);
  res.json({
    netMeterNo: lead?.net_meter_no || '',
    solarMeterNo: lead?.solar_meter_no || '',
    netPhase: lead?.net_phase || '',
    solarPhase: lead?.solar_phase || '',
    netMakeOf: lead?.net_make_of || '',
    solarMakeOf: lead?.solar_make_of || '',
    documents: docMap,
  });
}));

router.put('/:id/project-commissioning', forbidSupervisorMutation, authorize('workflow.stage.project_commissioning'), documentUpload.any(), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id)){for(const file of req.files||[])fs.rm(file.path,{force:true},()=>{});return res.status(403).json({message:'Lead is outside your hierarchy'})}
  const nullableText=max=>z.string().trim().max(max).optional().transform(v=>v||null);
  const input=z.object({
    netMeterNo:nullableText(100),
    solarMeterNo:nullableText(100),
    netPhase:nullableText(50),
    solarPhase:nullableText(50),
    netMakeOf:nullableText(100),
    solarMakeOf:nullableText(100),
  }).parse(req.body);

  const fileMap = {
    projectCommissioningCertificate: 'project_commissioning_certificate',
    netMeterReport: 'testing_of_net_meter',
    solarMeterReport: 'testing_of_solar_meter',
  };

  const connection=await pool.getConnection(), oldPaths=[], newPaths=(req.files||[]).map(x=>x.path);
  try{
    await connection.beginTransaction();
    await connection.query(
      'UPDATE leads SET net_meter_no=?, solar_meter_no=?, net_phase=?, solar_phase=?, net_make_of=?, solar_make_of=? WHERE id=?',
      [input.netMeterNo, input.solarMeterNo, input.netPhase, input.solarPhase, input.netMakeOf, input.solarMakeOf, id]
    );

    for(const file of req.files||[]){
      const category = fileMap[file.fieldname] || file.fieldname;
      const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='project_commissioning' AND category_key=? FOR UPDATE",[id,category]);
      if(old?.stored_name)oldPaths.push(path.join(leadUploadRoot,String(id),path.basename(old.stored_name)));
      await connection.query(
        `INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'project_commissioning',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,
        [id,category,file.originalname,file.filename,file.mimetype,file.size,req.user.id]
      );
    }
    await audit(req.user.id,'lead.project_commissioning_updated','lead',id,{uploaded:(req.files||[]).length},req,connection);
    await connection.commit();
    for(const oldPath of oldPaths)fs.rm(oldPath,{force:true},()=>{});
    req.app.locals.broadcast?.({type:'leads.changed',action:'project_commissioning.updated',leadId:id});
    res.json({success:true,message:'Commissioning details saved successfully'});
  }catch(error){
    await connection.rollback();
    for(const filePath of newPaths)fs.rm(filePath,{force:true},()=>{});
    throw error;
  }finally{
    connection.release();
  }
}));

router.post('/:id/project-commissioning/generate-document/:category', forbidSupervisorMutation, authorize('workflow.stage.project_commissioning'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);
  if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});

  const definitions={
    testing_of_net_meter:{
      label:'Testing Of Net Meter Report',
      storedPrefix:'testing-of-net-meter-report',
      required:[['net_meter_no','Net Meter No.'],['net_phase','Net Phase'],['net_make_of','Net Make Of']],
    },
    testing_of_solar_meter:{
      label:'Testing Of Solar Meter Report',
      storedPrefix:'testing-of-solar-meter-report',
      required:[['solar_meter_no','Solar Meter No.'],['solar_phase','Solar Phase'],['solar_make_of','Solar Make Of']],
    },
  };
  const category=req.params.category,definition=definitions[category];
  if(!definition)return res.status(404).json({message:'Unsupported commissioning document'});

  const [[data]]=await pool.query(`
    SELECT l.id,l.name,l.phone,l.consumer_no,l.net_meter_no,l.solar_meter_no,
      l.net_phase,l.solar_phase,l.net_make_of,l.solar_make_of,
      q.sub_division,gd.name district_name
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id=l.id
    LEFT JOIN geographic_districts gd ON gd.id=l.district_id
    WHERE l.id=? AND l.deleted_at IS NULL
  `,[id]);
  if(!data)return res.status(404).json({message:'Lead not found'});

  const missing=definition.required.filter(([key])=>!String(data[key]||'').trim()).map(([,label])=>label);
  if(missing.length)return res.status(422).json({message:`Complete these details before generating the ${definition.label}: ${missing.join(', ')}`});

  const {buffer}=await generateLeadDocument(category,data);
  const dir=path.join(leadUploadRoot,String(id));fs.mkdirSync(dir,{recursive:true});
  const stored=`${definition.storedPrefix}-${crypto.randomUUID()}.pdf`,filePath=path.join(dir,stored);
  fs.writeFileSync(filePath,buffer);

  const connection=await pool.getConnection();let oldStoredName=null;
  try{
    await connection.beginTransaction();
    const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='project_commissioning' AND category_key=? FOR UPDATE",[id,category]);
    oldStoredName=old?.stored_name||null;
    await connection.query(
      `INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'project_commissioning',?,?,?,?,?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,
      [id,category,`${definition.label}.pdf`,stored,'application/pdf',buffer.length,req.user.id]
    );
    await audit(req.user.id,'lead.project_commissioning_document_generated','lead',id,{category},req,connection);
    await connection.commit();
  }catch(error){
    await connection.rollback();fs.rm(filePath,{force:true},()=>{});throw error;
  }finally{connection.release()}

  if(oldStoredName)fs.rm(path.join(dir,path.basename(oldStoredName)),{force:true},()=>{});
  req.app.locals.broadcast?.({type:'leads.changed',action:'project_commissioning.document_generated',leadId:id,category});
  res.json({success:true,message:`${definition.label} generated successfully`});
}));

router.post('/:id/project-commissioning/generate-certificate', forbidSupervisorMutation, authorize('workflow.stage.project_commissioning'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);
  if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});

  const [[data]]=await pool.query(`
    SELECT l.id,l.name,l.phone,l.consumer_no,l.address,l.sub_district,l.zip_code,l.support_capacity,l.applied_capacity,
      COALESCE(q.application_number,l.application_number) application_number,
      COALESCE(i.installation_date,l.installation_date) installation_date,
      COALESCE(q.sanctioned_load,l.sanctioned_load) sanctioned_load,
      q.approved_capacity,q.sub_division,q.discom_user_id,
      d.name discom_name,gs.name state_name,gd.name district_name,gc.name city_name,
      i.inverter_manufacturer,i.inverter_capacity,i.inverter_quantity,i.inverter_total_capacity,
      i.pv_manufacturer,i.pv_capacity,i.pv_quantity,i.pv_total_capacity,
      l.net_meter_no,l.solar_meter_no,l.net_phase,l.solar_phase,l.net_make_of,l.solar_make_of,
      COALESCE(
        (SELECT GROUP_CONCAT(s.serial_no ORDER BY s.id SEPARATOR ', ')
         FROM invoice_item_serials iis
         JOIN invoices inv ON inv.id=iis.invoice_id
         JOIN product_serials s ON s.id=iis.serial_id
         JOIN products p ON p.id=s.product_id
         LEFT JOIN product_categories c ON c.id=COALESCE(s.category_id, p.category_id)
         WHERE (inv.lead_id=l.id OR (inv.buyer_type='client' AND inv.buyer_id=l.id))
           AND inv.status='issued'
           AND (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverteer%' OR LOWER(p.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverteer%')
           AND iis.serial_id NOT IN (
             SELECT cns.serial_id
             FROM credit_note_serials cns
             JOIN credit_notes cn ON cn.id=cns.credit_note_id
             WHERE cn.invoice_id=inv.id
           )),
        (SELECT GROUP_CONCAT(ps.serial_no ORDER BY ps.id SEPARATOR ', ')
         FROM product_serials ps
         JOIN products p ON p.id=ps.product_id
         LEFT JOIN product_categories c ON c.id=COALESCE(ps.category_id, p.category_id)
         WHERE ps.lead_id=l.id 
           AND (LOWER(c.code) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverter%' OR LOWER(c.name) LIKE '%inverteer%' OR LOWER(p.name) LIKE '%inverter%' OR LOWER(p.name) LIKE '%inverteer%')
           AND ps.status='installed')
      ) AS inverter_serial_no
    FROM leads l
    LEFT JOIN lead_qualified_profiles q ON q.lead_id=l.id
    LEFT JOIN lead_installation_details i ON i.lead_id=l.id
    LEFT JOIN discoms d ON d.id=l.discom_id AND d.is_active=TRUE
    LEFT JOIN geographic_states gs ON gs.id=l.state_id
    LEFT JOIN geographic_districts gd ON gd.id=l.district_id
    LEFT JOIN geographic_cities gc ON gc.id=l.city_id
    WHERE l.id=? AND l.deleted_at IS NULL
  `,[id]);
  if(!data)return res.status(404).json({message:'Lead not found'});

  const missing=[
    ['application_number','Application Number'],['consumer_no','Consumer Number'],['discom_name','DISCOM'],
    ['sub_division','Sub Division'],['installation_date','Installation Date'],
    ['pv_manufacturer','PV Module Manufacturer'],['pv_capacity','PV Module Capacity'],['pv_quantity','PV Module Quantity'],
    ['inverter_manufacturer','Inverter Manufacturer'],['inverter_capacity','Inverter Capacity'],
  ].filter(([key])=>!data[key]).map(([,label])=>label);
  if(missing.length)return res.status(422).json({message:`Complete these details before generating the Project Commissioning Certificate: ${missing.join(', ')}`});

  const {buffer}=await generateLeadDocument('project_commissioning_certificate',data);
  const dir=path.join(leadUploadRoot,String(id));fs.mkdirSync(dir,{recursive:true});
  const stored=`project-commissioning-certificate-${crypto.randomUUID()}.pdf`,filePath=path.join(dir,stored);
  fs.writeFileSync(filePath,buffer);

  const connection=await pool.getConnection();let oldStoredName=null;
  try{
    await connection.beginTransaction();
    const [[old]]=await connection.query("SELECT stored_name FROM lead_documents WHERE lead_id=? AND stage_key='project_commissioning' AND category_key='project_commissioning_certificate' FOR UPDATE",[id]);
    oldStoredName=old?.stored_name||null;
    await connection.query(`INSERT INTO lead_documents (lead_id,stage_key,category_key,original_name,stored_name,mime_type,size_bytes,uploaded_by) VALUES (?,'project_commissioning','project_commissioning_certificate','Project Commissioning Certificate.pdf',?,'application/pdf',?,?) ON DUPLICATE KEY UPDATE original_name=VALUES(original_name),stored_name=VALUES(stored_name),legacy_path=NULL,mime_type=VALUES(mime_type),size_bytes=VALUES(size_bytes),uploaded_by=VALUES(uploaded_by),updated_at=NOW()`,[id,stored,buffer.length,req.user.id]);
    await audit(req.user.id,'lead.project_commissioning_certificate_generated','lead',id,null,req,connection);
    await connection.commit();
  }catch(error){
    await connection.rollback();fs.rm(filePath,{force:true},()=>{});throw error;
  }finally{connection.release()}

  if(oldStoredName)fs.rm(path.join(dir,path.basename(oldStoredName)),{force:true},()=>{});
  req.app.locals.broadcast?.({type:'leads.changed',action:'project_commissioning.certificate_generated',leadId:id});
  res.json({success:true,message:'Project Commissioning Certificate generated successfully'});
}));

router.get('/:id/subsidy-stage', authorize('workflow.stage.subsidy'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query('SELECT l.id, l.name, l.consumer_no, l.application_number, qp.project_cost, qp.pm_subsidy_amount, qp.cm_subsidy_amount, qp.pm_subsidy_eligible, qp.cm_subsidy_eligible, qp.pm_subsidy_verified, qp.cm_subsidy_verified, qp.document_updated_pm, qp.document_updated_cm, DATE_FORMAT(l.subsidy_approval_date, "%Y-%m-%d") subsidy_approval_date FROM leads l LEFT JOIN lead_qualified_profiles qp ON qp.lead_id=l.id WHERE l.id=?',[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  const documentUpdatedPm = Boolean(lead.document_updated_pm);
  const documentUpdatedCm = Boolean(lead.document_updated_cm);
  const projectCost = Number(lead.project_cost || 0);
  const pmSubsidyAmount = Number(lead.pm_subsidy_amount || 0);
  const cmSubsidyAmount = Number(lead.cm_subsidy_amount || 0);
  const pmSubsidyEligible = lead.pm_subsidy_eligible !== null && lead.pm_subsidy_eligible !== undefined ? (lead.pm_subsidy_eligible === 1 || lead.pm_subsidy_eligible === true) : null;
  const cmSubsidyEligible = lead.cm_subsidy_eligible !== null && lead.cm_subsidy_eligible !== undefined ? (lead.cm_subsidy_eligible === 1 || lead.cm_subsidy_eligible === true) : null;
  const pmSubsidyVerified = Boolean(lead.pm_subsidy_verified);
  const cmSubsidyVerified = Boolean(lead.cm_subsidy_verified);
  const pmSubsidy = (documentUpdatedPm && pmSubsidyEligible === true) ? pmSubsidyAmount : 0;
  const cmSubsidy = (documentUpdatedCm && cmSubsidyEligible === true) ? cmSubsidyAmount : 0;
  const totalSubsidy = (pmSubsidyEligible === true ? pmSubsidyAmount : 0) + (cmSubsidyEligible === true ? cmSubsidyAmount : 0);
  const netCustomerCost = Math.max(0, projectCost - totalSubsidy);
  res.json({
    lead,
    financials: {
      projectCost,
      pmSubsidy,
      cmSubsidy,
      pmSubsidyAmount,
      cmSubsidyAmount,
      pmSubsidyEligible,
      cmSubsidyEligible,
      pmSubsidyVerified,
      cmSubsidyVerified,
      totalSubsidy,
      netCustomerCost,
      documentUpdatedPm,
      documentUpdatedCm
    }
  });
}));

router.put('/:id/subsidy-stage', forbidSupervisorMutation, authorize('workflow.stage.subsidy'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({
    pmSubsidyEligible: z.boolean().nullable().optional(),
    cmSubsidyEligible: z.boolean().nullable().optional(),
    pmSubsidyVerified: z.boolean().optional().default(false),
    cmSubsidyVerified: z.boolean().optional().default(false),
  }).parse(req.body);

  const pmEligibleVal = input.pmSubsidyEligible !== undefined ? (input.pmSubsidyEligible === null ? null : (input.pmSubsidyEligible ? 1 : 0)) : null;
  const cmEligibleVal = input.cmSubsidyEligible !== undefined ? (input.cmSubsidyEligible === null ? null : (input.cmSubsidyEligible ? 1 : 0)) : null;

  await pool.query(`
    INSERT INTO lead_qualified_profiles (lead_id, pm_subsidy_eligible, cm_subsidy_eligible, pm_subsidy_verified, cm_subsidy_verified, updated_by)
    VALUES (?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      pm_subsidy_eligible = IF(? IS NULL, pm_subsidy_eligible, VALUES(pm_subsidy_eligible)),
      cm_subsidy_eligible = IF(? IS NULL, cm_subsidy_eligible, VALUES(cm_subsidy_eligible)),
      pm_subsidy_verified = VALUES(pm_subsidy_verified),
      cm_subsidy_verified = VALUES(cm_subsidy_verified),
      updated_by = VALUES(updated_by),
      updated_at = NOW()
  `, [
    id,
    pmEligibleVal,
    cmEligibleVal,
    input.pmSubsidyVerified ? 1 : 0,
    input.cmSubsidyVerified ? 1 : 0,
    req.user.id,
    input.pmSubsidyEligible !== undefined ? 1 : null,
    input.cmSubsidyEligible !== undefined ? 1 : null,
  ]);

  await audit(req.user.id, 'lead.subsidy_eligibility_updated', 'lead', id, {
    pmSubsidyEligible: input.pmSubsidyEligible,
    cmSubsidyEligible: input.cmSubsidyEligible,
  }, req);

  req.app.locals.broadcast?.({type:'leads.changed', action:'subsidy.updated', leadId:id});
  res.json({success: true, message: 'Subsidy eligibility updated successfully'});
}));

router.get('/:id/disbursed-stage', authorize('workflow.stage.disbursed'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query('SELECT l.id, l.name, l.consumer_no, l.application_number, qp.project_cost, qp.pm_subsidy_amount, qp.cm_subsidy_amount, qp.pm_subsidy_eligible, qp.cm_subsidy_eligible, qp.document_updated_pm, qp.document_updated_cm, DATE_FORMAT(l.subsidy_approval_date, "%Y-%m-%d") subsidy_approval_date, DATE_FORMAT(l.pm_subsidy_approval_date, "%Y-%m-%d") pm_subsidy_approval_date, DATE_FORMAT(l.cm_subsidy_approval_date, "%Y-%m-%d") cm_subsidy_approval_date FROM leads l LEFT JOIN lead_qualified_profiles qp ON qp.lead_id=l.id WHERE l.id=?',[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  const documentUpdatedPm = Boolean(lead.document_updated_pm);
  const documentUpdatedCm = Boolean(lead.document_updated_cm);
  const projectCost = Number(lead.project_cost || 0);
  const pmSubsidyEligible = Boolean(lead.pm_subsidy_eligible);
  const cmSubsidyEligible = Boolean(lead.cm_subsidy_eligible);
  const pmSubsidy = (documentUpdatedPm && pmSubsidyEligible) ? Number(lead.pm_subsidy_amount || 0) : 0;
  const cmSubsidy = (documentUpdatedCm && cmSubsidyEligible) ? Number(lead.cm_subsidy_amount || 0) : 0;
  const totalSubsidy = pmSubsidy + cmSubsidy;

  const pmSubsidyApprovalDate = lead.pm_subsidy_approval_date || lead.subsidy_approval_date || '';
  const cmSubsidyApprovalDate = lead.cm_subsidy_approval_date || '';
  const pmDisbursed = Boolean(lead.pm_subsidy_approval_date || lead.subsidy_approval_date);
  const cmDisbursed = Boolean(lead.cm_subsidy_approval_date);
  const totalDisbursed = (pmDisbursed ? pmSubsidy : 0) + (cmDisbursed ? cmSubsidy : 0);

  res.json({
    subsidyApprovalDate: lead.subsidy_approval_date || '',
    pmSubsidyApprovalDate: lead.pm_subsidy_approval_date || (lead.subsidy_approval_date || ''),
    cmSubsidyApprovalDate: lead.cm_subsidy_approval_date || '',
    financials: {
      projectCost,
      pmSubsidy,
      cmSubsidy,
      totalSubsidy,
      pmSubsidyEligible,
      cmSubsidyEligible,
      documentUpdatedPm,
      documentUpdatedCm,
      pmDisbursed,
      cmDisbursed,
      totalDisbursed
    }
  });
}));

router.put('/:id/disbursed-stage', forbidSupervisorMutation, authorize('workflow.stage.disbursed'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({
    subsidyApprovalDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)').nullish().transform(v=>v||null),
    pmSubsidyApprovalDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)').nullish().transform(v=>v||null),
    cmSubsidyApprovalDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)').nullish().transform(v=>v||null),
    type: z.enum(['pm', 'cm', 'both', 'all']).optional(),
  }).parse(req.body);

  const updates = [];
  const params = [];
  if (input.type === 'pm' || input.pmSubsidyApprovalDate !== undefined) {
    updates.push('pm_subsidy_approval_date = ?');
    params.push(input.pmSubsidyApprovalDate || null);
  }
  if (input.type === 'cm' || input.cmSubsidyApprovalDate !== undefined) {
    updates.push('cm_subsidy_approval_date = ?');
    params.push(input.cmSubsidyApprovalDate || null);
  }
  if (input.subsidyApprovalDate !== undefined && input.pmSubsidyApprovalDate === undefined && input.cmSubsidyApprovalDate === undefined) {
    updates.push('subsidy_approval_date = ?');
    params.push(input.subsidyApprovalDate || null);
  }

  // Ensure subsidy_approval_date is kept populated for backward compatibility
  updates.push('subsidy_approval_date = COALESCE(pm_subsidy_approval_date, cm_subsidy_approval_date, subsidy_approval_date)');

  params.push(id);
  await pool.query(`UPDATE leads SET ${updates.join(', ')} WHERE id = ?`, params);
  await audit(req.user.id,'lead.subsidy_date_updated','lead',id,input,req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'disbursed.updated',leadId:id});

  const msg = input.type === 'pm'
    ? 'PM Subsidy approval date saved successfully'
    : input.type === 'cm'
      ? 'CM Subsidy approval date saved successfully'
      : 'Subsidy approval date saved successfully';
  res.json({success:true, message: msg});
}));

router.get('/dealers-list', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);
  const ownerScope = hasFullScope ? '' : `AND u.id IN (${visibleUsers.map(() => '?').join(',')})`;

  const [dealers] = await pool.query(`
    SELECT u.id, u.name, u.phone, u.legacy_unique_id, r.name role_name, r.code role_code, r.rank role_rank,
           up.business_details->>'$.firm_name' firm_name,
           gd.name district_name, gs.name state_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    LEFT JOIN geographic_districts gd ON gd.id = JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtId'))
    LEFT JOIN geographic_states gs ON gs.id = JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateId'))
    WHERE u.deleted_at IS NULL AND u.status = 'active' AND r.code NOT IN ('CLIENT', 'EMPLOYEE') ${ownerScope}
    ORDER BY r.rank ASC, u.name ASC
  `, hasFullScope ? [] : visibleUsers);
  res.json({dealers});
}));

router.put('/:id/parent', authorize('leads.view'), asyncHandler(async(req,res)=>{
  if(req.user.role_code!=='ADMIN')return res.status(403).json({message:'Only an administrator can update the parent dealer'});
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({ parentId: z.coerce.number().int().positive() }).parse(req.body);
  const [[newOwner]]=await pool.query('SELECT u.id, u.name, u.phone, r.code role_code, r.name role_name FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.deleted_at IS NULL',[input.parentId]);
  if(!newOwner)return res.status(404).json({message:'Selected parent/dealer not found'});
  if(['CLIENT', 'EMPLOYEE'].includes(newOwner.role_code)) {
    return res.status(422).json({message:'A Client or Employee cannot be assigned as a parent channel partner'});
  }

  const [[lead]]=await pool.query('SELECT phone, email, lead_owner_id, client_id FROM leads WHERE id=?',[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});

  await pool.query('UPDATE leads SET lead_owner_id=? WHERE id=?',[input.parentId, id]);

  let clientId = lead.client_id;
  if (!clientId && lead.phone) {
    const [[matchedUser]] = await pool.query(
      'SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = "CLIENT" AND u.deleted_at IS NULL AND (u.phone = ? OR (? IS NOT NULL AND u.email = ?)) ORDER BY u.id DESC LIMIT 1',
      [lead.phone, lead.email, lead.email]
    );
    if (matchedUser?.id) {
      clientId = matchedUser.id;
      await pool.query('UPDATE leads SET client_id = ? WHERE id = ?', [clientId, id]);
    }
  }

  if(clientId){
    await pool.query('UPDATE users SET parent_id=? WHERE id=?',[input.parentId, clientId]);
  }
  await audit(req.user.id,'lead.parent_updated','lead',id,{oldParent:lead?.lead_owner_id,newParent:input.parentId},req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'parent.updated',leadId:id,leadOwnerId:input.parentId});
  res.json({success:true,message:`Parent updated to ${newOwner.name} (${newOwner.role_name || newOwner.role_code}) successfully`});
}));

router.get('/:id/followups', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [rows]=await pool.query(`
    SELECT f.id, f.type, f.title, f.notes, DATE_FORMAT(f.next_followup_at, '%Y-%m-%d %H:%i:%s') next_followup_at,
           DATE_FORMAT(f.created_at, '%Y-%m-%d %H:%i:%s') created_at,
           u.id user_id, u.name user_name, r.name user_role
    FROM lead_followups f
    JOIN users u ON u.id = f.created_by
    JOIN roles r ON r.id = u.role_id
    WHERE f.lead_id = ?
    ORDER BY f.created_at DESC
  `,[id]);
  res.json({followups: rows});
}));

router.post('/:id/followups', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({
    type: z.enum(['note', 'call', 'meeting', 'email', 'status_change']).default('note'),
    title: z.string().trim().max(150).nullish().transform(v=>v||null),
    notes: z.string().trim().min(1, 'Notes are required'),
    nextFollowupAt: z.string().trim().nullish().transform(v=>v||null),
  }).parse(req.body);
  const scheduledAt=toMysqlUtc(input.nextFollowupAt);

  const [result]=await pool.query(
    'INSERT INTO lead_followups (lead_id, type, title, notes, next_followup_at, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [id, input.type, input.title || (input.type.toUpperCase() + ' follow-up'), input.notes, scheduledAt, req.user.id]
  );
  if(scheduledAt){
    await pool.query('UPDATE leads SET next_follow_up=? WHERE id=?',[scheduledAt, id]);
    const [[leadRecipients]]=await pool.query('SELECT name,phone,assigned_to_id,lead_owner_id FROM leads WHERE id=?',[id]);
    const recipients=[...new Set([leadRecipients?.assigned_to_id, leadRecipients?.lead_owner_id, req.user.id].filter(Boolean).map(Number))];
    for(const recipient of recipients)await pool.query(`INSERT IGNORE INTO system_notifications(recipient_user_id,lead_id,category,event_key,title,message,url,scheduled_for) VALUES (?,?,'followup',?,?,?,?,?)`,[recipient,id,`lead-followup:${result.insertId}:scheduled:${recipient}`,'Lead follow-up scheduled',`${leadRecipients.name} (${leadRecipients.phone||'phone unavailable'}) · ${input.title||`${input.type.toUpperCase()} follow-up`} · ${input.notes}`,`/leads/${id}/workflow`,scheduledAt]);
    if(recipients.length)await broadcastNotificationChange(req.app.locals.broadcast,recipients);
  }
  await audit(req.user.id,'lead.followup_created','lead',id,{type:input.type,followupId:result.insertId},req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'followup.created',leadId:id});
  res.json({success:true,message:'Follow-up added successfully',id:result.insertId});
}));

router.post('/:id/convert-client', authorize('leads.view'), asyncHandler(async(req,res)=>{
  if(req.user.role_code!=='ADMIN')return res.status(403).json({message:'Only an administrator can convert a lead directly'});
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query('SELECT * FROM leads WHERE id=?',[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  if(computeIsClient(lead))return res.status(409).json({message:'Lead is already converted to client'});
  if(computeClosureOutcome(lead)==='closed_lost')return res.status(409).json({message:'A lost lead cannot be converted to client'});
  const requiredFields=[['consumer_no','Consumer number'],['state_id','State'],['district_id','District'],['city_id','City'],['address','Address'],['phone','Phone'],['name','Name'],['zip_code','ZIP code'],['lead_owner_id','Lead owner']];
  const missing=requiredFields.filter(([key])=>!String(lead[key]??'').trim()).map(([,label])=>label);
  if(missing.length)return res.status(422).json({message:`Please complete these lead fields before conversion: ${missing.join(', ')}`});

  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    let clientId = lead.client_id;
    if(!clientId){
      const [[existing]]=await connection.query('SELECT id FROM users WHERE deleted_at IS NULL AND (phone=? OR (? IS NOT NULL AND email=?)) ORDER BY id LIMIT 1',[lead.phone,lead.email,lead.email]);
      clientId=existing?.id;
    }
    if(!clientId){
      const [[clientRole]]=await connection.query("SELECT id FROM roles WHERE code='CLIENT'");
      const passwordHash=await bcrypt.hash('12345678',12);
      const [userResult]=await connection.query(
        'INSERT INTO users (public_id, legacy_unique_id, name, email, phone, password_hash, password_show, role_id, parent_id, status, verification_status, is_verified, created_by) VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, "verified", 1, ?)',
        [lead.phone,lead.name,lead.email||null,lead.phone,passwordHash,'12345678',clientRole?.id||1,lead.lead_owner_id,'active',req.user.id]
      );
      clientId = userResult.insertId;
      await connection.query('INSERT INTO user_profiles (user_id, username) VALUES (?, ?)', [clientId, lead.phone]);
    } else {
      await connection.query(
        "UPDATE users SET parent_id=?, status='active', verification_status='verified', is_verified=1, updated_at=NOW() WHERE id=?",
        [lead.lead_owner_id, clientId]
      );
    }
    await connection.query(
      `UPDATE leads SET client_id=?, conversion_status='client', lifecycle_status='open', loss_reason=NULL, approval_status='approved', approved_by=?, approved_at=NOW(), legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.is_client',1,'$.status',1)) WHERE id=?`,
      [clientId, req.user.id, id]
    );
    await connection.query("UPDATE lead_qualified_profiles SET document_verified=1 WHERE lead_id=?", [id]);
    await connection.query(
      `INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
       VALUES (?, 'lead', 'completed', 'Completed upon client conversion', ?, NOW())
       ON DUPLICATE KEY UPDATE status='completed', completed_at=COALESCE(completed_at, NOW()), updated_by=VALUES(updated_by), updated_at=NOW()`,
      [id, req.user.id]
    );
    await connection.query(
      `INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
       VALUES (?, 'document', 'completed', 'Completed upon client conversion', ?, NOW())
       ON DUPLICATE KEY UPDATE status='completed', completed_at=COALESCE(completed_at, NOW()), updated_by=VALUES(updated_by), updated_at=NOW()`,
      [id, req.user.id]
    );
    await connection.query("UPDATE lead_conversion_requests SET status='approved',reviewed_by=?,reviewed_at=NOW() WHERE lead_id=? AND status='pending'",[req.user.id,id]);
    await audit(req.user.id,'lead.converted_client','lead',id,{clientId},req,connection);
    await connection.commit();
    req.app.locals.broadcast?.({type:'leads.changed',action:'converted_client',leadId:id});
    res.json({success:true,message:'Lead has been converted to client successfully.',clientId});
  }catch(err){
    await connection.rollback();
    throw err;
  }finally{
    connection.release();
  }
}));

router.post('/:id/revert-lead', authorize('leads.view'), asyncHandler(async(req,res)=>{
  if(req.user.role_code!=='ADMIN')return res.status(403).json({message:'Only an administrator can revert a client'});
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({reason:z.string().trim().min(5,'Reason must be at least 5 characters').max(500)}).parse(req.body);
  const [[lead]]=await pool.query('SELECT client_id,conversion_status FROM leads WHERE id=?',[id]);
  if(!lead||lead.conversion_status!=='client')return res.status(409).json({message:'This lead is not an active client'});
  const connection=await pool.getConnection();
  try{await connection.beginTransaction();
    if(lead.client_id)await connection.query("UPDATE users SET status='inactive' WHERE id=?",[lead.client_id]);
    await connection.query(`UPDATE leads SET conversion_status='reverted',lifecycle_status='open',approval_status='approved',loss_reason=NULL,legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.is_client',0,'$.status',1)) WHERE id=?`,[id]);
    await connection.query("UPDATE lead_conversion_requests SET status='reverted',review_note=?,reviewed_by=?,reviewed_at=NOW() WHERE lead_id=? AND status='approved'",[input.reason,req.user.id,id]);
    await audit(req.user.id,'lead.reverted_lead','lead',id,{reason:input.reason},req,connection);await connection.commit();
  }catch(error){await connection.rollback();throw error}finally{connection.release()}
  req.app.locals.broadcast?.({type:'leads.changed',action:'reverted_lead',leadId:id});
  res.json({success:true,message:'Client has been converted back to lead successfully.'});
}));

router.post('/:id/conversion-request', authorize('leads.view'), asyncHandler(async(req,res)=>{
  if(req.user.role_code==='ADMIN')return res.status(400).json({message:'Administrators can convert the lead directly'});
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({note:z.string().trim().min(5,'Note must be at least 5 characters').max(500)}).parse(req.body);
  const [[lead]]=await pool.query('SELECT legacy_source_id,conversion_status,client_id,lifecycle_status,loss_reason,legacy_data FROM leads WHERE id=? AND deleted_at IS NULL',[id]);
  if(!lead)return res.status(404).json({message:'Lead not found'});
  if(computeIsClient(lead))return res.status(409).json({message:'Lead is already converted to client'});
  if(computeClosureOutcome(lead)==='closed_lost')return res.status(409).json({message:'A lost lead cannot be submitted for conversion'});
  const [[existing]]=await pool.query("SELECT id,status FROM lead_conversion_requests WHERE lead_id=? ORDER BY id DESC LIMIT 1",[id]);
  if(existing?.status==='pending')return res.status(409).json({message:'A client conversion request is already pending'});
  if(existing?.status==='approved')return res.status(409).json({message:'This conversion request is already approved'});
  let requestId;
  if(existing?.status==='rejected'){
    await pool.query("UPDATE lead_conversion_requests SET requested_by=?,note=?,status='pending',reviewed_by=NULL,review_note=NULL,reviewed_at=NULL WHERE id=?",[req.user.id,input.note,existing.id]);requestId=existing.id;
  }else{
    const [result]=await pool.query('INSERT INTO lead_conversion_requests (lead_id,requested_by,note) VALUES (?,?,?)',[id,req.user.id,input.note]);requestId=result.insertId;
  }
  await pool.query("UPDATE leads SET conversion_status='conversion_pending' WHERE id=?",[id]);
  await audit(req.user.id,'lead.conversion_requested','lead',id,{requestId},req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'conversion.requested',leadId:id});
  res.json({success:true,message:'Client conversion request submitted successfully.',requestId});
}));

router.put('/:id/lost', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const input=z.object({ reason: z.string().trim().min(1,'Loss reason is required').max(1000) }).parse(req.body);
  await pool.query(`UPDATE leads SET lifecycle_status='closed', approval_status='rejected', loss_reason=?, closed_by=?, closed_at=NOW(), legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.status',2)) WHERE id=?`,[input.reason, req.user.id, id]);
  await pool.query('INSERT INTO lead_followups (lead_id, type, title, notes, created_by) VALUES (?, "status_change", "Lead Marked as Lost", ?, ?)',[id, input.reason, req.user.id]);
  await audit(req.user.id,'lead.lost','lead',id,{reason:input.reason},req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'lost',leadId:id});
  res.json({success:true,message:'Lead marked as lost successfully!'});
}));

router.put('/:id/reactivate', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id),ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [[lead]]=await pool.query('SELECT client_id FROM leads WHERE id=?',[id]);
  await pool.query(`UPDATE leads SET lifecycle_status='open', approval_status='approved', loss_reason=NULL, closed_by=NULL, closed_at=NULL, legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.status',1)) WHERE id=?`,[id]);
  if(lead?.client_id)await pool.query("UPDATE users SET status='active',deleted_at=NULL WHERE id=?",[lead.client_id]);
  await pool.query('INSERT INTO lead_followups (lead_id, type, title, notes, created_by) VALUES (?, "status_change", "Lead Reactivated", "Lead reactivated to active status", ?)',[id, req.user.id]);
  await audit(req.user.id,'lead.reactivated','lead',id,null,req);
  req.app.locals.broadcast?.({type:'leads.changed',action:'reactivated',leadId:id});
  res.json({success:true,message:'Lead marked as active successfully!'});
}));


// --- ASSIGNMENT ENDPOINTS ---
const ASSIGN_CAPABLE_ROLES = new Set(['ADMIN', 'EMPLOYEE', 'STATE_DISTRIBUTOR', 'DISTRICT_DISTRIBUTOR', 'DEALER', 'RM']);
const ASSIGNABLE_TARGET_ROLES = ['STATE_DISTRIBUTOR', 'DISTRICT_DISTRIBUTOR', 'DEALER', 'RM', 'SUPERVISOR'];

router.get('/assignable-users', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const roleCode = String(req.user.role_code || '').toUpperCase();
  if(!ASSIGN_CAPABLE_ROLES.has(roleCode)) {
    return res.status(403).json({message:'Your role is not permitted to assign leads'});
  }
  const hasFullScope = await hasGlobalUserScope(req.user);
  const rolePlaceholders = ASSIGNABLE_TARGET_ROLES.map(() => '?').join(',');

  let users = [];
  if (hasFullScope) {
    [users] = await pool.query(
      `SELECT u.id, u.name, u.phone, u.role_id, r.code as role_code, r.name as role_name, r.rank as role_rank
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.status = 'active' AND u.deleted_at IS NULL AND u.id <> ? AND r.code IN (${rolePlaceholders})
       ORDER BY r.rank, u.name`,
      [req.user.id, ...ASSIGNABLE_TARGET_ROLES]
    );
  } else {
    const visibleIds = (await visibleUserIds(req.user, pool, false)).filter((id) => Number(id) !== Number(req.user.id));
    if (!visibleIds.length) return res.json({ roles: [], users: [] });
    const idPlaceholders = visibleIds.map(() => '?').join(',');
    [users] = await pool.query(
      `SELECT u.id, u.name, u.phone, u.role_id, r.code as role_code, r.name as role_name, r.rank as role_rank
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.status = 'active' AND u.deleted_at IS NULL AND u.id IN (${idPlaceholders}) AND r.code IN (${rolePlaceholders})
       ORDER BY r.rank, u.name`,
      [...visibleIds, ...ASSIGNABLE_TARGET_ROLES]
    );
  }

  const roleMap = new Map();
  for (const u of users) {
    if (!roleMap.has(u.role_id)) {
      roleMap.set(u.role_id, { id: u.role_id, code: u.role_code, name: u.role_name, rank: u.role_rank });
    }
  }
  const roles = Array.from(roleMap.values()).sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
  res.json({ roles, users });
}));

router.post('/bulk-assign', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const roleCode = String(req.user.role_code || '').toUpperCase();
  if(!ASSIGN_CAPABLE_ROLES.has(roleCode)) {
    return res.status(403).json({message:'Your role is not permitted to assign leads'});
  }
  const schema = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one lead'),
    assignedToId: z.coerce.number().int().positive().optional(),
    assignedToIds: z.array(z.coerce.number().int().positive()).optional(),
    note: z.string().trim().max(500).nullish().transform(v => v || null)
  });
  const input = schema.parse(req.body);

  const targetUserIds = Array.from(new Set([
    ...(Array.isArray(input.assignedToIds) ? input.assignedToIds : []),
    ...(input.assignedToId ? [input.assignedToId] : [])
  ].map(Number).filter((id) => Number.isInteger(id) && id > 0)));

  if (!targetUserIds.length) {
    return res.status(422).json({ message: 'Please select at least one assignee' });
  }

  if (targetUserIds.includes(Number(req.user.id))) {
    return res.status(422).json({ message: 'You cannot assign leads to yourself; please select downline members' });
  }

  const hasFullScope = await hasGlobalUserScope(req.user);
  if (!hasFullScope) {
    const visibleUsers = new Set((await visibleUserIds(req.user, pool, false)).filter((id) => Number(id) !== Number(req.user.id)));
    if (targetUserIds.some((uid) => !visibleUsers.has(uid))) {
      return res.status(403).json({ message: 'One or more selected assignees are outside your downline hierarchy' });
    }
    const allowedLeads = new Set(await visibleLeadIds(req.user));
    if (input.leadIds.some((lid) => !allowedLeads.has(Number(lid)))) {
      return res.status(403).json({ message: 'One or more selected leads are outside your hierarchy' });
    }
  }

  const targetPlaceholders = targetUserIds.map(() => '?').join(',');
  const [targetUsers] = await pool.query(
    `SELECT u.id, u.name, u.role_id, u.legacy_source_id, r.name as role_name, r.rank as role_rank
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id IN (${targetPlaceholders}) AND u.deleted_at IS NULL
     ORDER BY r.rank ASC, u.name ASC`,
    targetUserIds
  );
  if (!targetUsers.length) return res.status(404).json({ message: 'Target user(s) not found or inactive' });

  const primaryTarget = targetUsers[targetUsers.length - 1];

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    for (const leadId of input.leadIds) {
      const [[currentLead]] = await connection.query(
        'SELECT id, assigned_to_id, legacy_assigned_to FROM leads WHERE id = ? FOR UPDATE',
        [leadId]
      );
      if (!currentLead) continue;

      const prevAssignedId = currentLead.assigned_to_id;

      // Update lead's primary assigned_to_id with lowest-rank (most specific) selected assignee
      await connection.query(
        'UPDATE leads SET assigned_to_id = ?, legacy_assigned_to = ? WHERE id = ?',
        [primaryTarget.id, primaryTarget.legacy_source_id || primaryTarget.id, leadId]
      );

      for (const targetUser of targetUsers) {
        await connection.query(
          `INSERT INTO lead_assignments (lead_id, user_id, assigned_by_id, note)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE assigned_by_id = VALUES(assigned_by_id), note = VALUES(note)`,
          [leadId, targetUser.id, req.user.id, input.note || null]
        );

        // Record in lead_assignment_history
        await connection.query(
          'INSERT INTO lead_assignment_history (lead_id, assigned_to_id, assigned_by_id, previous_assigned_to_id, note) VALUES (?, ?, ?, ?, ?)',
          [leadId, targetUser.id, req.user.id, prevAssignedId || null, input.note || null]
        );
      }

      await audit(req.user.id, 'lead.assigned', 'lead', leadId, {
        assignedToIds: targetUsers.map((u) => u.id),
        assignedToNames: targetUsers.map((u) => u.name),
        previousAssignedToId: prevAssignedId,
        note: input.note
      }, req, connection);
    }

    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'leads.assigned', leadIds: input.leadIds, assignedToIds: targetUsers.map((u) => u.id) });
    const summaryLabel = targetUsers.length === 1
      ? `${targetUsers[0].name} (${targetUsers[0].role_name})`
      : `${targetUsers.length} members (${targetUsers.map((u) => u.name).join(', ')})`;
    res.json({
      success: true,
      message: `${input.leadIds.length} lead(s) successfully assigned to ${summaryLabel}`
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.post('/bulk-assign-owner', authorize('leads.view'), asyncHandler(async(req,res)=>{
  if(req.user.role_code !== 'ADMIN') return res.status(403).json({message:'Only Admin can update lead owner / parent dealer'});
  const schema = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one lead'),
    leadOwnerId: z.coerce.number().int().positive('Please select a lead owner / parent dealer'),
    note: z.string().trim().max(500).nullish().transform(v => v || null)
  });
  const input = schema.parse(req.body);

  const [[newOwner]] = await pool.query(
    'SELECT u.id, u.name, u.phone, r.code as role_code, r.name as role_name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.deleted_at IS NULL',
    [input.leadOwnerId]
  );
  if (!newOwner) return res.status(404).json({ message: 'Selected lead owner / dealer not found' });
  if (['CLIENT', 'EMPLOYEE'].includes(newOwner.role_code)) {
    return res.status(422).json({ message: 'A Client or Employee cannot be assigned as a lead owner' });
  }

  const visibleIds = await visibleLeadIds(req.user);
  const allowedSet = new Set(visibleIds.map(Number));

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    let updatedCount = 0;
    for (const leadId of input.leadIds) {
      if (!allowedSet.has(Number(leadId))) continue;

      const [[currentLead]] = await connection.query(
        'SELECT id, phone, email, lead_owner_id, client_id FROM leads WHERE id = ? FOR UPDATE',
        [leadId]
      );
      if (!currentLead) continue;

      const oldOwnerId = currentLead.lead_owner_id;

      await connection.query(
        'UPDATE leads SET lead_owner_id = ? WHERE id = ?',
        [newOwner.id, leadId]
      );

      let clientId = currentLead.client_id;
      if (!clientId && currentLead.phone) {
        const [[matchedUser]] = await connection.query(
          'SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = "CLIENT" AND u.deleted_at IS NULL AND (u.phone = ? OR (? IS NOT NULL AND u.email = ?)) ORDER BY u.id DESC LIMIT 1',
          [currentLead.phone, currentLead.email, currentLead.email]
        );
        if (matchedUser?.id) {
          clientId = matchedUser.id;
          await connection.query('UPDATE leads SET client_id = ? WHERE id = ?', [clientId, leadId]);
        }
      }

      if (clientId) {
        await connection.query(
          'UPDATE users SET parent_id = ? WHERE id = ?',
          [newOwner.id, clientId]
        );
      }

      await audit(req.user.id, 'lead.parent_updated', 'lead', leadId, {
        oldParent: oldOwnerId,
        newParent: newOwner.id,
        note: input.note
      }, req, connection);

      updatedCount++;
    }

    await connection.commit();
    req.app.locals.broadcast?.({
      type: 'leads.changed',
      action: 'parent.updated',
      leadIds: input.leadIds,
      leadOwnerId: newOwner.id
    });

    res.json({
      success: true,
      message: `${updatedCount} lead(s) owner successfully updated to ${newOwner.name} (${newOwner.role_name || newOwner.role_code})`
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

router.get('/assignable-supervisors', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const hasFullScope = await hasGlobalUserScope(req.user);
  const visibleUsers = hasFullScope ? [] : await visibleUserIds(req.user, pool, false);
  if (!hasFullScope && !visibleUsers.length) return res.json({ supervisors: [] });

  let whereClause = "u.status = 'active' AND u.deleted_at IS NULL AND r.code = 'SUPERVISOR'";
  let params = [];
  if (!hasFullScope) {
    whereClause += ` AND u.id IN (${visibleUsers.map(() => '?').join(',')})`;
    params = visibleUsers;
  }
  const [supervisors] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.role_id, r.code as role_code, r.name as role_name 
     FROM users u 
     JOIN roles r ON r.id = u.role_id 
     WHERE ${whereClause} 
     ORDER BY u.name`,
    params
  );
  res.json({ supervisors });
}));

async function resolveBulkConsentLeads(reqUser, leadIds) {
  const uniqueIds = [...new Set(leadIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const hasFullScope = await hasGlobalUserScope(reqUser);
  if (!hasFullScope) {
    const allowedLeads = new Set(await visibleLeadIds(reqUser));
    if (uniqueIds.some((lid) => !allowedLeads.has(lid))) {
      const err = new Error('One or more selected leads are outside your hierarchy');
      err.status = 403;
      throw err;
    }
  }

  const placeholders = uniqueIds.map(() => '?').join(',');
  const [leadRows] = await pool.query(
    `SELECT l.id, l.name, l.father_name, l.consumer_no,
            COALESCE(NULLIF(TRIM(l.feeder_name), ''), CASE WHEN r_sup.id IS NOT NULL THEN u_sup.name ELSE NULL END) AS resolved_feeder_name
     FROM leads l
     LEFT JOIN users u_sup ON u_sup.id = l.supervisor_id AND u_sup.deleted_at IS NULL
     LEFT JOIN roles r_sup ON r_sup.id = u_sup.role_id AND r_sup.code = 'SUPERVISOR'
     WHERE l.id IN (${placeholders}) AND l.deleted_at IS NULL
     ORDER BY FIELD(l.id, ${placeholders})`,
    [...uniqueIds, ...uniqueIds],
  );
  if (!leadRows.length) return { available: [], missing: [] };

  const foundIds = leadRows.map((l) => Number(l.id));
  const docPlaceholders = foundIds.map(() => '?').join(',');
  const [docRows] = await pool.query(
    `SELECT id, lead_id, original_name, stored_name, legacy_path, mime_type
     FROM lead_documents
     WHERE lead_id IN (${docPlaceholders}) AND category_key = 'consent_form'
     ORDER BY updated_at DESC, id DESC`,
    foundIds,
  );

  const docByLeadId = new Map();
  for (const d of docRows) {
    const lid = Number(d.lead_id);
    if (!docByLeadId.has(lid)) docByLeadId.set(lid, d);
  }

  const available = [];
  const missing = [];
  for (const l of leadRows) {
    const lid = Number(l.id);
    const doc = docByLeadId.get(lid);
    const filePath = doc
      ? (doc.stored_name
        ? resolveUploadPath(`leads/${lid}/${path.basename(doc.stored_name)}`)
        : resolveUploadPath(doc.legacy_path))
      : null;

    if (doc && filePath && fs.existsSync(filePath)) {
      available.push({
        leadId: lid,
        consumerNo: l.consumer_no ? String(l.consumer_no).trim() : '',
        feederName: l.resolved_feeder_name ? String(l.resolved_feeder_name).trim() : '',
        name: l.name || '',
        fatherName: l.father_name || '',
        filePath,
        mimeType: doc.mime_type || '',
        originalName: doc.original_name || '',
      });
    } else {
      missing.push({
        leadId: lid,
        consumerNo: l.consumer_no ? String(l.consumer_no).replace(/^['"`]+|['"`]+$/g, '').trim() : '',
        name: l.name || '',
        fatherName: l.father_name || '',
      });
    }
  }
  return { available, missing };
}

async function consentFileToPdfBuffer(filePath, mimeType) {
  const buf = await fs.promises.readFile(filePath);
  const isPdf = String(mimeType || '').toLowerCase() === 'application/pdf'
    || filePath.toLowerCase().endsWith('.pdf')
    || buf.subarray(0, 5).toString('ascii') === '%PDF-';
  if (isPdf) return buf;

  const pdfDoc = await PDFDocument.create();
  const isPng = String(mimeType || '').toLowerCase().includes('png')
    || filePath.toLowerCase().endsWith('.png')
    || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
  const isJpg = String(mimeType || '').toLowerCase().includes('jpeg')
    || String(mimeType || '').toLowerCase().includes('jpg')
    || /\.(jpe?g)$/i.test(filePath)
    || (buf[0] === 0xff && buf[1] === 0xd8);

  let img;
  if (isPng) {
    img = await pdfDoc.embedPng(buf);
  } else if (isJpg) {
    img = await pdfDoc.embedJpg(buf);
  } else {
    const sharp = require('sharp');
    const jpgBuf = await sharp(buf).rotate().jpeg({ quality: 90 }).toBuffer();
    img = await pdfDoc.embedJpg(jpgBuf);
  }
  const page = pdfDoc.addPage([img.width, img.height]);
  page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  return Buffer.from(await pdfDoc.save());
}

const sanitizeConsentBaseName = (consumerNo, leadId) => {
  const cleaned = String(consumerNo || '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_');
  return cleaned || `lead_${leadId}`;
};

const sanitizeConsentFolderName = (feederName) => {
  const cleaned = String(feederName || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return cleaned || 'Unassigned_Feeder';
};

router.post('/bulk-consent-check', authorize('leads.view'), asyncHandler(async (req, res) => {
  const schema = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one lead'),
  });
  const { leadIds } = schema.parse(req.body);
  const { available, missing } = await resolveBulkConsentLeads(req.user, leadIds);
  res.json({
    total: available.length + missing.length,
    availableCount: available.length,
    missingCount: missing.length,
    missingLeads: missing,
  });
}));

router.post('/bulk-consent-download', authorize('leads.view'), asyncHandler(async (req, res) => {
  const schema = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one lead'),
  });
  const { leadIds } = schema.parse(req.body);
  const { available } = await resolveBulkConsentLeads(req.user, leadIds);
  if (!available.length) {
    return res.status(404).json({ message: 'No consent form found for the selected leads' });
  }

  const usedNames = new Map();
  const makeUniqueZipPath = (feederName, consumerNo, leadId) => {
    const folder = sanitizeConsentFolderName(feederName);
    const base = sanitizeConsentBaseName(consumerNo, leadId);
    const key = `${folder}/${base}`;
    const count = (usedNames.get(key) || 0) + 1;
    usedNames.set(key, count);
    return count === 1 ? `${folder}/${base}.pdf` : `${folder}/${base}_${count}.pdf`;
  };

  const zip = new PizZip();
  for (const item of available) {
    const pdfBuf = await consentFileToPdfBuffer(item.filePath, item.mimeType);
    const zipPath = makeUniqueZipPath(item.feederName, item.consumerNo, item.leadId);
    zip.file(zipPath, pdfBuf);
  }
  const zipBuf = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  const zipName = `consent_forms_${new Date().toISOString().slice(0, 10)}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Length', zipBuf.length);
  res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
  res.setHeader('X-Consent-Filename', zipName);
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Consent-Filename');
  return res.send(zipBuf);
}));

router.post('/bulk-assign-supervisor', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const schema = z.object({
    leadIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one lead'),
    supervisorId: z.coerce.number().int().positive('Please select a supervisor'),
    note: z.string().trim().max(500).nullish().transform(v => v || null)
  });
  const input = schema.parse(req.body);

  const [[targetSupervisor]] = await pool.query(
    "SELECT u.id, u.name, u.role_id, r.code as role_code, r.name as role_name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.status = 'active' AND u.deleted_at IS NULL AND r.code = 'SUPERVISOR'",
    [input.supervisorId]
  );
  if(!targetSupervisor) return res.status(404).json({ message: 'Selected supervisor not found or inactive' });

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    for (const leadId of input.leadIds) {
      const [[currentLead]] = await connection.query(
        'SELECT id, supervisor_id FROM leads WHERE id = ? FOR UPDATE',
        [leadId]
      );
      if (!currentLead) continue;

      const prevSupervisorId = currentLead.supervisor_id;

      await connection.query(
        'UPDATE leads SET supervisor_id = ? WHERE id = ?',
        [targetSupervisor.id, leadId]
      );

      // Record in lead_assignment_history
      await connection.query(
        'INSERT INTO lead_assignment_history (lead_id, assigned_to_id, assigned_by_id, previous_assigned_to_id, note) VALUES (?, ?, ?, ?, ?)',
        [leadId, targetSupervisor.id, req.user.id, prevSupervisorId || null, input.note ? `[Supervisor] ${input.note}` : '[Supervisor Assignment]']
      );

      await audit(req.user.id, 'lead.supervisor_assigned', 'lead', leadId, {
        supervisorId: targetSupervisor.id,
        supervisorName: targetSupervisor.name,
        previousSupervisorId: prevSupervisorId,
        note: input.note
      }, req, connection);
    }

    await connection.commit();
    req.app.locals.broadcast?.({ type: 'leads.changed', action: 'leads.supervisor_assigned', leadIds: input.leadIds, supervisorId: targetSupervisor.id });
    res.json({
      success: true,
      message: `${input.leadIds.length} lead(s) successfully assigned to Supervisor ${targetSupervisor.name}`
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}));

// Lead-wise hierarchy: only the users this lead is owned by / assigned to, plus their uplines up to Admin.
router.get('/:id/assignment-tree', authorize('leads.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(422).json({ message: 'Invalid lead' });
  const visible = await visibleLeadIds(req.user, pool, true);
  if (!visible.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const [[lead]] = await pool.query(
    `SELECT id, name, phone, consumer_no, lead_owner_id, assigned_to_id, supervisor_id, installer_id, banker_id,
            client_id, legacy_assigned_to, approval_status, lifecycle_status, conversion_status, deleted_at
     FROM leads WHERE id = ?`, [id],
  );
  if (!lead) return res.status(404).json({ message: 'Lead not found' });

  // userId -> set of labels describing why this user is linked to the lead
  const links = new Map();
  const link = (userId, label) => {
    const uid = Number(userId);
    if (!uid) return;
    if (!links.has(uid)) links.set(uid, new Set());
    links.get(uid).add(label);
  };
  link(lead.lead_owner_id, 'Lead Owner');
  const [assignRows] = await pool.query('SELECT user_id FROM lead_assignments WHERE lead_id = ?', [id]);
  assignRows.forEach((r) => link(r.user_id, 'Assigned'));
  link(lead.assigned_to_id, 'Assigned');
  if (!lead.assigned_to_id && lead.legacy_assigned_to) {
    const [[legacyUser]] = await pool.query('SELECT id FROM users WHERE legacy_source_id = ? AND deleted_at IS NULL LIMIT 1', [lead.legacy_assigned_to]);
    if (legacyUser) link(legacyUser.id, 'Assigned');
  }
  link(lead.supervisor_id, 'Feeder');
  link(lead.installer_id, 'Installer');
  link(lead.banker_id, 'Banker');

  const parseJson = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };
  const nodes = new Map();
  const loadUsers = async (ids) => {
    if (!ids.length) return [];
    const [rows] = await pool.query(`
      SELECT u.id, u.parent_id, u.name, u.email, u.phone, u.status, u.deleted_at,
             r.code AS role_code, r.name AS role_name, r.rank AS role_rank,
             up.business_details, gs.name AS state_name, gd.name AS district_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      LEFT JOIN geographic_states gs ON gs.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.stateIds[0]')) AS UNSIGNED)
      LEFT JOIN geographic_districts gd ON gd.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(up.geography, '$.districtIds[0]')) AS UNSIGNED)
      WHERE u.id IN (?)`, [ids]);
    return rows.map((row) => {
      const biz = parseJson(row.business_details);
      return {
        id: Number(row.id),
        parentId: row.parent_id ? Number(row.parent_id) : null,
        name: row.name, email: row.email, phone: row.phone, status: row.status,
        deleted: Boolean(row.deleted_at),
        role: { code: row.role_code, name: row.role_name, rank: Number(row.role_rank) },
        firmName: biz.firm_name || biz.dealerFirmName || biz.firmName || null,
        stateName: row.state_name, districtName: row.district_name,
      };
    });
  };

  // Linked users + every ancestor up to the top
  let frontier = [...links.keys()];
  for (let guard = 0; frontier.length && guard < 30; guard += 1) {
    const loaded = await loadUsers(frontier.filter((uid) => !nodes.has(uid)));
    loaded.forEach((n) => nodes.set(n.id, n));
    frontier = [...new Set(loaded.map((n) => n.parentId).filter((pid) => pid && !nodes.has(pid)))];
  }
  // Linked user ids that do not exist any more (deleted rows) are dropped
  for (const uid of [...links.keys()]) if (!nodes.has(uid)) links.delete(uid);

  // Every branch must end at the Admin at the top
  const [[admin]] = await pool.query(`
    SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
    WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL ORDER BY (u.status = 'active') DESC, u.id ASC LIMIT 1`);
  if (admin && !nodes.has(Number(admin.id))) (await loadUsers([Number(admin.id)])).forEach((n) => nodes.set(n.id, n));
  const adminId = admin ? Number(admin.id) : null;
  for (const n of nodes.values()) {
    const parentMissing = !n.parentId || !nodes.has(n.parentId) || n.parentId === n.id;
    if (parentMissing) n.parentId = (adminId && n.id !== adminId && n.role.code !== 'ADMIN') ? adminId : null;
  }

  // Primary path (Admin → … → single main assignee down to Feeder/Sub Division)
  const feederFromAssignments = [...links.entries()]
    .filter(([, labels]) => labels.has('Feeder'))
    .map(([uid]) => uid)[0];
  const supervisorCandidate = [lead.supervisor_id, feederFromAssignments].map(Number).find((uid) => uid && nodes.has(uid));
  const primaryId = supervisorCandidate
    || [lead.assigned_to_id, lead.lead_owner_id].map(Number).find((uid) => uid && nodes.has(uid))
    || [...links.keys()].find((uid) => nodes.has(uid))
    || null;
  const primaryPath = [];
  const pathSeen = new Set();
  for (let cur = primaryId, guard = 0; cur && guard < 30 && !pathSeen.has(cur); guard += 1) {
    pathSeen.add(cur);
    const n = nodes.get(cur); if (!n) break;
    primaryPath.unshift(n.id); cur = n.parentId;
  }

  const singleChainNodes = primaryPath.length
    ? primaryPath.map((uid) => nodes.get(uid)).filter(Boolean)
    : [...nodes.values()];

  res.json({
    lead: {
      id: Number(lead.id), name: lead.name, phone: lead.phone, consumerNo: lead.consumer_no,
      status: lead.deleted_at ? 'trashed' : lead.lifecycle_status === 'closed' ? 'closed' : lead.conversion_status === 'client' ? 'client' : lead.approval_status === 'pending' ? 'pending' : 'active',
    },
    nodes: singleChainNodes.map((n) => ({ ...n, links: links.has(n.id) ? [...links.get(n.id)] : [] })),
    primaryPath,
  });
}));

router.get('/:id/assignment-history', authorize('leads.view'), asyncHandler(async(req,res)=>{
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if(!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const [rows] = await pool.query(`
    SELECT 
      lah.id,
      lah.lead_id,
      lah.note,
      DATE_FORMAT(lah.created_at, '%Y-%m-%d %H:%i:%s') as created_at,
      tu.id as assigned_to_id,
      tu.name as assigned_to_name,
      tu.phone as assigned_to_phone,
      tr.name as assigned_to_role_name,
      tr.code as assigned_to_role_code,
      bu.id as assigned_by_id,
      bu.name as assigned_by_name,
      bu.phone as assigned_by_phone,
      pu.id as previous_assigned_to_id,
      pu.name as previous_assigned_to_name,
      pr.name as previous_assigned_to_role_name
    FROM lead_assignment_history lah
    JOIN users tu ON tu.id = lah.assigned_to_id
    JOIN roles tr ON tr.id = tu.role_id
    JOIN users bu ON bu.id = lah.assigned_by_id
    LEFT JOIN users pu ON pu.id = lah.previous_assigned_to_id
    LEFT JOIN roles pr ON pr.id = pu.role_id
    WHERE lah.lead_id = ?
    ORDER BY lah.id DESC
  `, [id]);

  res.json({ history: rows });
}));

router.get('/:id/workflow', authorize('leads.view'), asyncHandler(async(req,res)=>{
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const id=Number(req.params.id); const ids=await visibleLeadIds(req.user); if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const connection=await pool.getConnection();
  try{
    await ensureWorkflow(connection,id);
    const [[lead]]=await connection.query(`SELECT ${selectLead},ld.name discom_name,
      (SELECT cr.status FROM lead_conversion_requests cr WHERE cr.lead_id=l.id ORDER BY cr.id DESC LIMIT 1) conversion_request_status
      FROM leads l JOIN users o ON o.id=l.lead_owner_id JOIN roles orr ON orr.id=o.role_id JOIN users a ON a.id=l.added_by LEFT JOIN users sup ON sup.id=l.supervisor_id LEFT JOIN geographic_states gs ON gs.id=l.state_id LEFT JOIN geographic_districts gd ON gd.id=l.district_id LEFT JOIN geographic_cities gc ON gc.id=l.city_id LEFT JOIN discoms ld ON ld.id=l.discom_id AND ld.is_active=TRUE WHERE l.id=? AND l.deleted_at IS NULL`,[id]);
    if(!lead)return res.status(404).json({message:'Lead not found'});
    const [progress]=await connection.query('SELECT stage_key,status,note,updated_at,completed_at FROM lead_workflow_progress WHERE lead_id=?',[id]);
    const progressMap=new Map(progress.map((item)=>[item.stage_key,item]));
    const userPerms = await effectivePermissions(req.user);
    const isSuper = req.user.role_code === 'ADMIN' || (await hasGlobalUserScope(req.user)) || userPerms.includes('*');
    const isPassed = (stageKey, status) => {
      if (status === 'completed') return true;
      if (stageKey === 'payment' && status === 'in_progress') return true;
      return false;
    };

    let sequentialUnlocked = true;
    const stages=WORKFLOW_STAGES.map((stage)=>{
      const saved=progressMap.get(stage.key);
      const isAllowed = isSuper || userPerms.includes(`workflow.stage.${stage.key}`);
      const rawStatus = stage.statuses.includes(saved?.status) ? saved.status : 'pending';
      const isUnlocked = isSuper ? true : sequentialUnlocked;
      if (!isPassed(stage.key, rawStatus)) {
        sequentialUnlocked = false;
      }
      return {
        ...stage,
        ...saved,
        isAllowed,
        isUnlocked,
        status: rawStatus,
      };
    });
    const completed=stages.filter((stage)=>stage.status==='completed').length;
    let historyQuery = `SELECT h.id,h.stage_key,h.old_status,h.new_status,h.note,h.created_at,u.name changed_by_name FROM lead_workflow_history h JOIN users u ON u.id=h.changed_by WHERE h.lead_id=?`;
    const historyParams = [id];
    if (req.query.stage_key) {
      historyQuery += ` AND h.stage_key=?`;
      historyParams.push(String(req.query.stage_key));
    }
    historyQuery += ` ORDER BY h.id DESC LIMIT 100`;
    const [historyRows]=await connection.query(historyQuery, historyParams);
    const history=historyRows.map((item)=>({...item,stageLabel:workflowStageMap.get(item.stage_key)?.label||item.stage_key}));
    const mappedLead=mapLead(lead);const isLost=lead.lifecycle_status==='closed';const isClient=lead.conversion_status==='client';
    const actions={
      canUpdateParent:isSuper&&!isLost,
      canFollowups:true,
      canConvertDirect:isSuper&&!isClient&&!isLost,
      canRequestConversion:!isSuper&&!isClient&&!isLost&&lead.conversion_status!=='conversion_pending',
      conversionRequestPending:lead.conversion_request_status==='pending',
      canRevert:isSuper&&isClient&&!isLost,
      canMarkLost:!isLost,
      canReactivate:isLost,
      canCreateLead:isSuper||userPerms.includes('leads.create'),
    };
    res.json({lead:mappedLead,actions,stages,history,summary:{completed,total:stages.length,percent:Math.round(completed/stages.length*100),updates:history.length}});
  }finally{connection.release()}
}));

router.put('/:id/workflow/:stageKey', forbidSupervisorMutation, authorize('leads.view'), asyncHandler(async(req,res)=>{
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const id=Number(req.params.id); const stage=workflowStageMap.get(req.params.stageKey); if(!stage)return res.status(404).json({message:'Workflow stage not found'});
  const ids=await visibleLeadIds(req.user); if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const userPerms = await effectivePermissions(req.user);
  const isSuper = req.user.role_code === 'ADMIN' || (await hasGlobalUserScope(req.user)) || userPerms.includes('*');
  const isAllowed = isSuper || userPerms.includes(`workflow.stage.${stage.key}`);
  if (!isAllowed) return res.status(403).json({ message: `You do not have permission to manage the ${stage.label} stage.` });
  const input=z.object({status:z.string(),note:z.string().trim().max(1000).nullish().transform((value)=>value||'')}).parse(req.body);
  if(!stage.statuses.includes(input.status))return res.status(422).json({message:`Allowed statuses: ${stage.statuses.join(', ')}`});
  const connection=await pool.getConnection();
  try{await connection.beginTransaction();await ensureWorkflow(connection,id);
    const [[current]]=await connection.query('SELECT status FROM lead_workflow_progress WHERE lead_id=? AND stage_key=? FOR UPDATE',[id,stage.key]);
    await connection.query(
      `INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status=VALUES(status), note=VALUES(note), updated_by=VALUES(updated_by), completed_at=VALUES(completed_at), updated_at=NOW()`,
      [id, stage.key, input.status, input.note || null, req.user.id, input.status === 'completed' ? new Date() : null]
    );
    if (stage.key === 'installation') {
      if (input.status === 'completed') {
        await connection.query("UPDATE leads SET installation_date = COALESCE(installation_date, CURDATE()) WHERE id = ?", [id]);
        await connection.query(
          `INSERT INTO lead_installation_details (lead_id, installation_date, updated_by)
           VALUES (?, CURDATE(), ?)
           ON DUPLICATE KEY UPDATE installation_date = COALESCE(installation_date, CURDATE()), updated_by = VALUES(updated_by), updated_at = NOW()`,
          [id, req.user.id]
        );
      } else {
        await connection.query("UPDATE leads SET installation_date = NULL WHERE id = ?", [id]);
        await connection.query("UPDATE lead_installation_details SET installation_date = NULL WHERE lead_id = ?", [id]);
      }
    }
    const oldStatus = current?.status || 'pending';
    await connection.query('INSERT INTO lead_workflow_history (lead_id,stage_key,old_status,new_status,note,changed_by) VALUES (?,?,?,?,?,?)',[id,stage.key,oldStatus,input.status,input.note||null,req.user.id]);
    await audit(req.user.id,'lead.workflow_updated','lead',id,{stageKey:stage.key,oldStatus,newStatus:input.status},req,connection);
    await connection.commit();req.app.locals.broadcast?.({type:'leads.changed',action:'workflow.updated',leadId:id,stageKey:stage.key});res.json({success:true,message:`${stage.label} updated successfully`,stageKey:stage.key,status:input.status,note:input.note||''});
  }catch(error){await connection.rollback();throw error}finally{connection.release()}
}));

router.put('/:id/approval', authorize('leads.approve'), asyncHandler(async(req,res)=>{
  const input=z.object({decision:z.enum(['approved','rejected']),notes:z.string().max(500).optional().default('')}).parse(req.body);const id=Number(req.params.id);const ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [result]=await pool.query("UPDATE leads SET approval_status=?,approval_notes=?,approved_by=?,approved_at=NOW() WHERE id=? AND approval_status='pending' AND deleted_at IS NULL",[input.decision,input.notes,req.user.id,id]);if(!result.affectedRows)return res.status(409).json({message:'Lead has already been reviewed'});await audit(req.user.id,`lead.${input.decision}`,'lead',id,{notes:input.notes},req);req.app.locals.broadcast?.({type:'leads.changed',action:input.decision,leadId:id});res.json({message:`Lead ${input.decision}`});
}));

router.put('/:id/close', authorize('leads.close'), asyncHandler(async(req,res)=>{
  const id=Number(req.params.id);const ids=await visibleLeadIds(req.user);if(!ids.includes(id))return res.status(403).json({message:'Lead is outside your hierarchy'});
  const [result]=await pool.query("UPDATE leads SET lifecycle_status='closed',closed_by=?,closed_at=NOW(),legacy_data=IF(legacy_data IS NULL,NULL,JSON_SET(legacy_data,'$.status',2)) WHERE id=? AND approval_status='approved' AND lifecycle_status='open' AND deleted_at IS NULL",[req.user.id,id]);if(!result.affectedRows)return res.status(409).json({message:'Only an approved open lead can be closed'});await audit(req.user.id,'lead.closed','lead',id,null,req);req.app.locals.broadcast?.({type:'leads.changed',action:'closed',leadId:id});res.json({message:'Lead closed successfully'});
}));

router.get('/:id/survey', authorize('leads.view'), asyncHandler(async(req, res) => {
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const [[lead]] = await pool.query(`
    SELECT l.id, l.name, l.phone, l.email, l.address, l.consumer_no, l.application_number,
           l.applied_capacity, l.sanctioned_load, l.support_capacity, l.installation_date,
           l.state_id, l.district_id, l.city_id, l.sub_district, l.zip_code, l.discom_id,
           l.installer_id, l.supervisor_id,
           gs.name as state_name, gd.name as district_name, gc.name as city_name,
           d.name as discom_name,
           inst.name as installer_name, inst.phone as installer_phone,
           sup.name as supervisor_name, sup.phone as supervisor_phone,
           lid.latitude, lid.longitude, lid.inverter_manufacturer, lid.inverter_capacity,
           lid.pv_manufacturer, lid.pv_capacity, lid.pv_quantity, lid.net_meter_no, lid.solar_meter_no
    FROM leads l
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    LEFT JOIN geographic_cities gc ON gc.id = l.city_id
    LEFT JOIN discoms d ON d.id = l.discom_id
    LEFT JOIN users inst ON inst.id = l.installer_id
    LEFT JOIN users sup ON sup.id = l.supervisor_id
    LEFT JOIN lead_installation_details lid ON lid.lead_id = l.id
    WHERE l.id = ? AND l.deleted_at IS NULL
  `, [id]);

  if (!lead) return res.status(404).json({ message: 'Lead not found' });

  const [surveys] = await pool.query(`
    SELECT s.*, u.name as supervisor_name, u.phone as supervisor_phone
    FROM lead_site_surveys s
    LEFT JOIN users u ON u.id = s.supervisor_id
    WHERE s.lead_id = ?
    ORDER BY s.id DESC LIMIT 1
  `, [id]);

  const [installers] = await pool.query(`
    SELECT u.id, u.name, u.phone FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'INSTALLER' AND u.deleted_at IS NULL AND u.status = 'active' ORDER BY u.name
  `);

  res.json({
    lead,
    survey: surveys[0] || null,
    installers,
    currentUser: {
      id: req.user.id,
      name: req.user.name,
      phone: req.user.phone,
      roleCode: req.user.role_code
    }
  });
}));

router.put('/:id/survey', authorize('leads.view'), asyncHandler(async(req, res) => {
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const input = z.object({
    survey_type: z.string().optional().default('post_installation_audit'),
    survey_date: z.string().nullish(),
    overall_rating: z.coerce.number().min(1).max(5).optional().default(5),
    audit_status: z.enum(['passed', 'conditional_pass', 'failed_rectification_needed']).optional().default('passed'),
    data: z.record(z.any()).optional().default({}),
    photos: z.array(z.any()).optional().default([]),
    supervisor_signature: z.string().nullish(),
  }).parse(req.body);

  const [[existing]] = await pool.query('SELECT id FROM lead_site_surveys WHERE lead_id = ? ORDER BY id DESC LIMIT 1', [id]);

  let surveyId;
  const surveyDateVal = input.survey_date ? input.survey_date.slice(0, 10) : new Date().toISOString().slice(0, 10);
  if (existing) {
    surveyId = existing.id;
    await pool.query(`
      UPDATE lead_site_surveys
      SET supervisor_id = ?,
          survey_type = ?,
          survey_date = ?,
          overall_rating = ?,
          audit_status = ?,
          data = ?,
          photos = ?,
          supervisor_signature = ?
      WHERE id = ?
    `, [
      req.user.id,
      input.survey_type,
      surveyDateVal,
      input.overall_rating,
      input.audit_status,
      JSON.stringify(input.data),
      JSON.stringify(input.photos),
      input.supervisor_signature || req.user.name,
      surveyId
    ]);
  } else {
    const [result] = await pool.query(`
      INSERT INTO lead_site_surveys (
        lead_id, supervisor_id, survey_type, survey_date, overall_rating, audit_status, data, photos, supervisor_signature
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id,
      req.user.id,
      input.survey_type,
      surveyDateVal,
      input.overall_rating,
      input.audit_status,
      JSON.stringify(input.data),
      JSON.stringify(input.photos),
      input.supervisor_signature || req.user.name
    ]);
    surveyId = result.insertId;
  }

  // If GPS coordinates provided in survey data, update lead_installation_details
  if (input.data?.latitude && input.data?.longitude) {
    await pool.query(`
      UPDATE lead_installation_details
      SET latitude = COALESCE(latitude, ?), longitude = COALESCE(longitude, ?)
      WHERE lead_id = ?
    `, [input.data.latitude, input.data.longitude, id]);
  }

  await audit(req.user.id, 'lead.survey_saved', 'lead', id, { surveyId, status: input.audit_status, rating: input.overall_rating }, req);
  req.app.locals.broadcast?.({ type: 'leads.changed', action: 'survey.saved', leadId: id, surveyId });

  res.json({ message: 'Site Survey & Audit Report saved successfully', surveyId });
}));

router.post('/:id/survey/photos', authorize('leads.view'), documentUpload.any(), asyncHandler(async(req, res) => {
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const files = req.files || [];
  if (!files.length) return res.status(422).json({ message: 'No photos uploaded' });

  const category = String(req.body.category || 'general');
  const caption = String(req.body.caption || '');

  const uploadedPhotos = files.map(file => ({
    id: crypto.randomUUID(),
    originalName: file.originalname,
    filename: file.filename,
    storedName: path.join('leads', String(id), file.filename).replace(/\\/g, '/'),
    sizeBytes: file.size,
    category,
    caption,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.name
  }));

  res.json({ items: uploadedPhotos, message: `${files.length} photo(s) uploaded successfully` });
}));

router.get('/:id/survey/pdf', authorize('leads.view'), asyncHandler(async(req, res) => {
  const id = Number(req.params.id);
  const ids = await visibleLeadIds(req.user);
  if (!ids.includes(id)) return res.status(403).json({ message: 'Lead is outside your hierarchy' });

  const [[lead]] = await pool.query(`
    SELECT l.*,
           gs.name as state_name, gd.name as district_name, gc.name as city_name,
           d.name as discom_name,
           inst.name as installer_name, inst.phone as installer_phone,
           sup.name as supervisor_name, sup.phone as supervisor_phone,
           lid.latitude, lid.longitude, lid.inverter_manufacturer, lid.inverter_capacity,
           lid.pv_manufacturer, lid.pv_capacity, lid.pv_quantity, lid.net_meter_no, lid.solar_meter_no
    FROM leads l
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    LEFT JOIN geographic_cities gc ON gc.id = l.city_id
    LEFT JOIN discoms d ON d.id = l.discom_id
    LEFT JOIN users inst ON inst.id = l.installer_id
    LEFT JOIN users sup ON sup.id = l.supervisor_id
    LEFT JOIN lead_installation_details lid ON lid.lead_id = l.id
    WHERE l.id = ? AND l.deleted_at IS NULL
  `, [id]);

  if (!lead) return res.status(404).json({ message: 'Lead not found' });

  const [surveys] = await pool.query(`
    SELECT s.*, u.name as supervisor_name, u.phone as supervisor_phone
    FROM lead_site_surveys s
    LEFT JOIN users u ON u.id = s.supervisor_id
    WHERE s.lead_id = ?
    ORDER BY s.id DESC LIMIT 1
  `, [id]);

  const survey = surveys[0] || null;
  const photos = survey && survey.photos ? (typeof survey.photos === 'string' ? JSON.parse(survey.photos) : survey.photos) : [];

  const pdfBuffer = await generateSurveyPdf({
    lead,
    survey,
    photos,
    supervisor: {
      name: survey?.supervisor_name || req.user.name,
      phone: survey?.supervisor_phone || req.user.phone
    },
    uploadsBaseDir: leadUploadRoot
  });

  const filename = `Site_Survey_Report_${lead.id}_${(lead.name || 'Lead').replace(/[^a-zA-Z0-9]/g, '_')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
}));

module.exports=router;
