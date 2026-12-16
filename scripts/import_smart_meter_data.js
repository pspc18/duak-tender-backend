const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const EXTRACTED_JSON_PATH = 'C:/Users/pspc1/.gemini/antigravity/brain/ef26853c-d568-4ce2-b68b-3585741aa22b/scratch/extracted_smart_meter.json';

function cleanAddress(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s || s.toLowerCase() === 'null') return null;
  if (/^null/i.test(s)) {
    s = s.replace(/^null\s*/i, '').trim();
    // Remove unmatched trailing parenthesis from strings like "nullAEN_OM_CHOUTH_KA_BARWADA)"
    if (s.endsWith(')') && !s.includes('(')) {
      s = s.slice(0, -1).trim();
    }
  }
  return s || null;
}

async function main() {
  const rawJson = JSON.parse(fs.readFileSync(EXTRACTED_JSON_PATH, 'utf8'));
  const rows = rawJson.Sheet1 || [];
  if (rows.length < 2) throw new Error('No data rows found in extracted Smart Meter file');

  const header = rows[0];
  const body = rows.slice(1);
  console.log('Loaded Smart Meter rows:', body.length, '| Header:', header);

  const excelByConsumer = new Map();
  for (const r of body) {
    const consumerNo = String(r[0] ?? '').trim();
    if (!consumerNo) continue;
    excelByConsumer.set(consumerNo, {
      consumerNo,
      feederNameRaw: String(r[1] ?? '').trim(),
      feederName: String(r[1] ?? '').trim().toUpperCase(),
      consumerName: String(r[2] ?? '').trim(),
      mobileNumber: String(r[3] ?? '').replace(/\D/g, '').slice(-10),
      address: cleanAddress(r[4]),
      newMeterNo: String(r[5] ?? '').trim() || null,
      latitude: r[6] !== null && r[6] !== undefined && String(r[6]).trim() !== '' && !isNaN(Number(r[6]))
        ? Number(Number(r[6]).toFixed(8))
        : null,
      longitude: r[7] !== null && r[7] !== undefined && String(r[7]).trim() !== '' && !isNaN(Number(r[7]))
        ? Number(Number(r[7]).toFixed(8))
        : null,
    });
  }

  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    database: process.env.DB_NAME || 'duak_node',
  });

  try {
    await db.beginTransaction();

    // 1. Verify Duak Admin (id=1) and SUPERVISOR ('Feeder') role
    const [[adminUser]] = await db.query(
      "SELECT u.id, u.name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = 1 AND r.code = 'ADMIN' AND u.deleted_at IS NULL"
    );
    if (!adminUser) throw new Error('Duak Admin (id=1) not found');

    const [[supervisorRole]] = await db.query(
      "SELECT id, code, name FROM roles WHERE code = 'SUPERVISOR'"
    );
    if (!supervisorRole) throw new Error('SUPERVISOR (Feeder) role not found');

    console.log(`Target Parent: ${adminUser.name} (id=${adminUser.id}) | Target Role: ${supervisorRole.name} (${supervisorRole.code}, id=${supervisorRole.id})`);

    // 2. Fetch all active leads and match by consumer_no
    const [allLeads] = await db.query(
      'SELECT id, consumer_no, name, phone, address, feeder_name, new_meter_no, latitude, longitude, supervisor_id, legacy_data FROM leads WHERE deleted_at IS NULL FOR UPDATE'
    );

    const matchedPairs = [];
    for (const lead of allLeads) {
      const cno = String(lead.consumer_no ?? '').trim();
      if (!cno) continue;
      const ex = excelByConsumer.get(cno);
      if (ex) {
        matchedPairs.push({ lead, ex });
      }
    }

    const skippedExcelCount = excelByConsumer.size - matchedPairs.length;
    console.log(`Matched DB leads: ${matchedPairs.length} | Unmatched Excel rows skipped: ${skippedExcelCount}`);

    // 3. Collect distinct Feeder Names from the 278 matched leads
    const distinctFeeders = Array.from(
      new Set(matchedPairs.map((p) => p.ex.feederName).filter(Boolean))
    ).sort();
    console.log('Distinct Feeders to ensure as SUPERVISOR users:', distinctFeeders);

    // Track used phones, emails, usernames to prevent collisions
    const [existingUsers] = await db.query('SELECT id, name, email, phone, role_id, parent_id, deleted_at FROM users');
    const [existingProfiles] = await db.query('SELECT user_id, username FROM user_profiles');
    const usedPhones = new Set(existingUsers.map((u) => String(u.phone || '').trim()).filter(Boolean));
    const usedEmails = new Set(existingUsers.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean));
    const usedUsernames = new Set(existingProfiles.map((p) => String(p.username || '').trim().toLowerCase()).filter(Boolean));

    const defaultPassword = '12345678';
    const passwordHash = await bcrypt.hash(defaultPassword, 12);

    let phoneSeed = 9000000101;
    const nextAvailablePhone = () => {
      while (usedPhones.has(String(phoneSeed))) phoneSeed++;
      const p = String(phoneSeed);
      usedPhones.add(p);
      phoneSeed++;
      return p;
    };

    const feederUserMap = new Map(); // feederName (UPPER) -> { id, name, phone, email, username, created }

    for (const feederName of distinctFeeders) {
      // Check if an active SUPERVISOR user with this name already exists
      const existingSup = existingUsers.find(
        (u) =>
          !u.deleted_at &&
          Number(u.role_id) === Number(supervisorRole.id) &&
          String(u.name || '').trim().toUpperCase() === feederName
      );

      if (existingSup) {
        // Ensure parent_id is Admin (1) as requested
        if (Number(existingSup.parent_id) !== Number(adminUser.id)) {
          await db.query('UPDATE users SET parent_id = ?, status = "active", verification_status = "verified", is_verified = 1 WHERE id = ?', [
            adminUser.id,
            existingSup.id,
          ]);
        }
        const prof = existingProfiles.find((p) => Number(p.user_id) === Number(existingSup.id));
        feederUserMap.set(feederName, {
          id: existingSup.id,
          name: existingSup.name,
          phone: existingSup.phone,
          email: existingSup.email,
          username: prof?.username || existingSup.name,
          created: false,
        });
        continue;
      }

      const slug = feederName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      let email = `feeder_${slug}@duak.in`;
      let emailSuffix = 1;
      while (usedEmails.has(email.toLowerCase())) {
        email = `feeder_${slug}_${emailSuffix++}@duak.in`;
      }
      usedEmails.add(email.toLowerCase());

      let username = feederName;
      let uSuffix = 1;
      while (usedUsernames.has(username.toLowerCase())) {
        username = `${feederName}_${uSuffix++}`;
      }
      usedUsernames.add(username.toLowerCase());

      const phone = nextAvailablePhone();

      const [insUser] = await db.query(
        `INSERT INTO users (
          public_id, legacy_unique_id, parent_id, role_id, name, email, phone,
          password_hash, password_show, status, verification_status, is_verified,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'verified', 1, ?, NOW(), NOW())`,
        [
          crypto.randomUUID(),
          phone,
          adminUser.id,
          supervisorRole.id,
          feederName,
          email,
          phone,
          passwordHash,
          defaultPassword,
          adminUser.id,
        ]
      );

      const newUserId = insUser.insertId;

      await db.query(
        `INSERT INTO user_profiles (
          user_id, username, personal_details, employment_details, business_details, geography, updated_at
        ) VALUES (?, ?, ?, JSON_OBJECT(), ?, ?, NOW())`,
        [
          newUserId,
          username,
          JSON.stringify({ feeder_name: feederName }),
          JSON.stringify({ uniqueId: phone, firmName: feederName }),
          JSON.stringify({ stateIds: [29], districtIds: [162], cityIds: [] }),
        ]
      );

      await db.query(
        `INSERT INTO profile_status_histories (user_id, status, admin_message, updated_by, created_at)
         VALUES (?, 'verified', 'Created Feeder user from Smart Meter Excel import', ?, NOW())`,
        [newUserId, adminUser.id]
      );

      feederUserMap.set(feederName, {
        id: newUserId,
        name: feederName,
        phone,
        email,
        username,
        created: true,
      });
    }

    console.log('\n=== FEEDER SUPERVISOR USERS ===');
    console.table(Array.from(feederUserMap.values()));

    // 4. Update all 278 matched leads and assign respective Feeder supervisor user
    let updatedLeadsCount = 0;
    let assignedLeadsCount = 0;

    for (const { lead, ex } of matchedPairs) {
      const feederUser = ex.feederName ? feederUserMap.get(ex.feederName) : null;
      const supervisorId = feederUser ? feederUser.id : lead.supervisor_id;

      let legacyObj = {};
      if (lead.legacy_data) {
        try {
          legacyObj = typeof lead.legacy_data === 'string' ? JSON.parse(lead.legacy_data) : { ...lead.legacy_data };
        } catch (_) {
          legacyObj = {};
        }
      }
      legacyObj.smart_meter_sync = {
        synced_at: new Date().toISOString(),
        previous_phone: lead.phone || null,
        feeder_name: ex.feederName || null,
        new_meter_no: ex.newMeterNo || null,
        latitude: ex.latitude,
        longitude: ex.longitude,
      };

      const nextName = ex.consumerName || lead.name;
      const nextPhone = ex.mobileNumber && ex.mobileNumber.length === 10 ? ex.mobileNumber : lead.phone;
      const nextAddress = ex.address !== null ? ex.address : lead.address;
      const nextFeeder = ex.feederName || lead.feeder_name;
      const nextNewMeter = ex.newMeterNo || lead.new_meter_no;
      const nextLat = ex.latitude !== null ? ex.latitude : lead.latitude;
      const nextLng = ex.longitude !== null ? ex.longitude : lead.longitude;

      await db.query(
        `UPDATE leads
         SET feeder_name = ?,
             name = ?,
             phone = ?,
             address = ?,
             new_meter_no = ?,
             latitude = ?,
             longitude = ?,
             supervisor_id = ?,
             legacy_data = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [
          nextFeeder,
          nextName,
          nextPhone,
          nextAddress,
          nextNewMeter,
          nextLat,
          nextLng,
          supervisorId,
          JSON.stringify(legacyObj),
          lead.id,
        ]
      );
      updatedLeadsCount++;

      // Sync coordinates to lead_installation_details if row exists and lat/lng empty
      if (nextLat !== null && nextLng !== null) {
        await db.query(
          `UPDATE lead_installation_details
           SET latitude = COALESCE(latitude, ?),
               longitude = COALESCE(longitude, ?)
           WHERE lead_id = ?`,
          [nextLat, nextLng, lead.id]
        );
      }

      if (feederUser) {
        // Assign in lead_assignments (hierarchy multi-assignment table)
        await db.query(
          `INSERT INTO lead_assignments (lead_id, user_id, assigned_by_id, note)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE assigned_by_id = VALUES(assigned_by_id), note = VALUES(note)`,
          [lead.id, feederUser.id, adminUser.id, 'Smart Meter Feeder assigned']
        );

        // Log in lead_assignment_history if changed
        if (Number(lead.supervisor_id) !== Number(feederUser.id)) {
          await db.query(
            `INSERT INTO lead_assignment_history (lead_id, assigned_to_id, assigned_by_id, previous_assigned_to_id, note)
             VALUES (?, ?, ?, ?, ?)`,
            [
              lead.id,
              feederUser.id,
              adminUser.id,
              lead.supervisor_id || null,
              `[Feeder Assignment] Assigned to Feeder ${feederUser.name} via Smart Meter Excel`,
            ]
          );
        }
        assignedLeadsCount++;
      }
    }

    await db.commit();
    console.log(`\nSUCCESS: Updated ${updatedLeadsCount} matched leads & assigned ${assignedLeadsCount} leads to their Feeder users. Skipped ${skippedExcelCount} unmatched Excel rows.`);

    // 5. Verification summary per feeder
    const [summary] = await db.query(
      `SELECT u.id AS feeder_user_id, u.name AS feeder_name, u.parent_id, u.phone, u.email, up.username,
              COUNT(l.id) AS assigned_leads_count
       FROM users u
       JOIN roles r ON r.id = u.role_id AND r.code = 'SUPERVISOR'
       LEFT JOIN user_profiles up ON up.user_id = u.id
       LEFT JOIN leads l ON l.supervisor_id = u.id AND l.deleted_at IS NULL
       WHERE u.deleted_at IS NULL
       GROUP BY u.id, u.name, u.parent_id, u.phone, u.email, up.username
       ORDER BY assigned_leads_count DESC, u.id ASC`
    );
    console.log('\n=== VERIFICATION: FEEDER USERS & ASSIGNED LEAD COUNTS ===');
    console.table(summary);

    const [sampleUpdated] = await db.query(
      `SELECT l.id, l.consumer_no, l.new_meter_no, l.name, l.phone, l.feeder_name, l.supervisor_id, u.name AS supervisor_user_name, l.latitude, l.longitude, LEFT(l.address, 35) AS addr_preview
       FROM leads l
       JOIN users u ON u.id = l.supervisor_id
       WHERE l.new_meter_no IS NOT NULL
       ORDER BY l.id ASC
       LIMIT 6`
    );
    console.log('\n=== SAMPLE UPDATED LEADS ===');
    console.table(sampleUpdated);
  } catch (err) {
    await db.rollback();
    throw err;
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error('Fatal error in import_smart_meter_data:', err);
  process.exit(1);
});
