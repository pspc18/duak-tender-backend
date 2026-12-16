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

  const [cats] = await db.query('SELECT id, name, code, is_active FROM duak_node.product_categories');
  console.log('Categories in duak_node:');
  console.table(cats);

  const [prods] = await db.query('SELECT id, name, category_id, qty, watt_capacity, brand, model_no FROM duak_node.products');
  console.log('\nProducts in duak_node:');
  console.table(prods);

  const [serialSummary] = await db.query(`
    SELECT 
      product_id,
      category_id,
      status,
      current_owner_id,
      current_owner_role_id,
      COUNT(*) as total_serials,
      COUNT(lead_id) as serials_with_lead
    FROM duak_node.product_serials
    GROUP BY product_id, category_id, status, current_owner_id, current_owner_role_id
  `);
  console.log('\nProduct Serials Grouped Summary:');
  console.table(serialSummary);

  const [stockSummary] = await db.query(`
    SELECT s.user_id, u.name as user_name, s.product_id, p.name as product_name, s.quantity
    FROM duak_node.user_product_stock s
    JOIN duak_node.users u ON u.id = s.user_id
    JOIN duak_node.products p ON p.id = s.product_id
  `);
  console.log('\nUser Product Stock (Admin Stock):');
  console.table(stockSummary);

  const [totalSerials] = await db.query('SELECT count(*) as total FROM duak_node.product_serials');
  console.log('\nTotal serials in duak_node:', totalSerials[0].total);

  await db.end();
}

main().catch(console.error);
