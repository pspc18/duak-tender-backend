const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

async function verify() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
  });

  // Check 5 sample leads
  const [sampleLeads] = await db.query('SELECT id, name FROM duak_node.leads LIMIT 5');
  console.log('Sample Leads Installation Stage:');
  for (const l of sampleLeads) {
    const [prog] = await db.query(
      "SELECT stage_key, status, completed_at FROM duak_node.lead_workflow_progress WHERE lead_id = ? AND stage_key = 'installation'",
      [l.id]
    );
    console.log(`Lead ${l.id} (${l.name}):`, prog[0]);
  }

  // Check total installation stage statuses count
  const [totalCheck] = await db.query(
    "SELECT status, count(*) as count FROM duak_node.lead_workflow_progress WHERE stage_key = 'installation' GROUP BY status"
  );
  console.log('\nAll installation stage statuses count in DB:');
  console.table(totalCheck);

  // Check if any product serial is tied to a lead
  const [serialsCheck] = await db.query(
    "SELECT count(*) as count FROM duak_node.product_serials WHERE lead_id IS NOT NULL"
  );
  console.log('Product serials assigned to any lead:', serialsCheck[0].count);

  await db.end();
}

verify().catch(console.error);
