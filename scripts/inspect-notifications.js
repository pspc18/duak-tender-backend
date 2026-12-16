const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

async function inspect() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
  });

  const [createTable] = await db.query('SHOW CREATE TABLE duak_node.system_notifications');
  console.log(createTable[0]['Create Table']);

  const [count] = await db.query('SELECT count(*) as count FROM duak_node.system_notifications');
  console.log('Count in duak_node.system_notifications:', count[0].count);

  await db.end();
}

inspect().catch(console.error);
