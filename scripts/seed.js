require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const { ROLES, PERMISSIONS, WORKFLOW_ROLE_DEFAULTS } = require('../src/constants');

async function main() {
  const base = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, multipleStatements: true };
  const connection = await mysql.createConnection(base);
  await connection.query(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
  await connection.end();
  const db = await mysql.createConnection({ ...base, database: process.env.DB_NAME });
  for (const [code, role] of Object.entries(ROLES)) {
    await db.query('INSERT INTO roles (code, name, `rank`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name=VALUES(name), `rank`=VALUES(`rank`)', [code, role.label, role.rank]);
  }
  for (const [key, module, description] of PERMISSIONS) {
    await db.query('INSERT INTO permissions (`key`, module, description) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE module=VALUES(module), description=VALUES(description)', [key, module, description]);
  }
  const menus = [
    [100, null, 'USER_MANAGEMENT', 'User Management', null, 'user-management', null, 20],
    [101, 100, 'EMPLOYEE', 'Employee', '/users?group=employee', 'employee', 'users.view', 1],
    [102, 100, 'STOCKIST', 'Circle', '/users?group=stockist', 'stockist', 'users.view', 2],
    [103, 100, 'DEALER', 'Division', '/users?group=dealer', 'dealer', 'users.view', 3],
    [104, 100, 'RM', 'Sub Division', '/users?group=rm', 'rm', 'users.view', 4],
    [110, 100, 'SUPERVISOR', 'Feeder', '/users?group=supervisor', 'supervisor', 'users.view', 5],
    [105, 100, 'INSTALLER', 'Installer', '/users?group=installer', 'installer', 'users.view', 6],
    [106, 100, 'LOAN_PERSON', 'Loan Person', '/users?group=loan-person', 'loan-person', 'users.view', 7],
    [107, 100, 'CLIENT', 'Client', '/users?group=client', 'client', 'users.view', 8],
    [108, 100, 'VIEW_TEAM', 'View Team (Hierarchy)', '/hierarchy', 'hierarchy', 'hierarchy.view', 9],
    [109, 100, 'ROLES', 'Roles & Permissions', '/permissions', 'roles', 'permissions.manage', 10],
    [200, null, 'LEAD_MANAGEMENT', 'Lead Management', null, 'lead-management', null, 30],
    [201, 200, 'LEAD_ADD', 'Add Lead', '/leads/add', 'lead-add', 'leads.create', 1],
    [202, 200, 'LEAD_APPROVAL', 'Leads for Approval', '/leads/approval', 'lead-approval', 'leads.approve', 2],
    [203, 200, 'LEAD_LIST', 'Lead List', '/leads', 'lead-list', 'leads.view', 3],
    [204, 200, 'LEAD_CLOSURE', 'Lead Closure', '/leads/closure', 'lead-closure', 'leads.close', 4],
    [205, 200, 'FIND_RECORDS', 'Find/Create Records', '/find-records', 'find-records', 'leads.view', 5],
    [300, null, 'SETTINGS', 'Settings', null, 'settings', null, 40],
    [301, 300, 'STATES_SERVED', 'States We Serve', '/settings/states', 'states-served', 'settings.manage', 1],
    [302, 300, 'FINANCIAL_SETTINGS', 'Financial Settings', '/settings/financial', 'financial-settings', 'settings.manage', 2],
    [303, 300, 'WEB_SETTINGS', 'Web Settings', '/settings/web', 'web-settings', 'settings.manage', 3],
  ];
  for (const item of menus) await db.query(
    `INSERT INTO menu_items (id,parent_id,code,label,route,icon,permission_key,sort_order)
     VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id),label=VALUES(label),route=VALUES(route),icon=VALUES(icon),permission_key=VALUES(permission_key),sort_order=VALUES(sort_order),is_active=1`, item,
  );
  const [allRoles] = await db.query("SELECT id, code FROM roles");
  for (const role of allRoles) {
    const defaults = WORKFLOW_ROLE_DEFAULTS[role.code];
    if (!defaults) continue;
    for (const key of defaults.permissions) {
      await db.query('INSERT IGNORE INTO role_permissions (role_id, permission_key) VALUES (?, ?)', [role.id, key]);
    }
    for (const menuId of defaults.menuIds) {
      await db.query('INSERT IGNORE INTO role_menu_permissions (role_id, menu_id) VALUES (?, ?)', [role.id, menuId]);
    }
  }
  const [adminRole] = await db.query("SELECT id FROM roles WHERE code='ADMIN'");
  const passwordHash = await bcrypt.hash('Admin@123', 12);
  await db.query(
    `INSERT INTO users (public_id, role_id, name, email, phone, password_hash, status)
     VALUES (?, ?, 'System Admin', 'admin@duak.local', '9999999999', ?, 'active')
     ON DUPLICATE KEY UPDATE role_id=VALUES(role_id), status='active'`,
    [crypto.randomUUID(), adminRole[0].id, passwordHash],
  );
  // Reuse the existing Laravel master data when it is available locally.
  const [sourceDb] = await db.query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='duak_restructure_2'");
  if (sourceDb.length) {
    await db.query(`INSERT IGNORE INTO geographic_states (id,name) SELECT id,name FROM duak_restructure_2.states`);
    await db.query(`INSERT IGNORE INTO geographic_districts (id,state_id,name) SELECT id,state_id,name FROM duak_restructure_2.district WHERE state_id IS NOT NULL`);
    await db.query(`INSERT IGNORE INTO geographic_cities (id,district_id,name) SELECT id,district_id,name FROM duak_restructure_2.cities WHERE district_id IS NOT NULL`);
    await db.query(`INSERT IGNORE INTO served_geographies (type,source_id,is_active) SELECT 'state',id,deleted_at IS NULL FROM duak_restructure_2.states`);
    await db.query(`INSERT IGNORE INTO served_geographies (type,source_id,is_active) SELECT 'district',id,deleted_at IS NULL FROM duak_restructure_2.district WHERE state_id IS NOT NULL`);
    await db.query(`UPDATE served_geographies sg JOIN duak_restructure_2.district d ON d.id=sg.source_id SET sg.is_active=(d.deleted_at IS NULL OR CAST(d.deleted_at AS CHAR) LIKE '0000%') WHERE sg.type='district' AND sg.updated_by IS NULL`);
    const lookupSources = [['gender','gender'],['department','departments'],['designation','designations'],['employee_role','role_employee'],['marital_status','marital_statuses'],['blood_group','blood_groups'],['document_category','document_categories']];
    for (const [type, table] of lookupSources) await db.query(`INSERT IGNORE INTO lookup_options (type,source_id,name) SELECT ?,id,name FROM duak_restructure_2.\`${table}\``, [type]);
    await db.query(`INSERT IGNORE INTO lead_document_profiles (lead_id,aadhaar_number,pan_number,electricity_number,account_no,ifsc_code,bank_name,branch_name)
      SELECT n.id,l.aadhaar_number,l.pan_number,l.electricity_number,l.account_no,l.ifsc_code,l.bank_name,l.branch_name
      FROM leads n JOIN duak_restructure_2.leads l ON l.id=n.legacy_source_id`);
    await db.query(`INSERT IGNORE INTO lead_documents (lead_id,stage_key,category_key,original_name,legacy_path,mime_type,size_bytes,created_at,updated_at)
      SELECT n.id,'document',CASE d.category WHEN 'Selfie Photo' THEN 'selfie_photo' WHEN 'PAN Card' THEN 'pan' WHEN 'Aadhaar Front' THEN 'aadhaar_front' WHEN 'Aadhaar Back' THEN 'aadhaar_back' WHEN 'Electricity Bill' THEN 'electricity_bill' WHEN 'Bank Passbook/Cancelled Cheque' THEN 'bank_passbook' ELSE LOWER(REPLACE(d.category,' ','_')) END,CONCAT(d.category,'.',d.type),d.file_path,
      CASE LOWER(d.type) WHEN 'pdf' THEN 'application/pdf' WHEN 'png' THEN 'image/png' WHEN 'jpg' THEN 'image/jpeg' WHEN 'jpeg' THEN 'image/jpeg' WHEN 'doc' THEN 'application/msword' WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ELSE 'application/octet-stream' END,
      CASE WHEN d.size REGEXP '^[0-9.]+ MB$' THEN CAST(SUBSTRING_INDEX(d.size,' ',1) AS DECIMAL(10,2))*1048576 ELSE NULL END,
      COALESCE(d.uploaded_at,NOW()),COALESCE(d.uploaded_at,NOW())
      FROM duak_restructure_2.lead_documents d JOIN leads n ON n.legacy_source_id=d.lead_id
      WHERE d.step_key='document'`);
    await db.query(`INSERT IGNORE INTO lead_qualified_profiles (lead_id,document_verified,document_updated_pm,bank_loan_processed,feasibility_approval_date,sanctioned_load,sub_division,approved_capacity,application_number,discom_user_id,jan_samarth_id,jan_samarth_bank,project_cost,pm_subsidy_amount,cm_subsidy_amount)
      SELECT n.id,COALESCE(p.document_verified,0),COALESCE(p.document_updated_pm,0),COALESCE(p.bank_loan_processed,0),l.feasibility_approval_date,l.sanctioned_load,l.sub_division,l.approved_capacity,l.application_number,l.discom_user_id,b.jan_samarth_id,b.jan_samarth_bank,l.project_cost,p.pm_subsidy_amount,p.cm_subsidy_amount
      FROM leads n JOIN duak_restructure_2.leads l ON l.id=n.legacy_source_id
      LEFT JOIN duak_restructure_2.lead_progress p ON p.lead_id=l.id AND p.step_key='qualified'
      LEFT JOIN duak_restructure_2.lead_bank_details b ON b.lead_id=l.id AND b.deleted_at IS NULL`);
    await db.query(`INSERT IGNORE INTO lead_documents (lead_id,stage_key,category_key,original_name,legacy_path,mime_type,size_bytes,created_at,updated_at)
      SELECT n.id,'qualified',CASE d.category WHEN 'Quotation' THEN 'quotation' WHEN 'PM Subsidy Document' THEN 'pm_subsidy_document' WHEN 'CM Subsidy Document' THEN 'cm_subsidy_document' END,CONCAT(d.category,'.',d.type),d.file_path,
      CASE LOWER(d.type) WHEN 'pdf' THEN 'application/pdf' WHEN 'png' THEN 'image/png' WHEN 'jpg' THEN 'image/jpeg' WHEN 'jpeg' THEN 'image/jpeg' WHEN 'doc' THEN 'application/msword' WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ELSE 'application/octet-stream' END,
      CASE WHEN d.size REGEXP '^[0-9.]+ MB$' THEN CAST(SUBSTRING_INDEX(d.size,' ',1) AS DECIMAL(10,3))*1048576 ELSE NULL END,COALESCE(d.uploaded_at,NOW()),COALESCE(d.uploaded_at,NOW())
      FROM duak_restructure_2.lead_documents d JOIN leads n ON n.legacy_source_id=d.lead_id
      WHERE d.category IN ('Quotation','PM Subsidy Document','CM Subsidy Document')`);
    await db.query(`INSERT IGNORE INTO lead_documents (lead_id,stage_key,category_key,original_name,legacy_path,mime_type,size_bytes,created_at,updated_at)
      SELECT n.id,'bank_documents',CASE d.category WHEN 'Application Acknowledgement' THEN 'application_acknowledgement' WHEN 'Net Metering Agreement' THEN 'net_metering_agreement' WHEN 'Feasibility Document' THEN 'feasibility_document' WHEN 'Feasibility Report' THEN 'feasibility_report' WHEN 'E Token' THEN 'e_token' WHEN 'Bank Digital Approval Letter' THEN 'bank_digital_approval_letter' WHEN 'Invoice' THEN 'invoice' WHEN 'Quotation' THEN 'quotation' END,CONCAT(d.category,'.',d.type),d.file_path,
      CASE LOWER(d.type) WHEN 'pdf' THEN 'application/pdf' WHEN 'png' THEN 'image/png' WHEN 'jpg' THEN 'image/jpeg' WHEN 'jpeg' THEN 'image/jpeg' WHEN 'doc' THEN 'application/msword' WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ELSE 'application/octet-stream' END,
      CASE WHEN d.size REGEXP '^[0-9.]+ MB$' THEN CAST(SUBSTRING_INDEX(d.size,' ',1) AS DECIMAL(10,3))*1048576 ELSE NULL END,COALESCE(d.uploaded_at,NOW()),COALESCE(d.uploaded_at,NOW())
      FROM duak_restructure_2.lead_documents d JOIN leads n ON n.legacy_source_id=d.lead_id
      WHERE d.step_key='application_document' AND d.category IN ('Application Acknowledgement','Net Metering Agreement','Feasibility Document','Feasibility Report','E Token','Bank Digital Approval Letter','Invoice','Quotation')`);
  }
  const [employeeRoleCount] = await db.query("SELECT COUNT(*) total FROM lookup_options WHERE type='employee_role'");
  if (!employeeRoleCount[0].total) for (const [id,name] of [[1,'Manager'],[2,'Sales Executive'],[3,'Operations Executive'],[4,'Accountant'],[5,'Support Staff']]) {
    await db.query("INSERT IGNORE INTO lookup_options (type,source_id,name) VALUES ('employee_role',?,?)",[id,name]);
  }
  await db.end();
  console.log('Database ready. Admin: admin@duak.local / Admin@123');
}

main().catch((error) => { console.error(error); process.exit(1); });
