const fs = require('fs');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');
require('dotenv').config();

const SOURCE_DATABASE = 'duak_import_20260831';
const DUMP_PATH = 'C:\\Users\\pspc1\\Downloads\\duak_old.sql';

async function main() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  await connection.query(
    `CREATE DATABASE IF NOT EXISTS \`${SOURCE_DATABASE}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await connection.end();

  const args = ['exec', '-i', 'mysql57', 'mysql'];
  if (process.env.DB_USER) args.push(`-u${process.env.DB_USER}`);
  if (process.env.DB_PASSWORD) args.push(`-p${process.env.DB_PASSWORD}`);
  args.push('--default-character-set=utf8mb4', SOURCE_DATABASE);

  const child = spawn('docker', args, { stdio: ['pipe', 'inherit', 'inherit'] });
  fs.createReadStream(DUMP_PATH).pipe(child.stdin);
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`mysql import exited with ${code}`))));
  });
  console.log(`Imported ${DUMP_PATH} into ${SOURCE_DATABASE}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
