const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = 'duak_node';

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  console.log(`=== RESETTING INSTALLATION STAGE & SERIALS IN ${TARGET_DB} ===`);

  try {
    // 1. Safety Backup
    console.log('\n1. Creating safety backup...');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.resolve(__dirname, '../../db_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, `installation_stage_reset_backup_${stamp}.json`);

    const [backupProgress] = await db.query(
      `SELECT * FROM ${TARGET_DB}.lead_workflow_progress WHERE stage_key = 'installation'`
    );
    const [backupLeads] = await db.query(
      `SELECT id, installation_date FROM ${TARGET_DB}.leads WHERE installation_date IS NOT NULL`
    );
    const [backupInstDetails] = await db.query(
      `SELECT * FROM ${TARGET_DB}.lead_installation_details`
    );

    fs.writeFileSync(backupPath, JSON.stringify({
      lead_workflow_progress: backupProgress,
      leads: backupLeads,
      lead_installation_details: backupInstDetails,
    }, null, 2));
    console.log(`  Backup saved to ${backupPath}`);
    console.log(`  Backed up ${backupProgress.length} installation progress rows (${backupProgress.filter(r => r.status === 'completed').length} completed)`);
    console.log(`  Backed up ${backupLeads.length} leads with installation_date`);

    // 2. Set installation stage status to 'pending' in lead_workflow_progress
    console.log('\n2. Updating lead_workflow_progress for stage_key = "installation"...');
    const [updateProgressRes] = await db.query(`
      UPDATE ${TARGET_DB}.lead_workflow_progress
      SET status = 'pending',
          completed_at = NULL,
          updated_at = NOW()
      WHERE stage_key = 'installation'
    `);
    console.log(`  Updated ${updateProgressRes.affectedRows} rows to status = 'pending'`);

    // Ensure all leads have an installation entry in lead_workflow_progress
    const [insertMissingRes] = await db.query(`
      INSERT INTO ${TARGET_DB}.lead_workflow_progress (lead_id, stage_key, status, created_at, updated_at)
      SELECT l.id, 'installation', 'pending', NOW(), NOW()
      FROM ${TARGET_DB}.leads l
      LEFT JOIN ${TARGET_DB}.lead_workflow_progress wp 
        ON wp.lead_id = l.id AND wp.stage_key = 'installation'
      WHERE wp.lead_id IS NULL
    `);
    if (insertMissingRes.affectedRows > 0) {
      console.log(`  Inserted missing installation records for ${insertMissingRes.affectedRows} leads`);
    }

    // 3. Clear installation_date in leads
    console.log('\n3. Clearing installation_date in leads...');
    const [updateLeadsRes] = await db.query(`
      UPDATE ${TARGET_DB}.leads
      SET installation_date = NULL
      WHERE installation_date IS NOT NULL
    `);
    console.log(`  Cleared installation_date for ${updateLeadsRes.affectedRows} leads`);

    // 4. Reset lead_installation_details
    console.log('\n4. Resetting serial data and dates in lead_installation_details...');
    const [updateDetailsRes] = await db.query(`
      UPDATE ${TARGET_DB}.lead_installation_details
      SET installation_date = NULL,
          inverter_quantity = 0,
          pv_quantity = 0,
          panel_serial_photos = NULL,
          inverter_serial_photos = NULL,
          meter_serial_photos = NULL,
          updated_at = NOW()
    `);
    console.log(`  Updated ${updateDetailsRes.affectedRows} rows in lead_installation_details`);

    // 5. Ensure all product_serials have no lead_id and status is in_stock
    console.log('\n5. Verifying product_serials are unassigned (in_stock with Admin)...');
    const [updateSerialsRes] = await db.query(`
      UPDATE ${TARGET_DB}.product_serials
      SET lead_id = NULL,
          status = 'in_stock',
          remarks = 'In stock with Admin'
      WHERE lead_id IS NOT NULL OR status != 'in_stock'
    `);
    console.log(`  Unassigned ${updateSerialsRes.affectedRows} serials if any`);

    // 6. Verification counts
    console.log('\n6. Running verification queries...');
    const [statusCounts] = await db.query(`
      SELECT status, COUNT(*) as count
      FROM ${TARGET_DB}.lead_workflow_progress
      WHERE stage_key = 'installation'
      GROUP BY status
    `);
    console.log('  Current installation stage statuses:');
    console.table(statusCounts);

    const [activeInstallDates] = await db.query(`
      SELECT COUNT(*) as count FROM ${TARGET_DB}.leads WHERE installation_date IS NOT NULL
    `);
    console.log(`  Leads with installation_date NOT NULL: ${activeInstallDates[0].count}`);

    const [serialsAssigned] = await db.query(`
      SELECT COUNT(*) as count FROM ${TARGET_DB}.product_serials WHERE lead_id IS NOT NULL
    `);
    console.log(`  Product serials with lead_id NOT NULL: ${serialsAssigned[0].count}`);

    console.log('\n=== INSTALLATION STAGE RESET COMPLETED SUCCESSFULLY ===');
  } catch (err) {
    console.error('Error during reset:', err);
    throw err;
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
