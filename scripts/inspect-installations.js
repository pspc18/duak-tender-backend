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

  const [progressCount] = await db.query(`
    SELECT status, COUNT(*) as count 
    FROM duak_node.lead_workflow_progress 
    WHERE stage_key = 'installation' 
    GROUP BY status
  `);
  console.log('Installation stage statuses in lead_workflow_progress:');
  console.table(progressCount);

  const [totalLeads] = await db.query('SELECT COUNT(*) as total FROM duak_node.leads');
  console.log('Total leads in duak_node:', totalLeads[0].total);

  const [leadsWithProgress] = await db.query(`
    SELECT COUNT(DISTINCT lead_id) as total 
    FROM duak_node.lead_workflow_progress 
    WHERE stage_key = 'installation'
  `);
  console.log('Leads with installation stage entry:', leadsWithProgress[0].total);

  const [instRows] = await db.query('SELECT COUNT(*) as total FROM duak_node.lead_installation_details');
  console.log('Total rows in lead_installation_details:', instRows[0].total);

  const [instSample] = await db.query(`
    SELECT id, lead_id, installation_date, inverter_manufacturer, inverter_capacity, inverter_quantity,
           pv_manufacturer, pv_capacity, pv_quantity,
           panel_serial_photos, inverter_serial_photos, meter_serial_photos
    FROM duak_node.lead_installation_details 
    WHERE panel_serial_photos IS NOT NULL OR inverter_serial_photos IS NOT NULL 
    LIMIT 5
  `);
  console.log('lead_installation_details sample with serial photos:', instSample);

  // Check leads with installation_date
  const [leadsWithInstallDate] = await db.query('SELECT COUNT(*) as total FROM duak_node.leads WHERE installation_date IS NOT NULL');
  console.log('Leads with installation_date NOT NULL:', leadsWithInstallDate[0].total);

  // Check product_serials assigned to any lead
  const [assignedSerials] = await db.query('SELECT COUNT(*) as total FROM duak_node.product_serials WHERE lead_id IS NOT NULL');
  console.log('Product serials assigned to lead_id:', assignedSerials[0].total);

  // Check mobile Compatibility or other tables for serial mappings
  const [tables] = await db.query("SHOW TABLES FROM duak_node LIKE '%serial%'");
  console.log('Tables like serial:', tables);

  await db.end();
}

check().catch(console.error);
