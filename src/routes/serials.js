const express = require('express');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize, authorizeAny } = require('../middleware/authorize');
const audit = require('../services/audit');
const { visibleUserIds, userVisibilityScope, hasGlobalUserScope } = require('../services/visibility');

const router = express.Router();

// 1. GET /api/serials/meta - Get serial-tracked products and categories
router.get('/meta', authorize('serials.view'), asyncHandler(async (req, res) => {
  const [categories] = await pool.query(`
    SELECT id, name, code, measurement_type, unit_label, requires_serials
    FROM product_categories
    WHERE is_active = 1
    ORDER BY requires_serials DESC, sort_order ASC, name ASC
  `);

  const [products] = await pool.query(`
    SELECT p.id, p.name, p.category_id, p.watt_capacity, p.brand, p.model_no, p.warranty_years, c.name as category_name, c.requires_serials
    FROM products p
    JOIN product_categories c ON c.id = p.category_id
    WHERE p.is_active = 1
    ORDER BY c.requires_serials DESC, p.name ASC
  `);

  res.json({ categories, products });
}));

// 2. GET /api/serials - List serials with filters & summary statistics
router.get('/', authorize('serials.view'), asyncHandler(async (req, res) => {
  const ownerIds = await visibleUserIds(req.user);
  const clauses = ['s.current_owner_id IN (?)'];
  const params = [ownerIds];

  // Filter by product
  if (req.query.product_id) {
    clauses.push('s.product_id = ?');
    params.push(Number(req.query.product_id));
  }

  // Filter by category
  if (req.query.category_id) {
    clauses.push('s.category_id = ?');
    params.push(Number(req.query.category_id));
  }

  // Filter by status
  if (req.query.status) {
    clauses.push('s.status = ?');
    params.push(req.query.status);
  }

  // Filter by pallet
  if (req.query.pallet_no) {
    clauses.push('s.pallet_no = ?');
    params.push(req.query.pallet_no);
  }

  // Filter by owner
  if (req.query.owner_id) {
    clauses.push('s.current_owner_id = ?');
    params.push(Number(req.query.owner_id));
  }

  // Keyword search (serial number, pallet, product name, owner name)
  if (req.query.search) {
    const s = `%${String(req.query.search).trim()}%`;
    clauses.push('(s.serial_no LIKE ? OR s.pallet_no LIKE ? OR p.name LIKE ? OR u.name LIKE ? OR l.name LIKE ?)');
    params.push(s, s, s, s, s);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [rows] = await pool.query(`
    SELECT
      s.id, s.product_id, s.category_id, s.serial_no, s.pallet_no, s.warranty_years,
      s.current_owner_id, s.lead_id, s.status, s.remarks, s.created_at, s.updated_at,
      p.name as product_name, p.watt_capacity, p.brand, p.model_no,
      c.name as category_name, c.code as category_code,
      u.name as owner_name, u.phone as owner_phone,
      l.name as client_name, l.phone as client_phone
    FROM product_serials s
    JOIN products p ON p.id = s.product_id
    JOIN product_categories c ON c.id = COALESCE(p.category_id, s.category_id)
    LEFT JOIN users u ON u.id = s.current_owner_id
    LEFT JOIN leads l ON l.id = s.lead_id
    ${whereSql}
    ORDER BY s.id DESC
    LIMIT 500
  `, params);

  // Summary statistics across entire inventory
  const [statsRows] = await pool.query(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'in_stock' THEN 1 ELSE 0 END) as in_stock,
      SUM(CASE WHEN status = 'assigned' THEN 1 ELSE 0 END) as assigned,
      SUM(CASE WHEN status = 'installed' THEN 1 ELSE 0 END) as installed,
      SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) as returned
    FROM product_serials s
    WHERE s.current_owner_id IN (?)
  `, [ownerIds]);

  const stats = statsRows[0] || { total: 0, in_stock: 0, assigned: 0, installed: 0, returned: 0 };

  res.json({
    data: rows.map(r => ({
      id: r.id,
      productId: r.product_id,
      categoryId: r.category_id,
      serialNo: r.serial_no,
      palletNo: r.pallet_no,
      warrantyYears: r.warranty_years || 0,
      currentOwnerId: r.current_owner_id,
      ownerName: r.owner_name,
      ownerPhone: r.owner_phone,
      leadId: r.lead_id,
      clientName: r.client_name,
      clientPhone: r.client_phone,
      status: r.status,
      remarks: r.remarks,
      productName: r.product_name,
      wattCapacity: r.watt_capacity,
      brand: r.brand,
      modelNo: r.model_no,
      categoryName: r.category_name,
      categoryCode: r.category_code,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    stats: {
      total: Number(stats.total || 0),
      inStock: Number(stats.in_stock || 0),
      assigned: Number(stats.assigned || 0),
      installed: Number(stats.installed || 0),
      returned: Number(stats.returned || 0),
    }
  });
}));

// 3. POST /api/serials/bulk-inward - Bulk upload serials (Scan/Paste, Range Generator, CSV)
router.post('/bulk-inward', authorizeAny(['serials.inward', 'serials.manage', 'products.update', 'products.create']), asyncHandler(async (req, res) => {
  const { productId, palletNo, warrantyYears, warrantyUnit = 'years', warrantyValue, remarks, serialList, rangeConfig } = req.body;

  if (!productId) {
    return res.status(422).json({ message: 'Product is required for inward' });
  }

  // Fetch product and ensure category is serial-tracked
  const [prods] = await pool.query(`
    SELECT p.id, p.name, p.category_id, c.requires_serials, c.name as category_name
    FROM products p
    JOIN product_categories c ON c.id = p.category_id
    WHERE p.id = ?
  `, [productId]);

  if (!prods.length) {
    return res.status(404).json({ message: 'Product not found' });
  }

  const product = prods[0];
  if (!product.requires_serials && product.category_id) {
    await pool.query('UPDATE product_categories SET requires_serials = 1 WHERE id = ?', [product.category_id]);
  }

  // Compile list of serial numbers to insert
  let rawSerials = [];

  if (Array.isArray(serialList) && serialList.length > 0) {
    rawSerials = serialList;
  } else if (typeof serialList === 'string' && serialList.trim()) {
    rawSerials = serialList.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
  } else if (rangeConfig && rangeConfig.startNum !== undefined && rangeConfig.endNum !== undefined) {
    const prefix = String(rangeConfig.prefix || '').trim();
    const start = parseInt(rangeConfig.startNum, 10);
    const end = parseInt(rangeConfig.endNum, 10);
    const padding = parseInt(rangeConfig.padding || 0, 10);

    if (isNaN(start) || isNaN(end) || start > end) {
      return res.status(422).json({ message: 'Invalid start or end number for sequence' });
    }

    if (end - start + 1 > 5000) {
      return res.status(422).json({ message: 'Maximum 5,000 serials can be generated in a single batch' });
    }

    for (let i = start; i <= end; i++) {
      const numStr = padding > 0 ? String(i).padStart(padding, '0') : String(i);
      rawSerials.push(`${prefix}${numStr}`);
    }
  }

  if (!rawSerials.length) {
    return res.status(422).json({ message: 'No valid serial numbers provided to inward' });
  }

  // Deduplicate within the input batch
  const uniqueInputSerials = [];
  const intraDuplicates = [];
  const seen = new Set();

  rawSerials.forEach(s => {
    const clean = String(s).trim();
    if (!clean) return;
    if (seen.has(clean)) {
      intraDuplicates.push(clean);
    } else {
      seen.add(clean);
      uniqueInputSerials.push(clean);
    }
  });

  if (!uniqueInputSerials.length) {
    return res.status(422).json({ message: 'No valid non-empty serial numbers found' });
  }

  // Check against database for already existing serials
  const [existingRows] = await pool.query(
    'SELECT serial_no FROM product_serials WHERE serial_no IN (?)',
    [uniqueInputSerials]
  );

  const existingInDb = new Set(existingRows.map(r => r.serial_no));
  const validSerialsToInsert = uniqueInputSerials.filter(s => !existingInDb.has(s));
  const skippedDuplicates = [...existingInDb];

  if (!validSerialsToInsert.length) {
    return res.status(409).json({
      message: `All ${uniqueInputSerials.length} serial numbers already exist in the database!`,
      skippedCount: skippedDuplicates.length,
      skippedDuplicates
    });
  }

  // Transaction insert
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const finalUnit = warrantyUnit === 'months' ? 'months' : 'years';
    const finalVal = Number(warrantyValue !== undefined && warrantyValue !== null && warrantyValue !== '' ? warrantyValue : (warrantyYears || 0));
    const finalYears = finalUnit === 'months' ? Number((finalVal / 12).toFixed(2)) : finalVal;

    const insertValues = validSerialsToInsert.map(s => [
      product.id,
      product.category_id,
      s,
      palletNo ? String(palletNo).trim() : null,
      finalYears,
      finalUnit,
      finalVal,
      req.user.id,
      'in_stock',
      remarks ? String(remarks).trim() : 'Bulk Inward'
    ]);

    await conn.query(`
      INSERT INTO product_serials (
        product_id, category_id, serial_no, pallet_no, warranty_years,
        warranty_unit, warranty_value, current_owner_id, status, remarks
      ) VALUES ?
    `, [insertValues]);

    // Insert Stock Movement log
    await conn.query(`
      INSERT INTO stock_movements (
        product_id, from_owner_id, to_owner_id, movement_type, quantity, remarks, created_by
      ) VALUES (?, ?, ?, 'inward', ?, ?, ?)
    `, [
      product.id,
      req.user.id,
      req.user.id,
      validSerialsToInsert.length,
      `Bulk inwarded ${validSerialsToInsert.length} units of ${product.name} (Pallet: ${palletNo || 'N/A'})`,
      req.user.id
    ]);

    await conn.commit();

    await audit(req.user.id, 'serials.bulk_inward', 'product_serials', product.id, {
      productName: product.name,
      insertedCount: validSerialsToInsert.length,
      palletNo
    }, req);

    res.status(201).json({
      success: true,
      message: `Successfully inwarded ${validSerialsToInsert.length} serial numbers into stock!`,
      insertedCount: validSerialsToInsert.length,
      skippedCount: skippedDuplicates.length + intraDuplicates.length,
      skippedDuplicates
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// 4a. DELETE /api/serials/product-stock/:productId - Delete all unassigned in-stock serials of a product
router.delete('/product-stock/:productId', authorize('serials.view'), asyncHandler(async (req, res) => {
  const isAllowed = await hasGlobalUserScope(req.user);
  if (!isAllowed) {
    return res.status(403).json({
      message: 'Permission denied: Only Admin and Admin employees can delete stock items.'
    });
  }

  const productId = Number(req.params.productId);
  const targetOwnerId = req.query.owner_id
    ? Number(req.query.owner_id)
    : (req.user.parent_id && req.user.role_code === 'EMPLOYEE' ? Number(req.user.parent_id) : Number(req.user.id));

  // Check product exists
  const [productRows] = await pool.query('SELECT id, name FROM products WHERE id = ?', [productId]);
  if (!productRows.length) {
    return res.status(404).json({ message: 'Product not found' });
  }
  const product = productRows[0];

  // Fetch all serials of this product for this owner
  const [allOwnerSerials] = await pool.query(`
    SELECT id, serial_no, status, lead_id
    FROM product_serials
    WHERE product_id = ? AND current_owner_id = ?
  `, [productId, targetOwnerId]);

  if (!allOwnerSerials.length) {
    return res.status(404).json({ message: `No stock records found for "${product.name}" in this account.` });
  }

  // Find serials that have active invoices
  const serialIds = allOwnerSerials.map(s => s.id);
  const [activeInvoiced] = await pool.query(`
    SELECT DISTINCT iis.serial_id
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    WHERE iis.serial_id IN (?) AND i.status != 'cancelled'
  `, [serialIds]);
  const activeInvoiceSet = new Set(activeInvoiced.map(r => r.serial_id));

  // Segregate protected (installed/assigned) from deletable in-stock
  const protectedSerials = allOwnerSerials.filter(s =>
    s.status !== 'in_stock' || s.lead_id !== null || activeInvoiceSet.has(s.id)
  );
  const deletableSerials = allOwnerSerials.filter(s =>
    s.status === 'in_stock' && s.lead_id === null && !activeInvoiceSet.has(s.id)
  );

  if (!deletableSerials.length) {
    return res.status(422).json({
      message: `Cannot delete stock: All ${allOwnerSerials.length} unit(s) of "${product.name}" are already assigned or installed at client sites. Assigned units cannot be deleted.`
    });
  }

  const deletableIds = deletableSerials.map(s => s.id);

  // Clean any non-active invoice_item_serials if any exist
  await pool.query('DELETE FROM invoice_item_serials WHERE serial_id IN (?)', [deletableIds]);

  // Delete serials
  await pool.query('DELETE FROM product_serials WHERE id IN (?)', [deletableIds]);

  await audit(req.user.id, 'serials.product_stock_deleted', 'product_serials', productId, {
    productName: product.name,
    deletedCount: deletableIds.length,
    preservedCount: protectedSerials.length,
    ownerId: targetOwnerId
  }, req);

  let message = `Successfully deleted ${deletableIds.length} in-stock serial(s) for "${product.name}".`;
  if (protectedSerials.length > 0) {
    message += ` (${protectedSerials.length} assigned/installed unit(s) were protected and kept safe).`;
  }

  res.json({
    success: true,
    message,
    deletedCount: deletableIds.length,
    preservedCount: protectedSerials.length
  });
}));

// 4b. DELETE /api/serials/:id - Delete a serial only if it is in_stock and unassigned
router.delete('/:id', authorize('serials.view'), asyncHandler(async (req, res) => {
  const isAllowed = await hasGlobalUserScope(req.user);
  if (!isAllowed) {
    return res.status(403).json({
      message: 'Permission denied: Only Admin and Admin employees can delete stock serials.'
    });
  }

  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM product_serials WHERE id = ?', [id]);

  if (!rows.length) {
    return res.status(404).json({ message: 'Serial not found' });
  }

  const serial = rows[0];

  // Strictly block if assigned or installed
  if (serial.status !== 'in_stock' || serial.lead_id) {
    return res.status(422).json({
      message: `Cannot delete serial "${serial.serial_no}": It is currently ${serial.status === 'installed' || serial.lead_id ? 'installed at a client site' : `marked as ${serial.status}`}. Only unassigned In-Stock serials can be deleted.`
    });
  }

  // Check active invoices
  const [activeInvoices] = await pool.query(`
    SELECT i.invoice_no, i.status
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    WHERE iis.serial_id = ? AND i.status != 'cancelled'
    LIMIT 1
  `, [id]);

  if (activeInvoices.length) {
    return res.status(422).json({
      message: `Cannot delete serial "${serial.serial_no}": It is linked to active Invoice #${activeInvoices[0].invoice_no} (${activeInvoices[0].status}). Assigned serials cannot be deleted.`
    });
  }

  // Check returns/credit notes
  const [activeReturns] = await pool.query(
    'SELECT 1 FROM credit_note_serials WHERE serial_id = ? LIMIT 1',
    [id]
  );
  if (activeReturns.length) {
    return res.status(422).json({
      message: `Cannot delete serial "${serial.serial_no}": It is linked to credit note / return records.`
    });
  }

  // Clean any historical non-active invoice_item_serials
  await pool.query('DELETE FROM invoice_item_serials WHERE serial_id = ?', [id]);

  // Delete serial
  await pool.query('DELETE FROM product_serials WHERE id = ?', [id]);
  await audit(req.user.id, 'serial.deleted', 'product_serials', id, {
    serialNo: serial.serial_no,
    productId: serial.product_id
  }, req);

  res.json({ success: true, message: `Serial ${serial.serial_no} deleted successfully` });
}));

// 5. PUT /api/serials/:id - Edit serial details (only if in_stock and unassigned)
router.put('/:id', authorize('serials.view'), asyncHandler(async (req, res) => {
  const isAllowed = await hasGlobalUserScope(req.user);
  if (!isAllowed) {
    return res.status(403).json({
      message: 'Permission denied: Only Admin and Admin employees can edit stock serials.'
    });
  }

  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM product_serials WHERE id = ?', [id]);

  if (!rows.length) {
    return res.status(404).json({ message: 'Serial not found' });
  }

  const serial = rows[0];

  // Strictly block if assigned or installed
  if (serial.status !== 'in_stock' || serial.lead_id) {
    return res.status(422).json({
      message: `Cannot edit serial "${serial.serial_no}": It is currently ${serial.status === 'installed' || serial.lead_id ? 'installed at a client site' : `marked as ${serial.status}`}. Assigned and installed serials cannot be modified.`
    });
  }

  // Check if serial is attached to any active invoice
  const [activeInvoices] = await pool.query(`
    SELECT i.invoice_no, i.status
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    WHERE iis.serial_id = ? AND i.status != 'cancelled'
    LIMIT 1
  `, [id]);

  if (activeInvoices.length) {
    return res.status(422).json({
      message: `Cannot edit serial "${serial.serial_no}": It is linked to active Invoice #${activeInvoices[0].invoice_no} (${activeInvoices[0].status}). Assigned serials cannot be modified.`
    });
  }

  const { serial_no, pallet_no, warranty_years, warranty_unit, warranty_value, remarks } = req.body;
  const newSerialNo = serial_no ? String(serial_no).trim() : '';
  if (!newSerialNo) {
    return res.status(422).json({ message: 'Serial number cannot be empty' });
  }

  // Check if new serial_no conflicts with another record
  if (newSerialNo.toLowerCase() !== serial.serial_no.toLowerCase()) {
    const [existing] = await pool.query(
      'SELECT id FROM product_serials WHERE LOWER(serial_no) = LOWER(?) AND id != ? LIMIT 1',
      [newSerialNo, id]
    );
    if (existing.length) {
      return res.status(409).json({ message: `Serial number "${newSerialNo}" already exists in the system.` });
    }
  }

  const cleanPalletNo = pallet_no ? String(pallet_no).trim() : null;
  const cleanUnit = warranty_unit === 'months' ? 'months' : (serial.warranty_unit || 'years');
  const cleanVal = warranty_value !== undefined && warranty_value !== null && warranty_value !== ''
    ? Number(warranty_value)
    : (warranty_years !== undefined && warranty_years !== null && warranty_years !== '' ? Number(warranty_years) : (serial.warranty_value || serial.warranty_years));
  const cleanYears = cleanUnit === 'months' ? Number((cleanVal / 12).toFixed(2)) : cleanVal;
  const cleanRemarks = remarks !== undefined && remarks !== null ? String(remarks).trim() : serial.remarks;

  await pool.query(`
    UPDATE product_serials
    SET serial_no = ?, pallet_no = ?, warranty_years = ?, warranty_unit = ?, warranty_value = ?, remarks = ?, updated_at = NOW()
    WHERE id = ?
  `, [newSerialNo, cleanPalletNo, cleanYears, cleanUnit, cleanVal, cleanRemarks, id]);

  // Keep invoice_item_serials consistent
  await pool.query('UPDATE invoice_item_serials SET serial_no = ? WHERE serial_id = ?', [newSerialNo, id]);

  await audit(req.user.id, 'serial.updated', 'product_serials', id, {
    oldSerialNo: serial.serial_no,
    newSerialNo,
    palletNo: cleanPalletNo,
    warrantyYears: cleanWarranty,
    remarks: cleanRemarks
  }, req);

  res.json({
    success: true,
    message: `Serial ${newSerialNo} updated successfully`,
    serial: {
      ...serial,
      serial_no: newSerialNo,
      pallet_no: cleanPalletNo,
      warranty_years: cleanWarranty,
      remarks: cleanRemarks
    }
  });
}));


// 6. GET /api/serials/track - Scoped Track Serials & Custody Audit API
router.get('/track', authorize('serials.view'), asyncHandler(async (req, res) => {
  const { userIds: ownerIds, hasGlobalScope } = await userVisibilityScope(req.user);

  const clauses = [];
  const params = [];

  // Keep transferred/installed serial history visible when either side belongs
  // to the signed-in user's permitted hierarchy.
  if (!hasGlobalScope) {
    clauses.push(`(
      s.current_owner_id IN (?)
      OR s.id IN (
        SELECT iis.serial_id
        FROM invoice_item_serials iis
        JOIN invoices i ON i.id = iis.invoice_id
        WHERE (i.buyer_type = 'hierarchy_user' AND i.buyer_id IN (?)) OR i.seller_id IN (?)
      )
      OR s.lead_id IN (
        SELECT id FROM leads
        WHERE lead_owner_id IN (?) OR added_by IN (?) OR assigned_to_id IN (?)
      )
    )`);
    params.push(ownerIds, ownerIds, ownerIds, ownerIds, ownerIds, ownerIds);
  }

  if (req.query.product_id) {
    clauses.push('s.product_id = ?');
    params.push(Number(req.query.product_id));
  }

  if (req.query.status) {
    clauses.push('s.status = ?');
    params.push(req.query.status);
  }

  if (req.query.owner_id) {
    clauses.push('s.current_owner_id = ?');
    params.push(Number(req.query.owner_id));
  }

  if (req.query.search) {
    const q = `%${String(req.query.search).trim()}%`;
    clauses.push('(s.serial_no LIKE ? OR s.pallet_no LIKE ? OR p.name LIKE ? OR u.name LIKE ? OR l.name LIKE ? OR l.consumer_no LIKE ?)');
    params.push(q, q, q, q, q, q);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [rows] = await pool.query(`
    SELECT
      s.id,
      s.serial_no,
      s.pallet_no,
      s.warranty_years,
      s.warranty_unit,
      s.warranty_value,
      s.status,
      s.remarks,
      s.created_at,
      s.updated_at,
      p.id as product_id,
      p.name as product_name,
      p.watt_capacity,
      p.brand,
      p.model_no,
      p.hsn_code,
      c.name as category_name,
      c.unit_label,
      u.id as current_owner_id,
      u.name as current_owner_name,
      u.phone as current_owner_phone,
      ur.name as current_owner_role,
      l.id as lead_id,
      l.name as client_name,
      l.phone as client_phone,
      l.consumer_no,
      l.application_number,
      l.applied_capacity,
      COALESCE(ci.name, l.sub_district, '') as client_city,
      COALESCE(st.name, '') as client_state
    FROM product_serials s
    JOIN products p ON p.id = s.product_id
    JOIN product_categories c ON c.id = COALESCE(p.category_id, s.category_id)
    LEFT JOIN users u ON u.id = s.current_owner_id
    LEFT JOIN roles ur ON ur.id = u.role_id
    LEFT JOIN leads l ON l.id = s.lead_id
    LEFT JOIN geographic_cities ci ON ci.id = l.city_id
    LEFT JOIN geographic_states st ON st.id = l.state_id
    ${whereSql}
    ORDER BY s.id DESC
    LIMIT 500
  `, params);

  // Summary Statistics (Scoped)
  let statsScopeSql = '';
  let statsParams = [];
  if (!hasGlobalScope) {
    statsScopeSql = `WHERE (
      s.current_owner_id IN (?)
      OR s.id IN (
        SELECT iis.serial_id
        FROM invoice_item_serials iis
        JOIN invoices i ON i.id = iis.invoice_id
        WHERE (i.buyer_type = 'hierarchy_user' AND i.buyer_id IN (?)) OR i.seller_id IN (?)
      )
      OR s.lead_id IN (
        SELECT id FROM leads
        WHERE lead_owner_id IN (?) OR added_by IN (?) OR assigned_to_id IN (?)
      )
    )`;
    statsParams = [ownerIds, ownerIds, ownerIds, ownerIds, ownerIds, ownerIds];
  }

  const [statsRows] = await pool.query(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN s.status = 'in_stock' THEN 1 ELSE 0 END) as in_stock,
      SUM(CASE WHEN s.status = 'installed' THEN 1 ELSE 0 END) as installed,
      SUM(CASE WHEN s.status = 'returned' THEN 1 ELSE 0 END) as returned,
      COUNT(DISTINCT s.product_id) as total_products,
      COUNT(DISTINCT s.current_owner_id) as total_custodians
    FROM product_serials s
    ${statsScopeSql}
  `, statsParams);

  // Filter products scoped
  const [filterProducts] = await pool.query(`
    SELECT DISTINCT p.id, p.name
    FROM products p
    JOIN product_serials s ON s.product_id = p.id
    ${statsScopeSql}
    ORDER BY p.name ASC
  `, statsParams);

  // Filter owners scoped
  const [filterOwners] = await pool.query(`
    SELECT DISTINCT u.id, u.name, r.name as role_name, r.rank as role_rank
    FROM users u
    JOIN roles r ON r.id = u.role_id
    JOIN product_serials s ON s.current_owner_id = u.id
    ${statsScopeSql}
    ORDER BY r.rank ASC, u.name ASC
  `, statsParams);

  res.json({
    items: rows,
    stats: statsRows[0] || { total: 0, in_stock: 0, installed: 0, returned: 0, total_products: 0, total_custodians: 0 },
    filterProducts,
    filterOwners
  });
}));

// 7. GET /api/serials/track/:id/timeline - Detailed step-by-step lifecycle journey for a specific serial
router.get('/track/:id/timeline', authorize('serials.view'), asyncHandler(async (req, res) => {
  const serialId = Number(req.params.id);

  // 1. Fetch Serial Details
  const [serials] = await pool.query(`
    SELECT
      s.*,
      p.name as product_name, p.watt_capacity, p.brand, p.model_no, p.hsn_code,
      c.name as category_name, c.unit_label,
      u.name as current_owner_name, u.phone as current_owner_phone, ur.name as current_owner_role,
      l.name as client_name, l.phone as client_phone, l.consumer_no, l.application_number,
      l.applied_capacity, l.address as client_address,
      COALESCE(ci.name, l.sub_district, '') as client_city,
      COALESCE(st.name, '') as client_state
    FROM product_serials s
    JOIN products p ON p.id = s.product_id
    JOIN product_categories c ON c.id = COALESCE(p.category_id, s.category_id)
    LEFT JOIN users u ON u.id = s.current_owner_id
    LEFT JOIN roles ur ON ur.id = u.role_id
    LEFT JOIN leads l ON l.id = s.lead_id
    LEFT JOIN geographic_cities ci ON ci.id = l.city_id
    LEFT JOIN geographic_states st ON st.id = l.state_id
    WHERE s.id = ?
  `, [serialId]);

  if (!serials.length) {
    return res.status(404).json({ message: 'Serial number not found' });
  }

  const serial = serials[0];
  const { userIds: ownerIds, hasGlobalScope } = await userVisibilityScope(req.user);
  if (!hasGlobalScope) {
    const [[access]] = await pool.query(`
      SELECT EXISTS(
        SELECT 1 FROM product_serials scoped
        WHERE scoped.id = ? AND (
          scoped.current_owner_id IN (?)
          OR scoped.id IN (
            SELECT iis.serial_id FROM invoice_item_serials iis
            JOIN invoices i ON i.id=iis.invoice_id
            WHERE i.seller_id IN (?) OR (i.buyer_type='hierarchy_user' AND i.buyer_id IN (?))
          )
          OR scoped.lead_id IN (
            SELECT id FROM leads WHERE lead_owner_id IN (?) OR added_by IN (?) OR assigned_to_id IN (?)
          )
        )
      ) allowed
    `, [serialId, ownerIds, ownerIds, ownerIds, ownerIds, ownerIds, ownerIds]);
    if (!Number(access.allowed)) {
      return res.status(403).json({ message: 'This serial is outside your inventory hierarchy' });
    }
  }

  // 2. Fetch Invoice Transfer History (B2B & B2C)
  const [invoices] = await pool.query(`
    SELECT
      i.id as invoice_id,
      i.invoice_no,
      i.invoice_date,
      i.buyer_type,
      i.buyer_id,
      seller.name as seller_name,
      seller_role.name as seller_role,
      buyer_u.name as buyer_user_name,
      buyer_role.name as buyer_role,
      buyer_l.name as client_name,
      buyer_l.consumer_no,
      ii.unit_price,
      ii.gst_rate
    FROM invoice_item_serials iis
    JOIN invoices i ON i.id = iis.invoice_id
    JOIN invoice_items ii ON ii.id = iis.invoice_item_id
    JOIN users seller ON seller.id = i.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    LEFT JOIN users buyer_u ON (i.buyer_type = 'hierarchy_user' AND buyer_u.id = i.buyer_id)
    LEFT JOIN roles buyer_role ON (i.buyer_type = 'hierarchy_user' AND buyer_role.id = buyer_u.role_id)
    LEFT JOIN leads buyer_l ON (i.buyer_type = 'client' AND buyer_l.id = i.buyer_id)
    WHERE iis.serial_id = ?
    ORDER BY i.id ASC
  `, [serialId]);

  // 3. Fetch Return / Credit Note History
  const [creditNotes] = await pool.query(`
    SELECT
      cn.id as credit_note_id,
      cn.credit_note_no,
      cn.issue_date,
      cn.reason,
      i.invoice_no,
      seller.name as restocked_to_seller_name,
      seller_role.name as restocked_to_seller_role
    FROM credit_note_serials cns
    JOIN credit_notes cn ON cn.id = cns.credit_note_id
    JOIN invoices i ON i.id = cn.invoice_id
    JOIN users seller ON seller.id = cn.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    WHERE cns.serial_id = ?
    ORDER BY cn.id ASC
  `, [serialId]);

  // Build Chronological Journey Timeline
  const events = [];

  // Event 1: Manufacturing Inward Genesis
  events.push({
    type: 'inward',
    title: 'Manufactured & Inwarded to Central Warehouse',
    date: serial.created_at,
    actor: 'Central Warehouse / Admin',
    role: 'Central Inventory',
    status: 'In Stock',
    badgeClass: 'rank-4',
    details: `Warranty: ${serial.warranty_years || 5} Years ${serial.pallet_no ? `· Pallet #${serial.pallet_no}` : ''} · Initialized with status in_stock`
  });

  // Event 2...N: Invoices / Transfers
  invoices.forEach(inv => {
    const isClient = inv.buyer_type === 'client';
    const targetName = isClient ? inv.client_name : inv.buyer_user_name;
    const targetRole = isClient ? 'Client Site' : inv.buyer_role;

    events.push({
      type: 'invoice_transfer',
      title: isClient ? `Tax Invoice ${inv.invoice_no} (Client Site Allocation)` : `Tax Invoice ${inv.invoice_no} (Downline Transfer)`,
      date: inv.invoice_date,
      actor: inv.seller_name,
      role: inv.seller_role,
      targetActor: targetName,
      targetRole: targetRole,
      status: isClient ? 'Installed' : 'Transferred',
      badgeClass: isClient ? 'rank-0' : 'rank-3',
      details: `Transferred from ${inv.seller_name} (${inv.seller_role}) to ${targetName} (${targetRole}) at ₹${Number(inv.unit_price).toLocaleString('en-IN')} (+ ${inv.gst_rate}% GST)`
    });
  });

  // Client Site Installation Commissioning (if marked installed and lead attached)
  if (serial.status === 'installed' && serial.lead_id) {
    events.push({
      type: 'installation',
      title: `Commissioned at Consumer Site: ${serial.client_name}`,
      date: serial.updated_at,
      actor: serial.client_name,
      role: 'Client Site',
      status: 'Commissioned & Active',
      badgeClass: 'rank-4',
      details: `Consumer No: ${serial.consumer_no || 'N/A'} · System Capacity: ${serial.applied_capacity || '—'} kW · Location: ${serial.client_address || ''}, ${serial.client_city || ''}, ${serial.client_state || ''}`
    });
  }

  // Credit Notes / Returns
  creditNotes.forEach(cn => {
    events.push({
      type: 'return',
      title: `Goods Return & Credit Note: ${cn.credit_note_no}`,
      date: cn.issue_date,
      actor: cn.restocked_to_seller_name,
      role: cn.restocked_to_seller_role,
      status: 'Returned & Restocked',
      badgeClass: 'rank-1',
      details: `Returned against invoice ${cn.invoice_no}. Reason: "${cn.reason}". Restocked back to ${cn.restocked_to_seller_name} (${cn.restocked_to_seller_role}) stock.`
    });
  });

  // Sort events chronologically
  events.sort((a, b) => new Date(a.date) - new Date(b.date));

  res.json({
    serial,
    timeline: events
  });
}));


// 8. GET /api/serials/my-stock - Dedicated My Stock & Inventory API for any logged-in Member
router.get('/my-stock', authorize('serials.view'), asyncHandler(async (req, res) => {
  const userId = Number(req.user.id);
  const { userIds: ownerIds, hasGlobalScope } = await userVisibilityScope(req.user);
  const defaultOwnerId = hasGlobalScope && req.user.role_code === 'EMPLOYEE'
    ? Number(req.user.parent_id || userId)
    : userId;
  const requestedOwnerId = req.query.owner_id ? Number(req.query.owner_id) : defaultOwnerId;
  if (!ownerIds.includes(requestedOwnerId)) {
    return res.status(403).json({ message: 'Selected stock owner is outside your hierarchy' });
  }
  const targetOwnerId = requestedOwnerId;

  const clauses = ['s.current_owner_id = ?'];
  const params = [targetOwnerId];

  if (req.query.product_id) {
    clauses.push('s.product_id = ?');
    params.push(Number(req.query.product_id));
  }

  if (req.query.status) {
    clauses.push('s.status = ?');
    params.push(req.query.status);
  }

  if (req.query.search) {
    const q = `%${String(req.query.search).trim()}%`;
    clauses.push('(s.serial_no LIKE ? OR s.pallet_no LIKE ? OR p.name LIKE ? OR l.name LIKE ? OR l.consumer_no LIKE ?)');
    params.push(q, q, q, q, q);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  // 1. Serials list in this user's custody
  const [serials] = await pool.query(`
    SELECT
      s.id,
      s.serial_no,
      s.pallet_no,
      s.warranty_years,
      s.warranty_unit,
      s.warranty_value,
      s.status,
      s.remarks,
      s.created_at,
      s.updated_at,
      p.id as product_id,
      p.name as product_name,
      p.watt_capacity,
      p.brand,
      p.model_no,
      p.hsn_code,
      c.name as category_name,
      c.unit_label,
      -- Inward Invoice where this user received the serial
      inw_i.invoice_no as inward_invoice_no,
      inw_i.invoice_date as inward_invoice_date,
      upline.name as upline_seller_name,
      upline_role.name as upline_seller_role,
      -- Client details if installed
      l.id as lead_id,
      l.name as client_name,
      l.phone as client_phone,
      l.consumer_no,
      l.applied_capacity,
      COALESCE(ci.name, l.sub_district, '') as client_city,
      COALESCE(st.name, '') as client_state
    FROM product_serials s
    JOIN products p ON p.id = s.product_id
    JOIN product_categories c ON c.id = COALESCE(p.category_id, s.category_id)
    LEFT JOIN invoice_item_serials inw_iis ON (inw_iis.serial_id = s.id)
    LEFT JOIN invoices inw_i ON (inw_i.id = inw_iis.invoice_id AND inw_i.buyer_type = 'hierarchy_user' AND inw_i.buyer_id = ?)
    LEFT JOIN users upline ON (upline.id = inw_i.seller_id)
    LEFT JOIN roles upline_role ON (upline_role.id = upline.role_id)
    LEFT JOIN leads l ON (l.id = s.lead_id)
    LEFT JOIN geographic_cities ci ON (ci.id = l.city_id)
    LEFT JOIN geographic_states st ON (st.id = l.state_id)
    ${whereSql}
    ORDER BY s.id DESC
    LIMIT 500
  `, [targetOwnerId, ...params]);

  // 2. Summary KPIs for this user
  const [statsRows] = await pool.query(`
    SELECT
      COUNT(*) as total_units,
      SUM(CASE WHEN status = 'in_stock' THEN 1 ELSE 0 END) as in_stock,
      SUM(CASE WHEN status = 'installed' THEN 1 ELSE 0 END) as installed,
      SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) as returned,
      COUNT(DISTINCT product_id) as total_products
    FROM product_serials
    WHERE current_owner_id = ?
  `, [targetOwnerId]);

  const [nonSerialStats] = await pool.query(`
    SELECT
      COALESCE(SUM(ups.quantity), 0) as non_serial_in_stock,
      COUNT(DISTINCT ups.product_id) as non_serial_products
    FROM user_product_stock ups
    JOIN products p ON p.id = ups.product_id
    JOIN product_categories c ON c.id = p.category_id AND c.requires_serials = 0
    WHERE ups.user_id = ? AND ups.quantity > 0
  `, [targetOwnerId]);

  const totalUnits = Number(statsRows[0]?.total_units || 0) + Number(nonSerialStats[0]?.non_serial_in_stock || 0);
  const totalInStock = Number(statsRows[0]?.in_stock || 0) + Number(nonSerialStats[0]?.non_serial_in_stock || 0);
  const totalProductsCount = Number(statsRows[0]?.total_products || 0) + Number(nonSerialStats[0]?.non_serial_products || 0);

  // 3. Product-Wise Summary
  const [productSummary] = await pool.query(`
    SELECT
      p.id as product_id,
      p.name as product_name,
      p.watt_capacity,
      p.brand,
      p.model_no,
      c.name as category_name,
      c.unit_label,
      c.requires_serials,
      SUM(CASE WHEN s.status = 'in_stock' THEN 1 ELSE 0 END) as in_stock_qty,
      SUM(CASE WHEN s.status = 'installed' THEN 1 ELSE 0 END) as installed_qty,
      SUM(CASE WHEN s.status = 'returned' THEN 1 ELSE 0 END) as returned_qty,
      COUNT(s.id) as total_units
    FROM products p
    JOIN product_categories c ON c.id = p.category_id
    JOIN product_serials s ON s.product_id = p.id AND s.current_owner_id = ?
    GROUP BY p.id, p.name, p.watt_capacity, p.brand, p.model_no, c.name, c.unit_label, c.requires_serials
    ORDER BY in_stock_qty DESC, p.name ASC
  `, [targetOwnerId]);

  const [nonSerialSummary] = await pool.query(`
    SELECT
      p.id as product_id,
      p.name as product_name,
      p.watt_capacity,
      p.brand,
      p.model_no,
      c.name as category_name,
      c.unit_label,
      c.requires_serials,
      ups.quantity as in_stock_qty,
      0 as installed_qty,
      0 as returned_qty,
      ups.quantity as total_units
    FROM products p
    JOIN product_categories c ON c.id = p.category_id AND c.requires_serials = 0
    JOIN user_product_stock ups ON ups.product_id = p.id AND ups.user_id = ?
    WHERE ups.quantity > 0
  `, [targetOwnerId]);

  const fullProductSummary = [...productSummary, ...nonSerialSummary].sort((a, b) => Number(b.in_stock_qty) - Number(a.in_stock_qty));

  // 4. Movement History: Inward Purchases + Outward Sales
  const [inwardPurchases] = await pool.query(`
    SELECT
      i.id,
      i.invoice_no as ref_no,
      i.invoice_date as event_date,
      'inward_purchase' as movement_type,
      'Purchased from Upline' as movement_label,
      upline.name as counterparty_name,
      upline_role.name as counterparty_role,
      COUNT(iis.id) as serials_count,
      i.grand_total as amount
    FROM invoices i
    JOIN users upline ON upline.id = i.seller_id
    JOIN roles upline_role ON upline_role.id = upline.role_id
    JOIN invoice_item_serials iis ON iis.invoice_id = i.id
    WHERE i.buyer_type = 'hierarchy_user' AND i.buyer_id = ? AND i.status = 'issued'
    GROUP BY i.id, i.invoice_no, i.invoice_date, upline.name, upline_role.name, i.grand_total
    ORDER BY i.id DESC
    LIMIT 100
  `, [targetOwnerId]);

  const [outwardSales] = await pool.query(`
    SELECT
      i.id,
      i.invoice_no as ref_no,
      i.invoice_date as event_date,
      'outward_sale' as movement_type,
      'Sold / Transferred Downline' as movement_label,
      COALESCE(buyer_u.name, buyer_l.name, 'Client Site') as counterparty_name,
      COALESCE(buyer_role.name, 'Client Site') as counterparty_role,
      COUNT(iis.id) as serials_count,
      i.grand_total as amount
    FROM invoices i
    LEFT JOIN users buyer_u ON (i.buyer_type = 'hierarchy_user' AND buyer_u.id = i.buyer_id)
    LEFT JOIN roles buyer_role ON (i.buyer_type = 'hierarchy_user' AND buyer_role.id = buyer_u.role_id)
    LEFT JOIN leads buyer_l ON (i.buyer_type = 'client' AND buyer_l.id = i.buyer_id)
    JOIN invoice_item_serials iis ON iis.invoice_id = i.id
    WHERE i.seller_id = ? AND i.status = 'issued'
    GROUP BY i.id, i.invoice_no, i.invoice_date, buyer_u.name, buyer_l.name, buyer_role.name, i.grand_total
    ORDER BY i.id DESC
    LIMIT 100
  `, [targetOwnerId]);

  const movements = [...inwardPurchases, ...outwardSales].sort((a, b) => new Date(b.event_date) - new Date(a.event_date));

  // Dropdown products for filter
  const [filterProducts] = await pool.query(`
    SELECT DISTINCT p.id, p.name
    FROM products p
    WHERE p.id IN (
      SELECT product_id FROM product_serials WHERE current_owner_id = ?
      UNION
      SELECT product_id FROM user_product_stock WHERE user_id = ? AND quantity > 0
    )
    ORDER BY p.name ASC
  `, [targetOwnerId, targetOwnerId]);

  const [ownerOptions] = await pool.query(`
    SELECT u.id, u.name, r.name role_name
    FROM users u JOIN roles r ON r.id=u.role_id
    WHERE u.id IN (?) AND u.deleted_at IS NULL AND u.status='active' AND r.code!='CLIENT'
    ORDER BY r.rank, u.name
  `, [ownerIds]);

  res.json({
    serials,
    stats: {
      total_units: totalUnits,
      in_stock: totalInStock,
      installed: Number(statsRows[0]?.installed || 0),
      returned: Number(statsRows[0]?.returned || 0),
      total_products: totalProductsCount
    },
    productSummary: fullProductSummary,
    movements,
    filterProducts,
    ownerOptions,
    selectedOwnerId: targetOwnerId
  });
}));

module.exports = router;
