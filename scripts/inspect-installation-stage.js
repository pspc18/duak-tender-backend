const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
  });

  const [allTables] = await db.query("SHOW TABLES FROM duak_node");
  const tableNames = allTables.map(r => Object.values(r)[0]);

  console.log('Tables containing stage / lead / install / workflow:');
  const matchedTables = tableNames.filter(t => 
    t.includes('stage') || t.includes('lead') || t.includes('install') || t.includes('workflow')
  );
  console.log(matchedTables);

  // Check columns of leads table
  const [leadCols] = await db.query("DESCRIBE duak_node.leads");
  const installLeadCols = leadCols.filter(c => 
    c.Field.includes('install') || c.Field.includes('serial') || c.Field.includes('stage')
  );
  console.log('\nLeads columns related to install/stage/serial:');
  console.table(installLeadCols);

  // Check any stages table
  for (const t of matchedTables) {
    if (t.includes('stage') || t.includes('install')) {
      const [cols] = await db.query(`DESCRIBE duak_node.\`${t}\``);
      console.log(`\nColumns for table ${t}:`);
      console.table(cols.map(c => ({ Field: c.Field, Type: c.Type, Null: c.Null })));
    }
  }

  await db.end();
}

main().catch(console.error);
