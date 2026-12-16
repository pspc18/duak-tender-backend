// Check / repair tables whose `id` lost AUTO_INCREMENT (error: "Field 'id' doesn't have a default value").
//   node scripts/repair_auto_increment.js            → only shows what would change
//   node scripts/repair_auto_increment.js --confirm  → applies the fix
// (The backend also applies this automatically when it starts.)
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const pool = require('../src/config/db');
const { repairAutoIncrement, repairTablePreferences } = require('../src/services/schemaRepair');

(async () => {
  const confirm = process.argv.includes('--confirm');
  const report = await repairAutoIncrement(pool, { dryRun: !confirm, log: null });
  if (!report.length) console.log('All tables OK – every id column has AUTO_INCREMENT.');
  else console.table(report);
  if (confirm) await repairTablePreferences(pool);
  if (!confirm && report.length) console.log('\nDry run only. Run again with --confirm to apply.');
  await pool.end();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  process.exit(1);
});
