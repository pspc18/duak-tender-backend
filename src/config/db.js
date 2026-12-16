const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: '+05:30',
  decimalNumbers: true,
  dateStrings: ['DATE'],
});

// Ensure all database queries and timestamps use Indian Standard Time (IST / UTC+05:30)
pool.on('connection', (connection) => {
  connection.query("SET time_zone = '+05:30'");
});

module.exports = pool;


