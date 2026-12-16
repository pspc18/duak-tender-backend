const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize, authorizeAny } = require('../middleware/authorize');
const audit = require('../services/audit');
const { visibleUserIds, hasGlobalUserScope } = require('../services/visibility');

const router = express.Router();

const asFlag = value => value === true || value === 1 || value === '1';

async function getCurrentOwnerId(req) {
  if (req.user.role_code === 'EMPLOYEE' && await hasGlobalUserScope(req.user)) {
    return Number(req.user.parent_id || req.user.id);
  }
  return Number(req.user.id);
}

const productSchema = z.object({
  name: z.string().trim().min(2, 'Product name must be at least 2 characters').max(200),
  sale_type: z.enum(['single', 'kit']).default('single'),
  category_id: z.coerce.number().int().positive().nullable().optional(),
  single_qty: z.coerce.number().int().min(1).default(1),
  watt_capacity: z.string().trim().max(50).optional().nullable(),
  brand: z.string().trim().max(100).optional().nullable(),
  model_no: z.string().trim().max(100).optional().nullable(),
  hsn_code: z.string().trim().max(30).optional().nullable(),
  gst_rate: z.coerce.number().min(0).max(100).default(12.00),
  unit_price: z.coerce.number().min(0).default(0.00),
  reorder_level: z.coerce.number().int().min(0).default(0),
  warranty_value: z.coerce.number().min(0.1, 'Warranty must be greater than 0').max(1200, 'Warranty exceeds limit').optional().nullable(),
  warranty_unit: z.enum(['years', 'months']).default('years').optional(),
  warranty_years: z.coerce.number().min(0.01).optional().nullable(),
  initial_quantity: z.coerce.number().min(0).default(0).optional(),
  description: z.string().trim().max(2000).optional().nullable(),
  is_active: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)).default(true),
});

// Helper to format product row with category details and serial counts
function formatProducts(rows) {
  if (!rows.length) return [];

  return rows.map(r => ({
    id: r.id,
    publicId: r.public_id,
    name: r.name,
    saleType: r.sale_type || 'single',
    categoryId: r.category_id,
    categoryName: r.category_name,
    categoryUnitLabel: r.category_unit_label || 'Nos',
    categoryRequiresSerials: asFlag(r.category_requires_serials),
    singleQty: r.single_qty || 1,
    inStockSerials: Number(r.in_stock_serials || 0),
    totalSerials: Number(r.total_serials || 0),
    inStockQuantity: Number(r.in_stock_quantity || 0),
    wattCapacity: r.watt_capacity,
    brand: r.brand,
    modelNo: r.model_no,
    hsnCode: r.hsn_code,
    gstRate: Number(r.gst_rate || 0),
    unitPrice: Number(r.unit_price || 0),
    reorderLevel: r.reorder_level || 0,
    warrantyValue: r.warranty_value !== null && r.warranty_value !== undefined ? Number(r.warranty_value) : (r.warranty_years ? Number(r.warranty_years) : null),
    warrantyUnit: r.warranty_unit || 'years',
    warrantyYears: r.warranty_years !== null && r.warranty_years !== undefined ? Number(r.warranty_years) : null,
    description: r.description,
    isActive: asFlag(r.is_active),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }));
}

// 1. GET /api/products - List products with serial inventory counts
router.get('/', authorize('products.view'), asyncHandler(async (req, res) => {
  let currentOwnerId = await getCurrentOwnerId(req);
  if (req.query.owner_id) {
    const requestedOwnerId = Number(req.query.owner_id);
    const visibleIds = await visibleUserIds(req.user);
    if (visibleIds.includes(requestedOwnerId)) {
      currentOwnerId = requestedOwnerId;
    }
  }

  const clauses = [];
  const params = [];

  if (req.query.category_id) {
    clauses.push('p.category_id = ?');
    params.push(Number(req.query.category_id));
  }

  if (req.query.is_active !== undefined && req.query.is_active !== '') {
    clauses.push('p.is_active = ?');
    params.push(req.query.is_active === '1' || req.query.is_active === 'true' ? 1 : 0);
  }

  if (req.query.search) {
    const s = `%${String(req.query.search).trim()}%`;
    clauses.push('(p.name LIKE ? OR p.brand LIKE ? OR p.model_no LIKE ? OR p.watt_capacity LIKE ? OR c.name LIKE ?)');
    params.push(s, s, s, s, s);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [rows] = await pool.query(`
    SELECT
      p.id, p.public_id, p.name, p.sale_type, p.category_id, p.single_qty, p.qty,
      p.watt_capacity, p.brand, p.model_no, p.hsn_code, p.gst_rate,
      p.unit_price, p.reorder_level, p.warranty_value, p.warranty_unit, p.warranty_years, p.description, p.is_active, p.created_at, p.updated_at,
      c.name as category_name, c.unit_label as category_unit_label, c.requires_serials as category_requires_serials,
      COUNT(CASE WHEN s.status = 'in_stock' THEN s.id END) as in_stock_serials,
      COUNT(s.id) as total_serials,
      COALESCE(ups.quantity, 0) as in_stock_quantity
    FROM products p
    LEFT JOIN product_categories c ON c.id = p.category_id
    LEFT JOIN product_serials s ON s.product_id = p.id AND s.current_owner_id = ?
    LEFT JOIN user_product_stock ups ON ups.product_id = p.id AND ups.user_id = ?
    ${whereSql}
    GROUP BY p.id, c.name, c.unit_label, c.requires_serials, ups.quantity
    ORDER BY p.id DESC
  `, [currentOwnerId, currentOwnerId, ...params]);

  const data = formatProducts(rows);

  const totalProducts = data.length;
  const serialTracked = data.filter(p => p.categoryRequiresSerials).length;
  const nonSerial = totalProducts - serialTracked;
  const activeProducts = data.filter(p => p.isActive).length;

  res.json({
    data,
    stats: {
      totalProducts,
      serialTracked,
      nonSerial,
      activeProducts
    }
  });
}));

// 2. GET /api/products/:id - Get single product
router.get('/:id', authorize('products.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  let currentOwnerId = await getCurrentOwnerId(req);
  if (req.query.owner_id) {
    const requestedOwnerId = Number(req.query.owner_id);
    const visibleIds = await visibleUserIds(req.user);
    if (visibleIds.includes(requestedOwnerId)) {
      currentOwnerId = requestedOwnerId;
    }
  }

  const [rows] = await pool.query(`
    SELECT
      p.*,
      c.name as category_name, c.unit_label as category_unit_label, c.requires_serials as category_requires_serials,
      COUNT(CASE WHEN s.status = 'in_stock' THEN s.id END) as in_stock_serials,
      COUNT(s.id) as total_serials,
      COALESCE(ups.quantity, 0) as in_stock_quantity
    FROM products p
    LEFT JOIN product_categories c ON c.id = p.category_id
    LEFT JOIN product_serials s ON s.product_id = p.id AND s.current_owner_id = ?
    LEFT JOIN user_product_stock ups ON ups.product_id = p.id AND ups.user_id = ?
    WHERE p.id = ?
    GROUP BY p.id, c.name, c.unit_label, c.requires_serials, ups.quantity
  `, [currentOwnerId, currentOwnerId, id]);

  if (!rows.length) {
    return res.status(404).json({ message: 'Product not found' });
  }

  const [product] = formatProducts(rows);
  res.json(product);
}));

// 3. GET /api/products/:id/serials - Get serials for a specific product
router.get('/:id/serials', authorize('products.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  let currentOwnerId = await getCurrentOwnerId(req);
  if (req.query.owner_id) {
    const requestedOwnerId = Number(req.query.owner_id);
    const visibleIds = await visibleUserIds(req.user);
    if (visibleIds.includes(requestedOwnerId)) {
      currentOwnerId = requestedOwnerId;
    }
  }

  const [serials] = await pool.query(`
    SELECT
      s.id, s.serial_no, s.pallet_no, s.warranty_years, s.status, s.created_at,
      u.name as owner_name, l.name as client_name
    FROM product_serials s
    LEFT JOIN users u ON u.id = s.current_owner_id
    LEFT JOIN leads l ON l.id = s.lead_id
    WHERE s.product_id = ? AND s.current_owner_id = ? AND s.status = 'in_stock'
    ORDER BY s.id DESC
    LIMIT 500
  `, [id, currentOwnerId]);

  res.json({ serials });
}));

// 4. POST /api/products - Create product
router.post('/', authorize('products.create'), asyncHandler(async (req, res) => {
  const input = productSchema.parse(req.body);

  if (!input.category_id) {
    return res.status(422).json({ message: 'Category is required for product' });
  }

  const [categories] = await pool.query('SELECT id, requires_serials FROM product_categories WHERE id = ? AND is_active = 1', [input.category_id]);
  if (!categories.length) {
    return res.status(422).json({ message: 'Selected category is unavailable' });
  }

  const requiresSerials = Boolean(categories[0].requires_serials);
  const warrantyUnit = input.warranty_unit === 'months' ? 'months' : 'years';
  let warrantyValue = input.warranty_value !== undefined && input.warranty_value !== null && input.warranty_value !== ''
    ? Number(input.warranty_value)
    : (input.warranty_years !== undefined && input.warranty_years !== null && input.warranty_years !== '' ? Number(input.warranty_years) : null);

  if (requiresSerials && (!warrantyValue || isNaN(warrantyValue) || warrantyValue < 0.1)) {
    return res.status(422).json({ message: `Warranty (${warrantyUnit === 'months' ? 'Months' : 'Years'}) is required for serial-tracked category` });
  }

  const finalWarrantyValue = requiresSerials ? warrantyValue : null;
  const finalWarrantyUnit = requiresSerials ? warrantyUnit : 'years';
  const finalWarrantyYears = requiresSerials ? (warrantyUnit === 'months' ? Number((warrantyValue / 12).toFixed(2)) : warrantyValue) : null;

  const publicId = crypto.randomUUID();
  const [result] = await pool.query(`
    INSERT INTO products (
      public_id, name, sale_type, category_id, single_qty, qty,
      watt_capacity, brand, model_no, hsn_code, gst_rate, unit_price, reorder_level,
      warranty_value, warranty_unit, warranty_years, description, is_active, created_by
    ) VALUES (?, ?, 'single', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    publicId,
    input.name,
    input.category_id,
    input.single_qty || 1,
    input.single_qty || 1,
    input.watt_capacity || null,
    input.brand || null,
    input.model_no || null,
    input.hsn_code || null,
    input.gst_rate || 12.00,
    input.unit_price || 0.00,
    input.reorder_level || 0,
    finalWarrantyValue,
    finalWarrantyUnit,
    finalWarrantyYears,
    input.description || null,
    input.is_active ? 1 : 0,
    req.user.id
  ]);

  const initialQty = Number(input.initial_quantity || 0);
  if (!requiresSerials && initialQty > 0) {
    const ownerId = await getCurrentOwnerId(req);
    await pool.query(`
      INSERT INTO user_product_stock (user_id, product_id, quantity)
      VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
    `, [ownerId, result.insertId, initialQty]);

    await pool.query(`
      INSERT INTO stock_movements (
        product_id, from_owner_id, to_owner_id, movement_type, quantity, remarks, created_by
      ) VALUES (?, NULL, ?, 'inward', ?, 'Opening stock inward upon product creation', ?)
    `, [result.insertId, ownerId, initialQty, req.user.id]);
  }

  await audit(req.user.id, 'product.created', 'product', result.insertId, { name: input.name, initial_quantity: initialQty }, req);

  res.status(201).json({
    id: result.insertId,
    publicId,
    message: 'Product created successfully'
  });
}));

const inwardStockSchema = z.object({
  quantity: z.coerce.number().positive('Inward quantity must be greater than 0'),
  pallet_no: z.string().trim().max(100).optional().nullable(),
  remarks: z.string().trim().max(500).optional().nullable()
});

// 4b. POST /api/products/:id/inward-stock - Inward stock quantity for non-serial products
router.post('/:id/inward-stock', authorizeAny(['serials.inward', 'serials.manage', 'products.update', 'products.create']), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const input = inwardStockSchema.parse(req.body);

  const [products] = await pool.query(`
    SELECT p.id, p.name, c.name as category_name, c.unit_label, c.requires_serials
    FROM products p
    JOIN product_categories c ON c.id = p.category_id
    WHERE p.id = ?
  `, [id]);

  if (!products.length) {
    return res.status(404).json({ message: 'Product not found' });
  }

  const prod = products[0];
  if (prod.requires_serials) {
    return res.status(422).json({
      message: 'This product is serial-tracked. Please use the Serials Inward feature to enter individual serial numbers.'
    });
  }

  const ownerId = await getCurrentOwnerId(req);
  const qty = Number(input.quantity);

  await pool.query(`
    INSERT INTO user_product_stock (user_id, product_id, quantity)
    VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
  `, [ownerId, id, qty]);

  const remarks = input.remarks || `Inwarded ${qty} ${prod.unit_label || 'units'} stock`;
  await pool.query(`
    INSERT INTO stock_movements (
      product_id, from_owner_id, to_owner_id, movement_type, quantity, remarks, created_by
    ) VALUES (?, NULL, ?, 'inward', ?, ?, ?)
  `, [id, ownerId, qty, remarks, req.user.id]);

  // Fetch updated stock
  const [stockRow] = await pool.query(
    'SELECT quantity FROM user_product_stock WHERE user_id = ? AND product_id = ?',
    [ownerId, id]
  );
  const currentQuantity = Number(stockRow[0]?.quantity || 0);

  await audit(req.user.id, 'product.stock_inward', 'product', id, {
    quantity: qty,
    currentQuantity,
    remarks
  }, req);

  res.json({
    success: true,
    message: `Successfully inwarded ${qty} ${prod.unit_label || 'units'} of ${prod.name}`,
    quantity: currentQuantity
  });
}));

// 5. PUT /api/products/:id - Update product
router.put('/:id', authorize('products.update'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const input = productSchema.parse(req.body);

  const [existing] = await pool.query('SELECT * FROM products WHERE id = ?', [id]);
  if (!existing.length) {
    return res.status(404).json({ message: 'Product not found' });
  }

  if (!input.category_id) {
    return res.status(422).json({ message: 'Category is required for product' });
  }

  const [categories] = await pool.query('SELECT id, requires_serials FROM product_categories WHERE id = ? AND is_active = 1', [input.category_id]);
  if (!categories.length) {
    return res.status(422).json({ message: 'Selected category is unavailable' });
  }

  const requiresSerials = Boolean(categories[0].requires_serials);
  const warrantyUnit = input.warranty_unit === 'months' ? 'months' : 'years';
  let warrantyValue = input.warranty_value !== undefined && input.warranty_value !== null && input.warranty_value !== ''
    ? Number(input.warranty_value)
    : (input.warranty_years !== undefined && input.warranty_years !== null && input.warranty_years !== '' ? Number(input.warranty_years) : null);

  if (requiresSerials && (!warrantyValue || isNaN(warrantyValue) || warrantyValue < 0.1)) {
    return res.status(422).json({ message: `Warranty (${warrantyUnit === 'months' ? 'Months' : 'Years'}) is required for serial-tracked category` });
  }

  const finalWarrantyValue = requiresSerials ? warrantyValue : null;
  const finalWarrantyUnit = requiresSerials ? warrantyUnit : 'years';
  const finalWarrantyYears = requiresSerials ? (warrantyUnit === 'months' ? Number((warrantyValue / 12).toFixed(2)) : warrantyValue) : null;

  await pool.query(`
    UPDATE products SET
      name = ?,
      category_id = ?,
      single_qty = ?,
      qty = ?,
      watt_capacity = ?,
      brand = ?,
      model_no = ?,
      hsn_code = ?,
      gst_rate = ?,
      unit_price = ?,
      reorder_level = ?,
      warranty_value = ?,
      warranty_unit = ?,
      warranty_years = ?,
      description = ?,
      is_active = ?
    WHERE id = ?
  `, [
    input.name,
    input.category_id,
    input.single_qty || 1,
    input.single_qty || 1,
    input.watt_capacity || null,
    input.brand || null,
    input.model_no || null,
    input.hsn_code || null,
    input.gst_rate || 12.00,
    input.unit_price || 0.00,
    input.reorder_level || 0,
    finalWarrantyValue,
    finalWarrantyUnit,
    finalWarrantyYears,
    input.description || null,
    input.is_active ? 1 : 0,
    id
  ]);

  // Keep existing serials synced with the product's category
  if (input.category_id) {
    await pool.query('UPDATE product_serials SET category_id = ? WHERE product_id = ?', [input.category_id, id]);
  }

  await audit(req.user.id, 'product.updated', 'product', id, { name: input.name }, req);

  res.json({ message: 'Product updated successfully' });
}));

// 5b. PATCH /api/products/:id/status - Toggle product active status
router.patch('/:id/status', authorize('products.update'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { is_active } = req.body;
  const newStatus = is_active ? 1 : 0;

  const [existing] = await pool.query('SELECT id, name FROM products WHERE id = ?', [id]);
  if (!existing.length) {
    return res.status(404).json({ message: 'Product not found' });
  }

  await pool.query('UPDATE products SET is_active = ? WHERE id = ?', [newStatus, id]);
  await audit(req.user.id, 'product.status_updated', 'product', id, { is_active: newStatus, name: existing[0].name }, req);

  res.json({ message: `Product ${newStatus ? 'activated' : 'deactivated'} successfully`, is_active: newStatus });
}));

// 6. DELETE /api/products/:id - Delete product
router.delete('/:id', authorize('products.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const [serials] = await pool.query('SELECT COUNT(*) as count FROM product_serials WHERE product_id = ?', [id]);
  if (serials[0].count > 0) {
    return res.status(422).json({
      message: `Cannot delete product with ${serials[0].count} existing serial records. Deactivate it instead.`
    });
  }

  const [result] = await pool.query('DELETE FROM products WHERE id = ?', [id]);
  if (result.affectedRows === 0) {
    return res.status(404).json({ message: 'Product not found' });
  }

  await audit(req.user.id, 'product.deleted', 'product', id, {}, req);
  res.json({ message: 'Product deleted successfully' });
}));

module.exports = router;
