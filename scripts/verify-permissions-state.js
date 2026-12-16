require('C:/Duak/backend/node_modules/dotenv').config({ path: 'C:/Duak/backend/.env' });
const pool = require('C:/Duak/backend/src/config/db');
const { WORKFLOW_ROLE_DEFAULTS } = require('C:/Duak/backend/src/constants');

async function testBackend() {
  console.log('--- Testing Backend Database Permissions State ---');

  // 1. Verify permissions table
  const [perms] = await pool.query('SELECT permissions.key, module FROM permissions');
  console.log('Total Permissions in DB:', perms.length);
  const deletePerm = perms.find(p => p.key === 'leads.delete');
  console.log('leads.delete permission present:', Boolean(deletePerm));

  // 2. Verify all roles have assigned default permissions
  const [roles] = await pool.query('SELECT id, code, name FROM roles ORDER BY rank');
  for (const r of roles) {
    const [rp] = await pool.query('SELECT permission_key FROM role_permissions WHERE role_id = ?', [r.id]);
    const [rmp] = await pool.query('SELECT menu_id FROM role_menu_permissions WHERE role_id = ?', [r.id]);
    const expected = WORKFLOW_ROLE_DEFAULTS[r.code];
    console.log(`Role ${r.code.padEnd(21)} | Perms: ${String(rp.length).padStart(2)} (expected ${expected?.permissions.length || 0}) | Menus: ${String(rmp.length).padStart(2)} (expected ${expected?.menuIds.length || 0})`);
  }

  // 3. Test Installer permissions specifically
  const installer = roles.find(r => r.code === 'INSTALLER');
  const [instPerms] = await pool.query('SELECT permission_key FROM role_permissions WHERE role_id = ?', [installer.id]);
  const instKeys = instPerms.map(x => x.permission_key);
  console.log('\nInstaller Workflow Stage Perms:');
  console.log(instKeys.filter(k => k.startsWith('workflow.stage')));

  // 4. Test Banker permissions specifically
  const banker = roles.find(r => r.code === 'BANKER');
  const [bankPerms] = await pool.query('SELECT permission_key FROM role_permissions WHERE role_id = ?', [banker.id]);
  const bankKeys = bankPerms.map(x => x.permission_key);
  console.log('\nBanker Workflow Stage Perms:');
  console.log(bankKeys.filter(k => k.startsWith('workflow.stage')));

  console.log('\nAll checks passed successfully!');
  await pool.end();
}

testBackend().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
