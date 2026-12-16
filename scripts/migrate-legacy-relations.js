require('dotenv').config();
const mysql = require('mysql2/promise');

const source = process.env.LEGACY_DB_NAME || 'duak_import_20260831';
if (!/^[a-zA-Z0-9_]+$/.test(source)) throw new Error('Invalid LEGACY_DB_NAME');
const s = `\`${source}\``;

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  await db.beginTransaction();
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS discoms (
      id INT UNSIGNED NOT NULL PRIMARY KEY,state VARCHAR(100) NULL,name VARCHAR(255) NOT NULL,short_name VARCHAR(80) NULL,administrator VARCHAR(500) NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_discoms_state_active(state,is_active)) ENGINE=InnoDB`);
    const [[administratorColumn]]=await db.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='discoms' AND COLUMN_NAME='administrator'");
    if(!administratorColumn)await db.query('ALTER TABLE discoms ADD COLUMN administrator VARCHAR(500) NULL AFTER short_name');
    await db.query(`INSERT INTO discoms(id,state,name,short_name,administrator,is_active)
      SELECT id,state,name,short_name,administrator,(deleted_at IS NULL) FROM ${s}.discoms
      ON DUPLICATE KEY UPDATE state=VALUES(state),name=VALUES(name),short_name=VALUES(short_name),administrator=VALUES(administrator),is_active=VALUES(is_active)`);
    await db.query(`UPDATE leads target JOIN ${s}.leads legacy ON legacy.id=target.legacy_source_id
      LEFT JOIN discoms d ON d.id=legacy.discom
      SET target.discom_id=d.id WHERE target.discom_id IS NULL AND d.id IS NOT NULL`);
    await db.query(`UPDATE leads target JOIN users assignee ON assignee.legacy_source_id=target.legacy_assigned_to
      SET target.assigned_to_id=assignee.id WHERE target.assigned_to_id IS NULL AND target.legacy_assigned_to IS NOT NULL`);
    await db.query(`DELETE raw FROM user_documents raw JOIN user_documents normalized
      ON normalized.user_id=raw.user_id
      AND normalized.stored_name=REPLACE(raw.stored_name,'storage/app/public/','')
      WHERE raw.stored_name LIKE 'storage/app/public/%'`);
    await db.query(`UPDATE user_documents SET stored_name=REPLACE(stored_name,'storage/app/public/','')
      WHERE stored_name LIKE 'storage/app/public/%'`);
    await db.query(`DELETE duplicate FROM user_documents duplicate
      JOIN user_documents keep ON keep.user_id=duplicate.user_id AND keep.stored_name=duplicate.stored_name AND keep.id<duplicate.id`);
    await db.query(`INSERT IGNORE INTO lead_document_profiles
      (lead_id,aadhaar_number,pan_number,electricity_number,account_no,ifsc_code,bank_name,branch_name)
      SELECT n.id,l.aadhaar_number,l.pan_number,l.electricity_number,l.account_no,l.ifsc_code,l.bank_name,l.branch_name
      FROM leads n JOIN ${s}.leads l ON l.id=n.legacy_source_id`);

    await db.query(`INSERT IGNORE INTO lead_qualified_profiles
      (lead_id,document_verified,document_updated_pm,bank_loan_processed,feasibility_approval_date,sanctioned_load,sub_division,approved_capacity,application_number,discom_user_id,jan_samarth_id,jan_samarth_bank,project_cost,pm_subsidy_amount,cm_subsidy_amount)
      SELECT n.id,COALESCE(p.document_verified,0),COALESCE(p.document_updated_pm,0),COALESCE(p.bank_loan_processed,0),l.feasibility_approval_date,l.sanctioned_load,l.sub_division,l.approved_capacity,l.application_number,l.discom_user_id,b.jan_samarth_id,b.jan_samarth_bank,l.project_cost,p.pm_subsidy_amount,p.cm_subsidy_amount
      FROM leads n JOIN ${s}.leads l ON l.id=n.legacy_source_id
      LEFT JOIN ${s}.lead_progress p ON p.lead_id=l.id AND p.step_key='qualified'
      LEFT JOIN ${s}.lead_bank_details b ON b.lead_id=l.id AND b.deleted_at IS NULL`);

    await db.query(`INSERT IGNORE INTO lead_documents
      (lead_id,stage_key,category_key,original_name,legacy_path,mime_type,size_bytes,created_at,updated_at)
      SELECT n.id,
        CASE d.step_key WHEN 'application_document' THEN 'bank_documents' WHEN 'payment_received' THEN 'payment' WHEN 'material_dispatch' THEN 'discom' WHEN 'net_metering' THEN 'project_commissioning' ELSE d.step_key END,
        LOWER(REPLACE(REPLACE(REPLACE(d.category,'/','_'),' ','_'),'-','_')),
        CONCAT(d.category,'.',d.type),d.file_path,
        CASE LOWER(d.type) WHEN 'pdf' THEN 'application/pdf' WHEN 'png' THEN 'image/png' WHEN 'jpg' THEN 'image/jpeg' WHEN 'jpeg' THEN 'image/jpeg' WHEN 'doc' THEN 'application/msword' WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ELSE 'application/octet-stream' END,
        CASE WHEN d.size REGEXP '^[0-9.]+ MB$' THEN CAST(SUBSTRING_INDEX(d.size,' ',1) AS DECIMAL(10,3))*1048576 ELSE NULL END,
        COALESCE(d.uploaded_at,NOW()),COALESCE(d.uploaded_at,NOW())
      FROM ${s}.lead_documents d JOIN leads n ON n.legacy_source_id=d.lead_id`);

    await db.query(`INSERT IGNORE INTO user_documents
      (user_id,category,original_name,stored_name,mime_type,size_bytes,created_at)
      SELECT u.id,COALESCE(d.category,'Other'),COALESCE(d.file_name,SUBSTRING_INDEX(d.file_path,'/',-1)),REPLACE(d.file_path,'storage/app/public/',''),'application/octet-stream',0,COALESCE(d.created_at,NOW())
      FROM ${s}.documents d JOIN users u ON u.legacy_source_id=d.user_id
      WHERE d.deleted_at IS NULL AND d.model_name='User' AND d.file_path IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM user_documents current WHERE current.user_id=u.id AND current.stored_name=REPLACE(d.file_path,'storage/app/public/',''))`);

    await db.query(`INSERT IGNORE INTO lead_payments
      (id,lead_id,payment_mode_id,amount,transaction_id,payment_date,description,created_by,created_at,updated_at)
      SELECT p.id,l.id,pm.id,p.payment_amount,p.transaction_id,p.payment_datetime,p.payment_description,u.id,p.created_at,p.updated_at
      FROM ${s}.lead_payment_details p JOIN leads l ON l.legacy_source_id=p.lead_id
      LEFT JOIN payment_modes pm ON pm.id=p.payment_mode
      LEFT JOIN users u ON u.legacy_source_id=p.updated_by`);

    await db.query(`INSERT IGNORE INTO lead_conversion_requests
      (id,lead_id,requested_by,reviewed_by,note,review_note,status,reviewed_at,created_at,updated_at)
      SELECT r.id,l.id,requester.id,COALESCE(approver.id,reverter.id),r.request_note,r.rejection_reason,r.status,COALESCE(r.approved_at,r.reverted_at),r.created_at,r.updated_at
      FROM ${s}.lead_conversion_requests r JOIN leads l ON l.legacy_source_id=r.lead_id
      JOIN users requester ON requester.id=COALESCE((SELECT id FROM users WHERE legacy_source_id=NULLIF(r.requested_by,0) LIMIT 1),(SELECT MIN(id) FROM users))
      LEFT JOIN users approver ON approver.legacy_source_id=r.approved_by
      LEFT JOIN users reverter ON reverter.legacy_source_id=r.reverted_by`);

    await db.query(`INSERT IGNORE INTO profile_status_histories
      (id,user_id,status,admin_message,updated_by,created_at)
      SELECT h.id,u.id,h.status,h.admin_message,editor.id,h.created_at
      FROM ${s}.profile_status_histories h JOIN users u ON u.legacy_source_id=h.user_id
      LEFT JOIN users editor ON editor.legacy_source_id=h.updated_by`);

    await db.query(`INSERT IGNORE INTO tickets
      (id,ticket_number,client_id,updated_by,assigned_to,assigned_by,priority,category,sub_category,subject,description,next_follow_up,status,role_state_id,role_district_id,attachment,remarks,created_at,updated_at,deleted_at)
      SELECT t.id,t.ticket_number,client.id,editor.id,assigned.id,assigner.id,t.priority,t.category,t.sub_category,t.subject,t.description,t.next_follow_up,t.status,t.role_state_id,t.role_district_id,t.attachment,t.remarks,t.created_at,t.updated_at,t.deleted_at
      FROM ${s}.tickets t JOIN users client ON client.legacy_source_id=t.client_id
      LEFT JOIN users editor ON editor.legacy_source_id=t.updated_by
      LEFT JOIN users assigned ON assigned.legacy_source_id=t.assigned_to
      LEFT JOIN users assigner ON assigner.legacy_source_id=t.assigned_by`);

    await db.query(`INSERT IGNORE INTO ticket_status_history
      (id,ticket_id,old_status,new_status,next_follow_up,updated_by,old_notes,new_notes,created_at,updated_at,deleted_at)
      SELECT h.id,h.ticket_id,h.old_status,h.new_status,h.next_follow_up,u.id,h.old_notes,h.new_notes,h.created_at,h.updated_at,h.deleted_at
      FROM ${s}.ticket_status_history h JOIN tickets t ON t.id=h.ticket_id
      LEFT JOIN users u ON u.legacy_source_id=h.updated_by`);

    await db.commit();
    const tables = ['user_documents','lead_documents','lead_document_profiles','lead_qualified_profiles','lead_payments','lead_conversion_requests','profile_status_histories','tickets','ticket_status_history'];
    const result = {};
    for (const table of tables) result[table] = (await db.query(`SELECT COUNT(*) count FROM \`${table}\``))[0][0].count;
    console.log(result);
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    await db.end();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
