const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

async function check() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
  });

  // Check legacy_data in leads
  const [legacySamples] = await db.query(`
    SELECT id, legacy_data 
    FROM duak_node.leads 
    WHERE legacy_data LIKE '%serial%' OR legacy_data LIKE '%inverter%' OR legacy_data LIKE '%panel%'
    LIMIT 10
  `);
  console.log(`Leads with serial/inverter/panel in legacy_data: ${legacySamples.length}`);
  if (legacySamples.length > 0) {
    console.log('Sample keys in legacy_data:');
    for (const s of legacySamples.slice(0, 3)) {
      try {
        const obj = typeof s.legacy_data === 'string' ? JSON.parse(s.legacy_data) : s.legacy_data;
        console.log(`Lead ${s.id}:`, Object.keys(obj).filter(k => k.includes('serial') || k.includes('inverter') || k.includes('panel') || k.includes('install')));
      } catch (e) {}
    }
  }

  // Check lead_installation_details
  const [instDetails] = await db.query("SELECT * FROM duak_node.lead_installation_details");
  console.log('\nAll rows in lead_installation_details:');
  console.log(instDetails);

  // Check live dump source tables for installation or serials
  const [liveTables] = await db.query("SHOW TABLES FROM duak_import_live LIKE '%install%'");
  console.log('\nLive dump tables like install:', liveTables);

  // Check product_serials where lead_id is not null
  const [assignedSerials] = await db.query("SELECT count(*) as count FROM duak_node.product_serials WHERE lead_id IS NOT NULL");
  console.log('\nproduct_serials with lead_id NOT NULL:', assignedSerials[0].count);

  await db.end();
}

check().catch(console.error);
