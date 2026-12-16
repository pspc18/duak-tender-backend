const pool = require('../config/db');

async function hasGlobalUserScope(actor, connection = pool) {
  if (actor.role_code === 'ADMIN') return true;
  if (actor.role_code !== 'EMPLOYEE' || !actor.parent_id) return false;
  const [[parent]] = await connection.query(
    `SELECT r.code FROM users u JOIN roles r ON r.id=u.role_id
     WHERE u.id=? AND u.deleted_at IS NULL LIMIT 1`,
    [actor.parent_id],
  );
  return parent?.code === 'ADMIN';
}

async function visibleUserIds(actor, connection = pool, includeDeleted = false) {
  return (await userVisibilityScope(actor, connection, includeDeleted)).userIds;
}

async function userVisibilityScope(actor, connection = pool, includeDeleted = false) {
  const hasGlobalScope = await hasGlobalUserScope(actor, connection);
  if (hasGlobalScope) {
    const [rows] = await connection.query(`SELECT id FROM users ${includeDeleted ? '' : 'WHERE deleted_at IS NULL'}`);
    return { hasGlobalScope, userIds: rows.map((row) => Number(row.id)) };
  }
  return { hasGlobalScope, userIds: await descendantIds(actor.id, connection, includeDeleted) };
}

async function descendantIds(rootId, connection = pool, includeDeleted = false) {
  const visited = new Set([Number(rootId)]); let frontier = [Number(rootId)];
  while (frontier.length) {
    const [rows] = await connection.query(`SELECT id FROM users WHERE parent_id IN (${frontier.map(() => '?').join(',')}) ${includeDeleted ? '' : 'AND deleted_at IS NULL'}`, frontier);
    frontier = rows.map((row) => Number(row.id)).filter((id) => !visited.has(id));
    frontier.forEach((id) => visited.add(id));
  }
  return [...visited];
}

async function assertVisible(actor, targetId, connection = pool, includeDeleted = false) {
  const ids = await visibleUserIds(actor, connection, includeDeleted);
  if (!ids.includes(Number(targetId))) {
    const error = new Error('User is outside your hierarchy'); error.status = 403; throw error;
  }
}

module.exports = { visibleUserIds, descendantIds, assertVisible, hasGlobalUserScope, userVisibilityScope };
