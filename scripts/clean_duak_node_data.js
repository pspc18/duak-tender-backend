const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = process.env.DB_NAME || 'duak_node';

const LEAD_TABLES = [
  'lead_workflow_progress',
  'lead_workflow_history',
  'lead_site_surveys',
  'lead_qualified_profiles',
  'lead_payments',
  'lead_installation_details',
  'lead_followups',
  'lead_documents',
  'lead_document_profiles',
  'lead_conversion_requests',
  'lead_assignment_history',
  'leads'
];

const STOCK_TABLES = [
  'product_serials',
  'stock_movements',
  'user_product_stock'
];

const PRODUCT_TABLES = [
  'mobile_carts',
  'products',
  'product_categories'
];

const INVOICE_TABLES = [
  'credit_note_serials',
  'credit_note_items',
  'credit_notes',
  'invoice_item_serials',
  'invoice_items',
  'invoice_payments',
  'invoices',
  'billing_ledgers',
  'billing_number_counters',
  'financial_counters'
];

const TICKET_TABLES = [
  'ticket_status_history',
  'tickets'
];

const NOTIFICATION_LOG_TABLES = [
  'system_notifications',
  'user_notification_reads',
  'notification_runtime_state',
  'audit_logs'
];

const USER_CHILD_TABLES = [
  'user_profiles',
  'user_documents',
  'user_menu_permissions',
  'user_permission_overrides',
  'user_notification_preferences',
  'user_table_preferences',
  'profile_status_histories',
  'fcm_tokens',
  'mobile_fcm_tokens',
  'refresh_sessions'
];

async function main() {
  console.log(`=== STARTING DATABASE CLEANUP FOR ${TARGET_DB} ===`);

  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    database: TARGET_DB
  });

  try {
    // 1. Identify Retained Users (ADMIN and EMPLOYEE)
    const [retainedUsers] = await db.query(`
      SELECT u.id, u.name, u.phone, u.email, r.code as role_code, r.name as role_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE r.code IN ('ADMIN', 'EMPLOYEE')
      ORDER BY r.code, u.id
    `);

    const retainedIds = retainedUsers.map(u => u.id);
    console.log(`\n1. Found ${retainedUsers.length} users to retain (ADMIN & EMPLOYEE):`);
    retainedUsers.forEach(u => console.log(`   - ID ${u.id}: ${u.name} (${u.phone}) [${u.role_code}]`));

    if (!retainedIds.includes(1)) {
      throw new Error('Admin user (ID 1) was not found in retained users! Aborting for safety.');
    }

    const idPlaceholders = retainedIds.map(() => '?').join(',');

    // 2. Count before cleanup
    const [tables] = await db.query('SHOW TABLES');
    const allTableNames = tables.map(t => Object.values(t)[0]);
    const beforeCounts = {};
    for (const t of allTableNames) {
      const [[{ cnt }]] = await db.query(`SELECT COUNT(*) as cnt FROM \`${t}\``);
      beforeCounts[t] = cnt;
    }

    // 3. Disable Foreign Key Checks
    await db.query('SET FOREIGN_KEY_CHECKS = 0');
    console.log('\n2. Foreign key checks disabled.');

    // 4. Truncate Lead Tables
    console.log('\n3. Truncating Lead Management tables...');
    for (const t of LEAD_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 5. Truncate Stock Tables
    console.log('\n4. Truncating Stock Management tables...');
    for (const t of STOCK_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 6. Truncate Product Tables
    console.log('\n5. Truncating Product Management tables...');
    for (const t of PRODUCT_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 7. Truncate Invoice & Billing Tables
    console.log('\n6. Truncating Invoice & Billing Management tables...');
    for (const t of INVOICE_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 8. Truncate Ticket Tables
    console.log('\n7. Truncating Ticket Management tables...');
    for (const t of TICKET_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 9. Truncate Notification & Audit Log Tables
    console.log('\n8. Truncating Notification and Audit Log tables...');
    for (const t of NOTIFICATION_LOG_TABLES) {
      await db.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`   ✓ Truncated ${t}`);
    }

    // 10. Clean Child User Tables (keep only retained user IDs)
    console.log('\n9. Cleaning User-related child tables...');
    for (const t of USER_CHILD_TABLES) {
      const [res] = await db.query(`DELETE FROM \`${t}\` WHERE user_id NOT IN (${idPlaceholders})`, retainedIds);
      console.log(`   ✓ Cleaned ${t}: removed ${res.affectedRows} non-employee/admin rows`);
    }

    // Clean mobile OTP challenges
    await db.query('TRUNCATE TABLE `mobile_otp_challenges`');
    console.log('   ✓ Truncated mobile_otp_challenges');

    // 11. Clean Users Table
    console.log('\n10. Cleaning users table (deleting all except Admin and Employees)...');
    const [delUsersRes] = await db.query(`DELETE FROM users WHERE id NOT IN (${idPlaceholders})`, retainedIds);
    console.log(`   ✓ Deleted ${delUsersRes.affectedRows} users from users table`);

    // Clean legacy lead_id references from retained users
    const [cleanLeadIdRes] = await db.query(`
      UPDATE users 
      SET legacy_data = JSON_SET(legacy_data, '$.lead_id', 0) 
      WHERE legacy_data IS NOT NULL
    `);
    console.log(`   ✓ Sanitized legacy_data lead_id in retained users`);

    // 12. Re-enable Foreign Key Checks
    await db.query('SET FOREIGN_KEY_CHECKS = 1');
    console.log('\n11. Foreign key checks re-enabled.');

    // 13. Verification Summary
    console.log('\n=== VERIFICATION SUMMARY ===');
    const afterCounts = {};
    const report = [];
    for (const t of allTableNames) {
      const [[{ cnt }]] = await db.query(`SELECT COUNT(*) as cnt FROM \`${t}\``);
      afterCounts[t] = cnt;
      if (beforeCounts[t] !== cnt || cnt > 0) {
        report.push({
          table: t,
          before: beforeCounts[t],
          after: cnt
        });
      }
    }
    console.table(report);

    // Final retained users check
    const [remainingUsers] = await db.query(`
      SELECT u.id, u.name, u.phone, r.code as role
      FROM users u
      JOIN roles r ON r.id = u.role_id
      ORDER BY r.code, u.id
    `);
    console.log(`\nRemaining users in database (${remainingUsers.length}):`);
    console.table(remainingUsers);

    console.log('\nAll truncate and cleanup operations completed successfully!');
  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error('Fatal error during cleanup:', err);
  process.exit(1);
});
