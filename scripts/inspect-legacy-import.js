const mysql = require('mysql2/promise');
require('dotenv').config();

(async () => {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: 'information_schema',
  });
  const [tables] = await db.query(
    `SELECT table_name, table_rows FROM tables WHERE table_schema = 'duak_import_20260831' ORDER BY table_rows DESC`,
  );
  console.log(JSON.stringify({ tableCount: tables.length, top: tables.slice(0, 20) }, null, 2));
  await db.end();
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
