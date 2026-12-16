const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const MAX_VALID_LEAD_ID = 1438;
const SOURCE_DB = 'duak_import_live';
const TARGET_DB = 'duak_node';

const detailColumns = [
  'consumer_no', 'application_number', 'sanctioned_load', 'applied_capacity',
  'installation_date', 'project_cost', 'legacy_assigned_to', 'admin_message',
  'jan_samarth_id', 'jan_samarth_ifsc', 'jan_samarth_branch', 'jan_samarth_bank',
  'subsidy_account_holder', 'subsidy_account_no', 'subsidy_ifsc', 'subsidy_branch',
  'subsidy_bank', 'loan_account_holder', 'loan_account_no', 'loan_ifsc', 'loan_branch', 'loan_bank'
];

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  await db.query("SET SESSION sql_mode = ''");

  console.log(`=== STARTING LEADS SYNC FROM ${SOURCE_DB} TO ${TARGET_DB} ===`);

  // 1. BACKUP CURRENT TARGET LEADS DATA
  console.log('\n1. Creating safety backup of current leads in target database...');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.resolve(__dirname, '../../db_backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `duak_node_pre_live_sync_${stamp}.json`);

  const tablesToBackup = [
    'leads', 'lead_workflow_progress', 'lead_documents', 'lead_payments',
    'lead_installation_details', 'lead_qualified_profiles', 'lead_document_profiles',
    'product_serials'
  ];
  const backupData = { createdAt: new Date().toISOString(), tables: {} };
  for (const t of tablesToBackup) {
    const [rows] = await db.query(`SELECT * FROM ${TARGET_DB}.\`${t}\``);
    backupData.tables[t] = rows;
  }
  fs.writeFileSync(backupPath, JSON.stringify(backupData, null, 2));
  console.log(`Backup saved: ${backupPath}`);

  // 2. DELETE TEST LEADS (ID > 1438)
  console.log(`\n2. Removing test leads (ID > ${MAX_VALID_LEAD_ID})...`);
  await db.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    const childTables = [
      'system_notifications',
      'lead_assignment_history',
      'lead_workflow_history',
      'lead_workflow_progress',
      'lead_documents',
      'lead_payments',
      'lead_followups',
      'lead_installation_details',
      'lead_qualified_profiles',
      'lead_document_profiles',
      'lead_conversion_requests',
      'invoices',
      'stock_movements'
    ];

    for (const t of childTables) {
      const [res] = await db.query(`DELETE FROM ${TARGET_DB}.\`${t}\` WHERE lead_id > ?`, [MAX_VALID_LEAD_ID]);
      if (res.affectedRows > 0) {
        console.log(`  Deleted ${res.affectedRows} rows from ${t} (lead_id > ${MAX_VALID_LEAD_ID})`);
      }
    }

    const [leadDel] = await db.query(`DELETE FROM ${TARGET_DB}.leads WHERE id > ?`, [MAX_VALID_LEAD_ID]);
    console.log(`  Deleted ${leadDel.affectedRows} test leads from ${TARGET_DB}.leads (id > ${MAX_VALID_LEAD_ID})`);

    // Reset auto_increment to 1439
    await db.query(`ALTER TABLE ${TARGET_DB}.leads AUTO_INCREMENT = ${MAX_VALID_LEAD_ID + 1}`);
    console.log(`  Reset AUTO_INCREMENT of leads to ${MAX_VALID_LEAD_ID + 1}`);
  } finally {
    await db.query('SET FOREIGN_KEY_CHECKS = 1');
  }

  // 3. SYNC USERS FROM LIVE DUMP
  console.log('\n3. Syncing missing users from live dump...');
  const roleMap = { 1:'ADMIN', 3:'DISTRICT_DISTRIBUTOR', 4:'DEALER', 5:'RM', 8:'INSTALLER', 9:'BANKER', 13:'CLIENT' };
  const [sourceUsers] = await db.query(`SELECT * FROM ${SOURCE_DB}.users ORDER BY id`);
  const [roles] = await db.query(`SELECT id, code FROM ${TARGET_DB}.roles`);
  const roleIds = new Map(roles.map(r => [r.code, r.id]));

  const [existingNodeUsers] = await db.query(`SELECT id, legacy_source_id, phone FROM ${TARGET_DB}.users`);
  const existingSourceIds = new Set(existingNodeUsers.filter(u => u.legacy_source_id).map(u => Number(u.legacy_source_id)));
  const existingPhones = new Set(existingNodeUsers.filter(u => u.phone).map(u => String(u.phone)));

  let newUsersCount = 0;
  for (const u of sourceUsers) {
    if (existingSourceIds.has(Number(u.id)) || (u.mobile && existingPhones.has(String(u.mobile)))) {
      continue;
    }
    const roleCode = (u.role_id === null && u.emp_role_id) ? 'EMPLOYEE' : roleMap[u.role_id];
    const roleId = roleIds.get(roleCode) || roleIds.get('ADMIN');
    await db.query(`
      INSERT IGNORE INTO ${TARGET_DB}.users (
        id, public_id, legacy_source_id, legacy_unique_id, legacy_parent_id, legacy_role_id, legacy_emp_role_id,
        legacy_data, role_id, name, email, phone, password_hash, status, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      u.id, crypto.randomUUID(), u.id, u.unique_id, u.parent_id, u.role_id, u.emp_role_id,
      JSON.stringify(u), roleId, u.name, u.email || null, u.mobile || null,
      u.password, Number(u.status) === 1 ? 'active' : 'inactive',
      u.created_at, u.updated_at, u.deleted_at
    ]);
    newUsersCount++;
  }
  console.log(`  Synced users: ${newUsersCount} newly inserted.`);

  // Build user lookup maps
  const [targetUsers] = await db.query(`SELECT id, legacy_source_id, legacy_unique_id, phone FROM ${TARGET_DB}.users`);
  const userBySourceId = new Map(targetUsers.filter(u => u.legacy_source_id != null).map(u => [Number(u.legacy_source_id), u.id]));
  const userByUnique = new Map();
  for (const u of targetUsers) {
    if (u.legacy_unique_id && !userByUnique.has(String(u.legacy_unique_id))) userByUnique.set(String(u.legacy_unique_id), u.id);
    if (u.phone && !userByUnique.has(String(u.phone))) userByUnique.set(String(u.phone), u.id);
  }
  const [[adminUser]] = await db.query(`SELECT u.id FROM ${TARGET_DB}.users u JOIN ${TARGET_DB}.roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' ORDER BY u.id LIMIT 1`);
  const adminId = adminUser ? adminUser.id : 1;

  // 4. SYNC LEADS FROM LIVE DUMP
  console.log(`\n4. Synchronizing all leads up to ID ${MAX_VALID_LEAD_ID}...`);
  const [liveLeads] = await db.query(`SELECT * FROM ${SOURCE_DB}.leads WHERE id <= ? ORDER BY id`, [MAX_VALID_LEAD_ID]);
  const [liveBanks] = await db.query(`SELECT * FROM ${SOURCE_DB}.lead_bank_details WHERE deleted_at IS NULL ORDER BY id`);
  const bankMap = new Map(liveBanks.map(x => [Number(x.lead_id), x]));

  let insertedLeads = 0;
  let updatedLeads = 0;

  for (const lead of liveLeads) {
    const bank = bankMap.get(Number(lead.id)) || {};
    const ownerId = userByUnique.get(String(lead.lead_owner || '')) || userBySourceId.get(Number(lead.lead_owner)) || adminId;
    const addedId = userBySourceId.get(Number(lead.added_by)) || adminId;
    const clientId = lead.client_id ? (userBySourceId.get(Number(lead.client_id)) || null) : null;
    const assignedToId = lead.assigned_to ? (userBySourceId.get(Number(lead.assigned_to)) || null) : null;
    const phone = String(lead.phone || '').trim() || `legacy-${lead.id}`;
    const approvalStatus = Number(lead.is_genuine) === 0 ? 'pending' : 'approved';
    const conversionStatus = Number(lead.is_client) === 1 ? 'client' : 'lead';
    const lifecycleStatus = String(lead.status) === '2' ? 'closed' : 'open';

    const cleanDate = (val) => {
      if (!val) return null;
      const s = String(val).trim();
      if (s === '0000-00-00' || s === '0000-00-00 00:00:00' || s === 'null') return null;
      return val;
    };

    const genderVal = ['male', 'female', 'other'].includes(String(lead.gender || '').toLowerCase()) ? String(lead.gender).toLowerCase() : null;
    const bankLoanVal = ['yes', 'no'].includes(String(lead.bank_loan_required || '').toLowerCase()) ? String(lead.bank_loan_required).toLowerCase() : null;
    const supportCapNum = (lead.support_capacity && !isNaN(Number(lead.support_capacity))) ? lead.support_capacity : null;
    const discomNum = (lead.discom && !isNaN(Number(lead.discom))) ? Number(lead.discom) : null;
    const existingCap = (lead.existing_installed_capacity !== undefined && lead.existing_installed_capacity !== null && lead.existing_installed_capacity !== '') ? lead.existing_installed_capacity : null;

    // Check if lead already exists in duak_node
    const [[existingNodeLead]] = await db.query(`SELECT id FROM ${TARGET_DB}.leads WHERE id = ?`, [lead.id]);

    const leadData = {
      legacy_source_id: lead.id,
      legacy_data: JSON.stringify(lead),
      name: lead.name || `Lead #${lead.id}`,
      phone: phone,
      email: lead.email || null,
      gender: genderVal,
      address: lead.address || null,
      district_id: lead.district_id || null,
      city_id: lead.city_id || null,
      state_id: lead.state_id || null,
      sub_district: lead.sub_district_id || null,
      zip_code: lead.zip_code || null,
      lead_owner_id: ownerId,
      assigned_to_id: assignedToId,
      added_by: addedId,
      client_id: clientId,
      conversion_status: conversionStatus,
      is_client: Number(lead.is_client) === 1 ? 1 : 0,
      approval_status: approvalStatus,
      lifecycle_status: lifecycleStatus,
      join_as: lead.join_as || null,
      consumer_no: lead.consumer_no || null,
      application_number: lead.application_number || null,
      sanctioned_load: lead.sanctioned_load || null,
      applied_capacity: lead.approved_capacity || lead.support_capacity || null,
      support_capacity: supportCapNum,
      existing_installed_capacity: existingCap,
      installation_date: cleanDate(lead.date_of_installation),
      project_cost: lead.project_cost || null,
      legacy_assigned_to: lead.assigned_to || null,
      admin_message: lead.notes || null,
      discom_id: discomNum,
      bank_loan_required: bankLoanVal,
      installer_id: lead.installer_id || null,
      banker_id: lead.banker_id || null,
      subsidy_approval_date: cleanDate(lead.subsidy_approval_date),
      net_meter_no: lead.net_meter_no || null,
      solar_meter_no: lead.solar_meter_no || null,
      net_phase: lead.net_phase || null,
      solar_phase: lead.solar_phase || null,
      net_make_of: lead.net_make_of || null,
      solar_make_of: lead.solar_make_of || null,
      // Bank fields
      jan_samarth_id: bank.jan_samarth_id || null,
      jan_samarth_ifsc: bank.jan_samarth_ifsc || null,
      jan_samarth_branch: bank.jan_samarth_branch || null,
      jan_samarth_bank: bank.jan_samarth_bank || null,
      subsidy_account_holder: bank.subsidy_account_holder || null,
      subsidy_account_no: bank.subsidy_account_no || null,
      subsidy_ifsc: bank.subsidy_ifsc || null,
      subsidy_branch: bank.subsidy_branch || null,
      subsidy_bank: bank.subsidy_bank || null,
      loan_account_holder: bank.loan_account_holder || null,
      loan_account_no: bank.loan_account_no || null,
      loan_ifsc: bank.loan_ifsc || null,
      loan_branch: bank.loan_branch || null,
      loan_bank: bank.loan_bank || null,
      created_at: lead.created_at || new Date(),
      updated_at: lead.updated_at || new Date(),
      deleted_at: lead.deleted_at || null
    };

    if (existingNodeLead) {
      // UPDATE
      const setClauses = Object.keys(leadData).map(k => `\`${k}\` = ?`).join(', ');
      await db.query(`UPDATE ${TARGET_DB}.leads SET ${setClauses} WHERE id = ?`, [...Object.values(leadData), lead.id]);
      updatedLeads++;
    } else {
      // INSERT
      const cols = ['id', 'public_id', ...Object.keys(leadData)];
      const placeholders = cols.map(() => '?').join(', ');
      const vals = [lead.id, crypto.randomUUID(), ...Object.values(leadData)];
      await db.query(`INSERT INTO ${TARGET_DB}.leads (${cols.map(c => '`' + c + '`').join(', ')}) VALUES (${placeholders})`, vals);
      insertedLeads++;
    }
  }

  console.log(`  Leads sync complete: ${updatedLeads} updated, ${insertedLeads} newly inserted (Total: ${liveLeads.length}).`);

  // 5. SYNC WORKFLOW PROGRESS, DOCUMENTS, PAYMENTS, QUALIFIED & DOCUMENT PROFILES
  console.log('\n5. Syncing workflow progress, documents, payments, and profiles...');

  // 5a. Document profiles
  await db.query(`
    INSERT INTO ${TARGET_DB}.lead_document_profiles
      (lead_id, aadhaar_number, pan_number, electricity_number, account_no, ifsc_code, bank_name, branch_name)
    SELECT l.id, l.aadhaar_number, l.pan_number, l.electricity_number, l.account_no, l.ifsc_code, l.bank_name, l.branch_name
    FROM ${SOURCE_DB}.leads l
    WHERE l.id <= ${MAX_VALID_LEAD_ID}
    ON DUPLICATE KEY UPDATE
      aadhaar_number = VALUES(aadhaar_number),
      pan_number = VALUES(pan_number),
      electricity_number = VALUES(electricity_number),
      account_no = VALUES(account_no),
      ifsc_code = VALUES(ifsc_code),
      bank_name = VALUES(bank_name),
      branch_name = VALUES(branch_name)
  `);

  // 5b. Qualified profiles
  await db.query(`
    INSERT INTO ${TARGET_DB}.lead_qualified_profiles
      (lead_id, document_verified, document_updated_pm, bank_loan_processed, feasibility_approval_date,
       sanctioned_load, sub_division, approved_capacity, application_number, discom_user_id,
       jan_samarth_id, jan_samarth_bank, project_cost, pm_subsidy_amount, cm_subsidy_amount)
    SELECT l.id,
      COALESCE(p.document_verified, 0),
      COALESCE(p.document_updated_pm, 0),
      COALESCE(p.bank_loan_processed, 0),
      NULLIF(NULLIF(l.feasibility_approval_date, '0000-00-00'), '0000-00-00 00:00:00'),
      l.sanctioned_load,
      l.sub_division,
      l.approved_capacity,
      l.application_number,
      l.discom_user_id,
      b.jan_samarth_id,
      b.jan_samarth_bank,
      l.project_cost,
      p.pm_subsidy_amount,
      p.cm_subsidy_amount
    FROM ${SOURCE_DB}.leads l
    LEFT JOIN ${SOURCE_DB}.lead_progress p ON p.lead_id = l.id AND p.step_key = 'qualified'
    LEFT JOIN ${SOURCE_DB}.lead_bank_details b ON b.lead_id = l.id AND b.deleted_at IS NULL
    WHERE l.id <= ${MAX_VALID_LEAD_ID}
    ON DUPLICATE KEY UPDATE
      document_verified = VALUES(document_verified),
      document_updated_pm = VALUES(document_updated_pm),
      bank_loan_processed = VALUES(bank_loan_processed),
      feasibility_approval_date = VALUES(feasibility_approval_date),
      sanctioned_load = VALUES(sanctioned_load),
      sub_division = VALUES(sub_division),
      approved_capacity = VALUES(approved_capacity),
      application_number = VALUES(application_number),
      discom_user_id = VALUES(discom_user_id),
      jan_samarth_id = VALUES(jan_samarth_id),
      jan_samarth_bank = VALUES(jan_samarth_bank),
      project_cost = VALUES(project_cost),
      pm_subsidy_amount = VALUES(pm_subsidy_amount),
      cm_subsidy_amount = VALUES(cm_subsidy_amount)
  `);

  // 5c. Workflow progress
  const stageMap = {
    lead: 'lead',
    document: 'document',
    qualified: 'qualified',
    application_document: 'bank_documents',
    bank_loan_process: 'bank_loan_process',
    payment_received: 'payment',
    material_dispatch: 'discom',
    installation: 'installation',
    net_metering: 'project_commissioning',
    subsidy: 'subsidy',
    disbursed: 'disbursed'
  };

  const [nodeLeadsList] = await db.query(`SELECT id FROM ${TARGET_DB}.leads`);
  const validLeadIds = new Set(nodeLeadsList.map(l => Number(l.id)));

  const [liveProgress] = await db.query(`SELECT * FROM ${SOURCE_DB}.lead_progress WHERE lead_id <= ? ORDER BY id`, [MAX_VALID_LEAD_ID]);
  let progressCount = 0;
  for (const item of liveProgress) {
    if (!validLeadIds.has(Number(item.lead_id))) continue;
    const stageKey = stageMap[item.step_key];
    if (!stageKey) continue;
    const raw = Number(item.is_completed || 0);
    const status = stageKey === 'bank_loan_process'
      ? ({ 0: 'new', 1: 'pending', 2: 'in_progress', 3: 'completed', 4: 'rejected', 5: 'completed' }[raw] || 'new')
      : (raw === 3 || raw === 5 ? 'completed' : 'pending');

    await db.query(`
      INSERT INTO ${TARGET_DB}.lead_workflow_progress (lead_id, stage_key, status, note)
      VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        status = VALUES(status),
        note = VALUES(note)
    `, [item.lead_id, stageKey, status, item.message || null]);
    progressCount++;
  }
  console.log(`  Synced ${progressCount} workflow progress entries.`);

  // 5d. Documents
  const [docRes] = await db.query(`
    INSERT IGNORE INTO ${TARGET_DB}.lead_documents
      (lead_id, stage_key, category_key, original_name, legacy_path, mime_type, size_bytes, created_at, updated_at)
    SELECT d.lead_id,
      CASE d.step_key
        WHEN 'application_document' THEN 'bank_documents'
        WHEN 'payment_received' THEN 'payment'
        WHEN 'material_dispatch' THEN 'discom'
        WHEN 'net_metering' THEN 'project_commissioning'
        ELSE d.step_key
      END,
      LOWER(REPLACE(REPLACE(REPLACE(d.category, '/', '_'), ' ', '_'), '-', '_')),
      CONCAT(d.category, '.', d.type),
      d.file_path,
      CASE LOWER(d.type)
        WHEN 'pdf' THEN 'application/pdf'
        WHEN 'png' THEN 'image/png'
        WHEN 'jpg' THEN 'image/jpeg'
        WHEN 'jpeg' THEN 'image/jpeg'
        WHEN 'doc' THEN 'application/msword'
        WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ELSE 'application/octet-stream'
      END,
      CASE WHEN d.size REGEXP '^[0-9.]+ MB$' THEN CAST(SUBSTRING_INDEX(d.size, ' ', 1) AS DECIMAL(10,3)) * 1048576 ELSE NULL END,
      COALESCE(NULLIF(NULLIF(d.uploaded_at, '0000-00-00 00:00:00'), '0000-00-00'), NOW()),
      COALESCE(NULLIF(NULLIF(d.uploaded_at, '0000-00-00 00:00:00'), '0000-00-00'), NOW())
    FROM ${SOURCE_DB}.lead_documents d
    JOIN ${TARGET_DB}.leads l ON l.id = d.lead_id
    WHERE d.lead_id <= ${MAX_VALID_LEAD_ID}
  `);
  console.log(`  Synced documents (inserted/ignored: ${docRes.affectedRows}).`);

  // 5e. Payments
  const [payRes] = await db.query(`
    INSERT INTO ${TARGET_DB}.lead_payments
      (id, lead_id, payment_mode_id, amount, transaction_id, payment_date, description, created_by, created_at, updated_at)
    SELECT p.id, p.lead_id, pm.id, p.payment_amount, p.transaction_id,
      NULLIF(NULLIF(p.payment_datetime, '0000-00-00 00:00:00'), '0000-00-00'),
      p.payment_description, u.id,
      COALESCE(NULLIF(NULLIF(p.created_at, '0000-00-00 00:00:00'), '0000-00-00'), NOW()),
      COALESCE(NULLIF(NULLIF(p.updated_at, '0000-00-00 00:00:00'), '0000-00-00'), NOW())
    FROM ${SOURCE_DB}.lead_payment_details p
    JOIN ${TARGET_DB}.leads l ON l.id = p.lead_id
    LEFT JOIN ${TARGET_DB}.payment_modes pm ON pm.id = p.payment_mode
    LEFT JOIN ${TARGET_DB}.users u ON u.legacy_source_id = p.updated_by
    WHERE p.lead_id <= ${MAX_VALID_LEAD_ID}
    ON DUPLICATE KEY UPDATE
      amount = VALUES(amount),
      transaction_id = VALUES(transaction_id),
      payment_date = VALUES(payment_date),
      description = VALUES(description),
      payment_mode_id = VALUES(payment_mode_id),
      updated_at = VALUES(updated_at)
  `);
  console.log(`  Synced payments (affected: ${payRes.affectedRows}).`);

  // 6. CLEAR INSTALLATION STAGE SERIALS
  console.log('\n6. Clearing installation stage serial data as requested...');
  // Requirement: "and mujhe ismein installation stage serial ka data nahi chaiye"
  // Unassign all product serials from leads and reset them to in_stock
  const [serialReset] = await db.query(`
    UPDATE ${TARGET_DB}.product_serials
    SET status = 'in_stock', lead_id = NULL, remarks = NULL
    WHERE status = 'installed' OR lead_id IS NOT NULL
  `);
  console.log(`  Reset ${serialReset.affectedRows} product serials (set status='in_stock', lead_id=NULL).`);

  // Also clear serial photos from any remaining lead_installation_details
  const [instPhotoReset] = await db.query(`
    UPDATE ${TARGET_DB}.lead_installation_details
    SET panel_serial_photos = '[]', inverter_serial_photos = '[]', meter_serial_photos = '[]'
  `);
  console.log(`  Cleared installation serial photos from lead_installation_details (${instPhotoReset.affectedRows} rows).`);

  // 7. VERIFICATION STATS
  console.log('\n=== FINAL VERIFICATION STATS ===');
  const [[leadStats]] = await db.query(`
    SELECT COUNT(*) total, MIN(id) min_id, MAX(id) max_id,
      SUM(lifecycle_status = 'closed') closed,
      SUM(lifecycle_status = 'open' AND conversion_status = 'client') clients,
      SUM(lifecycle_status = 'open' AND conversion_status IN ('lead','conversion_pending','reverted')) activeLeads
    FROM ${TARGET_DB}.leads
  `);
  console.log('Target database leads:', leadStats);

  const [[serialsStats]] = await db.query(`
    SELECT status, COUNT(*) count, COUNT(lead_id) assigned_leads
    FROM ${TARGET_DB}.product_serials
    GROUP BY status
  `);
  console.log('Target database product serials:', serialsStats);

  const [[docsCount]] = await db.query(`SELECT COUNT(*) count FROM ${TARGET_DB}.lead_documents`);
  const [[progCount]] = await db.query(`SELECT COUNT(*) count FROM ${TARGET_DB}.lead_workflow_progress`);
  const [[payCount]] = await db.query(`SELECT COUNT(*) count FROM ${TARGET_DB}.lead_payments`);
  console.log(`Counts: documents = ${docsCount.count}, progress = ${progCount.count}, payments = ${payCount.count}`);

  await db.end();
  console.log('\n=== LEADS SYNC COMPLETED SUCCESSFULLY ===');
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
