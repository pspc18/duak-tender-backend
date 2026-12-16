require('dotenv').config({ path: 'C:/Duak/backend/.env' });
const pool = require('../src/config/db');
const { PERMISSIONS, WORKFLOW_ROLE_DEFAULTS } = require('../src/constants');

async function applyDefaults() {
  console.log('1. Syncing permissions catalog into DB...');
  for (const [key, module, description] of PERMISSIONS) {
    await pool.query(
      'INSERT INTO permissions (`key`, module, description) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE module=VALUES(module), description=VALUES(description)',
      [key, module, description]
    );
  }
  console.log(`Synced ${PERMISSIONS.length} permissions in DB.`);

  console.log('\n2. Applying workflow default permissions and menus to roles...');
  const [roles] = await pool.query('SELECT id, code, name FROM roles');

  for (const role of roles) {
    const defaults = WORKFLOW_ROLE_DEFAULTS[role.code];
    if (!defaults) {
      console.log(`Skipping role ${role.code} (no defaults defined)`);
      continue;
    }

    console.log(`Configuring Role: ${role.code} (${role.name})...`);

    // Reset role permissions
    await pool.query('DELETE FROM role_permissions WHERE role_id = ?', [role.id]);
    if (defaults.permissions.length > 0) {
      const permVals = defaults.permissions.map((p) => [role.id, p]);
      await pool.query('INSERT INTO role_permissions (role_id, permission_key) VALUES ?', [permVals]);
    }

    // Reset role menus
    await pool.query('DELETE FROM role_menu_permissions WHERE role_id = ?', [role.id]);
    if (defaults.menuIds.length > 0) {
      const menuVals = defaults.menuIds.map((m) => [role.id, m]);
      await pool.query('INSERT INTO role_menu_permissions (role_id, menu_id) VALUES ?', [menuVals]);
    }

    console.log(`  -> Set ${defaults.permissions.length} permissions & ${defaults.menuIds.length} menus.`);
  }

  console.log('\nAll role defaults successfully applied to database!');
  await pool.end();
}

applyDefaults().catch((err) => {
  console.error('Error applying defaults:', err);
  process.exit(1);
});
