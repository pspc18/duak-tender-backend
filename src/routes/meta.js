const express = require('express');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize, authorizeAny, effectivePermissions } = require('../middleware/authorize');
const { assertVisible, visibleUserIds, hasGlobalUserScope } = require('../services/visibility');
const audit = require('../services/audit');
const { servedStates, servedDistricts, servedCities } = require('../services/servedGeography');
const { WORKFLOW_ROLE_DEFAULTS } = require('../constants');

const router = express.Router();

async function effectiveMenuIds(user) {
  if (user.role_code === 'ADMIN') {
    const [rows] = await pool.query('SELECT id FROM menu_items WHERE is_active = 1');
    return rows.map((row) => row.id);
  }
  const isGlobalEmployee = user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(user));
  const [defaults] = await pool.query('SELECT menu_id FROM role_menu_permissions WHERE role_id = ?', [user.role_id]);
  const [overrides] = await pool.query('SELECT menu_id, allowed FROM user_menu_permissions WHERE user_id = ?', [user.id]);
  const ids = new Set(defaults.map((row) => row.menu_id));
  overrides.forEach((row) => (row.allowed ? ids.add(row.menu_id) : ids.delete(row.menu_id)));
  if (!isGlobalEmployee) {
    ids.delete(205);
    ids.delete(206);
    ids.delete(208);
  }
  return [...ids];
}

router.get('/roles', asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    "SELECT code, name, `rank` FROM roles WHERE (`rank` > ? OR (? = 'RM' AND code = 'SUPERVISOR')) AND code <> 'BANKER' ORDER BY `rank`, name",
    [req.user.role_code === 'ADMIN' ? -1 : req.user.role_rank, req.user.role_code]
  );
  res.json({ items: rows });
}));

// --- NAVIGATION BUILDER ---
router.get('/navigation', asyncHandler(async (req, res) => {
  const permissions = await effectivePermissions(req.user);
  const menuIds = await effectiveMenuIds(req.user);
  const isGlobalScope = req.user.role_code === 'ADMIN' || (req.user.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(req.user)));
  const [rows] = await pool.query(
    `SELECT id, parent_id, code, label, route, icon, permission_key, sort_order
     FROM menu_items WHERE is_active = 1 ORDER BY COALESCE(parent_id, id), parent_id IS NOT NULL, sort_order, id`
  );
  const canOpenMenu = (item) => {
    if ([205, 206, 208].includes(item.id) || ['FIND_RECORDS', 'SYNC_PM_PORTAL', 'IMPORT_LEADS_EXCEL'].includes(item.code)) {
      if (!isGlobalScope) return false;
    }
    return menuIds.includes(item.id) &&
      (!item.permission_key || permissions.includes('*') || permissions.includes(item.permission_key));
  };
  const allowed = rows.filter((item) =>
    item.parent_id === null
      ? (!item.route || canOpenMenu(item))
      : canOpenMenu(item)
  );
  const parents = allowed
    .filter((item) => item.parent_id === null)
    .map((parent) => ({
      id: parent.id,
      code: parent.code,
      label: parent.label,
      route: parent.route,
      icon: parent.icon,
      children: allowed
        .filter((item) => item.parent_id === parent.id)
        .map((item) => ({
          id: item.id,
          code: item.code,
          label: item.label,
          route: item.route,
          icon: item.icon,
          permissionKey: item.permission_key
        }))
    }))
    .filter((parent) => parent.route || parent.children.length);
  res.json({ items: parents });
}));

// --- PERMISSIONS CATALOG ---
router.get('/permissions/catalog', authorize('permissions.manage'), asyncHandler(async (_req, res) => {
  const [permRows] = await pool.query(
    `SELECT p.key, p.module, p.description, GROUP_CONCAT(m.id ORDER BY m.id) as menu_ids
     FROM permissions p
     LEFT JOIN menu_items m ON m.permission_key = p.key AND m.is_active = 1
     GROUP BY p.key, p.module, p.description
     ORDER BY p.module, p.key`
  );

  const [menuRows] = await pool.query(
    `SELECT id, parent_id, code, label, route, icon, permission_key, sort_order
     FROM menu_items
     WHERE is_active = 1
     ORDER BY COALESCE(parent_id, id), parent_id IS NOT NULL, sort_order, id`
  );

  const parentMenus = menuRows.filter(m => m.parent_id === null).map(pm => ({
    ...pm,
    children: menuRows.filter(cm => cm.parent_id === pm.id)
  }));

  res.json({
    permissions: permRows.map((row) => ({
      key: row.key,
      module: row.module,
      description: row.description,
      menuIds: row.menu_ids ? row.menu_ids.split(',').map(Number) : []
    })).sort((a, b) => {
      if (a.module === 'Workflow Stages' && b.module === 'Workflow Stages') {
        const orderA = {
          'workflow.stage.lead': 1,
          'workflow.stage.document': 2,
          'workflow.stage.qualified': 3,
          'workflow.stage.bank_documents': 4,
          'workflow.stage.bank_loan_process': 5,
          'workflow.stage.payment': 6,
          'workflow.stage.discom': 7,
          'workflow.stage.installation': 8,
          'workflow.stage.project_commissioning': 9,
          'workflow.stage.subsidy': 10,
          'workflow.stage.disbursed': 11,
        }[a.key] || 99;
        const orderB = {
          'workflow.stage.lead': 1,
          'workflow.stage.document': 2,
          'workflow.stage.qualified': 3,
          'workflow.stage.bank_documents': 4,
          'workflow.stage.bank_loan_process': 5,
          'workflow.stage.payment': 6,
          'workflow.stage.discom': 7,
          'workflow.stage.installation': 8,
          'workflow.stage.project_commissioning': 9,
          'workflow.stage.subsidy': 10,
          'workflow.stage.disbursed': 11,
        }[b.key] || 99;
        return orderA - orderB;
      }
      return 0;
    }),
    menuCatalog: parentMenus,
    allMenus: menuRows,
    workflowDefaults: WORKFLOW_ROLE_DEFAULTS
  });
}));

// --- ROLE-BASED DEFAULT PERMISSIONS MANAGEMENT ---

// 1. List all roles with assigned permissions and menus
router.get('/permissions/roles', authorize('permissions.manage'), asyncHandler(async (_req, res) => {
  const [roles] = await pool.query(`
    SELECT
      r.id, r.code, r.name, r.rank,
      COUNT(DISTINCT u.id) as user_count,
      GROUP_CONCAT(DISTINCT rp.permission_key) as permissions,
      GROUP_CONCAT(DISTINCT rmp.menu_id) as menu_ids
    FROM roles r
    LEFT JOIN users u ON u.role_id = r.id AND u.deleted_at IS NULL
    LEFT JOIN role_permissions rp ON rp.role_id = r.id
    LEFT JOIN role_menu_permissions rmp ON rmp.role_id = r.id
    WHERE r.code <> 'BANKER'
    GROUP BY r.id, r.code, r.name, r.rank
    ORDER BY r.rank, r.name
  `);

  res.json({
    roles: roles.map(r => ({
      id: r.id,
      code: r.code,
      name: r.name,
      rank: r.rank,
      userCount: Number(r.user_count || 0),
      permissions: r.permissions ? r.permissions.split(',') : [],
      menuIds: r.menu_ids ? r.menu_ids.split(',').map(Number) : []
    }))
  });
}));

// 2. Get specific role default permissions
router.get('/permissions/roles/:roleId', authorize('permissions.manage'), asyncHandler(async (req, res) => {
  const roleId = Number(req.params.roleId);
  const [roleRows] = await pool.query('SELECT id, code, name, `rank` FROM roles WHERE id = ?', [roleId]);
  if (!roleRows.length) return res.status(404).json({ message: 'Role not found' });

  const [permRows] = await pool.query('SELECT permission_key FROM role_permissions WHERE role_id = ?', [roleId]);
  const [menuRows] = await pool.query('SELECT menu_id FROM role_menu_permissions WHERE role_id = ?', [roleId]);
  const [userCountRows] = await pool.query('SELECT COUNT(*) as count FROM users WHERE role_id = ? AND deleted_at IS NULL', [roleId]);

  res.json({
    role: roleRows[0],
    permissions: permRows.map(p => p.permission_key),
    menuIds: menuRows.map(m => m.menu_id),
    userCount: Number(userCountRows[0]?.count || 0)
  });
}));

// 3. Update specific role default permissions (Sets defaults for all new/existing users of this role)
router.put('/permissions/roles/:roleId', authorize('permissions.manage'), asyncHandler(async (req, res) => {
  if (req.user.role_code !== 'ADMIN') {
    return res.status(403).json({ message: 'Only Admin can modify role default permissions' });
  }

  const roleId = Number(req.params.roleId);
  const [roleRows] = await pool.query('SELECT id, code, name FROM roles WHERE id = ?', [roleId]);
  if (!roleRows.length) return res.status(404).json({ message: 'Role not found' });

  const permissions = Array.isArray(req.body.permissions) ? req.body.permissions : [];
  const menuIds = Array.isArray(req.body.menuIds) ? req.body.menuIds.map(Number) : [];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 1. Replace Role Permissions
    await conn.query('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    if (permissions.length > 0) {
      const permVals = permissions.map(p => [roleId, p]);
      await conn.query('INSERT INTO role_permissions (role_id, permission_key) VALUES ?', [permVals]);
    }

    // 2. Replace Role Menu Permissions
    await conn.query('DELETE FROM role_menu_permissions WHERE role_id = ?', [roleId]);
    if (menuIds.length > 0) {
      const allowedMenuIds = ['ADMIN', 'EMPLOYEE'].includes(roleRows[0].code)
        ? menuIds
        : menuIds.filter(m => m !== 205 && m !== 206);
      if (allowedMenuIds.length > 0) {
        const menuVals = allowedMenuIds.map(m => [roleId, m]);
        await conn.query('INSERT INTO role_menu_permissions (role_id, menu_id) VALUES ?', [menuVals]);
      }
    }

    await audit(req.user.id, 'role_permissions.updated', 'roles', roleId, {
      roleCode: roleRows[0].code,
      permissionsCount: permissions.length,
      menuIdsCount: menuIds.length
    }, req, conn);

    await conn.commit();

    const [affectedUsers] = await pool.query(
      'SELECT id FROM users WHERE role_id = ? AND status = ? AND deleted_at IS NULL',
      [roleId, 'active']
    );
    req.app.locals.broadcast?.({
      type: 'permissions.changed',
      roleId,
      recipientUserIds: affectedUsers.map((user) => Number(user.id))
    });

    res.json({
      success: true,
      message: `Default permissions updated for role "${roleRows[0].name}". All users with this role will inherit these settings!`,
      roleId,
      permissions,
      menuIds
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// 4. Reset role permissions and menus to standard workflow defaults
router.post('/permissions/roles/:roleId/reset-defaults', authorize('permissions.manage'), asyncHandler(async (req, res) => {
  if (req.user.role_code !== 'ADMIN') {
    return res.status(403).json({ message: 'Only Admin can reset role default permissions' });
  }

  const roleId = Number(req.params.roleId);
  const [roleRows] = await pool.query('SELECT id, code, name FROM roles WHERE id = ?', [roleId]);
  if (!roleRows.length) return res.status(404).json({ message: 'Role not found' });

  const roleCode = roleRows[0].code;
  const defaults = WORKFLOW_ROLE_DEFAULTS[roleCode];
  if (!defaults) return res.status(400).json({ message: `No standard workflow defaults defined for role ${roleCode}` });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    if (defaults.permissions.length > 0) {
      const permVals = defaults.permissions.map(p => [roleId, p]);
      await conn.query('INSERT INTO role_permissions (role_id, permission_key) VALUES ?', [permVals]);
    }

    await conn.query('DELETE FROM role_menu_permissions WHERE role_id = ?', [roleId]);
    if (defaults.menuIds.length > 0) {
      const menuVals = defaults.menuIds.map(m => [roleId, m]);
      await conn.query('INSERT INTO role_menu_permissions (role_id, menu_id) VALUES ?', [menuVals]);
    }

    await audit(req.user.id, 'role_permissions.reset_defaults', 'roles', roleId, {
      roleCode,
      permissionsCount: defaults.permissions.length,
      menuIdsCount: defaults.menuIds.length
    }, req, conn);

    await conn.commit();

    const [affectedUsers] = await pool.query(
      'SELECT id FROM users WHERE role_id = ? AND status = ? AND deleted_at IS NULL',
      [roleId, 'active']
    );
    req.app.locals.broadcast?.({
      type: 'permissions.changed',
      roleId,
      recipientUserIds: affectedUsers.map((user) => Number(user.id))
    });

    res.json({
      success: true,
      message: `Role "${roleRows[0].name}" has been successfully reset to standard project workflow defaults!`,
      roleId,
      permissions: defaults.permissions,
      menuIds: defaults.menuIds
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// --- USER-SPECIFIC PERMISSION OVERRIDES ---

// 1. Get user permissions with role inheritance
router.get('/permissions/users/:id', authorize('permissions.manage'), asyncHandler(async (req, res) => {
  await assertVisible(req.user, req.params.id);
  const [userRows] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.email, u.role_id, r.code as role_code, r.name as role_name, r.rank as role_rank
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = ? AND u.deleted_at IS NULL`,
    [req.params.id]
  );
  if (!userRows[0]) return res.status(404).json({ message: 'User not found' });

  const [defaults] = await pool.query(
    'SELECT rp.permission_key FROM role_permissions rp WHERE rp.role_id = ?',
    [userRows[0].role_id]
  );
  const [overrides] = await pool.query(
    'SELECT permission_key, allowed FROM user_permission_overrides WHERE user_id = ?',
    [req.params.id]
  );
  const effective = await effectivePermissions(userRows[0]);

  const [menuRows] = await pool.query(
    `SELECT id, parent_id, code, label, route, icon, permission_key
     FROM menu_items WHERE is_active = 1 ORDER BY sort_order, id`
  );
  const [menuDefaults] = await pool.query(
    'SELECT menu_id FROM role_menu_permissions WHERE role_id = ?',
    [userRows[0].role_id]
  );
  const [menuOverrides] = await pool.query(
    'SELECT menu_id, allowed FROM user_menu_permissions WHERE user_id = ?',
    [req.params.id]
  );
  const effectiveMenus = await effectiveMenuIds(userRows[0]);

  res.json({
    user: userRows[0],
    roleDefaults: defaults.map((x) => x.permission_key),
    overrides,
    effectivePermissions: effective,
    allMenus: menuRows,
    roleMenuDefaults: menuDefaults.map((x) => x.menu_id),
    menuOverrides,
    effectiveMenuIds: effectiveMenus
  });
}));

// 2. Save user-specific permission overrides
router.put('/permissions/users/:id', authorize('permissions.manage'), asyncHandler(async (req, res) => {
  if (req.user.role_code !== 'ADMIN') {
    return res.status(403).json({ message: 'Only Admin can assign user-specific permissions' });
  }
  const targetId = Number(req.params.id);
  await assertVisible(req.user, targetId);

  const overrides = Array.isArray(req.body.overrides) ? req.body.overrides : [];
  const menuOverrides = Array.isArray(req.body.menuOverrides) ? req.body.menuOverrides : [];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Enabling a routed menu must also grant its required permission. Explicit
    // permission choices still win, so administrators can deliberately deny one.
    const permissionOverrides = new Map(
      overrides.filter((item) => item?.key).map((item) => [String(item.key), Boolean(item.allowed)])
    );
    const allowedMenuIds = menuOverrides
      .filter((item) => Boolean(item?.allowed) && Number.isInteger(Number(item.menuId)))
      .map((item) => Number(item.menuId));
    if (allowedMenuIds.length) {
      const [menuPermissions] = await conn.query(
        'SELECT DISTINCT permission_key FROM menu_items WHERE id IN (?) AND permission_key IS NOT NULL',
        [allowedMenuIds]
      );
      menuPermissions.forEach(({ permission_key: key }) => {
        if (!permissionOverrides.has(key)) permissionOverrides.set(key, true);
      });
    }

    await conn.query('DELETE FROM user_permission_overrides WHERE user_id = ?', [targetId]);
    for (const [key, allowed] of permissionOverrides) {
      await conn.query(
        'INSERT INTO user_permission_overrides (user_id, permission_key, allowed, assigned_by) VALUES (?, ?, ?, ?)',
        [targetId, key, allowed, req.user.id]
      );
    }

    const [[targetUser]] = await conn.query('SELECT u.id, u.parent_id, r.code as role_code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?', [targetId]);
    const isTargetGlobal = targetUser && (targetUser.role_code === 'ADMIN' || (targetUser.role_code === 'EMPLOYEE' && (await hasGlobalUserScope(targetUser, conn))));

    const sanitizedMenuOverrides = isTargetGlobal
      ? menuOverrides
      : menuOverrides.filter((item) => ![205, 206].includes(Number(item.menuId)));

    await conn.query('DELETE FROM user_menu_permissions WHERE user_id = ?', [targetId]);
    for (const item of sanitizedMenuOverrides) {
      await conn.query(
        'INSERT INTO user_menu_permissions (user_id, menu_id, allowed, assigned_by) VALUES (?, ?, ?, ?)',
        [targetId, Number(item.menuId), item.allowed, req.user.id]
      );
    }

    const savedOverrides = [...permissionOverrides].map(([key, allowed]) => ({ key, allowed }));
    await audit(req.user.id, 'permissions.updated', 'user', targetId, { overrides: savedOverrides, menuOverrides: sanitizedMenuOverrides }, req, conn);

    await conn.commit();
    req.app.locals.broadcast?.({
      type: 'permissions.changed',
      userId: targetId,
      recipientUserIds: [targetId]
    });
    res.json({ success: true, message: 'User-specific permissions updated successfully!' });
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}));

router.get('/parents', authorizeAny(['users.create', 'users.update', 'users.view', 'leads.view', 'leads.create', 'leads.update']), asyncHandler(async (req, res) => {
  const ids = await visibleUserIds(req.user);
  if (!ids.length) return res.json({ items: [] });
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.phone, u.legacy_unique_id, r.code as role_code, r.name as role_name, r.rank as role_rank,
            JSON_UNQUOTE(JSON_EXTRACT(up.business_details, '$.firmName')) as firm_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN user_profiles up ON up.user_id = u.id
     WHERE u.id IN (${ids.map(() => '?').join(',')}) AND u.status = 'active' AND u.deleted_at IS NULL AND r.code NOT IN ('CLIENT', 'EMPLOYEE')
     ORDER BY CASE r.code
       WHEN 'ADMIN' THEN 0
       WHEN 'STATE_DISTRIBUTOR' THEN 1
       WHEN 'DISTRICT_DISTRIBUTOR' THEN 2
       WHEN 'DEALER' THEN 3
       WHEN 'RM' THEN 4
       WHEN 'SUPERVISOR' THEN 5
       WHEN 'INSTALLER' THEN 6
       WHEN 'BANKER' THEN 7
       ELSE 99
     END, r.rank, u.name`,
    ids
  );
  res.json({
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      legacyUniqueId: r.legacy_unique_id,
      firmName: r.firm_name,
      roleCode: r.role_code,
      roleName: r.role_name,
      roleRank: r.role_rank,
      role_code: r.role_code,
      role_name: r.role_name,
      role_rank: r.role_rank,
    })),
  });
}));

router.get('/form-options', asyncHandler(async (req, res) => {
  // same served State / District / City lists as the mobile app (services/servedGeography.js)
  const [states, districts, cities] = await Promise.all([
    servedStates(),
    servedDistricts(req.query.stateIds),
    servedCities(req.query.districtIds),
  ]);
  // the app only needs the geography lists
  if (String(req.query.geoOnly || '') === '1') return res.json({ states, districts, cities });
  const [lookups] = await pool.query('SELECT type, source_id as id, name FROM lookup_options ORDER BY type, name');
  const [allDistricts] = await pool.query('SELECT d.id, d.state_id, d.name FROM geographic_districts d ORDER BY d.name');
  const [discoms] = await pool.query('SELECT id, name, short_name FROM discoms WHERE is_active = 1 ORDER BY id');
  res.json({
    lookups: lookups.reduce((acc, item) => ({ ...acc, [item.type]: [...(acc[item.type] || []), { id: item.id, name: item.name }] }), {}),
    states,
    districts,
    allDistricts,
    discoms,
    cities
  });
}));

router.get('/audit', authorize('audit.view'), asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.ip_address, a.created_at, u.name as actor_name
     FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
     ORDER BY a.id DESC LIMIT 200`
  );
  res.json({ items: rows });
}));

module.exports = router;
