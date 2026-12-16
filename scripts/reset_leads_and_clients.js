// Reset all LEADS data + CLIENT users created from leads.
//
//   node scripts/reset_leads_and_clients.js            → DRY RUN (only shows what will be removed)
//   node scripts/reset_leads_and_clients.js --confirm  → backup to db_backups/ then delete
//
// What it does
//   1. TRUNCATE `leads` and every `lead_*` table (workflow, documents, payments, assignments, ...)
//   2. Other tables that point to a lead (lead_id column, e.g. product_serials / invoices / tickets)
//      are NOT truncated – their lead_id is set to NULL (when the column allows NULL).
//   3. DELETE users with role CLIENT (the users created for leads) + their child rows
//      (user_profiles, permissions, tokens, sessions, ...).
//   Admin, Employee, Circle, Division, Sub Division, Feeder, Installer, Banker, Supplier users and
//   the roles table are NOT touched.

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const CONFIRM = process.argv.includes('--confirm');
const DB_NAME = process.env.DB_NAME || 'duak_node';

// Child tables of users (only rows of deleted CLIENT users are removed)
const USER_CHILD_TABLES = [
  'user_profiles',
  'user_documents',
  'user_menu_permissions',
  'user_permission_overrides',
  'user_notification_preferences',
  'user_notification_reads',
  'user_table_preferences',
  'profile_status_histories',
  'fcm_tokens',
  'mobile_fcm_tokens',
  'refresh_sessions',
];

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    database: DB_NAME,
    timezone: '+05:30',
    dateStrings: true,
  });

  try {
    console.log(`\n=== RESET LEADS + CLIENT USERS on "${DB_NAME}" ${CONFIRM ? '(EXECUTE)' : '(DRY RUN)'} ===\n`);

    // ---- discover tables ----
    const [tableRows] = await db.query(
      `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'`, [DB_NAME],
    );
    const allTables = new Set(tableRows.map((r) => r.t));
    const leadTables = [...allTables].filter((t) => t === 'leads' || t.startsWith('lead_')).sort((a, b) => (a === 'leads') - (b === 'leads') || a.localeCompare(b));

    const [leadIdCols] = await db.query(
      `SELECT TABLE_NAME AS t, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA=? AND COLUMN_NAME='lead_id'`, [DB_NAME],
    );
    const referencingTables = leadIdCols.filter((c) => !leadTables.includes(c.t));

    const existingUserChildTables = USER_CHILD_TABLES.filter((t) => allTables.has(t));

    // ---- users to delete: role CLIENT only ----
    const [[clientRole]] = await db.query("SELECT id FROM roles WHERE code='CLIENT'");
    if (!clientRole) throw new Error('CLIENT role not found – aborting');
    const [clientUsers] = await db.query('SELECT * FROM users WHERE role_id=?', [clientRole.id]);
    const clientIds = clientUsers.map((u) => Number(u.id));

    // Safety: never delete a user that still has child users under it
    if (clientIds.length) {
      const [[{ children }]] = await db.query('SELECT COUNT(*) AS children FROM users WHERE parent_id IN (?) AND role_id<>?', [clientIds, clientRole.id]);
      if (children > 0) throw new Error(`${children} non-client user(s) have a CLIENT user as parent – aborting for safety`);
    }
    const [[admin]] = await db.query("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='ADMIN' LIMIT 1");
    if (!admin) throw new Error('No ADMIN user found – aborting for safety');

    // ---- report ----
    const report = [];
    for (const t of leadTables) {
      const [[{ c }]] = await db.query(`SELECT COUNT(*) c FROM \`${t}\``);
      report.push({ action: 'TRUNCATE', table: t, rows: c });
    }
    for (const r of referencingTables) {
      const [[{ c }]] = await db.query(`SELECT COUNT(*) c FROM \`${r.t}\` WHERE lead_id IS NOT NULL`);
      report.push({ action: r.nullable === 'YES' ? 'SET lead_id = NULL' : 'SKIP (lead_id NOT NULL)', table: r.t, rows: c });
    }
    for (const t of existingUserChildTables) {
      const [[{ c }]] = clientIds.length ? await db.query(`SELECT COUNT(*) c FROM \`${t}\` WHERE user_id IN (?)`, [clientIds]) : [[{ c: 0 }]];
      report.push({ action: 'DELETE client rows', table: t, rows: c });
    }
    report.push({ action: 'DELETE role=CLIENT', table: 'users', rows: clientIds.length });
    console.table(report);

    const [roleSummary] = await db.query(
      'SELECT r.code, r.name, COUNT(u.id) users FROM roles r LEFT JOIN users u ON u.role_id=r.id GROUP BY r.id ORDER BY r.`rank`, r.id',
    );
    console.log('\nUsers per role (before) – only CLIENT will be removed:');
    console.table(roleSummary);

    if (!CONFIRM) {
      console.log('\nDRY RUN only – nothing was changed. Run again with --confirm to execute.\n');
      return;
    }

    // ---- backup ----
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.resolve(__dirname, '../../db_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const backup = { createdAt: new Date().toISOString(), database: DB_NAME, tables: {}, referencingLeadIds: {}, users: clientUsers, userChildTables: {} };
    for (const t of leadTables) [backup.tables[t]] = await db.query(`SELECT * FROM \`${t}\``);
    for (const r of referencingTables) [backup.referencingLeadIds[r.t]] = await db.query(`SELECT * FROM \`${r.t}\` WHERE lead_id IS NOT NULL`);
    for (const t of existingUserChildTables) {
      backup.userChildTables[t] = clientIds.length ? (await db.query(`SELECT * FROM \`${t}\` WHERE user_id IN (?)`, [clientIds]))[0] : [];
    }
    const backupFile = path.join(backupDir, `duak_node_pre_reset_leads_clients_${stamp}.json`);
    fs.writeFileSync(backupFile, JSON.stringify(backup));
    console.log(`\nBackup saved: ${backupFile} (${(fs.statSync(backupFile).size / 1024 / 1024).toFixed(1)} MB)`);

    // ---- execute ----
    await db.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const r of referencingTables) {
        if (r.nullable !== 'YES') continue;
        const [res] = await db.query(`UPDATE \`${r.t}\` SET lead_id=NULL WHERE lead_id IS NOT NULL`);
        console.log(`  ✓ ${r.t}: lead_id cleared on ${res.affectedRows} row(s)`);
      }
      for (const t of leadTables) {
        await db.query(`TRUNCATE TABLE \`${t}\``);
        console.log(`  ✓ Truncated ${t}`);
      }
      if (clientIds.length) {
        for (const t of existingUserChildTables) {
          const [res] = await db.query(`DELETE FROM \`${t}\` WHERE user_id IN (?)`, [clientIds]);
          console.log(`  ✓ ${t}: removed ${res.affectedRows} client row(s)`);
        }
        const [res] = await db.query('DELETE FROM users WHERE role_id=?', [clientRole.id]);
        console.log(`  ✓ users: deleted ${res.affectedRows} CLIENT user(s)`);
      }
      // Remaining users may still carry an old lead_id in legacy_data
      await db.query(
        "UPDATE users SET legacy_data = JSON_SET(legacy_data, '$.lead_id', 0) WHERE legacy_data IS NOT NULL AND JSON_EXTRACT(legacy_data, '$.lead_id') IS NOT NULL",
      );
    } finally {
      await db.query('SET FOREIGN_KEY_CHECKS = 1');
    }

    const [after] = await db.query(
      'SELECT r.code, r.name, COUNT(u.id) users FROM roles r LEFT JOIN users u ON u.role_id=r.id GROUP BY r.id ORDER BY r.`rank`, r.id',
    );
    const [[{ leads }]] = await db.query('SELECT COUNT(*) leads FROM leads');
    console.log(`\nDone. leads table now has ${leads} row(s). Users per role (after):`);
    console.table(after);
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error('\nFAILED:', err.message);
  process.exit(1);
});
