const express = require('express');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();

// GET /api/table-preferences/:tableKey
router.get('/:tableKey', asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const tableKey = String(req.params.tableKey || '').trim().slice(0, 100);
  if (!tableKey) {
    return res.status(400).json({ message: 'Table key is required' });
  }

  const [rows] = await pool.query(
    'SELECT visible_columns FROM user_table_preferences WHERE user_id = ? AND table_key = ? LIMIT 1',
    [userId, tableKey]
  );

  if (!rows.length) {
    return res.json({ success: true, tableKey, visibleColumns: null });
  }

  let visibleColumns = rows[0].visible_columns;
  if (typeof visibleColumns === 'string') {
    try {
      visibleColumns = JSON.parse(visibleColumns);
    } catch {
      visibleColumns = null;
    }
  }

  return res.json({ success: true, tableKey, visibleColumns });
}));

// POST or PUT /api/table-preferences/:tableKey
const savePreferences = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const tableKey = String(req.params.tableKey || '').trim().slice(0, 100);
  if (!tableKey) {
    return res.status(400).json({ message: 'Table key is required' });
  }

  const { visibleColumns } = req.body;
  if (!Array.isArray(visibleColumns)) {
    return res.status(422).json({ message: 'visibleColumns must be an array of column keys' });
  }

  const sanitized = visibleColumns.map((c) => String(c).trim()).filter(Boolean);
  const jsonValue = JSON.stringify(sanitized);

  await pool.query(
    `INSERT INTO user_table_preferences (user_id, table_key, visible_columns)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE
       visible_columns = VALUES(visible_columns),
       updated_at = NOW()`,
    [userId, tableKey, jsonValue]
  );

  return res.json({ success: true, tableKey, visibleColumns: sanitized });
});

router.post('/:tableKey', savePreferences);
router.put('/:tableKey', savePreferences);

// DELETE /api/table-preferences/:tableKey (reset to default)
router.delete('/:tableKey', asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const tableKey = String(req.params.tableKey || '').trim().slice(0, 100);
  if (!tableKey) {
    return res.status(400).json({ message: 'Table key is required' });
  }

  await pool.query(
    'DELETE FROM user_table_preferences WHERE user_id = ? AND table_key = ?',
    [userId, tableKey]
  );

  return res.json({ success: true, message: 'Preference reset to default', tableKey, visibleColumns: null });
}));

module.exports = router;
