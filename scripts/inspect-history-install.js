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

  const [histRows] = await db.query("SELECT COUNT(*) as count FROM duak_node.lead_workflow_history WHERE stage_key = 'installation'");
  console.log('lead_workflow_history entries for installation:', histRows[0].count);

  const [histSample] = await db.query("SELECT * FROM duak_node.lead_workflow_history WHERE stage_key = 'installation' LIMIT 5");
  console.log('Sample installation history:', histSample);

  await db.end();
}

check().catch(console.error);
