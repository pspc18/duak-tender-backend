require('dotenv').config();
const mysql = require('mysql2/promise');

(async () => {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
  });
  const counts = {};
  for (const table of ['users','user_profiles','user_documents','leads','lead_workflow_progress','lead_documents','lead_payments','lead_conversion_requests','tickets','ticket_status_history','system_notifications']) {
    counts[table] = (await db.query(`SELECT COUNT(*) count FROM \`${table}\``))[0][0].count;
  }
  const checks = {};
  checks.leadsWithoutOwner = (await db.query('SELECT COUNT(*) count FROM leads l LEFT JOIN users u ON u.id=l.lead_owner_id WHERE l.lead_owner_id IS NOT NULL AND u.id IS NULL'))[0][0].count;
  checks.progressWithoutLead = (await db.query('SELECT COUNT(*) count FROM lead_workflow_progress p LEFT JOIN leads l ON l.id=p.lead_id WHERE l.id IS NULL'))[0][0].count;
  checks.documentsWithoutLead = (await db.query('SELECT COUNT(*) count FROM lead_documents d LEFT JOIN leads l ON l.id=d.lead_id WHERE l.id IS NULL'))[0][0].count;
  checks.paymentsWithoutLead = (await db.query('SELECT COUNT(*) count FROM lead_payments p LEFT JOIN leads l ON l.id=p.lead_id WHERE l.id IS NULL'))[0][0].count;
  checks.usersWithoutProfile = (await db.query('SELECT COUNT(*) count FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE p.user_id IS NULL'))[0][0].count;
  const [leadBuckets] = await db.query('SELECT lifecycle_status,conversion_status,COUNT(*) count FROM leads WHERE deleted_at IS NULL GROUP BY lifecycle_status,conversion_status ORDER BY lifecycle_status,conversion_status');
  console.log(JSON.stringify({ counts, checks, leadBuckets }, null, 2));
  await db.end();
})().catch((error) => { console.error(error); process.exit(1); });
