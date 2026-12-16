const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = 'duak_node';

const tablesToTruncate = [
  // Invoice & Credit note & Billing tables (order child -> parent)
  'credit_note_serials',
  'credit_note_items',
  'credit_notes',
  'invoice_item_serials',
  'invoice_items',
  'invoice_payments',
  'invoices',
  'billing_ledgers',
  'billing_number_counters',
  // Ticket tables (order child -> parent)
  'ticket_status_history',
  'tickets',
];

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  console.log(`=== STARTING TRUNCATION OF INVOICE, BILLING & TICKET TABLES IN ${TARGET_DB} ===`);

  // 1. SAFETY BACKUP
  console.log('\n1. Creating safety backup of tables before truncation...');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.resolve(__dirname, '../../db_backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `duak_node_invoices_tickets_backup_${stamp}.json`);

  const backupData = { createdAt: new Date().toISOString(), tables: {} };
  for (const t of tablesToTruncate) {
    const [rows] = await db.query(`SELECT * FROM ${TARGET_DB}.\`${t}\``);
    backupData.tables[t] = rows;
    console.log(`  Backed up ${t}: ${rows.length} rows`);
  }

  // Also backup related stock_movements and notifications
  const [stockRows] = await db.query(`SELECT * FROM ${TARGET_DB}.stock_movements WHERE reference_invoice_id IS NOT NULL`);
  backupData.tables['stock_movements_with_invoices'] = stockRows;

  const [notifRows] = await db.query(`SELECT * FROM ${TARGET_DB}.system_notifications WHERE ticket_id IS NOT NULL`);
  backupData.tables['system_notifications_with_tickets'] = notifRows;

  fs.writeFileSync(backupPath, JSON.stringify(backupData, null, 2));
  console.log(`Backup successfully created: ${backupPath}`);

  // 2. CLEAN UP DEPENDENT FOREIGN KEY REFERENCES
  console.log('\n2. Cleaning up dependent foreign key references...');
  await db.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    const [notifDel] = await db.query(`DELETE FROM ${TARGET_DB}.system_notifications WHERE ticket_id IS NOT NULL`);
    console.log(`  Deleted ${notifDel.affectedRows} ticket notifications from system_notifications`);

    const [stockDel] = await db.query(`DELETE FROM ${TARGET_DB}.stock_movements WHERE reference_invoice_id IS NOT NULL`);
    console.log(`  Deleted ${stockDel.affectedRows} invoice-linked stock movements from stock_movements`);

    // 3. TRUNCATE TABLES
    console.log('\n3. Truncating target tables...');
    for (const t of tablesToTruncate) {
      await db.query(`TRUNCATE TABLE ${TARGET_DB}.\`${t}\``);
      console.log(`  Truncated ${t}`);
    }
  } finally {
    await db.query('SET FOREIGN_KEY_CHECKS = 1');
  }

  // 4. VERIFICATION STATS
  console.log('\n=== FINAL VERIFICATION STATS ===');
  for (const t of tablesToTruncate) {
    const [[cnt]] = await db.query(`SELECT COUNT(*) as count FROM ${TARGET_DB}.\`${t}\``);
    console.log(`  ${t}: ${cnt.count} rows`);
  }

  const [[stockCnt]] = await db.query(`SELECT COUNT(*) as count FROM ${TARGET_DB}.stock_movements WHERE reference_invoice_id IS NOT NULL`);
  const [[notifCnt]] = await db.query(`SELECT COUNT(*) as count FROM ${TARGET_DB}.system_notifications WHERE ticket_id IS NOT NULL`);
  console.log(`  stock_movements with invoice_id: ${stockCnt.count}`);
  console.log(`  system_notifications with ticket_id: ${notifCnt.count}`);

  const [[statusCnt]] = await db.query(`SELECT COUNT(*) as count FROM ${TARGET_DB}.ticket_statuses`);
  console.log(`  ticket_statuses (master status definitions preserved): ${statusCnt.count} rows`);

  await db.end();
  console.log('\n=== TRUNCATION COMPLETED SUCCESSFULLY ===');
}

main().catch(err => {
  console.error('Truncation failed:', err);
  process.exit(1);
});
