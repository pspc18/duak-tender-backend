const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const xlsx = require('xlsx');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = process.env.DB_NAME || 'duak_node';
const EXCEL_PATH = 'C:/Users/pspc1/.gemini/antigravity/brain/e82cf930-e1d0-49e8-963f-816c5ec4e8ed/.user_uploaded/media_1795947890334_e2bfa1de.xlsx';

const WORKFLOW_STAGES = [
  'lead',
  'document',
  'qualified',
  'bank_documents',
  'bank_loan_process',
  'payment',
  'discom',
  'installation',
  'project_commissioning',
  'subsidy',
  'disbursed'
];

async function main() {
  console.log(`=== STARTING BULK LEAD & USER IMPORT FOR ${TARGET_DB} ===`);

  if (!fs.existsSync(EXCEL_PATH)) {
    throw new Error(`Excel file not found at: ${EXCEL_PATH}`);
  }

  // 1. Read and parse Excel file
  console.log('1. Reading Excel file...');
  const wb = xlsx.readFile(EXCEL_PATH);
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const sheetData = xlsx.utils.sheet_to_json(sheet, { header: 1 });
  console.log(`   Found ${sheetData.length} raw rows in sheet "${wb.SheetNames[0]}"`);

  const records = [];
  for (let i = 5; i < sheetData.length; i++) {
    const row = sheetData[i];
    if (!row || !row[0] || isNaN(row[0])) continue;

    const sNo = Number(row[0]);
    const zone = String(row[1] || '').trim();
    const circle = String(row[2] || '').trim();
    const division = String(row[3] || '').trim();
    const subDivision = String(row[4] || '').trim();
    const feederName = String(row[5] || '').trim();
    const consumerNo = String(row[6] || '').trim();
    const name = String(row[7] || '').trim();
    const fatherName = String(row[8] || '').trim();
    const sanctionedLoad = row[9] !== undefined && row[9] !== null ? String(row[9]).trim() : null;
    const phone = String(row[10] || '').replace(/\D/g, '').slice(-10);
    const lat = row[11] && !isNaN(row[11]) ? Number(row[11]) : null;
    const lng = row[12] && !isNaN(row[12]) ? Number(row[12]) : null;
    const address = String(row[13] || '').trim();
    const roofArea = row[14] !== undefined && row[14] !== null ? String(row[14]).trim() : null;
    const roofOwnership = row[15] !== undefined && row[15] !== null ? String(row[15]).trim() : null;
    const mrcRegistered = String(row[16] || '').trim();
    const consentRegNo = row[17] !== undefined && row[17] !== null ? String(row[17]).trim() : null;
    const avgConsumption = row[18] !== undefined && row[18] !== null ? String(row[18]).trim() : null;

    if (!name || !phone) continue;

    records.push({
      sNo, zone, circle, division, subDivision, feederName,
      consumerNo, name, fatherName, sanctionedLoad, phone,
      lat, lng, address, roofArea, roofOwnership, mrcRegistered,
      consentRegNo, avgConsumption
    });
  }

  console.log(`   Extracted ${records.length} valid records for import.`);

  // 2. Connect to Database
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    database: TARGET_DB
  });

  try {
    // 3. Verify Admin, Client Role, Geography, Discom
    const [[adminUser]] = await db.query("SELECT id FROM users WHERE id = 1 AND status = 'active'");
    if (!adminUser) throw new Error('Root Admin (id=1) not found in users table!');

    const [[clientRole]] = await db.query("SELECT id FROM roles WHERE code = 'CLIENT'");
    if (!clientRole) throw new Error('CLIENT role not found in roles table!');

    const [[stateRow]] = await db.query("SELECT id FROM geographic_states WHERE id = 29");
    const [[districtRow]] = await db.query("SELECT id FROM geographic_districts WHERE id = 162");
    const [[discomRow]] = await db.query("SELECT id FROM discoms WHERE id = 1");

    const stateId = stateRow ? stateRow.id : 29;
    const districtId = districtRow ? districtRow.id : 162;
    const discomId = discomRow ? discomRow.id : 1;

    console.log(`\n2. Target Master IDs: State=${stateId} (Rajasthan), District=${districtId} (Sawai Madhopur), Discom=${discomId} (JVVNL), ClientRole=${clientRole.id}`);

    // Pre-hash default client password '12345678'
    console.log('   Pre-hashing default client password "12345678"...');
    const passwordHash = await bcrypt.hash('12345678', 12);
    const defaultPasswordShow = '12345678';

    // 4. Track existing users by phone
    const [existingUsers] = await db.query("SELECT id, phone FROM users WHERE deleted_at IS NULL");
    const phoneToUserId = new Map();
    existingUsers.forEach(u => phoneToUserId.set(u.phone, u.id));

    // Disable foreign key checks for optimal insertion
    await db.query('SET FOREIGN_KEY_CHECKS = 0');

    let createdUsersCount = 0;
    let reusedUsersCount = 0;
    let createdLeadsCount = 0;
    let createdProgressCount = 0;

    console.log('\n3. Processing records and inserting into database...');
    const startTime = Date.now();

    for (let i = 0; i < records.length; i++) {
      const r = records[i];

      // A. Create or get user account
      let clientId = phoneToUserId.get(r.phone);
      if (!clientId) {
        const userPublicId = crypto.randomUUID();
        const [userRes] = await db.query(`
          INSERT INTO users (
            public_id, legacy_unique_id, parent_id, role_id, name, phone,
            password_hash, password_show, status, verification_status, is_verified,
            created_by, created_at, updated_at, legacy_data
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'unverified', 0, ?, NOW(), NOW(), ?)
        `, [
          userPublicId,
          r.phone,
          adminUser.id,
          clientRole.id,
          r.name,
          r.phone,
          passwordHash,
          defaultPasswordShow,
          adminUser.id,
          JSON.stringify({ lead_id: 0, s_no: r.sNo, father_name: r.fatherName || null })
        ]);

        clientId = userRes.insertId;
        phoneToUserId.set(r.phone, clientId);
        createdUsersCount++;

        // Insert user_profile
        await db.query(`
          INSERT INTO user_profiles (
            user_id, username, profile_photo, personal_details, employment_details, business_details, geography, updated_at
          ) VALUES (?, ?, NULL, ?, JSON_OBJECT(), JSON_OBJECT(), ?, NOW())
        `, [
          clientId,
          r.phone,
          JSON.stringify({
            address: r.address || null,
            father_name: r.fatherName || null,
            consumer_no: r.consumerNo || null
          }),
          JSON.stringify({
            stateIds: [stateId],
            districtIds: [districtId],
            cityIds: []
          })
        ]);
      } else {
        reusedUsersCount++;
      }

      // B. Construct extra metadata for legacy_data
      const extraMetadata = {
        s_no: r.sNo,
        zone: r.zone,
        circle: r.circle,
        division: r.division,
        sub_division: r.subDivision,
        feeder_name: r.feederName,
        father_name: r.fatherName,
        consumer_no: r.consumerNo,
        roof_area_sqft: r.roofArea,
        roof_ownership: r.roofOwnership,
        registered_under_mrc: r.mrcRegistered,
        consent_registration_no: r.consentRegNo,
        avg_consumption_2024_25: r.avgConsumption,
        scheme: 'ULA Modal - 1.1 KW RTS'
      };

      // C. Insert lead into `leads`
      const leadPublicId = crypto.randomUUID();
      const [leadRes] = await db.query(`
        INSERT INTO leads (
          public_id, name, father_name, phone, lead_owner_id, added_by, client_id, conversion_status,
          state_id, district_id, city_id, join_as,
          consumer_no, application_number, sanctioned_load, applied_capacity,
          address, sub_district, zone, circle, division, feeder_name,
          roof_area_sqft, roof_ownership, registered_under_mrc,
          discom_id, latitude, longitude,
          approval_status, lifecycle_status, created_at, updated_at, legacy_data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'lead', ?, ?, NULL, 'Lead', ?, ?, ?, '1.10', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 'open', NOW(), NOW(), ?)
      `, [
        leadPublicId,
        r.name,
        r.fatherName || null,
        r.phone,
        adminUser.id,
        adminUser.id,
        clientId,
        stateId,
        districtId,
        r.consumerNo || null,
        r.consentRegNo || null,
        r.sanctionedLoad || null,
        r.address || null,
        r.subDivision || null,
        r.zone || null,
        r.circle || null,
        r.division || null,
        r.feederName || null,
        r.roofArea || null,
        r.roofOwnership || null,
        r.mrcRegistered || null,
        discomId,
        r.lat,
        r.lng,
        JSON.stringify(extraMetadata)
      ]);

      const leadId = leadRes.insertId;
      createdLeadsCount++;

      // D. Initialize 11 Workflow Stages (all 'pending')
      for (const stageKey of WORKFLOW_STAGES) {
        await db.query(`
          INSERT INTO lead_workflow_progress (lead_id, stage_key, status, created_at, updated_at)
          VALUES (?, ?, 'pending', NOW(), NOW())
          ON DUPLICATE KEY UPDATE updated_at = NOW()
        `, [leadId, stageKey]);
        createdProgressCount++;
      }

      // E. Initialize lead_qualified_profiles
      await db.query(`
        INSERT INTO lead_qualified_profiles (
          lead_id, sub_division, sanctioned_load, approved_capacity, application_number, created_at, updated_at
        ) VALUES (?, ?, ?, '1.10', ?, NOW(), NOW())
        ON DUPLICATE KEY UPDATE updated_at = NOW()
      `, [leadId, r.subDivision || null, r.sanctionedLoad || null, r.consentRegNo || null]);

      // F. Initialize lead_document_profiles
      await db.query(`
        INSERT INTO lead_document_profiles (
          lead_id, electricity_number, created_at, updated_at
        ) VALUES (?, ?, NOW(), NOW())
        ON DUPLICATE KEY UPDATE updated_at = NOW()
      `, [leadId, r.consumerNo || null]);

      // G. Update users.legacy_data with the primary lead_id
      await db.query(`
        UPDATE users 
        SET legacy_data = JSON_SET(COALESCE(legacy_data, '{}'), '$.lead_id', ?)
        WHERE id = ? AND (legacy_data->>'$.lead_id' IS NULL OR legacy_data->>'$.lead_id' = '0')
      `, [leadId, clientId]);

      if ((i + 1) % 50 === 0 || i === records.length - 1) {
        console.log(`   Processed ${i + 1}/${records.length} records... (${createdLeadsCount} leads, ${createdUsersCount} users)`);
      }
    }

    await db.query('SET FOREIGN_KEY_CHECKS = 1');
    const elapsedSeconds = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\nImport completed in ${elapsedSeconds} seconds.`);

    // 5. Verification Check
    console.log('\n=== VERIFICATION SUMMARY ===');
    const [[{ totalLeads }]] = await db.query('SELECT COUNT(*) as totalLeads FROM leads');
    const [[{ totalUsers }]] = await db.query('SELECT COUNT(*) as totalUsers FROM users');
    const [[{ clientUsers }]] = await db.query("SELECT COUNT(*) as clientUsers FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'CLIENT'");
    const [[{ totalProgress }]] = await db.query('SELECT COUNT(*) as totalProgress FROM lead_workflow_progress');
    const [[{ totalQualified }]] = await db.query('SELECT COUNT(*) as totalQualified FROM lead_qualified_profiles');
    const [[{ totalDocProfiles }]] = await db.query('SELECT COUNT(*) as totalDocProfiles FROM lead_document_profiles');

    console.table([
      { Metric: 'Total Leads in DB', Value: totalLeads },
      { Metric: 'Total Users in DB', Value: totalUsers },
      { Metric: 'Client Users Created', Value: clientUsers },
      { Metric: 'Workflow Progress Rows (524 * 11)', Value: totalProgress },
      { Metric: 'Qualified Profile Rows', Value: totalQualified },
      { Metric: 'Document Profile Rows', Value: totalDocProfiles },
      { Metric: 'Reused Phone Accounts', Value: reusedUsersCount }
    ]);

    // Sample created lead check
    const [sampleLeads] = await db.query(`
      SELECT l.id, l.name, l.phone, l.consumer_no, l.address, l.applied_capacity, l.approval_status, u.name as client_name, u.phone as client_phone
      FROM leads l
      JOIN users u ON u.id = l.client_id
      ORDER BY l.id ASC
      LIMIT 5
    `);
    console.log('\nFirst 5 imported leads with client accounts:');
    console.table(sampleLeads);

  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error('Fatal error during import:', err);
  process.exit(1);
});
