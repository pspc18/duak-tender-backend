require('dotenv').config();
const pool = require('../src/config/db');

async function migrate() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS mobile_carts (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, client_id BIGINT UNSIGNED NOT NULL,
      product_id INT UNSIGNED NOT NULL, qty INT UNSIGNED NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY mobile_cart_client_product (client_id,product_id),
      FOREIGN KEY (client_id) REFERENCES users(id), FOREIGN KEY (product_id) REFERENCES products(id))`,
    `CREATE TABLE IF NOT EXISTS mobile_fcm_tokens (
      user_id BIGINT UNSIGNED PRIMARY KEY, token TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id))`,
    `CREATE TABLE IF NOT EXISTS mobile_otp_challenges (
      user_id BIGINT UNSIGNED PRIMARY KEY, otp_hash CHAR(64) NOT NULL, expires_at DATETIME NOT NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0, used_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id))`,
  ];
  for (const sql of statements) await pool.query(sql);
  console.log('Mobile compatibility tables are ready.');
}
if (require.main === module) migrate().then(()=>pool.end()).catch(async error=>{console.error(error.message);await pool.end();process.exitCode=1;});
module.exports = migrate;
