const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const MAX_VALID_USER_ID = 1181;
const SOURCE_DB = 'duak_import_live';
const TARGET_DB = 'duak_node';

const roleMap = {
  1: 'ADMIN',
  3: 'DISTRICT_DISTRIBUTOR',
  4: 'DEALER',
  5: 'RM',
  8: 'INSTALLER',
  9: 'BANKER',
  13: 'CLIENT',
};

const profileKeys = {
  personal: [
    'alternate_mobile', 'official_email', 'dob', 'gender', 'marital_status',
    'father_name', 'mother_name', 'marriage_date', 'blood_group', 'address',
    'aadhar', 'pan', 'pincode', 'consumer_no', 'driving_license'
  ],
  employment: [
    'department', 'designation', 'joining_date', 'resignation_date', 'salary_ctc',
    'salary', 'target', 'emergency_contact_person', 'emergency_contact_number',
    'pf_esi_number', 'branch_name', 'ifsc_code', 'bank_account', 'reporting_manager_id'
  ],
  business: [
    'dealer_firm_name', 'website', 'gst', 'sales_turnover', 'credit_limit',
    'payment_terms', 'delivery_preferences', 'marketing_support', 'past_orders',
    'product_dealt', 'support_capacity', 'discom', 'bank_loan_required'
  ],
};

const pick = (row, keys) => Object.fromEntries(
  keys.filter((key) => row[key] !== null && row[key] !== undefined).map((key) => [key, row[key]])
);

const jsonArray = (value) => {
  if (value === null || value === '' || value === undefined) return [];
  if (Array.isArray(value)) return value.map(Number).filter(Boolean);
  try {
    const parsed = JSON.parse(value);
    return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Boolean);
  } catch (_) {
    return String(value).split(',').map(Number).filter(Boolean);
  }
};

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  await db.query("SET SESSION sql_mode = ''");

  console.log(`=== STARTING USERS SYNC FROM ${SOURCE_DB} TO ${TARGET_DB} ===`);

  // 1. SAFETY BACKUP OF USERS AND USER_PROFILES
  console.log('\n1. Creating safety backup of users and user_profiles...');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.resolve(__dirname, '../../db_backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `duak_node_users_pre_sync_${stamp}.json`);

  const [currentUsers] = await db.query(`SELECT * FROM ${TARGET_DB}.users`);
  const [currentProfiles] = await db.query(`SELECT * FROM ${TARGET_DB}.user_profiles`);
  fs.writeFileSync(backupPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    usersCount: currentUsers.length,
    profilesCount: currentProfiles.length,
    users: currentUsers,
    profiles: currentProfiles
  }, null, 2));
  console.log(`Backup saved: ${backupPath}`);

  // 2. IDENTIFY AND REMOVE TEST USERS
  console.log('\n2. Identifying and cleaning up test users...');
  // Test users are users with id > 1181 OR users with legacy_source_id IS NULL (e.g. test users 1164-1181)
  const [testUsers] = await db.query(`
    SELECT id, name, phone, legacy_source_id 
    FROM ${TARGET_DB}.users 
    WHERE id > ? OR legacy_source_id IS NULL
  `, [MAX_VALID_USER_ID]);

  const testIds = testUsers.map(u => u.id);
  console.log(`Found ${testIds.length} test users to delete.`);

  if (testIds.length > 0) {
    await db.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      // Clean dependent rows
      await db.query(`UPDATE ${TARGET_DB}.users SET parent_id = NULL WHERE parent_id IN (?)`, [testIds]);
      await db.query(`UPDATE ${TARGET_DB}.users SET created_by = NULL WHERE created_by IN (?)`, [testIds]);
      await db.query(`UPDATE ${TARGET_DB}.product_serials SET current_owner_id = NULL WHERE current_owner_id IN (?)`, [testIds]);

      const childTables = [
        ['user_profiles', 'user_id'],
        ['user_documents', 'user_id'],
        ['mobile_fcm_tokens', 'user_id'],
        ['mobile_otp_challenges', 'user_id'],
        ['refresh_sessions', 'user_id'],
        ['system_notifications', 'recipient_user_id'],
        ['user_menu_permissions', 'user_id'],
        ['user_menu_permissions', 'assigned_by'],
        ['user_notification_preferences', 'user_id'],
        ['user_notification_preferences', 'updated_by'],
        ['user_notification_reads', 'user_id'],
        ['user_permission_overrides', 'user_id'],
        ['user_permission_overrides', 'assigned_by'],
        ['audit_logs', 'actor_user_id'],
        ['billing_number_counters', 'user_id'],
        ['user_table_preferences', 'user_id'],
      ];

      for (const [tbl, col] of childTables) {
        try {
          const [res] = await db.query(`DELETE FROM ${TARGET_DB}.\`${tbl}\` WHERE \`${col}\` IN (?)`, [testIds]);
          if (res.affectedRows > 0) {
            console.log(`  Deleted ${res.affectedRows} rows from ${tbl}.${col}`);
          }
        } catch (e) {
          // Table or column might not exist or be empty
        }
      }

      const [delRes] = await db.query(`DELETE FROM ${TARGET_DB}.users WHERE id IN (?)`, [testIds]);
      console.log(`  Deleted ${delRes.affectedRows} test users from ${TARGET_DB}.users.`);

      // Reset auto increment
      await db.query(`ALTER TABLE ${TARGET_DB}.users AUTO_INCREMENT = ${MAX_VALID_USER_ID + 1}`);
      console.log(`  Reset AUTO_INCREMENT of users to ${MAX_VALID_USER_ID + 1}.`);
    } finally {
      await db.query('SET FOREIGN_KEY_CHECKS = 1');
    }
  }

  // 3. SYNC ALL 1017 USERS FROM LIVE DUMP
  console.log(`\n3. Synchronizing all users up to ID ${MAX_VALID_USER_ID} from ${SOURCE_DB}...`);
  const [sourceUsers] = await db.query(`SELECT * FROM ${SOURCE_DB}.users WHERE id <= ? ORDER BY id`, [MAX_VALID_USER_ID]);
  const [roles] = await db.query(`SELECT id, code FROM ${TARGET_DB}.roles`);
  const roleIds = new Map(roles.map(r => [r.code, r.id]));

  let insertedCount = 0;
  let updatedCount = 0;
  const uniqueIdMap = new Map();

  for (const row of sourceUsers) {
    const roleCode = (row.role_id === null && row.emp_role_id) ? 'EMPLOYEE' : (roleMap[row.role_id] || 'CLIENT');
    const roleId = roleIds.get(roleCode) || roleIds.get('CLIENT') || 16;
    const statusVal = Number(row.status) === 1 ? 'active' : 'inactive';
    const phoneVal = String(row.mobile || '').trim() || null;
    const emailVal = String(row.email || '').trim() || null;

    // Check if user already exists in target
    const [[existing]] = await db.query(`SELECT id FROM ${TARGET_DB}.users WHERE id = ?`, [row.id]);

    const userData = {
      legacy_source_id: row.id,
      legacy_unique_id: row.unique_id ? String(row.unique_id) : null,
      legacy_parent_id: row.parent_id ? String(row.parent_id) : null,
      legacy_role_id: row.role_id,
      legacy_emp_role_id: row.emp_role_id,
      legacy_data: JSON.stringify(row),
      role_id: roleId,
      name: row.name || `User #${row.id}`,
      email: emailVal,
      phone: phoneVal,
      password_hash: row.password || '$2y$10$placeholder',
      password_show: row.confirm_password || null,
      status: statusVal,
      created_at: row.created_at || new Date(),
      updated_at: row.updated_at || new Date(),
      deleted_at: row.deleted_at || null,
    };

    if (existing) {
      const setClauses = Object.keys(userData).map(k => `\`${k}\` = ?`).join(', ');
      await db.query(`UPDATE ${TARGET_DB}.users SET ${setClauses} WHERE id = ?`, [...Object.values(userData), row.id]);
      updatedCount++;
    } else {
      const cols = ['id', 'public_id', ...Object.keys(userData)];
      const placeholders = cols.map(() => '?').join(', ');
      const vals = [row.id, crypto.randomUUID(), ...Object.values(userData)];
      await db.query(`INSERT INTO ${TARGET_DB}.users (${cols.map(c => '`' + c + '`').join(', ')}) VALUES (${placeholders})`, vals);
      insertedCount++;
    }

    if (row.unique_id) {
      uniqueIdMap.set(String(row.unique_id), row.id);
    }

    // Sync user_profiles
    const username = row.userName || `legacy-user-${row.id}`;
    const geography = {
      stateIds: jsonArray(row.role_state_id || row.state_id),
      districtIds: jsonArray(row.role_district_id || row.district_id),
      cityIds: jsonArray(row.role_city_id || row.city_id),
    };

    await db.query(`
      INSERT INTO ${TARGET_DB}.user_profiles (
        user_id, username, legacy_source_id, profile_photo,
        personal_details, employment_details, business_details, geography
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        username = VALUES(username),
        legacy_source_id = VALUES(legacy_source_id),
        profile_photo = VALUES(profile_photo),
        personal_details = VALUES(personal_details),
        employment_details = VALUES(employment_details),
        business_details = VALUES(business_details),
        geography = VALUES(geography)
    `, [
      row.id, username, row.id, row.image || null,
      JSON.stringify(pick(row, profileKeys.personal)),
      JSON.stringify(pick(row, profileKeys.employment)),
      JSON.stringify(pick(row, profileKeys.business)),
      JSON.stringify(geography),
    ]);
  }

  console.log(`  Users sync complete: ${updatedCount} updated, ${insertedCount} newly inserted (Total: ${sourceUsers.length}).`);

  // 4. RESOLVE PARENT_ID
  console.log('\n4. Resolving parent_id relationships...');
  let parentLinks = 0;
  for (const row of sourceUsers) {
    const parentUserId = row.parent_id ? uniqueIdMap.get(String(row.parent_id)) : null;
    if (parentUserId && parentUserId !== row.id) {
      await db.query(`UPDATE ${TARGET_DB}.users SET parent_id = ? WHERE id = ?`, [parentUserId, row.id]);
      parentLinks++;
    } else {
      await db.query(`UPDATE ${TARGET_DB}.users SET parent_id = NULL WHERE id = ?`, [row.id]);
    }
  }
  console.log(`  Resolved ${parentLinks} parent_id linkages.`);

  // 5. VERIFICATION
  console.log('\n=== FINAL USERS VERIFICATION ===');
  const [[nodeStats]] = await db.query(`
    SELECT COUNT(*) total, MIN(id) min_id, MAX(id) max_id,
      SUM(status = 'active') active,
      SUM(status = 'inactive') inactive,
      SUM(deleted_at IS NOT NULL) deleted
    FROM ${TARGET_DB}.users
  `);
  console.log('Target users stats:', nodeStats);

  const [[liveStats]] = await db.query(`
    SELECT COUNT(*) total, MIN(id) min_id, MAX(id) max_id,
      SUM(status = 1) active,
      SUM(status <> 1) inactive,
      SUM(deleted_at IS NOT NULL) deleted
    FROM ${SOURCE_DB}.users
  `);
  console.log('Live dump users stats:', liveStats);

  const [roleDistribution] = await db.query(`
    SELECT r.code, r.name, COUNT(*) count
    FROM ${TARGET_DB}.users u
    JOIN ${TARGET_DB}.roles r ON r.id = u.role_id
    GROUP BY r.id, r.code, r.name
    ORDER BY count DESC
  `);
  console.log('Role distribution in target:');
  roleDistribution.forEach(r => console.log(`  ${r.code} (${r.name}): ${r.count}`));

  const [[profilesCount]] = await db.query(`SELECT COUNT(*) count FROM ${TARGET_DB}.user_profiles`);
  console.log(`Total user_profiles: ${profilesCount.count}`);

  await db.end();
  console.log('\n=== USERS SYNC COMPLETED SUCCESSFULLY ===');
}

main().catch(err => {
  console.error('User sync failed:', err);
  process.exit(1);
});
