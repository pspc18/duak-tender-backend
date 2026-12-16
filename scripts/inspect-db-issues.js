const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

async function inspectAllTables() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
  });

  const [tables] = await db.query("SHOW TABLES FROM duak_node");
  const tableNames = tables.map(r => Object.values(r)[0]);

  console.log(`Checking ${tableNames.length} tables in duak_node for id = 0 or missing primary key...`);

  const issues = [];
  for (const t of tableNames) {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM duak_node.\`${t}\``);
      const hasId = cols.find(c => c.Field === 'id');
      const hasPK = cols.find(c => c.Key === 'PRI');
      
      if (!hasPK) {
        issues.push({ table: t, issue: 'No PRIMARY KEY' });
      }

      if (hasId) {
        const [zeroRows] = await db.query(`SELECT COUNT(*) as cnt FROM duak_node.\`${t}\` WHERE \`id\` = 0`);
        if (zeroRows[0].cnt > 0) {
          issues.push({ table: t, issue: `Contains ${zeroRows[0].cnt} rows with id = 0` });
        }
      }
    } catch (e) {
      issues.push({ table: t, issue: e.message });
    }
  }

  console.log('Issues found:');
  console.table(issues);

  // Check system_notifications specifically
  const [notifCols] = await db.query("SHOW COLUMNS FROM duak_node.system_notifications");
  console.log('\nsystem_notifications columns:');
  console.table(notifCols.map(c => ({ Field: c.Field, Type: c.Type, Key: c.Key, Extra: c.Extra })));

  const [notifData] = await db.query("SELECT * FROM duak_node.system_notifications");
  console.log(`\nsystem_notifications rows (${notifData.length}):`);
  console.table(notifData);

  await db.end();
}

inspectAllTables().catch(console.error);
