const express = require('express');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize } = require('../middleware/authorize');
const audit = require('../services/audit');

const router = express.Router();

// MySQL drivers may return TINYINT columns as either numbers or strings.
// Avoid Boolean('0') === true when exposing category flags to the UI.
const asFlag = value => value === true || value === 1 || value === '1';

const categorySchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  code: z.string().trim().min(2).max(60).optional(),
  description: z.string().trim().max(500).optional().nullable(),
  measurement_type: z.enum(['unit', 'meter', 'foot', 'watt', 'kw', 'kg', 'liter', 'set', 'packet']).default('unit'),
  unit_label: z.string().trim().max(30).default('Nos'),
  requires_serials: z.union([z.boolean(), z.number(), z.string()])
    .transform(v => v === true || v === 1 || v === '1' || v === 'true'),
  sort_order: z.coerce.number().int().min(0).default(0),
  is_active: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)).default(true),
});

// 1. GET /api/categories - List categories with product counts
router.get('/', authorize('categories.view'), asyncHandler(async (req, res) => {
  const clauses = [];
  const params = [];

  if (req.query.is_active !== undefined && req.query.is_active !== '') {
    clauses.push('c.is_active = ?');
    params.push(req.query.is_active === '1' || req.query.is_active === 'true' ? 1 : 0);
  }

  if (req.query.requires_serials !== undefined && req.query.requires_serials !== '') {
    clauses.push('c.requires_serials = ?');
    params.push(req.query.requires_serials === '1' || req.query.requires_serials === 'true' ? 1 : 0);
  }

  if (req.query.search) {
    const s = `%${String(req.query.search).trim()}%`;
    clauses.push('(c.name LIKE ? OR c.code LIKE ? OR c.description LIKE ?)');
    params.push(s, s, s);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [rows] = await pool.query(`
    SELECT
      c.id, c.name, c.code, c.description, c.measurement_type, c.unit_label,
      c.requires_serials, c.sort_order, c.is_active, c.created_at, c.updated_at,
      COUNT(DISTINCT p.id) as product_count
    FROM product_categories c
    LEFT JOIN products p ON p.category_id = c.id
    ${whereSql}
    GROUP BY c.id
    ORDER BY c.sort_order ASC, c.name ASC
  `, params);

  const categories = rows.map(c => ({
    ...c,
    requires_serials: asFlag(c.requires_serials),
    is_active: asFlag(c.is_active),
  }));

  // Summary stats
  const totalCategories = categories.length;
  const serialTracked = categories.filter(c => c.requires_serials).length;
  const nonSerial = totalCategories - serialTracked;

  res.json({
    data: categories,
    stats: {
      totalCategories,
      serialTracked,
      nonSerial,
      active: categories.filter(c => c.is_active).length,
    }
  });
}));

// 2. GET /api/categories/:id - Get single category
router.get('/:id', authorize('categories.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM product_categories WHERE id = ?', [id]);
  if (!rows.length) {
    return res.status(404).json({ message: 'Category not found' });
  }
  res.json(rows[0]);
}));

// 3. POST /api/categories - Create category
router.post('/', authorize('categories.manage'), asyncHandler(async (req, res) => {
  const input = categorySchema.parse(req.body);
  const code = input.code || input.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

  const [existing] = await pool.query(
    'SELECT id FROM product_categories WHERE name = ? OR code = ?',
    [input.name, code]
  );
  if (existing.length) {
    return res.status(409).json({ message: 'Category with this name or code already exists' });
  }

  const [result] = await pool.query(`
    INSERT INTO product_categories (name, code, description, measurement_type, unit_label, requires_serials, sort_order, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    input.name,
    code,
    input.description || null,
    input.measurement_type,
    input.unit_label || 'Nos',
    input.requires_serials ? 1 : 0,
    input.sort_order || 0,
    input.is_active ? 1 : 0
  ]);

  await audit(req.user.id, 'category.created', 'product_category', result.insertId, { name: input.name, code }, req);

  res.status(201).json({
    id: result.insertId,
    message: 'Category created successfully'
  });
}));

// 4. PUT /api/categories/:id - Update category
router.put('/:id', authorize('categories.manage'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const input = categorySchema.partial().parse(req.body);

  const [existing] = await pool.query('SELECT * FROM product_categories WHERE id = ?', [id]);
  if (!existing.length) {
    return res.status(404).json({ message: 'Category not found' });
  }

  if (input.name || input.code) {
    const [dup] = await pool.query(
      'SELECT id FROM product_categories WHERE (name = ? OR code = ?) AND id != ?',
      [input.name || existing[0].name, input.code || existing[0].code, id]
    );
    if (dup.length) {
      return res.status(409).json({ message: 'Category with this name or code already exists' });
    }
  }

  const updated = {
    name: input.name ?? existing[0].name,
    code: input.code ?? existing[0].code,
    description: input.description !== undefined ? input.description : existing[0].description,
    measurement_type: input.measurement_type ?? existing[0].measurement_type,
    unit_label: input.unit_label ?? existing[0].unit_label,
    requires_serials: input.requires_serials !== undefined ? (input.requires_serials ? 1 : 0) : existing[0].requires_serials,
    sort_order: input.sort_order !== undefined ? input.sort_order : existing[0].sort_order,
    is_active: input.is_active !== undefined ? (input.is_active ? 1 : 0) : existing[0].is_active,
  };

  await pool.query(`
    UPDATE product_categories
    SET name = ?, code = ?, description = ?, measurement_type = ?, unit_label = ?, requires_serials = ?, sort_order = ?, is_active = ?
    WHERE id = ?
  `, [
    updated.name, updated.code, updated.description, updated.measurement_type, updated.unit_label,
    updated.requires_serials, updated.sort_order, updated.is_active, id
  ]);

  await audit(req.user.id, 'category.updated', 'product_category', id, updated, req);

  res.json({ message: 'Category updated successfully' });
}));

// 5. DELETE /api/categories/:id - Delete category
router.delete('/:id', authorize('categories.manage'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const [products] = await pool.query('SELECT COUNT(*) as cnt FROM products WHERE category_id = ?', [id]);
  if (products[0].cnt > 0) {
    return res.status(400).json({ message: `Cannot delete category. ${products[0].cnt} products are linked to this category.` });
  }

  await pool.query('DELETE FROM product_categories WHERE id = ?', [id]);
  await audit(req.user.id, 'category.deleted', 'product_category', id, {}, req);

  res.json({ message: 'Category deleted successfully' });
}));

module.exports = router;
