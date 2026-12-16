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

  // Check lead_documents for installation
  const [installDocs] = await db.query("SELECT category_key, count(*) as count FROM duak_node.lead_documents WHERE stage_key = 'installation' GROUP BY category_key");
  console.log('Lead documents for installation stage:', installDocs);

  // Check if any invoice_item_serials exist
  const [invSerials] = await db.query("SELECT count(*) as count FROM duak_node.invoice_item_serials");
  console.log('invoice_item_serials count:', invSerials[0].count);

  // Check if any credit_note_serials exist
  const [cnSerials] = await db.query("SELECT count(*) as count FROM duak_node.credit_note_serials");
  console.log('credit_note_serials count:', cnSerials[0].count);

  // Check if any product_serials have lead_id or non in_stock status
  const [serialsCheck] = await db.query("SELECT status, count(*) as count, count(lead_id) as with_lead FROM duak_node.product_serials GROUP BY status");
  console.log('product_serials status & lead check:', serialsCheck);

  // Check legacy_data in leads for any serial fields
  const [legacyWithSerials] = await db.query(`
    SELECT id, legacy_data 
    FROM duak_node.leads 
    WHERE legacy_data LIKE '%serial%'
  `);
  console.log('Leads with serial in legacy_data:', legacyWithSerials.length);
  if (legacyWithSerials.length > 0) {
    for (const r of legacyWithSerials.slice(0, 5)) {
      const data = typeof r.legacy_data === 'string' ? JSON.parse(r.legacy_data) : r.legacy_data;
      const serialKeys = Object.entries(data).filter(([k, v]) => k.includes('serial') || String(v).includes('serial'));
      console.log(`Lead ${r.id} serial keys:`, serialKeys);
    }
  }

  // Check all columns of leads table to see if any column has serial
  const [leadCols] = await db.query("DESCRIBE duak_node.leads");
  const serialCols = leadCols.filter(c => c.Field.includes('serial'));
  console.log('Columns in leads table with "serial":', serialCols);

  await db.end();
}

check().catch(console.error);
