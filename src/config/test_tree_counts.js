const pool = require('C:/Duak/backend/src/config/db');

async function testTree() {
  const [rows] = await pool.query(`
    SELECT
      u.id, u.parent_id, u.name, u.email, u.phone, u.status,
      r.code as role_code, r.name as role_name, r.rank as role_rank
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE u.deleted_at IS NULL AND u.status != '2' AND (
      r.code != 'CLIENT'
      OR EXISTS (
        SELECT 1 FROM leads l
        WHERE (l.client_id = u.id OR l.phone = u.phone)
          AND l.is_client = 1
          AND l.deleted_at IS NULL
          AND COALESCE(l.approval_status, 'approved') != 'pending'
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data, '$.status')), '1') != '2'
          AND COALESCE(l.lifecycle_status, 'open') != 'closed'
      )
    )
    ORDER BY r.rank ASC, u.name ASC
  `);

  console.log('Total valid users in DB:', rows.length);
  const byParent = {};
  rows.forEach(r => {
    byParent[r.parent_id] = byParent[r.parent_id] || [];
    byParent[r.parent_id].push(r);
  });

  // Check user 970 children breakdown
  const children970 = byParent[970] || [];
  console.log('970 direct children count:', children970.length);
  const counts970 = {};
  children970.forEach(c => {
    counts970[c.role_code] = (counts970[c.role_code] || 0) + 1;
  });
  console.log('970 breakdown:', counts970);

  // Check user 1 (Admin) children breakdown
  const children1 = byParent[1] || [];
  console.log('1 direct children count:', children1.length);
  const counts1 = {};
  children1.forEach(c => {
    counts1[c.role_code] = (counts1[c.role_code] || 0) + 1;
  });
  console.log('1 breakdown:', counts1);
}

testTree().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});
