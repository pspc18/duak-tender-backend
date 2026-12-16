require('dotenv').config();
const http = require('http');
const app = require('./app');
const pool = require('./config/db');
const attachWebSocket = require('./websocket');
const syncLeadBilling = require('./services/syncLeadBilling');
const {startNotificationScheduler}=require('./services/notificationScheduler');
const {ensurePerformanceIndexes}=require('./services/databaseIndexes');
const {repairAutoIncrement,repairTablePreferences}=require('./services/schemaRepair');
const {warmupLibreOffice}=require('./services/remotePdfService');

const port = Number(process.env.PORT || 4000); const server = http.createServer(app); app.locals.broadcast = attachWebSocket(server); app.locals.getOnlineUserIds=app.locals.broadcast.getOnlineUserIds;
async function start() {
  // tables moved without AUTO_INCREMENT on id → "Field 'id' doesn't have a default value"
  await repairAutoIncrement(pool).catch(err=>console.warn('[schemaRepair] skipped:',err.message));
  await ensurePerformanceIndexes(pool);
  const [userColumns]=await pool.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'");
  const userColumnNames=new Set(userColumns.map(column=>column.COLUMN_NAME));
  if(!userColumnNames.has('password_show'))await pool.query('ALTER TABLE users ADD COLUMN password_show VARCHAR(255) NULL AFTER password_hash');
  if(!userColumnNames.has('verification_status'))await pool.query("ALTER TABLE users ADD COLUMN verification_status VARCHAR(50) NOT NULL DEFAULT 'pending' AFTER status");
  if(!userColumnNames.has('is_verified'))await pool.query('ALTER TABLE users ADD COLUMN is_verified BOOLEAN NOT NULL DEFAULT FALSE AFTER verification_status');
  const [installCols]=await pool.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_installation_details'");
  const installColNames=new Set(installCols.map(column=>column.COLUMN_NAME));
  if(!installColNames.has('panel_serial_photos'))await pool.query('ALTER TABLE lead_installation_details ADD COLUMN panel_serial_photos JSON NULL AFTER pv_total_capacity');
  if(!installColNames.has('inverter_serial_photos'))await pool.query('ALTER TABLE lead_installation_details ADD COLUMN inverter_serial_photos JSON NULL AFTER panel_serial_photos');
  if(!installColNames.has('meter_serial_photos'))await pool.query('ALTER TABLE lead_installation_details ADD COLUMN meter_serial_photos JSON NULL AFTER inverter_serial_photos');
  if(!installColNames.has('net_meter_no'))await pool.query('ALTER TABLE lead_installation_details ADD COLUMN net_meter_no VARCHAR(100) NULL AFTER meter_serial_photos');
  if(!installColNames.has('solar_meter_no'))await pool.query('ALTER TABLE lead_installation_details ADD COLUMN solar_meter_no VARCHAR(100) NULL AFTER net_meter_no');
  const [productCols]=await pool.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='products'");
  const productColNames=new Set(productCols.map(column=>column.COLUMN_NAME));
  if(!productColNames.has('warranty_years'))await pool.query('ALTER TABLE products ADD COLUMN warranty_years INT UNSIGNED NULL AFTER reorder_level');
  await pool.query(`CREATE TABLE IF NOT EXISTS discoms (
    id INT UNSIGNED NOT NULL PRIMARY KEY,state VARCHAR(100) NULL,name VARCHAR(255) NOT NULL,short_name VARCHAR(80) NULL,administrator VARCHAR(500) NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_discoms_state_active(state,is_active)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_table_preferences (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    table_key VARCHAR(100) NOT NULL,
    visible_columns JSON NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_table (user_id, table_key),
    INDEX idx_user_prefs (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await repairTablePreferences(pool).catch(err=>console.warn('[schemaRepair] table preferences:',err.message));
  const [[discomAdministratorColumn]]=await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='discoms' AND COLUMN_NAME='administrator'");
  if(!discomAdministratorColumn)await pool.query('ALTER TABLE discoms ADD COLUMN administrator VARCHAR(500) NULL AFTER short_name');
  await pool.query(`INSERT INTO discoms(id,state,name,short_name,administrator,is_active) VALUES
    (1,'Rajasthan','Jaipur Vidyut Vitran Nigam Limited','JVVNL','Jaipur Vidyut Bhawan, Jyoti Nagar Jaipur - 302005 Rajasthan',TRUE),
    (2,'Rajasthan','Ajmer Vidyut Vitran Nigam Limited','AVVNL','Vidyut Bhawan, Panchsheel Nagar, Makarwali Road, Ajmer 305001 Rajasthan',TRUE),
    (3,'Rajasthan','Jodhpur Vidyut Vitran Nigam Limited','JdVVNL','Old Jhanwar Rd, Near CBI Offices, Sector 18E, Chopasni Housing Board, Jodhpur-342003 Rajasthan',TRUE),
    (4,'Chhattisgarh','Chhattisgarh State Power Distribution Company Limited','CSPDCL','MD (RA&PM), CSPDCL, 4th Floor, Vidyut Sewa Bhawan, Dangania, Raipur, 492013 Chhattisgarh',TRUE)
    ON DUPLICATE KEY UPDATE state=VALUES(state),name=VALUES(name),short_name=VALUES(short_name),administrator=VALUES(administrator)`);
  await pool.query(`UPDATE leads l JOIN users u ON u.legacy_source_id=l.legacy_assigned_to
    SET l.assigned_to_id=u.id WHERE l.assigned_to_id IS NULL AND l.legacy_assigned_to IS NOT NULL`);
  // Keep the double-entry subledger in the viewer's accounting perspective:
  // seller invoice = debit A/R, buyer invoice = credit A/P; payments and
  // credit notes reverse those balances. These repairs are idempotent and
  // also normalize entries created by older releases.
  await pool.query(`UPDATE billing_ledgers bl JOIN invoices i ON bl.reference_type='invoice' AND bl.reference_id=i.id
    SET bl.debit_amount=CASE WHEN bl.user_id=i.seller_id THEN i.grand_total ELSE 0 END,
        bl.credit_amount=CASE WHEN i.buyer_type='hierarchy_user' AND bl.user_id=i.buyer_id THEN i.grand_total ELSE 0 END`);
  await pool.query(`UPDATE billing_ledgers bl JOIN invoice_payments p ON bl.reference_type='payment' AND bl.reference_id=p.id
    SET bl.debit_amount=CASE WHEN bl.user_id=p.payer_id THEN p.amount ELSE 0 END,
        bl.credit_amount=CASE WHEN bl.user_id=p.payee_id THEN p.amount ELSE 0 END`);
  await pool.query(`UPDATE billing_ledgers bl JOIN credit_notes cn ON bl.reference_type='credit_note' AND bl.reference_id=cn.id
    SET bl.debit_amount=CASE WHEN cn.buyer_type='hierarchy_user' AND bl.user_id=cn.buyer_id THEN cn.grand_total ELSE 0 END,
        bl.credit_amount=CASE WHEN bl.user_id=cn.seller_id THEN cn.grand_total ELSE 0 END`);
  await pool.query(`INSERT INTO billing_ledgers(user_id,counterparty_id,counterparty_type,reference_type,reference_id,reference_no,debit_amount,credit_amount,running_balance,remarks)
    SELECT cn.seller_id,cn.buyer_id,IF(cn.buyer_type='client','client','downline'),'credit_note',cn.id,cn.credit_note_no,0,cn.grand_total,0,CONCAT('Credit Note ',cn.credit_note_no,' against ',i.invoice_no)
    FROM credit_notes cn JOIN invoices i ON i.id=cn.invoice_id
    WHERE NOT EXISTS(SELECT 1 FROM billing_ledgers existing WHERE existing.user_id=cn.seller_id AND existing.reference_type='credit_note' AND existing.reference_id=cn.id)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_notification_reads (user_id BIGINT UNSIGNED NOT NULL,event_key VARCHAR(80) NOT NULL,read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(user_id,event_key),INDEX idx_notification_reads_event(event_key),CONSTRAINT fk_notification_read_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS system_notifications(id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,recipient_user_id BIGINT UNSIGNED NOT NULL,lead_id BIGINT UNSIGNED NULL,category ENUM('followup','workflow','system') NOT NULL,event_key VARCHAR(120) NOT NULL,title VARCHAR(180) NOT NULL,message VARCHAR(600) NOT NULL,url VARCHAR(500) NULL,scheduled_for DATETIME NULL,read_at DATETIME NULL,created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE KEY uq_notification_recipient_event(recipient_user_id,event_key),INDEX idx_notification_inbox(recipient_user_id,read_at,id),CONSTRAINT fk_system_notification_user FOREIGN KEY(recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,CONSTRAINT fk_system_notification_lead FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_notification_preferences(user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,updated_by BIGINT UNSIGNED NULL,updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,CONSTRAINT fk_notification_preference_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,CONSTRAINT fk_notification_preference_actor FOREIGN KEY(updated_by) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB`);
  const [[notificationTicketColumn]]=await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='system_notifications' AND COLUMN_NAME='ticket_id'");
  if(!notificationTicketColumn)await pool.query('ALTER TABLE system_notifications ADD COLUMN ticket_id BIGINT NULL AFTER lead_id, ADD INDEX idx_notification_ticket(ticket_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS notification_runtime_state(id TINYINT UNSIGNED NOT NULL PRIMARY KEY,started_at DATETIME NOT NULL) ENGINE=InnoDB`);
  await pool.query('INSERT IGNORE INTO notification_runtime_state(id,started_at) VALUES (1,NOW())');
  const [[followupIndex]]=await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_followups' AND INDEX_NAME='idx_followups_lead_schedule' LIMIT 1");
  if(!followupIndex)await pool.query('ALTER TABLE lead_followups ADD INDEX idx_followups_lead_schedule(lead_id,next_followup_at)');
  const [[auditNotificationIndex]]=await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='audit_logs' AND INDEX_NAME='idx_audit_notification_feed' LIMIT 1");
  if(!auditNotificationIndex)await pool.query('ALTER TABLE audit_logs ADD INDEX idx_audit_notification_feed(entity_type,entity_id,id)');
  try {
    const [[auditIdCol]] = await pool.query("SELECT EXTRA FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='audit_logs' AND COLUMN_NAME='id'");
    if (auditIdCol && !auditIdCol.EXTRA?.toLowerCase().includes('auto_increment')) {
      await pool.query('ALTER TABLE audit_logs MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT');
    }
  } catch (err) {
    console.error('Audit logs schema adjustment notice:', err.message);
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_number_counters (
    number_type VARCHAR(30) NOT NULL,user_id BIGINT UNSIGNED NOT NULL,number_year SMALLINT UNSIGNED NOT NULL,next_value INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY(number_type,user_id,number_year),CONSTRAINT fk_billing_counter_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  // Ensure invoice_payments.receipt_no is a non-unique index so multi-invoice vouchers can share receipt_no
  try {
    const [receiptIndexes] = await pool.query(`
      SHOW INDEX FROM invoice_payments WHERE Column_name = 'receipt_no' AND Non_unique = 0
    `);
    if (receiptIndexes.length > 0) {
      for (const idx of receiptIndexes) {
        await pool.query(`ALTER TABLE invoice_payments DROP INDEX \`${idx.Key_name}\``);
      }
      const [hasIdx] = await pool.query(`
        SHOW INDEX FROM invoice_payments WHERE Key_name = 'idx_receipt_no'
      `);
      if (!hasIdx.length) {
        await pool.query('ALTER TABLE invoice_payments ADD INDEX idx_receipt_no (receipt_no)');
      }
    }
  } catch (err) {
    console.warn('invoice_payments index migration notice:', err.message);
  }
  // Older per-seller numbering allowed the same visible invoice number to be
  // reused by multiple sellers. Repair only those collisions before restoring
  // the system-wide database constraint. The seller's own sequence remains
  // independent and is encoded in the new number.
  const [duplicateInvoiceNumbers]=await pool.query("SELECT invoice_no FROM invoices GROUP BY invoice_no HAVING COUNT(*)>1");
  for(const {invoice_no:duplicateNumber} of duplicateInvoiceNumbers){
    const [duplicates]=await pool.query("SELECT id,seller_id,YEAR(invoice_date) invoice_year FROM invoices WHERE invoice_no=? ORDER BY id",[duplicateNumber]);
    for(const invoice of duplicates.slice(1)){
      const [[position]]=await pool.query("SELECT COUNT(*) sequence_no FROM invoices WHERE seller_id=? AND YEAR(invoice_date)=? AND id<=?",[invoice.seller_id,invoice.invoice_year,invoice.id]);
      let sequence=Number(position.sequence_no)||1;
      let replacement;
      do{
        replacement=`INV-${invoice.invoice_year}-U${String(invoice.seller_id).padStart(6,'0')}-${String(sequence++).padStart(4,'0')}`;
        const [[taken]]=await pool.query("SELECT id FROM invoices WHERE invoice_no=? LIMIT 1",[replacement]);
        if(!taken)break;
      }while(true);
      const connection=await pool.getConnection();
      try{
        await connection.beginTransaction();
        await connection.query("UPDATE invoices SET invoice_no=? WHERE id=?",[replacement,invoice.id]);
        await connection.query("UPDATE billing_ledgers SET reference_no=? WHERE reference_type='invoice' AND reference_id=?",[replacement,invoice.id]);
        await connection.commit();
      }catch(error){await connection.rollback();throw error;}finally{connection.release();}
    }
  }
  const [invoiceUniqueIndexes]=await pool.query("SELECT INDEX_NAME,GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) columns_list FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND NON_UNIQUE=0 AND INDEX_NAME<>'PRIMARY' GROUP BY INDEX_NAME");
  const globalInvoiceIndex=invoiceUniqueIndexes.find(index=>index.columns_list==='invoice_no');
  const sellerInvoiceIndex=invoiceUniqueIndexes.find(index=>index.columns_list==='seller_id,invoice_no');
  if(!globalInvoiceIndex){
    const dropSellerIndex=sellerInvoiceIndex?`DROP INDEX \`${sellerInvoiceIndex.INDEX_NAME}\`, `:'';
    await pool.query(`ALTER TABLE invoices ${dropSellerIndex}ADD UNIQUE KEY uq_invoices_number (invoice_no)`);
  }else if(sellerInvoiceIndex){
    await pool.query(`ALTER TABLE invoices DROP INDEX \`${sellerInvoiceIndex.INDEX_NAME}\``);
  }
  const [zeroValueClientInvoices]=await pool.query(`
    SELECT i.id,COALESCE(NULLIF(l.project_cost,0),NULLIF(qp.project_cost,0)) project_cost
    FROM invoices i
    JOIN leads l ON l.id=i.buyer_id
    LEFT JOIN lead_qualified_profiles qp ON qp.lead_id=l.id
    WHERE i.buyer_type='client' AND i.grand_total=0
      AND COALESCE(NULLIF(l.project_cost,0),NULLIF(qp.project_cost,0))>0
  `);
  for(const invoice of zeroValueClientInvoices){
    const amount=Number(invoice.project_cost);
    const connection=await pool.getConnection();
    try{
      await connection.beginTransaction();
      await connection.query('UPDATE invoices SET subtotal=?,taxable_amount=?,tax_amount=0,cgst_amount=0,sgst_amount=0,igst_amount=0,grand_total=?,balance_amount=? WHERE id=?',[amount,amount,amount,amount,invoice.id]);
      const [[firstItem]]=await connection.query('SELECT id,quantity FROM invoice_items WHERE invoice_id=? ORDER BY id LIMIT 1',[invoice.id]);
      if(firstItem)await connection.query('UPDATE invoice_items SET unit_price=?,gst_rate=0,taxable_amount=?,tax_amount=0,cgst_amount=0,sgst_amount=0,igst_amount=0,total_amount=? WHERE id=?',[amount/Math.max(1,Number(firstItem.quantity)),amount,amount,firstItem.id]);
      const [[ledgerEntry]]=await connection.query("SELECT id,user_id FROM billing_ledgers WHERE reference_type='invoice' AND reference_id=? ORDER BY id LIMIT 1",[invoice.id]);
      if(ledgerEntry){
        await connection.query("UPDATE billing_ledgers SET debit_amount=? WHERE id=?",[amount,ledgerEntry.id]);
        await connection.query('UPDATE billing_ledgers SET running_balance=running_balance+? WHERE user_id=? AND id>=?',[amount,ledgerEntry.user_id,ledgerEntry.id]);
      }
      await connection.commit();
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  const [clientInvoiceLeads]=await pool.query("SELECT DISTINCT COALESCE(lead_id,buyer_id) lead_id FROM invoices WHERE buyer_type='client'");
  for(const row of clientInvoiceLeads)await syncLeadBilling(pool,row.lead_id);
  const [[existingCapacityColumn]] = await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_installation_details' AND COLUMN_NAME='existing_installed_capacity'");
  if (!existingCapacityColumn) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN existing_installed_capacity DECIMAL(10,3) NULL AFTER installation_date");
  const [[leadsExistingCapacityColumn]] = await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='leads' AND COLUMN_NAME='existing_installed_capacity'");
  if (!leadsExistingCapacityColumn) await pool.query("ALTER TABLE leads ADD COLUMN existing_installed_capacity DECIMAL(10,3) NULL AFTER installation_date");
  let [[conversionColumn]] = await pool.query("SELECT IS_NULLABLE isNullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='leads' AND COLUMN_NAME='conversion_status'");
  if (!conversionColumn) {
    await pool.query("ALTER TABLE leads ADD COLUMN conversion_status ENUM('lead','conversion_pending','client','reverted') NULL AFTER client_id, ADD INDEX idx_leads_conversion_lifecycle (conversion_status,lifecycle_status)");
    conversionColumn = { isNullable: 'YES' };
  }
  if (conversionColumn.isNullable === 'YES') {
    const [[legacyClientColumn]] = await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='leads' AND COLUMN_NAME='is_client'");
    const legacyClientExpression = legacyClientColumn ? 'OR (legacy_source_id IS NULL AND is_client=1)' : '';
    await pool.query(`UPDATE leads SET conversion_status=CASE WHEN COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.is_client')) AS UNSIGNED),0)=1 ${legacyClientExpression} THEN 'client' ELSE 'lead' END WHERE conversion_status IS NULL`);
    await pool.query("ALTER TABLE leads MODIFY conversion_status ENUM('lead','conversion_pending','client','reverted') NOT NULL DEFAULT 'lead'");
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS lead_conversion_requests (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    lead_id BIGINT UNSIGNED NOT NULL, requested_by BIGINT UNSIGNED NOT NULL,
    reviewed_by BIGINT UNSIGNED NULL, note VARCHAR(500) NOT NULL,
    review_note VARCHAR(500) NULL,
    status ENUM('pending','approved','rejected','reverted') NOT NULL DEFAULT 'pending',
    reviewed_at DATETIME NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_conversion_request_lead_status (lead_id, status),
    CONSTRAINT fk_conversion_request_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
    CONSTRAINT fk_conversion_request_user FOREIGN KEY (requested_by) REFERENCES users(id),
    CONSTRAINT fk_conversion_review_user FOREIGN KEY (reviewed_by) REFERENCES users(id)
  ) ENGINE=InnoDB`);
  await pool.query("UPDATE leads l JOIN lead_conversion_requests cr ON cr.id=(SELECT latest.id FROM lead_conversion_requests latest WHERE latest.lead_id=l.id ORDER BY latest.id DESC LIMIT 1) SET l.conversion_status='conversion_pending' WHERE cr.status='pending' AND l.conversion_status IN ('lead','reverted')");

  // Ensure lead_qualified_profiles table and all required columns exist
  await pool.query(`CREATE TABLE IF NOT EXISTS lead_qualified_profiles (
    lead_id BIGINT UNSIGNED PRIMARY KEY,
    document_verified BOOLEAN NOT NULL DEFAULT FALSE,
    document_updated_pm BOOLEAN NOT NULL DEFAULT FALSE,
    document_updated_cm BOOLEAN NOT NULL DEFAULT FALSE,
    bank_loan_processed BOOLEAN NOT NULL DEFAULT FALSE,
    feasibility_approval_date DATE NULL,
    sanctioned_load DECIMAL(12,3) NULL,
    sub_division VARCHAR(255) NULL,
    approved_capacity DECIMAL(12,3) NULL,
    application_number VARCHAR(100) NULL,
    discom_user_id VARCHAR(100) NULL,
    jan_samarth_id VARCHAR(150) NULL,
    jan_samarth_bank VARCHAR(255) NULL,
    project_cost DECIMAL(15,2) NULL,
    pm_subsidy_amount DECIMAL(15,2) NULL,
    cm_subsidy_amount DECIMAL(15,2) NULL,
    updated_by BIGINT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);

  const [lqpColumns] = await pool.query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_qualified_profiles'");
  const lqpColumnNames = new Set(lqpColumns.map(c => c.COLUMN_NAME));
  if (!lqpColumnNames.has('document_verified')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN document_verified BOOLEAN NOT NULL DEFAULT FALSE");
  if (!lqpColumnNames.has('document_updated_pm')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN document_updated_pm BOOLEAN NOT NULL DEFAULT FALSE");
  if (!lqpColumnNames.has('document_updated_cm')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN document_updated_cm BOOLEAN NOT NULL DEFAULT FALSE");
  if (!lqpColumnNames.has('bank_loan_processed')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN bank_loan_processed BOOLEAN NOT NULL DEFAULT FALSE");
  if (!lqpColumnNames.has('feasibility_approval_date')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN feasibility_approval_date DATE NULL");
  if (!lqpColumnNames.has('sanctioned_load')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN sanctioned_load DECIMAL(12,3) NULL");
  if (!lqpColumnNames.has('sub_division')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN sub_division VARCHAR(255) NULL");
  if (!lqpColumnNames.has('approved_capacity')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN approved_capacity DECIMAL(12,3) NULL");
  if (!lqpColumnNames.has('application_number')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN application_number VARCHAR(100) NULL");
  if (!lqpColumnNames.has('discom_user_id')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN discom_user_id VARCHAR(100) NULL");
  if (!lqpColumnNames.has('jan_samarth_id')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN jan_samarth_id VARCHAR(150) NULL");
  if (!lqpColumnNames.has('jan_samarth_bank')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN jan_samarth_bank VARCHAR(255) NULL");
  if (!lqpColumnNames.has('project_cost')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN project_cost DECIMAL(15,2) NULL");
  if (!lqpColumnNames.has('pm_subsidy_amount')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN pm_subsidy_amount DECIMAL(15,2) NULL");
  if (!lqpColumnNames.has('cm_subsidy_amount')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN cm_subsidy_amount DECIMAL(15,2) NULL");
  if (!lqpColumnNames.has('pm_subsidy_verified')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN pm_subsidy_verified TINYINT(1) NOT NULL DEFAULT 0");
  if (!lqpColumnNames.has('cm_subsidy_verified')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN cm_subsidy_verified TINYINT(1) NOT NULL DEFAULT 0");
  if (!lqpColumnNames.has('pm_subsidy_eligible')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN pm_subsidy_eligible BOOLEAN NULL DEFAULT NULL");
  if (!lqpColumnNames.has('cm_subsidy_eligible')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN cm_subsidy_eligible BOOLEAN NULL DEFAULT NULL");
  if (!lqpColumnNames.has('updated_by')) await pool.query("ALTER TABLE lead_qualified_profiles ADD COLUMN updated_by BIGINT UNSIGNED NULL");

  // Ensure status_on_pm_portal, coordinates, and ULA/roof fields exist in leads table
  const [leadCols] = await pool.query("SHOW COLUMNS FROM leads");
  const leadColNames = new Set(leadCols.map(c => c.Field));
  if (!leadColNames.has('status_on_pm_portal')) {
    await pool.query("ALTER TABLE leads ADD COLUMN status_on_pm_portal VARCHAR(255) NULL AFTER consumer_no");
  }
  if (!leadColNames.has('latitude')) {
    await pool.query("ALTER TABLE leads ADD COLUMN latitude DECIMAL(10,8) NULL");
  }
  if (!leadColNames.has('longitude')) {
    await pool.query("ALTER TABLE leads ADD COLUMN longitude DECIMAL(11,8) NULL");
  }
  const extraLeadColumns = [
    ['zone', 'VARCHAR(100) NULL'],
    ['circle', 'VARCHAR(100) NULL'],
    ['division', 'VARCHAR(100) NULL'],
    ['feeder_name', 'VARCHAR(150) NULL'],
    ['father_name', 'VARCHAR(255) NULL'],
    ['roof_area_sqft', 'VARCHAR(100) NULL'],
    ['roof_ownership', 'VARCHAR(150) NULL'],
    ['registered_under_mrc', 'VARCHAR(20) NULL'],
    ['submitted_on', 'DATE NULL'],
    ['client_status', "VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'"],
  ];
  let addedExtraLeadCols = false;
  for (const [colName, colDef] of extraLeadColumns) {
    if (!leadColNames.has(colName)) {
      await pool.query(`ALTER TABLE leads ADD COLUMN ${colName} ${colDef}`);
      addedExtraLeadCols = true;
    }
  }
  if (addedExtraLeadCols) {
    await pool.query(`
      UPDATE leads
      SET
        zone = COALESCE(zone, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.zone')), 'null'), '')),
        circle = COALESCE(circle, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.circle')), 'null'), '')),
        division = COALESCE(division, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.division')), 'null'), '')),
        feeder_name = COALESCE(feeder_name, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.feeder_name')), 'null'), '')),
        father_name = COALESCE(father_name, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.father_name')), 'null'), '')),
        roof_area_sqft = COALESCE(roof_area_sqft, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.roof_area_sqft')), 'null'), '')),
        roof_ownership = COALESCE(roof_ownership, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.roof_ownership')), 'null'), '')),
        registered_under_mrc = COALESCE(registered_under_mrc, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data, '$.registered_under_mrc')), 'null'), ''))
      WHERE legacy_data IS NOT NULL
    `);
  }

  // Ensure columns exist in lead_installation_details
  const [instCols] = await pool.query("SHOW COLUMNS FROM lead_installation_details");
  const instColNames = new Set(instCols.map(c => c.Field));
  if (!instColNames.has('panel_serial_photos')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN panel_serial_photos JSON NULL");
  if (!instColNames.has('inverter_serial_photos')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN inverter_serial_photos JSON NULL");
  if (!instColNames.has('meter_serial_photos')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN meter_serial_photos JSON NULL");
  if (!instColNames.has('net_meter_no')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN net_meter_no VARCHAR(100) NULL");
  if (!instColNames.has('solar_meter_no')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN solar_meter_no VARCHAR(100) NULL");
  if (!instColNames.has('latitude')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN latitude DECIMAL(10,8) NULL");
  if (!instColNames.has('longitude')) await pool.query("ALTER TABLE lead_installation_details ADD COLUMN longitude DECIMAL(11,8) NULL");

  // Multi-level / multi-user lead assignments table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lead_assignments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      lead_id BIGINT UNSIGNED NOT NULL,
      user_id BIGINT UNSIGNED NOT NULL,
      assigned_by_id BIGINT UNSIGNED NULL,
      note VARCHAR(500) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_lead_user (lead_id, user_id),
      KEY idx_lead_assignments_user (user_id),
      KEY idx_lead_assignments_lead (lead_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    INSERT IGNORE INTO lead_assignments (lead_id, user_id)
    SELECT id, assigned_to_id FROM leads WHERE assigned_to_id IS NOT NULL AND assigned_to_id > 0
  `);

  // Ensure User Management labels (Circle, Division, Sub Division), sort_order sequence, and Supervisor submenu are active
  await pool.query("UPDATE roles SET name = 'State Circle' WHERE code = 'STATE_DISTRIBUTOR'");
  await pool.query("UPDATE roles SET name = 'District Circle' WHERE code = 'DISTRICT_DISTRIBUTOR'");
  await pool.query("UPDATE roles SET name = 'Division' WHERE code = 'DEALER'");
  await pool.query("UPDATE roles SET name = 'Sub Division' WHERE code = 'RM'");
  await pool.query("UPDATE roles SET name = 'Feeder' WHERE code = 'SUPERVISOR'");
  await pool.query("UPDATE menu_items SET sort_order = 1 WHERE id = 101 OR code = 'EMPLOYEE'");
  await pool.query("UPDATE menu_items SET label = 'Circle', sort_order = 2 WHERE id = 102 OR code = 'STOCKIST'");
  await pool.query("UPDATE menu_items SET label = 'Division', sort_order = 3 WHERE id = 103 OR code = 'DEALER'");
  await pool.query("UPDATE menu_items SET label = 'Sub Division', sort_order = 4 WHERE id = 104 OR code = 'RM'");
  await pool.query(`
    INSERT INTO menu_items (id, parent_id, code, label, route, icon, permission_key, sort_order, is_active)
    VALUES (110, 100, 'SUPERVISOR', 'Feeder', '/users?group=supervisor', 'supervisor', 'users.view', 5, 1)
    ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id), code=VALUES(code), label=VALUES(label), route=VALUES(route), icon=VALUES(icon), permission_key=VALUES(permission_key), sort_order=VALUES(sort_order), is_active=1
  `);
  await pool.query("UPDATE menu_items SET sort_order = 6 WHERE id = 105 OR code = 'INSTALLER'");
  await pool.query("UPDATE menu_items SET sort_order = 7, is_active = 0 WHERE id = 106 OR code = 'LOAN_PERSON'");
  await pool.query("UPDATE menu_items SET sort_order = 8 WHERE id = 107 OR code = 'CLIENT'");
  await pool.query("UPDATE menu_items SET sort_order = 9 WHERE id = 108 OR code = 'VIEW_TEAM'");
  await pool.query("UPDATE menu_items SET sort_order = 10 WHERE id = 109 OR code = 'ROLES'");

  // Ensure SYNC_PM_PORTAL and UPDATE_LEAD_DATA menu items exist
  const [syncMenuRow] = await pool.query("SELECT id FROM menu_items WHERE code = 'SYNC_PM_PORTAL'");
  if (syncMenuRow.length === 0) {
    await pool.query(`
      INSERT INTO menu_items (id, parent_id, code, label, route, icon, permission_key, sort_order, is_active)
      VALUES (206, 200, 'SYNC_PM_PORTAL', 'Sync Leads with PM Portal', '/leads/sync-pm-portal', 'sync-pm-portal', 'leads.view', 6, 1)
      ON DUPLICATE KEY UPDATE label=VALUES(label), route=VALUES(route), icon=VALUES(icon), permission_key=VALUES(permission_key), sort_order=VALUES(sort_order), is_active=VALUES(is_active)
    `);
  }
  const [updateDataMenuRow] = await pool.query("SELECT id FROM menu_items WHERE code = 'UPDATE_LEAD_DATA'");
  if (updateDataMenuRow.length === 0) {
    await pool.query(`
      INSERT INTO menu_items (id, parent_id, code, label, route, icon, permission_key, sort_order, is_active)
      VALUES (207, 200, 'UPDATE_LEAD_DATA', 'Update Data', '/leads/update-data', 'file-spreadsheet', 'leads.view', 7, 1)
      ON DUPLICATE KEY UPDATE label=VALUES(label), route=VALUES(route), icon=VALUES(icon), permission_key=VALUES(permission_key), sort_order=VALUES(sort_order), is_active=VALUES(is_active)
    `);
  }

  // Lead Management → "Import Leads from Excel" submenu (Admin / Admin employees only)
  await pool.query(`
    INSERT INTO menu_items (id, parent_id, code, label, route, icon, permission_key, sort_order, is_active)
    VALUES (208, 200, 'IMPORT_LEADS_EXCEL', 'Import Leads from Excel', '/leads/import-excel', 'file-spreadsheet', 'leads.create', 7, 1)
    ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id), code=VALUES(code), label=VALUES(label), route=VALUES(route), icon=VALUES(icon), permission_key=VALUES(permission_key), sort_order=VALUES(sort_order), is_active=1
  `);
  await pool.query(`
    INSERT IGNORE INTO role_menu_permissions (role_id, menu_id)
    SELECT id, 208 FROM roles WHERE code IN ('ADMIN', 'EMPLOYEE')
  `);
  // "Update Data" submenu is hidden for now (page/route still exists)
  await pool.query("UPDATE menu_items SET is_active = 0 WHERE code = 'UPDATE_LEAD_DATA' OR id = 207");

  server.listen(port, () => {
    startNotificationScheduler(app.locals.broadcast);
    console.log(`DUAK API listening on http://localhost:${port}`);
    warmupLibreOffice().catch((e) => console.warn('Warmup note:', e.message));
  });
}
start().catch((error) => { console.error('Startup failed:', error.message); process.exit(1); });

process.on('SIGTERM', () => server.close(async () => { await pool.end(); process.exit(0); }));
