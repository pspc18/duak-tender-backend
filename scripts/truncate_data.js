const mysql = require('mysql2/promise');

(async () => {
  const conn = await mysql.createConnection({
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: 'rootpassword',
    database: 'duak_node'
  });

  const adminUser = {
    id: 1,
    public_id: '0c98c01e-cf7a-46ac-a824-b9b28c8110da',
    parent_id: null,
    role_id: 1,
    name: 'Duak',
    email: 'veonkumawat@gmail.com',
    phone: '8209949186',
    password_hash: '$2y$10$XrxpexdT7fedQCXok5T9fOxvbilIgUIAh7K/ja2F.DBM6NirG/NUy',
    password_show: 'rusoft',
    status: 'active',
    verification_status: 'unverified',
    is_verified: 0,
    created_at: '2023-06-19 06:35:04',
    updated_at: '2026-09-11 11:22:21',
    legacy_source_id: 1,
    legacy_unique_id: '7611070110',
    legacy_role_id: 1,
    legacy_data: {
      id: 1,
      dob: '2023-07-25',
      gst: '',
      name: 'Duak',
      email: 'veonkumawat@gmail.com',
      image: 'storage/app/public/User/1751784208_FnmJLCAmYXrr.png',
      mobile: '8209949186',
      salary: 70000,
      status: 1,
      address: '5PRV+QXW, Apeksha City, Bhopawas, Rajasthan 303702',
      city_id: '3378',
      pincode: '303702',
      role_id: 1,
      password: '$2y$10$XrxpexdT7fedQCXok5T9fOxvbilIgUIAh7K/ja2F.DBM6NirG/NUy',
      state_id: '33',
      userName: 'rusoft',
      branch_id: 1,
      unique_id: '7611070110',
      is_genuine: 1,
      father_name: 'Kaluram Jaat',
      dealer_firm_name: 'Duak Smart Energy Solution'
    }
  };

  const adminProfile = {
    user_id: 1,
    username: 'rusoft',
    profile_photo: 'storage/app/public/User/1751784208_FnmJLCAmYXrr.png',
    personal_details: {
      dob: '2023-07-25',
      address: '5PRV+QXW, Apeksha City, Bhopawas, Rajasthan 303702',
      pincode: '303702',
      father_name: 'Kaluram Jaat'
    },
    employment_details: {
      salary: 70000
    },
    business_details: {
      gst: '',
      dealer_firm_name: 'Duak Smart Energy Solution'
    },
    geography: {
      cityIds: [3378],
      stateIds: [33],
      districtIds: []
    },
    updated_at: '2026-09-11 09:44:38',
    legacy_source_id: 1
  };

  const leadTables = [
    'lead_workflow_progress',
    'lead_workflow_history',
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

  const userTables = [
    'user_documents',
    'user_menu_permissions',
    'user_notification_preferences',
    'user_notification_reads',
    'user_permission_overrides',
    'refresh_sessions',
    'audit_logs',
    'profile_status_histories',
    'served_geographies',
    'system_notifications',
    'user_profiles',
    'users'
  ];

  await conn.query('SET FOREIGN_KEY_CHECKS = 0');

  for (const t of leadTables) {
    await conn.query(`TRUNCATE TABLE ${t}`);
    console.log('Truncated lead table: ' + t);
  }

  for (const t of userTables) {
    await conn.query(`TRUNCATE TABLE ${t}`);
    console.log('Truncated user table: ' + t);
  }

  // Restore Admin User
  const u = adminUser;
  await conn.query(
    `INSERT INTO users (id, public_id, parent_id, role_id, name, email, phone, password_hash, password_show, status, verification_status, is_verified, created_at, updated_at, legacy_source_id, legacy_unique_id, legacy_role_id, legacy_data) 
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      u.id,
      u.public_id,
      u.parent_id,
      u.role_id,
      u.name,
      u.email,
      u.phone,
      u.password_hash,
      u.password_show,
      u.status,
      u.verification_status,
      u.is_verified,
      u.created_at,
      u.updated_at,
      u.legacy_source_id,
      u.legacy_unique_id,
      u.legacy_role_id,
      JSON.stringify(u.legacy_data)
    ]
  );
  console.log(`Restored Admin User (id=1, email=${u.email})`);

  // Restore Admin Profile
  const p = adminProfile;
  await conn.query(
    `INSERT INTO user_profiles (user_id, username, profile_photo, personal_details, employment_details, business_details, geography, updated_at, legacy_source_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      p.user_id,
      p.username,
      p.profile_photo,
      JSON.stringify(p.personal_details),
      JSON.stringify(p.employment_details),
      JSON.stringify(p.business_details),
      JSON.stringify(p.geography),
      p.updated_at,
      p.legacy_source_id
    ]
  );
  console.log('Restored Admin Profile (user_id=1)');

  // Reset product serials references
  await conn.query(`UPDATE product_serials SET lead_id = NULL, current_owner_id = 1, current_owner_role_id = 1, status = 'in_stock'`);
  console.log('Reset product_serials owner to Admin and removed lead references');

  await conn.query('SET FOREIGN_KEY_CHECKS = 1');

  console.log('\n--- Verification ---');
  for (const t of [...leadTables, ...userTables]) {
    const [res] = await conn.query(`SELECT COUNT(*) as c FROM ${t}`);
    console.log(`${t} count: ${res[0].c}`);
  }

  await conn.end();
  console.log('\nAll done successfully!');
})().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
