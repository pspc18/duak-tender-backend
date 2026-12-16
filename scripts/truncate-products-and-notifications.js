const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = 'duak_node';

const tablesToTruncate = [
  // Product Management tables
  'product_serials',
  'stock_movements',
  'user_product_stock',
  'products',
  'product_categories',
  'mobile_carts',
  // Notifications tables
  'system_notifications',
  'user_notification_reads',
  'notification_runtime_state',
];

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  console.log(`=== STARTING TRUNCATION OF PRODUCT MANAGEMENT & NOTIFICATION TABLES IN ${TARGET_DB} ===`);

  // 1. SAFETY BACKUP
  console.log('\n1. Creating safety backup of tables before truncation...');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.resolve(__dirname, '../../db_backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `duak_node_products_notifications_backup_${stamp}.json`);

  const backupData = { createdAt: new Date().toISOString(), tables: {} };
  for (const t of tablesToTruncate) {
    try {
      const [rows] = await db.query(`SELECT * FROM ${TARGET_DB}.\`${t}\``);
      backupData.tables[t] = rows;
      console.log(`  Backed up ${t}: ${rows.length} rows`);
    } catch (e) {
      console.log(`  Table ${t} note: ${e.message}`);
    }
  }

  fs.writeFileSync(backupPath, JSON.stringify(backupData, null, 2));
  console.log(`Backup successfully created: ${backupPath}`);

  // 2. TRUNCATE TARGET TABLES
  console.log('\n2. Truncating target tables...');
  await db.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    for (const t of tablesToTruncate) {
      try {
        await db.query(`TRUNCATE TABLE ${TARGET_DB}.\`${t}\``);
        console.log(`  Truncated ${t}`);
      } catch (e) {
        console.log(`  Error truncating ${t}: ${e.message}`);
      }
    }
  } finally {
    await db.query('SET FOREIGN_KEY_CHECKS = 1');
  }

  // 3. FINAL VERIFICATION STATS
  console.log('\n=== FINAL VERIFICATION STATS ===');
  for (const t of tablesToTruncate) {
    try {
      const [[cnt]] = await db.query(`SELECT COUNT(*) as count FROM ${TARGET_DB}.\`${t}\``);
      console.log(`  ${t}: ${cnt.count} rows`);
    } catch (e) {
      console.log(`  ${t}: table query error`);
    }
  }

  await db.end();
  console.log('\n=== TRUNCATION COMPLETED SUCCESSFULLY ===');
}

main().catch(err => {
  console.error('Truncation failed:', err);
  process.exit(1);
});
