const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize, authorizeAny } = require('../middleware/authorize');
const audit = require('../services/audit');
const syncLeadBilling = require('../services/syncLeadBilling');
const { hasGlobalUserScope, userVisibilityScope, descendantIds } = require('../services/visibility');

const invoiceUploadDir = path.join(__dirname, '../../uploads/invoices');
fs.mkdirSync(invoiceUploadDir, { recursive: true });

const invoiceUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, done) => {
      done(null, invoiceUploadDir);
    },
    filename: (_req, file, done) => {
      const ext = path.extname(file.originalname).toLowerCase();
      done(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: 25 * 1024 * 1024 }
});

const router = express.Router();

async function readDataOwnerId(req) {
  if (req.user.role_code === 'EMPLOYEE' && await hasGlobalUserScope(req.user)) {
    return Number(req.user.parent_id || req.user.id);
  }
  return Number(req.user.id);
}

async function billingAccess(req) {
  const { userIds, hasGlobalScope } = await userVisibilityScope(req.user);
  return {
    userIds: userIds.map(Number),
    hasGlobalScope,
    dataOwnerId: req.user.role_code === 'EMPLOYEE' && hasGlobalScope
      ? Number(req.user.parent_id || req.user.id)
      : Number(req.user.id),
  };
}

function assertBillingOwner(userIds, ownerId) {
  const id = Number(ownerId);
  if (!userIds.includes(id)) {
    const error = new Error('Selected billing account is outside your hierarchy');
    error.status = 403;
    throw error;
  }
  return id;
}

// Helper to generate formatted sequential numbers
async function generateNumber(type, prefix, options = {}) {
  const currentYear = new Date().getFullYear();
  let counterKey = `${type}_${currentYear}`;
  
  // Get max existing number
  if (type === 'invoice') {
    const userId=Number(options.userId);if(!userId)throw new Error('Seller is required for invoice numbering');
    const connection=options.connection||pool;
    const formatInvoiceNumber=(sequence)=>`${prefix}-${currentYear}-U${String(userId).padStart(6,'0')}-${String(sequence).padStart(4,'0')}`;
    if(options.preview){const [[counter]]=await connection.query("SELECT next_value FROM billing_number_counters WHERE number_type='invoice' AND user_id=? AND number_year=?",[userId,currentYear]);const [[existing]]=await connection.query("SELECT COUNT(*) total FROM invoices WHERE seller_id=? AND YEAR(invoice_date)=?",[userId,currentYear]);const next=Math.max(Number(counter?.next_value||0),Number(existing?.total||0))+1;return formatInvoiceNumber(next);}
    await connection.query("INSERT IGNORE INTO billing_number_counters (number_type,user_id,number_year,next_value) SELECT 'invoice',?,?,COUNT(*) FROM invoices WHERE seller_id=? AND YEAR(invoice_date)=?",[userId,currentYear,userId,currentYear]);
    const [[counter]]=await connection.query("SELECT next_value FROM billing_number_counters WHERE number_type='invoice' AND user_id=? AND number_year=? FOR UPDATE",[userId,currentYear]);
    const next=Number(counter.next_value)+1;await connection.query("UPDATE billing_number_counters SET next_value=? WHERE number_type='invoice' AND user_id=? AND number_year=?",[next,userId,currentYear]);
    return formatInvoiceNumber(next);
  }

  if (type === 'receipt') {
    const connection = options.connection || pool;
    const [[maxRow]] = await connection.query(`
      SELECT MAX(CAST(SUBSTRING_INDEX(receipt_no, '-', -1) AS UNSIGNED)) as max_seq
      FROM invoice_payments
      WHERE receipt_no LIKE ?
    `, [`${prefix}-${currentYear}-%`]);
    const nextSeq = (Number(maxRow?.max_seq) || 0) + 1;
    return `${prefix}-${currentYear}-${String(nextSeq).padStart(4, '0')}`;
  }

  if (type === 'credit_note') {
    const connection = options.connection || pool;
    const [[maxRow]] = await connection.query(`
      SELECT MAX(CAST(SUBSTRING_INDEX(credit_note_no, '-', -1) AS UNSIGNED)) as max_seq
      FROM credit_notes
      WHERE credit_note_no LIKE ?
    `, [`${prefix}-${currentYear}-%`]);
    const nextSeq = (Number(maxRow?.max_seq) || 0) + 1;
    return `${prefix}-${currentYear}-${String(nextSeq).padStart(4, '0')}`;
  }

  return `${prefix}-${Date.now()}`;
}

// 1. GET /api/billing/meta - Fetch eligible buyers, seller's available stock & serials
router.get('/meta', authorize('billing.view'), asyncHandler(async (req, res) => {
  const { userIds, hasGlobalScope, dataOwnerId } = await billingAccess(req);
  const userId = req.query.user_id ? assertBillingOwner(userIds, req.query.user_id) : dataOwnerId;

  // 1. Eligible Buyers: Downline users + Clients
  const [downlineUsers] = await pool.query(`
    SELECT u.id, u.parent_id, u.legacy_source_id, u.legacy_unique_id, u.name, u.phone, u.email,
           r.code as role_code, r.name as role_name, r.rank as role_rank,
           up.business_details->>'$.firm_name' as firm_name
    FROM users u 
    JOIN roles r ON r.id=u.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    WHERE u.id IN (?) AND u.id NOT IN (?, ?) AND u.status='active' AND u.deleted_at IS NULL AND r.code!='CLIENT'
    ORDER BY r.rank, u.name
  `, [userIds, userId, Number(req.user.id)]);

  const [billingOwners] = await pool.query(`
    SELECT u.id, u.parent_id, u.legacy_source_id, u.legacy_unique_id, u.name, u.phone, r.code role_code, r.name role_name, r.rank role_rank, up.business_details->>'$.firm_name' firm_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    WHERE u.id IN (?) AND u.status = 'active' AND u.deleted_at IS NULL AND r.code != 'CLIENT'
    ORDER BY r.rank, u.name
  `, [userIds]);

  // Active Leads from Lead Listing (excluding pending approval, converted clients, and closed leads)
  let leadScopeWhere = `
    l.deleted_at IS NULL
    AND l.approval_status = 'approved'
    AND l.lifecycle_status = 'open'
    AND l.conversion_status IN ('lead', 'conversion_pending', 'reverted')
  `;
  let leadScopeParams = [];
  if (!hasGlobalScope) {
    leadScopeWhere += ` AND (l.lead_owner_id IN (?) OR l.added_by IN (?) OR l.assigned_to_id IN (?) OR l.supervisor_id IN (?))`;
    leadScopeParams.push(userIds, userIds, userIds, userIds);
  }

  const [clients] = await pool.query(`
    SELECT
      l.id, l.name, l.phone,
      COALESCE(ci.name, l.sub_district, '') as city,
      COALESCE(st.name, '') as state,
      COALESCE(l.applied_capacity, l.support_capacity, '') as system_capacity,
      COALESCE(l.application_number, l.consumer_no, '') as lead_number,
      l.lead_owner_id,
      COALESCE(o.name, 'Unassigned') as owner_name,
      COALESCE(o.phone, '') as owner_phone,
      COALESCE(orr.code, '') as owner_role_code,
      COALESCE(orr.name, '') as owner_role_name,
      COALESCE(orr.rank, 99) as owner_role_rank,
      COALESCE(up.business_details->>'$.firm_name', up.business_details->>'$.dealerFirmName', '') as owner_firm_name
    FROM leads l
    LEFT JOIN geographic_cities ci ON ci.id = l.city_id
    LEFT JOIN geographic_states st ON st.id = l.state_id
    LEFT JOIN users o ON o.id = l.lead_owner_id
    LEFT JOIN roles orr ON orr.id = o.role_id
    LEFT JOIN user_profiles up ON up.user_id = o.id
    WHERE ${leadScopeWhere}
    ORDER BY COALESCE(orr.rank, 99) ASC, COALESCE(o.name, 'ZZZ') ASC, l.name ASC
  `, leadScopeParams);

  // 2. Seller's Available Products and Serials
  const [products] = await pool.query(`
    SELECT
      p.id, p.name, p.watt_capacity, p.brand, p.model_no, p.hsn_code, p.gst_rate,
      c.name as category_name, c.unit_label as category_unit_label, c.requires_serials as category_requires_serials
    FROM products p
    JOIN product_categories c ON c.id = p.category_id
    WHERE p.is_active = 1
    ORDER BY c.requires_serials DESC, p.name ASC
  `);

  // Fetch available in_stock serials strictly owned by this seller (Admin or Downline Partner)
  const serialQuery = 'SELECT id, product_id, category_id, serial_no, pallet_no, warranty_years FROM product_serials WHERE status = "in_stock" AND current_owner_id = ?';
  const serialParams = [userId];

  const [availableSerials] = await pool.query(serialQuery, serialParams);

  // Group serials by product_id
  const serialsByProduct = {};
  availableSerials.forEach(s => {
    if (!serialsByProduct[s.product_id]) serialsByProduct[s.product_id] = [];
    serialsByProduct[s.product_id].push(s);
  });

  // Fetch non-serial quantity stock for this seller
  const [stockRows] = await pool.query('SELECT product_id, quantity FROM user_product_stock WHERE user_id = ?', [userId]);
  const stockByProduct = {};
  stockRows.forEach(r => {
    stockByProduct[r.product_id] = Number(r.quantity || 0);
  });

  const productsWithStock = products.map(p => {
    const isSerial = Boolean(p.category_requires_serials);
    const availableSerials = serialsByProduct[p.id] || [];
    const nonSerialQty = stockByProduct[p.id] || 0;
    return {
      ...p,
      requiresSerials: isSerial,
      availableSerials,
      availableSerialCount: availableSerials.length,
      availableQuantity: isSerial ? availableSerials.length : nonSerialQty,
      isUnlimitedStock: false
    };
  });

  // Next suggested invoice number
  const nextInvoiceNo = await generateNumber('invoice', 'INV', {userId,preview:true});

  // Default terms & conditions from financial settings
  const [termsRows] = await pool.query("SELECT setting_value FROM app_settings WHERE setting_key='terms_and_conditions' AND category='financial'");
  const defaultTerms = termsRows[0]?.setting_value || '1. Goods once sold will be serviced under standard manufacturer warranty.\n2. Payment due on receipt.';

  res.json({
    downlineUsers,
    billingOwners,
    selectedOwnerId: userId,
    canViewAll: hasGlobalScope,
    clients,
    products: productsWithStock,
    nextInvoiceNo,
    defaultTerms
  });
}));

// 2. GET /api/billing/invoices - List invoices with filters & statistics
router.get('/invoices', authorize('billing.view'), asyncHandler(async (req, res) => {
  const requesterId = Number(req.user.id);
  const { userIds, hasGlobalScope, dataOwnerId } = await billingAccess(req);
  const mode = req.query.mode || 'issued'; // 'issued' (Sales) or 'received' (Purchases)

  const clauses = [];
  const params = [];

  let scopedAccountIds;
  if (req.query.user_id && req.query.user_id !== 'mine' && req.query.user_id !== 'all') {
    const ownerTargetId = assertBillingOwner(userIds, req.query.user_id);
    const downlineUserIds = await descendantIds(ownerTargetId, pool, false);
    scopedAccountIds = Array.isArray(downlineUserIds) && downlineUserIds.length > 0
      ? downlineUserIds.filter(id => userIds.includes(Number(id)))
      : [ownerTargetId];
  } else if (req.query.scope === 'all' || req.query.user_id === 'all') {
    scopedAccountIds = userIds;
  } else if (hasGlobalScope) {
    // Preserve the administrator's default "current account" view. Global
    // users can explicitly request all accounts or choose one account.
    scopedAccountIds = [dataOwnerId];
  } else {
    scopedAccountIds = userIds;
  }

  if (mode === 'received') {
    clauses.push('i.buyer_type = "hierarchy_user" AND i.buyer_id IN (?)');
    params.push(scopedAccountIds);
  } else {
    clauses.push('i.seller_id IN (?)');
    params.push(scopedAccountIds);
  }

  if (req.query.payment_status) {
    clauses.push('i.payment_status = ?');
    params.push(req.query.payment_status);
  }

  if (req.query.search) {
    const s = `%${String(req.query.search).trim()}%`;
    clauses.push('(i.invoice_no LIKE ? OR seller.name LIKE ? OR buyer_u.name LIKE ? OR buyer_l.name LIKE ?)');
    params.push(s, s, s, s);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [invoices] = await pool.query(`
    SELECT
      i.*,
      COALESCE(cn_summary.total_credited, 0) as total_credited,
      COALESCE(cn_summary.cn_count, 0) as cn_count,
      seller.name as seller_name, seller.phone as seller_phone, seller_role.name as seller_role,
      buyer_u.name as buyer_user_name, buyer_u.phone as buyer_user_phone, buyer_role.name as buyer_role,
      buyer_l.name as client_name, buyer_l.phone as client_phone, COALESCE(buyer_l.sub_district, buyer_l.address, '') as client_city
    FROM invoices i
    JOIN users seller ON seller.id = i.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    LEFT JOIN users buyer_u ON (i.buyer_type = 'hierarchy_user' AND buyer_u.id = i.buyer_id)
    LEFT JOIN roles buyer_role ON (i.buyer_type = 'hierarchy_user' AND buyer_role.id = buyer_u.role_id)
    LEFT JOIN leads buyer_l ON (i.buyer_type = 'client' AND buyer_l.id = i.buyer_id)
    LEFT JOIN (
      SELECT invoice_id, SUM(grand_total) as total_credited, COUNT(id) as cn_count
      FROM credit_notes
      GROUP BY invoice_id
    ) cn_summary ON cn_summary.invoice_id = i.id
    ${whereSql}
    ORDER BY i.id DESC
    LIMIT 300
  `, params);

  // Overall Statistics for this user/admin
  let statsClause = '';
  let statsParams = [];
  if (mode === 'received') {
    statsClause = 'WHERE buyer_type = "hierarchy_user" AND buyer_id IN (?) AND status != "cancelled"';
  } else {
    statsClause = 'WHERE seller_id IN (?) AND status != "cancelled"';
  }
  statsParams = [scopedAccountIds];

  const [statsRows] = await pool.query(`
    SELECT
      COUNT(*) as total_invoices,
      COALESCE(SUM(grand_total), 0) as total_invoiced_amount,
      COALESCE(SUM(paid_amount), 0) as total_paid_amount,
      COALESCE(SUM(balance_amount), 0) as total_outstanding_amount
    FROM invoices
    ${statsClause}
  `, statsParams);

  // Total Credit Notes
  let cnStatsClause = '';
  let cnStatsParams = [];
  cnStatsClause = 'WHERE seller_id IN (?)';
  cnStatsParams = [scopedAccountIds];
  const [cnStatsRows] = await pool.query(`
    SELECT COALESCE(SUM(grand_total), 0) as total_cn_amount
    FROM credit_notes
    ${cnStatsClause}
  `, cnStatsParams);
  const totalCnAmount = Number(cnStatsRows[0]?.total_cn_amount || 0);

  // Also calculate purchases received if hierarchy user
  let purchasesPayable = 0;
  if (mode === 'received') {
    const [purRows] = await pool.query(`
      SELECT COALESCE(SUM(balance_amount), 0) as total_payable
      FROM invoices
      WHERE buyer_type = 'hierarchy_user' AND buyer_id IN (?)
    `, [scopedAccountIds]);
    purchasesPayable = Number(purRows[0]?.total_payable || 0);
  }

  const stats = statsRows[0] || { total_invoices: 0, total_invoiced_amount: 0, total_paid_amount: 0, total_outstanding_amount: 0 };
  let totalPaidAmount = Number(stats.total_paid_amount || 0);
  let totalOutstandingAmount = Number(stats.total_outstanding_amount || 0);

  if (mode === 'issued') {
    const [buyerStatsRows] = await pool.query(`
      SELECT buyer_type, buyer_id, COALESCE(SUM(grand_total), 0) as total_invoiced, COALESCE(SUM(paid_amount), 0) as total_paid
      FROM invoices
      ${statsClause}
      GROUP BY buyer_type, buyer_id
    `, statsParams);

    const clientBuyerIds = buyerStatsRows.filter(b => b.buyer_type === 'client').map(b => b.buyer_id);
    let clientPayMap = {};
    if (clientBuyerIds.length > 0) {
      const [clientPayments] = await pool.query(`
        SELECT lead_id, COALESCE(SUM(amount), 0) as total_paid
        FROM lead_payments
        WHERE lead_id IN (?)
        GROUP BY lead_id
      `, [clientBuyerIds]);
      clientPayments.forEach(cp => {
        clientPayMap[cp.lead_id] = Number(cp.total_paid);
      });
    }

    let calculatedCollected = 0;
    let calculatedOutstanding = 0;
    buyerStatsRows.forEach(b => {
      const bInvoiced = Number(b.total_invoiced || 0);
      const bPaid = b.buyer_type === 'client'
        ? (clientPayMap[b.buyer_id] !== undefined ? clientPayMap[b.buyer_id] : Number(b.total_paid || 0))
        : Number(b.total_paid || 0);
      calculatedCollected += bPaid;
      calculatedOutstanding += Math.max(0, bInvoiced - bPaid);
    });

    totalPaidAmount = calculatedCollected;
    totalOutstandingAmount = Math.max(0, Number(stats.total_invoiced_amount || 0) - calculatedCollected - totalCnAmount);
  }

  res.json({
    data: invoices.map(inv => ({
      id: inv.id,
      invoiceNo: inv.invoice_no,
      invoiceType: inv.invoice_type,
      sellerId: inv.seller_id,
      sellerName: inv.seller_name,
      sellerPhone: inv.seller_phone,
      sellerRole: inv.seller_role,
      buyerType: inv.buyer_type,
      buyerId: inv.buyer_id,
      buyerName: inv.buyer_type === 'client' ? inv.client_name : inv.buyer_user_name,
      buyerPhone: inv.buyer_type === 'client' ? inv.client_phone : inv.buyer_user_phone,
      buyerRole: inv.buyer_type === 'client' ? 'Client' : inv.buyer_role,
      creditedAmount: Number(inv.total_credited || 0),
      creditNoteCount: Number(inv.cn_count || 0),
      clientCity: inv.client_city,
      invoiceDate: inv.invoice_date,
      dueDate: inv.due_date,
      subtotal: Number(inv.subtotal || 0),
      discountAmount: Number(inv.discount_amount || 0),
      taxableAmount: Number(inv.taxable_amount || 0),
      cgstAmount: Number(inv.cgst_amount || 0),
      sgstAmount: Number(inv.sgst_amount || 0),
      igstAmount: Number(inv.igst_amount || 0),
      taxAmount: Number(inv.tax_amount || 0),
      grandTotal: Number(inv.grand_total || 0),
      paidAmount: Number(inv.paid_amount || 0),
      balanceAmount: Number(inv.balance_amount || 0),
      paymentStatus: inv.payment_status,
      status: inv.status,
      notes: inv.notes,
      attachmentUrl: inv.attachment_url || null,
      attachmentName: inv.attachment_name || null,
      createdAt: inv.created_at,
      canReturn: Number(inv.created_by || inv.seller_id) === requesterId,
    })),
    stats: {
      totalInvoices: Number(stats.total_invoices || 0),
      totalSalesInvoiced: mode === 'issued' ? Number(stats.total_invoiced_amount || 0) : 0,
      totalPurchases: mode === 'received' ? Number(stats.total_invoiced_amount || 0) : 0,
      totalCollected: mode === 'issued' ? totalPaidAmount : 0,
      totalPaidToSuppliers: mode === 'received' ? Number(stats.total_paid_amount || 0) : 0,
      totalCreditNotes: mode === 'issued' ? totalCnAmount : 0,
      outstandingReceivables: mode === 'issued' ? totalOutstandingAmount : 0,
      outstandingPayables: purchasesPayable,
    }
  });
}));

// Helper to enrich buyer and seller information (firm names, GSTIN, addresses, contacts, roles)
function enrichInvoiceParties(invoice, companyProfile = {}) {
  const safeJson = (val) => {
    if (!val) return {};
    if (typeof val === 'object') return val;
    try { return JSON.parse(val); } catch (_) { return {}; }
  };

  const buyerBiz = safeJson(invoice.buyer_business_details);
  const buyerPersonal = safeJson(invoice.buyer_personal_details);
  const buyerLegacy = safeJson(invoice.buyer_legacy_data);
  const clientLegacy = safeJson(invoice.client_legacy_data);

  // --- BUYER DETAILS ---
  const isClient = invoice.buyer_type === 'client';
  const buyerPersonName = isClient ? (invoice.client_name || 'Customer') : (invoice.buyer_user_name || 'Customer');
  const buyerFirmName = isClient
    ? (clientLegacy.firm_name || clientLegacy.company_name || clientLegacy.dealer_firm_name || '')
    : (buyerBiz.dealer_firm_name || buyerBiz.firm_name || buyerLegacy.dealer_firm_name || buyerLegacy.firm_name || '');

  let buyerAddress = '';
  if (isClient) {
    buyerAddress = [invoice.client_address, invoice.client_city, invoice.client_pincode].filter(Boolean).join(', ');
  } else {
    buyerAddress = buyerBiz.business_address || buyerBiz.address || buyerPersonal.address || buyerLegacy.address || '';
    if (!buyerAddress) {
      const geoParts = [buyerPersonal.city, buyerPersonal.state, buyerPersonal.pincode].filter(Boolean);
      if (geoParts.length) buyerAddress = geoParts.join(', ');
    }
    if (!buyerAddress) {
      buyerAddress = 'Hierarchy Office';
    }
  }

  const buyerGstin = isClient
    ? (clientLegacy.gst || clientLegacy.gstin || '')
    : (buyerBiz.gst || buyerBiz.gstin || buyerLegacy.gst || buyerLegacy.gstin || '');

  const buyerPhone = isClient ? (invoice.client_phone || 'N/A') : (invoice.buyer_user_phone || 'N/A');
  const buyerEmail = isClient ? (invoice.client_email || '') : (invoice.buyer_user_email || '');
  const buyerType = isClient ? 'End-User Client' : `Downline ${invoice.buyer_role || 'Partner'}`;

  // --- SELLER DETAILS ---
  const sellerBiz = safeJson(invoice.seller_business_details);
  const sellerPersonal = safeJson(invoice.seller_personal_details);
  const sellerLegacy = safeJson(invoice.seller_legacy_data);
  const isSellerAdmin = (invoice.seller_role_code && String(invoice.seller_role_code).toUpperCase() === 'ADMIN') || Number(invoice.seller_id) === 1;

  const sellerPersonName = invoice.seller_name || 'Duak';
  const sellerFirmName = isSellerAdmin
    ? (companyProfile.company_name || 'Duak Energy Pvt Ltd')
    : (sellerBiz.dealer_firm_name || sellerBiz.firm_name || sellerLegacy.dealer_firm_name || sellerLegacy.firm_name || companyProfile.company_name || 'Duak Energy Pvt Ltd');

  let sellerAddress = '';
  if (isSellerAdmin) {
    sellerAddress = companyProfile.company_address || 'A-5 Udyog Vihar, Road No 17, VKI Area , Sikar Road, Jaipur-302013';
  } else {
    sellerAddress = sellerBiz.business_address || sellerBiz.address || sellerPersonal.address || sellerLegacy.address || companyProfile.company_address || 'A-5 Udyog Vihar, Road No 17, VKI Area , Sikar Road, Jaipur-302013';
  }

  const sellerGstin = isSellerAdmin
    ? (companyProfile.company_gstin || '08AAJCD3535F1ZQ')
    : (sellerBiz.gst || sellerBiz.gstin || sellerLegacy.gst || sellerLegacy.gstin || companyProfile.company_gstin || '');

  const sellerPhone = invoice.seller_phone || companyProfile.company_phone || '+91 8209949186';
  const sellerEmail = invoice.seller_email || companyProfile.company_email || '';
  const sellerRole = invoice.seller_role || 'Admin';

  invoice.buyerDisplayName = buyerPersonName;
  invoice.buyerFirmName = buyerFirmName;
  invoice.buyerDisplayAddress = buyerAddress;
  invoice.buyerDisplayGstin = buyerGstin;
  invoice.buyerDisplayPhone = buyerPhone;
  invoice.buyerDisplayEmail = buyerEmail;
  invoice.buyerDisplayType = buyerType;

  invoice.sellerDisplayName = sellerPersonName;
  invoice.sellerFirmName = sellerFirmName;
  invoice.sellerDisplayAddress = sellerAddress;
  invoice.sellerDisplayGstin = sellerGstin;
  invoice.sellerDisplayPhone = sellerPhone;
  invoice.sellerDisplayEmail = sellerEmail;
  invoice.sellerDisplayRole = sellerRole;

  invoice.attachmentUrl = invoice.attachment_url || null;
  invoice.attachmentName = invoice.attachment_name || null;

  return invoice;
}

// 2b. POST /api/billing/invoices/upload-attachment - Upload any invoice attachment / document
router.post('/invoices/upload-attachment', authorize('billing.create'), invoiceUpload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file was uploaded' });
  }
  const fileUrl = `/uploads/invoices/${req.file.filename}`;
  return res.json({
    success: true,
    url: fileUrl,
    name: req.file.originalname,
    size: req.file.size,
    mimetype: req.file.mimetype
  });
}));

// 3. GET /api/billing/invoices/:id - Detailed invoice view with items, serials, and payments
router.get('/invoices/:id', authorize('billing.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const [invoices] = await pool.query(`
    SELECT
      i.*,
      seller.name as seller_name, seller.phone as seller_phone, seller.email as seller_email,
      seller.legacy_data as seller_legacy_data, seller_role.name as seller_role, seller_role.code as seller_role_code,
      seller_up.business_details as seller_business_details, seller_up.personal_details as seller_personal_details,
      buyer_u.name as buyer_user_name, buyer_u.phone as buyer_user_phone, buyer_u.email as buyer_user_email,
      buyer_u.legacy_data as buyer_legacy_data, buyer_role.name as buyer_role, buyer_role.code as buyer_role_code,
      buyer_up.business_details as buyer_business_details, buyer_up.personal_details as buyer_personal_details,
      buyer_l.name as client_name, buyer_l.phone as client_phone, buyer_l.email as client_email,
      buyer_l.address as client_address, buyer_l.legacy_data as client_legacy_data,
      COALESCE(buyer_l.sub_district, '') as client_city, '' as client_state, COALESCE(buyer_l.zip_code, '') as client_pincode
    FROM invoices i
    JOIN users seller ON seller.id = i.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    LEFT JOIN user_profiles seller_up ON seller_up.user_id = seller.id
    LEFT JOIN users buyer_u ON (i.buyer_type = 'hierarchy_user' AND buyer_u.id = i.buyer_id)
    LEFT JOIN roles buyer_role ON (i.buyer_type = 'hierarchy_user' AND buyer_role.id = buyer_u.role_id)
    LEFT JOIN user_profiles buyer_up ON (i.buyer_type = 'hierarchy_user' AND buyer_up.user_id = buyer_u.id)
    LEFT JOIN leads buyer_l ON (i.buyer_type = 'client' AND buyer_l.id = i.buyer_id)
    WHERE i.id = ?
  `, [id]);

  if (!invoices.length) {
    return res.status(404).json({ message: 'Invoice not found' });
  }

  const invoice = invoices[0];
  const { userIds, hasGlobalScope } = await billingAccess(req);
  const invoiceIsVisible = hasGlobalScope
    || userIds.includes(Number(invoice.seller_id))
    || (invoice.buyer_type === 'hierarchy_user' && userIds.includes(Number(invoice.buyer_id)));
  if (!invoiceIsVisible) {
    return res.status(403).json({ message: 'This invoice is outside your hierarchy' });
  }

  // Fetch Items
  const [items] = await pool.query(`
    SELECT ii.*, p.watt_capacity, p.brand, p.model_no, c.name as category_name, c.requires_serials
    FROM invoice_items ii
    JOIN products p ON p.id = ii.product_id
    JOIN product_categories c ON c.id = p.category_id
    WHERE ii.invoice_id = ?
    ORDER BY ii.id ASC
  `, [id]);

  // Fetch already returned serials and returned quantities for this invoice
  const [returnedSerials] = await pool.query(`
    SELECT cns.serial_id, cn.credit_note_no, cn.issue_date
    FROM credit_note_serials cns
    JOIN credit_notes cn ON cn.id = cns.credit_note_id
    WHERE cn.invoice_id = ?
  `, [id]);

  const returnedSerialMap = {};
  returnedSerials.forEach(rs => {
    returnedSerialMap[rs.serial_id] = rs;
  });

  const [returnedItems] = await pool.query(`
    SELECT cni.invoice_item_id, SUM(cni.quantity) as returned_quantity
    FROM credit_note_items cni
    JOIN credit_notes cn ON cn.id = cni.credit_note_id
    WHERE cn.invoice_id = ?
    GROUP BY cni.invoice_item_id
  `, [id]);

  const returnedItemQtyMap = {};
  returnedItems.forEach(ri => {
    returnedItemQtyMap[ri.invoice_item_id] = Number(ri.returned_quantity || 0);
  });

  // Fetch Serials
  const [serials] = await pool.query(`
    SELECT iis.*, p.name as product_name
    FROM invoice_item_serials iis
    JOIN products p ON p.id = iis.product_id
    WHERE iis.invoice_id = ?
    ORDER BY iis.id ASC
  `, [id]);

  // Group serials by invoice_item_id with return status
  const serialsByItem = {};
  serials.forEach(s => {
    const isReturned = Boolean(returnedSerialMap[s.serial_id]);
    const serialData = {
      ...s,
      isReturned,
      returnedCreditNoteNo: returnedSerialMap[s.serial_id]?.credit_note_no || null
    };
    if (!serialsByItem[s.invoice_item_id]) serialsByItem[s.invoice_item_id] = [];
    serialsByItem[s.invoice_item_id].push(serialData);
  });

  // Fetch Payments
  const [payments] = await pool.query(`
    SELECT ip.*, u.name as created_by_name
    FROM invoice_payments ip
    LEFT JOIN users u ON u.id = ip.created_by
    WHERE ip.invoice_id = ?
    ORDER BY ip.id DESC
  `, [id]);

  // Fetch Company / App Settings for invoice header
  const [settingsRows] = await pool.query("SELECT setting_key, setting_value FROM app_settings WHERE category IN ('web', 'financial')");
  const settings = {};
  settingsRows.forEach(r => { settings[r.setting_key] = r.setting_value; });

  enrichInvoiceParties(invoice, settings);

  res.json({
    invoice: {
      ...invoice,
      subtotal: Number(invoice.subtotal),
      discountAmount: Number(invoice.discount_amount),
      taxableAmount: Number(invoice.taxable_amount),
      cgstAmount: Number(invoice.cgst_amount),
      sgstAmount: Number(invoice.sgst_amount),
      igstAmount: Number(invoice.igst_amount),
      taxAmount: Number(invoice.tax_amount),
      grandTotal: Number(invoice.grand_total),
      paidAmount: Number(invoice.paid_amount),
      balanceAmount: Number(invoice.balance_amount),
    },
    items: items.map(item => ({
      ...item,
      unitPrice: Number(item.unit_price),
      gstRate: Number(item.gst_rate),
      taxableAmount: Number(item.taxable_amount),
      taxAmount: Number(item.tax_amount),
      totalAmount: Number(item.total_amount),
      returnedQuantity: returnedItemQtyMap[item.id] || 0,
      availableReturnQuantity: Math.max(0, Number(item.quantity) - (returnedItemQtyMap[item.id] || 0)),
      isFullyReturned: (returnedItemQtyMap[item.id] || 0) >= Number(item.quantity),
      serials: serialsByItem[item.id] || [],
    })),
    serials,
    payments: payments.map(p => ({
      ...p,
      amount: Number(p.amount)
    })),
    companyProfile: settings
  });
}));

// 3.1 GET /api/billing/invoices/:id/pdf - Stream / Download Tax Invoice PDF
router.get('/invoices/:id/pdf', authorize('billing.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const [invoices] = await pool.query(`
    SELECT
      i.*,
      seller.name as seller_name, seller.phone as seller_phone, seller.email as seller_email,
      seller.legacy_data as seller_legacy_data, seller_role.name as seller_role, seller_role.code as seller_role_code,
      seller_up.business_details as seller_business_details, seller_up.personal_details as seller_personal_details,
      buyer_u.name as buyer_user_name, buyer_u.phone as buyer_user_phone, buyer_u.email as buyer_user_email,
      buyer_u.legacy_data as buyer_legacy_data, buyer_role.name as buyer_role, buyer_role.code as buyer_role_code,
      buyer_up.business_details as buyer_business_details, buyer_up.personal_details as buyer_personal_details,
      buyer_l.name as client_name, buyer_l.phone as client_phone, buyer_l.email as client_email,
      buyer_l.address as client_address, buyer_l.legacy_data as client_legacy_data,
      COALESCE(buyer_l.sub_district, '') as client_city, '' as client_state, COALESCE(buyer_l.zip_code, '') as client_pincode
    FROM invoices i
    JOIN users seller ON seller.id = i.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    LEFT JOIN user_profiles seller_up ON seller_up.user_id = seller.id
    LEFT JOIN users buyer_u ON (i.buyer_type = 'hierarchy_user' AND buyer_u.id = i.buyer_id)
    LEFT JOIN roles buyer_role ON (i.buyer_type = 'hierarchy_user' AND buyer_role.id = buyer_u.role_id)
    LEFT JOIN user_profiles buyer_up ON (i.buyer_type = 'hierarchy_user' AND buyer_up.user_id = buyer_u.id)
    LEFT JOIN leads buyer_l ON (i.buyer_type = 'client' AND buyer_l.id = i.buyer_id)
    WHERE i.id = ?
  `, [id]);

  if (!invoices.length) {
    return res.status(404).json({ message: 'Invoice not found' });
  }

  const invoice = invoices[0];
  const { userIds, hasGlobalScope } = await billingAccess(req);
  const invoiceIsVisible = hasGlobalScope
    || userIds.includes(Number(invoice.seller_id))
    || (invoice.buyer_type === 'hierarchy_user' && userIds.includes(Number(invoice.buyer_id)));
  if (!invoiceIsVisible) {
    return res.status(403).json({ message: 'This invoice is outside your hierarchy' });
  }

  // Fetch Items with Serials
  const [items] = await pool.query(`
    SELECT ii.*, p.watt_capacity, p.brand, p.model_no, c.name as category_name
    FROM invoice_items ii
    JOIN products p ON p.id = ii.product_id
    JOIN product_categories c ON c.id = p.category_id
    WHERE ii.invoice_id = ?
    ORDER BY ii.id ASC
  `, [id]);

  for (const it of items) {
    const [serials] = await pool.query(`
      SELECT ps.id, ps.serial_no
      FROM invoice_item_serials iis
      JOIN product_serials ps ON ps.id = iis.serial_id
      WHERE iis.invoice_item_id = ?
    `, [it.id]);
    it.serials = serials;
  }

  // Fetch Company Settings / Bank Details for PDF
  const [settingsRows] = await pool.query("SELECT setting_key, setting_value FROM app_settings WHERE category IN ('web', 'financial')");
  const companyProfile = {};
  settingsRows.forEach(r => { companyProfile[r.setting_key] = r.setting_value; });

  enrichInvoiceParties(invoice, companyProfile);

  const { generateInvoicePdf } = require('../services/pdfGenerator');
  const pdfBuffer = await generateInvoicePdf({ invoice, items, companyProfile });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="Tax-Invoice-${invoice.invoice_no}.pdf"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
}));

// 4. POST /api/billing/invoices - Create Tax Invoice with Serial Transfers & Ledger Entry
router.post('/invoices', authorize('billing.create'), asyncHandler(async (req, res) => {
  const sellerId = await readDataOwnerId(req);
  const { userIds, hasGlobalScope } = await billingAccess(req);

  const {
    buyerType, // 'hierarchy_user' or 'client'
    buyerId,   // userId or leadId
    invoiceDate,
    dueDate,
    items,     // array of { productId, quantity, unitPrice, gstRate, serialIds }
    discountAmount = 0,
    notes,
    termsAndConditions,
    attachmentUrl,
    attachmentName,
    hierarchySequence // optional array of sequential billing tiers
  } = req.body;

  // Handle Multi-Tier Downline Hierarchy Sequence Billing (Admin & Employee Only)
  if (hierarchySequence && Array.isArray(hierarchySequence) && hierarchySequence.length > 0) {
    if (req.user.role_code !== 'ADMIN' && req.user.role_code !== 'EMPLOYEE' && !hasGlobalScope) {
      return res.status(403).json({ message: 'Hierarchy sequence billing is restricted to Admin and Company Staff.' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(422).json({ message: 'Invoice sequence must contain at least 1 product item' });
    }

    // Collect all requested serial IDs across all items
    const allSeqSerialIds = [];
    items.forEach(item => {
      if (Array.isArray(item.serialIds)) {
        item.serialIds.forEach(sid => allSeqSerialIds.push(Number(sid)));
      }
    });

    // Verify initial stock ownership by the starting seller (sellerId)
    if (allSeqSerialIds.length > 0) {
      const [validSerials] = await pool.query(
        'SELECT id, serial_no FROM product_serials WHERE id IN (?) AND status = "in_stock" AND current_owner_id = ?',
        [allSeqSerialIds, sellerId]
      );
      if (validSerials.length !== allSeqSerialIds.length) {
        return res.status(422).json({
          message: 'Some of the selected serial numbers are either not available in stock or do not belong to your inventory.'
        });
      }
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const createdInvoices = [];

      for (let t = 0; t < hierarchySequence.length; t++) {
        const tier = hierarchySequence[t];
        const tierSellerId = Number(tier.sellerId || (t === 0 ? sellerId : hierarchySequence[t - 1].buyerId));
        const tierBuyerType = tier.buyerType || 'hierarchy_user';
        const tierBuyerId = Number(tier.buyerId);
        const tierItems = (tier.items && tier.items.length > 0) ? tier.items : items;
        const tierDiscount = Number(tier.discountAmount || 0);

        if (!tierBuyerId) {
          throw new Error(`Hierarchy Tier #${t + 1}: Buyer is required.`);
        }

        let tierBuyerName = '';
        let tierLeadId = null;
        if (tierBuyerType === 'client') {
          const [leads] = await conn.query('SELECT id, name FROM leads WHERE id = ? AND deleted_at IS NULL', [tierBuyerId]);
          if (!leads.length) throw new Error(`Hierarchy Tier #${t + 1}: Client not found.`);
          tierBuyerName = leads[0].name;
          tierLeadId = leads[0].id;
        } else {
          const [users] = await conn.query('SELECT id, name FROM users WHERE id = ?', [tierBuyerId]);
          if (!users.length) throw new Error(`Hierarchy Tier #${t + 1}: Downline member not found.`);
          tierBuyerName = users[0].name;
        }

        // Calculate line items for this tier
        let tSubtotal = 0;
        let tTotalTax = 0;
        const tProcessedItems = [];

        for (const item of tierItems) {
          const [prods] = await conn.query(`
            SELECT p.id, p.name, p.hsn_code, p.gst_rate, c.unit_label, c.requires_serials
            FROM products p
            JOIN product_categories c ON c.id = p.category_id
            WHERE p.id = ?
          `, [item.productId]);

          if (!prods.length) throw new Error(`Tier #${t + 1}: Product ID ${item.productId} not found.`);
          const prod = prods[0];

          const qty = prod.requires_serials ? (item.serialIds?.length || 1) : Number(item.quantity || 1);
          const unitPrice = Number(item.unitPrice || 0);
          const gstRate = Number(item.gstRate ?? prod.gst_rate ?? 12.0);

          const taxable = qty * unitPrice;
          const tax = (taxable * gstRate) / 100;
          const itemTotal = taxable + tax;

          tSubtotal += taxable;
          tTotalTax += tax;

          tProcessedItems.push({
            productId: prod.id,
            productName: prod.name,
            hsnCode: prod.hsn_code,
            quantity: qty,
            unitLabel: prod.unit_label || 'Nos',
            unitPrice,
            gstRate,
            taxableAmount: taxable,
            taxAmount: tax,
            cgstAmount: tax / 2,
            sgstAmount: tax / 2,
            igstAmount: 0.00,
            totalAmount: itemTotal,
            requiresSerials: Boolean(prod.requires_serials),
            serialIds: item.serialIds || []
          });
        }

        const tTaxableAmount = Math.max(0, tSubtotal - tierDiscount);
        const tGrandTotal = Math.round(tTaxableAmount + tTotalTax);
        const tBalanceAmount = tGrandTotal;

        const tierInvoiceNo = await generateNumber('invoice', 'INV', { userId: tierSellerId, connection: conn });

        // Insert Invoice
        const [invResult] = await conn.query(`
          INSERT INTO invoices (
            invoice_no, invoice_type, seller_id, buyer_type, buyer_id, lead_id,
            invoice_date, due_date, subtotal, discount_amount, taxable_amount,
            cgst_amount, sgst_amount, igst_amount, tax_amount, grand_total,
            paid_amount, balance_amount, payment_status, status, terms_and_conditions, notes,
            attachment_url, attachment_name, created_by
          ) VALUES (?, 'tax_invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.00, ?, 'unpaid', 'issued', ?, ?, ?, ?, ?)
        `, [
          tierInvoiceNo,
          tierSellerId,
          tierBuyerType,
          tierBuyerId,
          tierLeadId,
          invoiceDate || new Date().toISOString().split('T')[0],
          dueDate || null,
          tSubtotal,
          tierDiscount,
          tTaxableAmount,
          tTotalTax / 2,
          tTotalTax / 2,
          0.00,
          tTotalTax,
          tGrandTotal,
          tBalanceAmount,
          termsAndConditions || 'Payment terms: Due on receipt.',
          tier.notes || notes || `Hierarchy Sequence Leg #${t + 1}`,
          tier.attachmentUrl || attachmentUrl || null,
          tier.attachmentName || attachmentName || null,
          req.user.id
        ]);

        const tierInvoiceId = invResult.insertId;

        // Insert Items and Serials
        for (const pItem of tProcessedItems) {
          const [itemResult] = await conn.query(`
            INSERT INTO invoice_items (
              invoice_id, product_id, product_name, hsn_code, quantity, unit_label,
              unit_price, gst_rate, taxable_amount, cgst_amount, sgst_amount, igst_amount,
              tax_amount, total_amount
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            tierInvoiceId,
            pItem.productId,
            pItem.productName,
            pItem.hsnCode,
            pItem.quantity,
            pItem.unitLabel,
            pItem.unitPrice,
            pItem.gstRate,
            pItem.taxableAmount,
            pItem.cgstAmount,
            pItem.sgstAmount,
            pItem.igstAmount,
            pItem.taxAmount,
            pItem.totalAmount
          ]);

          const invoiceItemId = itemResult.insertId;

          if (pItem.serialIds.length > 0) {
            const [serialRows] = await conn.query(
              'SELECT id, serial_no FROM product_serials WHERE id IN (?)',
              [pItem.serialIds]
            );

            const serialValues = serialRows.map(sr => [
              tierInvoiceId,
              invoiceItemId,
              pItem.productId,
              sr.id,
              sr.serial_no
            ]);

            await conn.query(`
              INSERT INTO invoice_item_serials (
                invoice_id, invoice_item_id, product_id, serial_id, serial_no
              ) VALUES ?
            `, [serialValues]);
          }
        }

        // Serial Ownership & Stock Movement
        const isFinalTier = t === hierarchySequence.length - 1;
        for (const pItem of tProcessedItems) {
          if (pItem.serialIds.length > 0) {
            if (isFinalTier && tierBuyerType === 'client') {
              // Mark Installed for Client
              await conn.query(`
                UPDATE product_serials
                SET status = 'installed', lead_id = ?, remarks = ?, updated_at = NOW()
                WHERE id IN (?)
              `, [tierBuyerId, `Installed for Client via ${tierInvoiceNo}`, pItem.serialIds]);

              await conn.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
              `, [
                pItem.productId,
                tierSellerId,
                tierSellerId,
                pItem.serialIds.length,
                tierInvoiceId,
                tierBuyerId,
                `Commissioned & installed at client site via ${tierInvoiceNo} (Leg #${t + 1})`,
                req.user.id
              ]);
            } else {
              // Transfer to Downline Buyer
              await conn.query(`
                UPDATE product_serials
                SET current_owner_id = ?, status = 'in_stock', updated_at = NOW()
                WHERE id IN (?)
              `, [tierBuyerId, pItem.serialIds]);

              await conn.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
              `, [
                pItem.productId,
                tierSellerId,
                tierBuyerId,
                pItem.serialIds.length,
                tierInvoiceId,
                `Hierarchy Sequence Leg #${t + 1}: Invoiced & transferred via ${tierInvoiceNo}`,
                req.user.id
              ]);
            }
          } else {
            // Non-serial product stock transfer or installation - always validate and deduct from tier seller
            const [tStockRows] = await conn.query('SELECT quantity FROM user_product_stock WHERE user_id = ? AND product_id = ?', [tierSellerId, pItem.productId]);
            const availQty = Number(tStockRows[0]?.quantity || 0);
            if (availQty < pItem.quantity) {
              throw new Error(`Hierarchy Tier #${t + 1}: Insufficient stock for product "${pItem.productName}". Available: ${availQty}, Requested: ${pItem.quantity}`);
            }
            await conn.query('UPDATE user_product_stock SET quantity = GREATEST(0, quantity - ?) WHERE user_id = ? AND product_id = ?', [pItem.quantity, tierSellerId, pItem.productId]);

            if (isFinalTier && tierBuyerType === 'client') {
              await conn.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
              `, [
                pItem.productId,
                tierSellerId,
                tierSellerId,
                pItem.quantity,
                tierInvoiceId,
                tierBuyerId,
                `Commissioned & installed at client site via ${tierInvoiceNo} (Leg #${t + 1})`,
                req.user.id
              ]);
            } else {
              await conn.query(`
                INSERT INTO user_product_stock (user_id, product_id, quantity)
                VALUES (?, ?, ?)
                ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
              `, [tierBuyerId, pItem.productId, pItem.quantity]);

              await conn.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
              `, [
                pItem.productId,
                tierSellerId,
                tierBuyerId,
                pItem.quantity,
                tierInvoiceId,
                `Hierarchy Sequence Leg #${t + 1}: Invoiced & transferred ${pItem.quantity} ${pItem.unitLabel} via ${tierInvoiceNo}`,
                req.user.id
              ]);
            }
          }
        }

        // Ledger Entries for this tier
        if (tierBuyerType === 'hierarchy_user') {
          await conn.query(`
            INSERT INTO billing_ledgers (
              user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
              debit_amount, credit_amount, running_balance, remarks
            ) VALUES (?, ?, 'upline', 'invoice', ?, ?, 0.00, ?, 0.00, ?)
          `, [
            tierBuyerId,
            tierSellerId,
            tierInvoiceId,
            tierInvoiceNo,
            tGrandTotal,
            `Tax Invoice ${tierInvoiceNo} received from upline (Sequence Leg #${t + 1})`
          ]);
        }

        await conn.query(`
          INSERT INTO billing_ledgers (
            user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
            debit_amount, credit_amount, running_balance, remarks
          ) VALUES (?, ?, ?, 'invoice', ?, ?, ?, 0.00, 0.00, ?)
        `, [
          tierSellerId,
          tierBuyerId,
          tierBuyerType === 'client' ? 'client' : 'downline',
          tierInvoiceId,
          tierInvoiceNo,
          tGrandTotal,
          `Tax Invoice ${tierInvoiceNo} issued to ${tierBuyerName} (Sequence Leg #${t + 1})`
        ]);

        if (tierBuyerType === 'client') {
          await syncLeadBilling(conn, tierBuyerId);
        }

        createdInvoices.push({
          id: tierInvoiceId,
          invoiceNo: tierInvoiceNo,
          sellerId: tierSellerId,
          buyerId: tierBuyerId,
          buyerType: tierBuyerType,
          buyerName: tierBuyerName,
          grandTotal: tGrandTotal
        });
      }

      await conn.commit();

      if (createdInvoices.length > 0) {
        await audit(req.user.id, 'billing.create_hierarchy_sequence', 'invoices', createdInvoices[0].id, {
          totalLegs: createdInvoices.length,
          invoices: createdInvoices
        }, req);
      }

      return res.status(201).json({
        success: true,
        message: `Successfully generated ${createdInvoices.length} cascading tax invoices in downline hierarchy sequence!`,
        invoiceId: createdInvoices[0].id,
        invoiceNo: createdInvoices[0].invoiceNo,
        invoices: createdInvoices
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  if (!buyerType || !buyerId) {
    return res.status(422).json({ message: 'Buyer is required' });
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(422).json({ message: 'Invoice must contain at least 1 product item' });
  }

  // Validate Buyer
  let buyerName = '';
  let leadId = null;
  let clientProjectCost = 0;
  if (buyerType === 'client') {
    let leadValidateWhere = 'l.id = ? AND l.deleted_at IS NULL';
    let leadValidateParams = [buyerId];
    if (!hasGlobalScope) {
      leadValidateWhere += ' AND (l.lead_owner_id IN (?) OR l.added_by IN (?) OR l.assigned_to_id IN (?) OR l.supervisor_id IN (?))';
      leadValidateParams.push(userIds, userIds, userIds, userIds);
    }
    const [leads] = await pool.query(`
      SELECT l.id, l.name, l.project_cost FROM leads l
      WHERE ${leadValidateWhere}
    `, leadValidateParams);
    if (!leads.length) return res.status(404).json({ message: 'Client not found' });
    buyerName = leads[0].name;
    leadId = leads[0].id;
    clientProjectCost = Number(leads[0].project_cost || 0);
  } else {
    if (!userIds.includes(Number(buyerId)) || Number(buyerId) === Number(sellerId)) {
      return res.status(403).json({ message: 'Buyer is outside your hierarchy or cannot be the seller account' });
    }
    const [users] = await pool.query('SELECT id, name FROM users WHERE id = ?', [buyerId]);
    if (!users.length) return res.status(404).json({ message: 'Downline member not found' });
    buyerName = users[0].name;
  }

  // Collect all requested serial IDs across all items
  const allRequestedSerialIds = [];
  items.forEach(item => {
    if (Array.isArray(item.serialIds)) {
      item.serialIds.forEach(sid => allRequestedSerialIds.push(Number(sid)));
    }
  });

  // Verify that all selected serials exist, are in_stock, and strictly belong to seller
  if (allRequestedSerialIds.length > 0) {
    const serialCheckQuery = 'SELECT id, serial_no, product_id, current_owner_id, status FROM product_serials WHERE id IN (?) AND status = "in_stock" AND current_owner_id = ?';
    const serialCheckParams = [allRequestedSerialIds, sellerId];

    const [validSerials] = await pool.query(serialCheckQuery, serialCheckParams);
    if (validSerials.length !== allRequestedSerialIds.length) {
      return res.status(422).json({
        message: 'Some of the selected serial numbers are either not available in stock or do not belong to your inventory.'
      });
    }
  }

  // Calculate Subtotals, Taxes and Line Items
  let subtotal = 0;
  let totalTax = 0;
  const processedItems = [];

  for (const item of items) {
    const [prods] = await pool.query(`
      SELECT p.id, p.name, p.hsn_code, p.gst_rate, c.unit_label, c.requires_serials
      FROM products p
      JOIN product_categories c ON c.id = p.category_id
      WHERE p.id = ?
    `, [item.productId]);

    if (!prods.length) return res.status(404).json({ message: `Product ID ${item.productId} not found` });
    const prod = prods[0];

    const qty = prod.requires_serials ? (item.serialIds?.length || 1) : Number(item.quantity || 1);
    const unitPrice = Number(item.unitPrice || 0);
    const gstRate = Number(item.gstRate ?? prod.gst_rate ?? 12.0);

    const taxable = qty * unitPrice;
    const tax = (taxable * gstRate) / 100;
    const itemTotal = taxable + tax;

    subtotal += taxable;
    totalTax += tax;

    processedItems.push({
      productId: prod.id,
      productName: prod.name,
      hsnCode: prod.hsn_code,
      quantity: qty,
      unitLabel: prod.unit_label || 'Nos',
      unitPrice,
      gstRate,
      taxableAmount: taxable,
      taxAmount: tax,
      cgstAmount: tax / 2,
      sgstAmount: tax / 2,
      igstAmount: 0.00,
      totalAmount: itemTotal,
      requiresSerials: Boolean(prod.requires_serials),
      serialIds: item.serialIds || []
    });
  }

  for (const pItem of processedItems) {
    if (!pItem.requiresSerials) {
      const [stockRows] = await pool.query('SELECT quantity FROM user_product_stock WHERE user_id = ? AND product_id = ?', [sellerId, pItem.productId]);
      const availableQty = Number(stockRows[0]?.quantity || 0);
      if (availableQty < pItem.quantity) {
        return res.status(422).json({
          message: `Insufficient stock for "${pItem.productName}". Available: ${availableQty} ${pItem.unitLabel}, requested: ${pItem.quantity}`
        });
      }
    }
  }

  // Client installation bills use the saved project cost when equipment master
  // rates have not been configured. This prevents a valid client bill from
  // being generated as ₹0 while retaining explicitly entered item rates.
  if (buyerType === 'client' && subtotal === 0 && clientProjectCost > 0 && processedItems.length) {
    const firstItem = processedItems[0];
    firstItem.unitPrice = clientProjectCost / firstItem.quantity;
    firstItem.gstRate = 0;
    firstItem.taxableAmount = clientProjectCost;
    firstItem.taxAmount = 0;
    firstItem.cgstAmount = 0;
    firstItem.sgstAmount = 0;
    firstItem.totalAmount = clientProjectCost;
    subtotal = clientProjectCost;
    totalTax = 0;
  }
  const discount = Number(discountAmount) || 0;
  const taxableAmount = Math.max(0, subtotal - discount);
  const grandTotal = Math.round(taxableAmount + totalTax);
  const balanceAmount = grandTotal;

  // Execute in Database Transaction
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const invoiceNo=await generateNumber('invoice','INV',{userId:sellerId,connection:conn});

    // 1. Insert Invoice
    const [invResult] = await conn.query(`
      INSERT INTO invoices (
        invoice_no, invoice_type, seller_id, buyer_type, buyer_id, lead_id,
        invoice_date, due_date, subtotal, discount_amount, taxable_amount,
        cgst_amount, sgst_amount, igst_amount, tax_amount, grand_total,
        paid_amount, balance_amount, payment_status, status, terms_and_conditions, notes,
        attachment_url, attachment_name, created_by
      ) VALUES (?, 'tax_invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.00, ?, 'unpaid', 'issued', ?, ?, ?, ?, ?)
    `, [
      invoiceNo,
      sellerId,
      buyerType,
      buyerId,
      leadId,
      invoiceDate || new Date().toISOString().split('T')[0],
      dueDate || null,
      subtotal,
      discount,
      taxableAmount,
      totalTax / 2,
      totalTax / 2,
      0.00,
      totalTax,
      grandTotal,
      balanceAmount,
      termsAndConditions || 'Payment terms: Due on receipt.',
      notes || null,
      attachmentUrl || null,
      attachmentName || null,
      req.user.id
    ]);

    const invoiceId = invResult.insertId;

    // 2. Insert Items and Serials
    for (const pItem of processedItems) {
      const [itemResult] = await conn.query(`
        INSERT INTO invoice_items (
          invoice_id, product_id, product_name, hsn_code, quantity, unit_label,
          unit_price, gst_rate, taxable_amount, cgst_amount, sgst_amount, igst_amount,
          tax_amount, total_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        invoiceId,
        pItem.productId,
        pItem.productName,
        pItem.hsnCode,
        pItem.quantity,
        pItem.unitLabel,
        pItem.unitPrice,
        pItem.gstRate,
        pItem.taxableAmount,
        pItem.cgstAmount,
        pItem.sgstAmount,
        pItem.igstAmount,
        pItem.taxAmount,
        pItem.totalAmount
      ]);

      const invoiceItemId = itemResult.insertId;

      if (pItem.serialIds.length > 0) {
        // Fetch serial numbers
        const [serialRows] = await conn.query(
          'SELECT id, serial_no FROM product_serials WHERE id IN (?)',
          [pItem.serialIds]
        );

        const serialValues = serialRows.map(sr => [
          invoiceId,
          invoiceItemId,
          pItem.productId,
          sr.id,
          sr.serial_no
        ]);

        await conn.query(`
          INSERT INTO invoice_item_serials (
            invoice_id, invoice_item_id, product_id, serial_id, serial_no
          ) VALUES ?
        `, [serialValues]);

        // Transfer Ownership or Mark Installed
        if (buyerType === 'hierarchy_user') {
          // Transfer to Buyer
          await conn.query(`
            UPDATE product_serials
            SET current_owner_id = ?, status = 'in_stock', updated_at = NOW()
            WHERE id IN (?)
          `, [buyerId, pItem.serialIds]);

          // Stock movement transfer log
          await conn.query(`
            INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
            ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
          `, [
            pItem.productId,
            sellerId,
            buyerId,
            pItem.serialIds.length,
            invoiceId,
            `Invoiced & transferred ${pItem.serialIds.length} serials via ${invoiceNo}`,
            req.user.id
          ]);
        } else if (buyerType === 'client') {
          // Mark Installed for Client
          await conn.query(`
            UPDATE product_serials
            SET status = 'installed', lead_id = ?, remarks = ?, updated_at = NOW()
            WHERE id IN (?)
          `, [buyerId, `Installed for Client via ${invoiceNo}`, pItem.serialIds]);

          // Stock movement installed log
          await conn.query(`
            INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
            ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
          `, [
            pItem.productId,
            sellerId,
            sellerId,
            pItem.serialIds.length,
            invoiceId,
            buyerId,
            `Commissioned & installed at client site via ${invoiceNo}`,
            req.user.id
          ]);
        }
      } else {
        // Non-serial product stock update - reduce quantity from seller stock
        await conn.query('UPDATE user_product_stock SET quantity = GREATEST(0, quantity - ?) WHERE user_id = ? AND product_id = ?', [pItem.quantity, sellerId, pItem.productId]);

        if (buyerType === 'hierarchy_user') {
          await conn.query(`
            INSERT INTO user_product_stock (user_id, product_id, quantity)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
          `, [buyerId, pItem.productId, pItem.quantity]);

          await conn.query(`
            INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
            ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
          `, [
            pItem.productId,
            sellerId,
            buyerId,
            pItem.quantity,
            invoiceId,
            `Invoiced & transferred ${pItem.quantity} ${pItem.unitLabel} via ${invoiceNo}`,
            req.user.id
          ]);
        } else if (buyerType === 'client') {
          await conn.query(`
            INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
            ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
          `, [
            pItem.productId,
            sellerId,
            sellerId,
            pItem.quantity,
            invoiceId,
            buyerId,
            `Commissioned & installed ${pItem.quantity} ${pItem.unitLabel} at client site via ${invoiceNo}`,
            req.user.id
          ]);
        }
      }
    }

    // 3. Insert Billing Ledger Entries
    // Buyer A/P: invoice increases the payable liability (credit).
    if (buyerType === 'hierarchy_user') {
      await conn.query(`
        INSERT INTO billing_ledgers (
          user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
          debit_amount, credit_amount, running_balance, remarks
        ) VALUES (?, ?, 'upline', 'invoice', ?, ?, 0.00, ?, 0.00, ?)
      `, [
        buyerId,
        sellerId,
        invoiceId,
        invoiceNo,
        grandTotal,
        `Tax Invoice ${invoiceNo} received from upline`
      ]);
    }

    // Seller A/R: invoice increases receivable (debit).
    await conn.query(`
      INSERT INTO billing_ledgers (
        user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
        debit_amount, credit_amount, running_balance, remarks
      ) VALUES (?, ?, ?, 'invoice', ?, ?, ?, 0.00, 0.00, ?)
    `, [
      sellerId,
      buyerId,
      buyerType === 'client' ? 'client' : 'downline',
      invoiceId,
      invoiceNo,
      grandTotal,
      `Tax Invoice ${invoiceNo} issued to ${buyerName}`
    ]);

    if (buyerType === 'client') {
      await syncLeadBilling(conn, leadId);
    }
    await conn.commit();

    if (buyerType === 'client' && leadId) {
      req.app.locals.broadcast?.({ type: 'leads.changed', action: 'workflow.updated', leadId, stageKey: 'installation' });
    }

    await audit(req.user.id, 'invoice.created', 'invoices', invoiceId, {
      invoiceNo,
      buyerType,
      buyerId,
      grandTotal
    }, req);

    res.status(201).json({
      success: true,
      message: `Tax Invoice ${invoiceNo} generated successfully!`,
      invoiceId,
      invoiceNo
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// Edit an issued invoice. Only its creator or an administrator may do this.
router.put('/invoices/:id', authorize('billing.create'), asyncHandler(async (req, res) => {
  const invoiceId = Number(req.params.id);
  const isAdmin = req.user.role_id === 1 || req.user.role_code === 'ADMIN';
  const { invoiceDate, dueDate, discountAmount = 0, notes, termsAndConditions, items, attachmentUrl, attachmentName } = req.body;
  if (!Array.isArray(items) || !items.length) {
    return res.status(422).json({ message: 'Invoice must contain at least one item' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[invoice]] = await connection.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
    if (!invoice) {
      await connection.rollback();
      return res.status(404).json({ message: 'Invoice not found' });
    }
    if (!isAdmin && Number(invoice.created_by || invoice.seller_id) !== Number(req.user.id) && Number(invoice.seller_id) !== Number(req.user.id)) {
      await connection.rollback();
      return res.status(403).json({ message: 'Only the invoice creator or admin can edit this bill' });
    }
    const [[creditNote]] = await connection.query('SELECT id FROM credit_notes WHERE invoice_id = ? LIMIT 1', [invoiceId]);
    if (creditNote) {
      await connection.rollback();
      return res.status(422).json({ message: 'Invoice with a credit note cannot be edited' });
    }

    const [oldItems] = await connection.query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);
    const oldById = new Map(oldItems.map(item => [Number(item.id), item]));
    const [oldSerials] = await connection.query('SELECT * FROM invoice_item_serials WHERE invoice_id = ?', [invoiceId]);
    const oldSerialsByItemId = new Map();
    oldSerials.forEach(s => {
      const iId = Number(s.invoice_item_id);
      if (!oldSerialsByItemId.has(iId)) oldSerialsByItemId.set(iId, new Set());
      oldSerialsByItemId.get(iId).add(Number(s.serial_id));
    });

    const retainedIds = new Set();
    let subtotal = 0;
    let totalTax = 0;

    for (const input of items) {
      const itemId = input.itemId ? Number(input.itemId) : null;
      const old = itemId ? oldById.get(itemId) : null;
      const [[product]] = await connection.query(
        'SELECT p.id, p.name, p.hsn_code, p.gst_rate, c.unit_label, c.requires_serials FROM products p JOIN product_categories c ON c.id = p.category_id WHERE p.id = ?',
        [input.productId]
      );
      if (!product) throw Object.assign(new Error('Selected product was not found'), { status: 404 });
      if (old && Number(old.product_id) !== Number(product.id)) {
        throw Object.assign(new Error('Product cannot be changed on an existing invoice row; please delete and re-add the item row'), { status: 422 });
      }

      const inputSerialIds = Array.isArray(input.serialIds) ? input.serialIds.map(Number) : [];
      let quantity = Number(input.quantity || 1);
      if (product.requires_serials) {
        quantity = inputSerialIds.length;
        if (quantity <= 0) {
          throw Object.assign(new Error(`Please select at least 1 serial number for ${product.name}`), { status: 422 });
        }
      } else {
        if (quantity <= 0) {
          throw Object.assign(new Error(`Item quantity for ${product.name} must be greater than zero`), { status: 422 });
        }
      }

      const unitPrice = Number(input.unitPrice || 0);
      const gstRate = Number(input.gstRate ?? product.gst_rate ?? 12);
      const taxable = quantity * unitPrice;
      const tax = (taxable * gstRate) / 100;
      const total = taxable + tax;
      subtotal += taxable;
      totalTax += tax;

      if (old) {
        retainedIds.add(itemId);
        if (product.requires_serials) {
          // Calculate serial differences for this retained item
          const oldSerialSet = oldSerialsByItemId.get(itemId) || new Set();
          const newSerialSet = new Set(inputSerialIds);

          const deselectedSerialIds = Array.from(oldSerialSet).filter(sid => !newSerialSet.has(sid));
          const newlyAddedSerialIds = Array.from(newSerialSet).filter(sid => !oldSerialSet.has(sid));

          // 1. Release deselected serials back to the seller's stock
          if (deselectedSerialIds.length > 0) {
            if (invoice.buyer_type === 'hierarchy_user') {
              await connection.query(
                "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', updated_at = NOW() WHERE id IN (?)",
                [invoice.seller_id, deselectedSerialIds]
              );
              await connection.query(
                `INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)`,
                [
                  product.id,
                  invoice.buyer_id,
                  invoice.seller_id,
                  deselectedSerialIds.length,
                  invoiceId,
                  `Returned & restored to in-stock from edited invoice ${invoice.invoice_no}`,
                  req.user.id
                ]
              );
            } else {
              await connection.query(
                "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', lead_id = NULL, remarks = ?, updated_at = NOW() WHERE id IN (?)",
                [invoice.seller_id, `Restored to in-stock from edited invoice ${invoice.invoice_no}`, deselectedSerialIds]
              );
              await connection.query(
                `INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?, ?)`,
                [
                  product.id,
                  invoice.seller_id,
                  invoice.seller_id,
                  deselectedSerialIds.length,
                  invoiceId,
                  invoice.lead_id || invoice.buyer_id,
                  `Restored to in-stock from edited invoice ${invoice.invoice_no}`,
                  req.user.id
                ]
              );
            }
            await connection.query(
              'DELETE FROM invoice_item_serials WHERE invoice_item_id = ? AND serial_id IN (?)',
              [itemId, deselectedSerialIds]
            );
          }

          // 2. Transfer newly added serials from seller's stock
          if (newlyAddedSerialIds.length > 0) {
            const [validNewSerials] = await connection.query(
              'SELECT id, serial_no FROM product_serials WHERE id IN (?) AND current_owner_id = ? AND status = "in_stock"',
              [newlyAddedSerialIds, invoice.seller_id]
            );
            if (validNewSerials.length !== newlyAddedSerialIds.length) {
              throw Object.assign(new Error('Some of the newly selected serial numbers are not available in your stock'), { status: 422 });
            }

            if (invoice.buyer_type === 'hierarchy_user') {
              await connection.query(
                "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', updated_at = NOW() WHERE id IN (?)",
                [invoice.buyer_id, newlyAddedSerialIds]
              );
              await connection.query(
                `INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)`,
                [
                  product.id,
                  invoice.seller_id,
                  invoice.buyer_id,
                  newlyAddedSerialIds.length,
                  invoiceId,
                  `Invoiced & transferred via edited invoice ${invoice.invoice_no}`,
                  req.user.id
                ]
              );
            } else {
              await connection.query(
                "UPDATE product_serials SET status = 'installed', lead_id = ?, remarks = ?, updated_at = NOW() WHERE id IN (?)",
                [invoice.buyer_id, `Installed for Client via edited invoice ${invoice.invoice_no}`, newlyAddedSerialIds]
              );
              await connection.query(
                `INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)`,
                [
                  product.id,
                  invoice.seller_id,
                  invoice.seller_id,
                  newlyAddedSerialIds.length,
                  invoiceId,
                  invoice.buyer_id,
                  `Commissioned & installed at client site via edited invoice ${invoice.invoice_no}`,
                  req.user.id
                ]
              );
            }

            const newSerialValues = validNewSerials.map(sr => [
              invoiceId,
              itemId,
              product.id,
              sr.id,
              sr.serial_no
            ]);
            await connection.query(
              'INSERT INTO invoice_item_serials (invoice_id, invoice_item_id, product_id, serial_id, serial_no) VALUES ?',
              [newSerialValues]
            );
          }
        } else {
          // Non-serial product stock difference calculation for retained line item
          const oldQty = Number(old.quantity || 0);
          const diff = quantity - oldQty;

          if (diff > 0) {
            // Need 'diff' more units from seller's stock
            const [stockRows] = await connection.query(
              'SELECT quantity FROM user_product_stock WHERE user_id = ? AND product_id = ? FOR UPDATE',
              [invoice.seller_id, product.id]
            );
            const currentStock = stockRows.length > 0 ? Number(stockRows[0].quantity || 0) : 0;
            if (currentStock < diff) {
              throw Object.assign(
                new Error(`Insufficient stock for "${product.name}". You need ${diff} more ${product.unit_label || 'units'}, but only ${currentStock} available in inventory.`),
                { status: 422 }
              );
            }

            // Deduct diff from seller
            await connection.query(
              'UPDATE user_product_stock SET quantity = GREATEST(0, quantity - ?) WHERE user_id = ? AND product_id = ?',
              [diff, invoice.seller_id, product.id]
            );

            // Add diff to buyer if hierarchy user
            if (invoice.buyer_type === 'hierarchy_user') {
              await connection.query(`
                INSERT INTO user_product_stock (user_id, product_id, quantity)
                VALUES (?, ?, ?)
                ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
              `, [invoice.buyer_id, product.id, diff]);

              await connection.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
              `, [
                product.id,
                invoice.seller_id,
                invoice.buyer_id,
                diff,
                invoiceId,
                `Increased quantity by ${diff} ${product.unit_label || 'Nos'} via edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]);
            } else {
              // buyer is client
              await connection.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
              `, [
                product.id,
                invoice.seller_id,
                invoice.seller_id,
                diff,
                invoiceId,
                invoice.lead_id || invoice.buyer_id,
                `Commissioned & installed additional ${diff} ${product.unit_label || 'Nos'} at client site via edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]);
            }
          } else if (diff < 0) {
            // Restore 'abs(diff)' units back to seller's stock
            const returnQty = Math.abs(diff);

            // Add returnQty to seller
            await connection.query(`
              INSERT INTO user_product_stock (user_id, product_id, quantity)
              VALUES (?, ?, ?)
              ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
            `, [invoice.seller_id, product.id, returnQty]);

            // Deduct returnQty from buyer if hierarchy user
            if (invoice.buyer_type === 'hierarchy_user') {
              await connection.query(`
                UPDATE user_product_stock
                SET quantity = GREATEST(0, quantity - ?)
                WHERE user_id = ? AND product_id = ?
              `, [returnQty, invoice.buyer_id, product.id]);

              await connection.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
                ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
              `, [
                product.id,
                invoice.buyer_id,
                invoice.seller_id,
                returnQty,
                invoiceId,
                `Reduced quantity by ${returnQty} ${product.unit_label || 'Nos'} & returned to stock from edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]);
            } else {
              // buyer is client
              await connection.query(`
                INSERT INTO stock_movements (
                  product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
                ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?, ?)
              `, [
                product.id,
                invoice.seller_id,
                invoice.seller_id,
                returnQty,
                invoiceId,
                invoice.lead_id || invoice.buyer_id,
                `Restored ${returnQty} ${product.unit_label || 'Nos'} to in-stock from edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]);
            }
          }
        }

        // Update item row
        await connection.query(
          'UPDATE invoice_items SET quantity = ?, unit_price = ?, gst_rate = ?, taxable_amount = ?, cgst_amount = ?, sgst_amount = ?, igst_amount = 0, tax_amount = ?, total_amount = ? WHERE id = ?',
          [quantity, unitPrice, gstRate, taxable, tax / 2, tax / 2, tax, total, itemId]
        );
      } else {
        // New item row added while editing
        const [insertResult] = await connection.query(
          `INSERT INTO invoice_items (
            invoice_id, product_id, product_name, hsn_code, quantity, unit_label,
            unit_price, gst_rate, taxable_amount, cgst_amount, sgst_amount, igst_amount,
            tax_amount, total_amount
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            invoiceId,
            product.id,
            product.name,
            product.hsn_code,
            quantity,
            product.unit_label || 'Nos',
            unitPrice,
            gstRate,
            taxable,
            tax / 2,
            tax / 2,
            0,
            tax,
            total
          ]
        );
        const newItemId = insertResult.insertId;
        retainedIds.add(newItemId);

        if (product.requires_serials && inputSerialIds.length > 0) {
          const [validNewSerials] = await connection.query(
            'SELECT id, serial_no FROM product_serials WHERE id IN (?) AND current_owner_id = ? AND status = "in_stock"',
            [inputSerialIds, invoice.seller_id]
          );
          if (validNewSerials.length !== inputSerialIds.length) {
            throw Object.assign(new Error('Some of the selected serial numbers are not available in your stock'), { status: 422 });
          }

          if (invoice.buyer_type === 'hierarchy_user') {
            await connection.query(
              "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', updated_at = NOW() WHERE id IN (?)",
              [invoice.buyer_id, inputSerialIds]
            );
            await connection.query(
              `INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
              ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)`,
              [
                product.id,
                invoice.seller_id,
                invoice.buyer_id,
                inputSerialIds.length,
                invoiceId,
                `Invoiced & transferred via edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]
            );
          } else {
            await connection.query(
              "UPDATE product_serials SET status = 'installed', lead_id = ?, remarks = ?, updated_at = NOW() WHERE id IN (?)",
              [invoice.buyer_id, `Installed for Client via edited invoice ${invoice.invoice_no}`, inputSerialIds]
            );
            await connection.query(
              `INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
              ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)`,
              [
                product.id,
                invoice.seller_id,
                invoice.seller_id,
                inputSerialIds.length,
                invoiceId,
                invoice.buyer_id,
                `Commissioned & installed at client site via edited invoice ${invoice.invoice_no}`,
                req.user.id
              ]
            );
          }

          const newSerialValues = validNewSerials.map(sr => [
            invoiceId,
            newItemId,
            product.id,
            sr.id,
            sr.serial_no
          ]);
          await connection.query(
            'INSERT INTO invoice_item_serials (invoice_id, invoice_item_id, product_id, serial_id, serial_no) VALUES ?',
            [newSerialValues]
          );
        } else if (!product.requires_serials) {
          // Check seller stock for new non-serial row
          const [stockRows] = await connection.query(
            'SELECT quantity FROM user_product_stock WHERE user_id = ? AND product_id = ? FOR UPDATE',
            [invoice.seller_id, product.id]
          );
          const currentStock = stockRows.length > 0 ? Number(stockRows[0].quantity || 0) : 0;
          if (currentStock < quantity) {
            throw Object.assign(
              new Error(`Insufficient stock for "${product.name}". You need ${quantity} ${product.unit_label || 'units'}, but only ${currentStock} available in inventory.`),
              { status: 422 }
            );
          }

          // Deduct from seller
          await connection.query(
            'UPDATE user_product_stock SET quantity = GREATEST(0, quantity - ?) WHERE user_id = ? AND product_id = ?',
            [quantity, invoice.seller_id, product.id]
          );

          if (invoice.buyer_type === 'hierarchy_user') {
            await connection.query(`
              INSERT INTO user_product_stock (user_id, product_id, quantity)
              VALUES (?, ?, ?)
              ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
            `, [invoice.buyer_id, product.id, quantity]);

            await connection.query(`
              INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
              ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
            `, [
              product.id,
              invoice.seller_id,
              invoice.buyer_id,
              quantity,
              invoiceId,
              `Invoiced & transferred ${quantity} ${product.unit_label || 'Nos'} via edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]);
          } else {
            // buyer is client
            await connection.query(`
              INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
              ) VALUES (?, ?, ?, 'installed', ?, ?, ?, ?, ?)
            `, [
              product.id,
              invoice.seller_id,
              invoice.seller_id,
              quantity,
              invoiceId,
              invoice.lead_id || invoice.buyer_id,
              `Commissioned & installed ${quantity} ${product.unit_label || 'Nos'} at client site via edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]);
          }
        }
      }
    }

    // Handle completely deleted item rows
    for (const old of oldItems.filter(item => !retainedIds.has(Number(item.id)))) {
      const [removedSerials] = await connection.query(
        'SELECT serial_id, product_id FROM invoice_item_serials WHERE invoice_item_id = ?',
        [old.id]
      );
      const serialIds = removedSerials.map(row => row.serial_id);
      if (serialIds.length > 0) {
        if (invoice.buyer_type === 'hierarchy_user') {
          await connection.query(
            "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', updated_at = NOW() WHERE id IN (?)",
            [invoice.seller_id, serialIds]
          );
          await connection.query(
            `INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
            ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)`,
            [
              old.product_id,
              invoice.buyer_id,
              invoice.seller_id,
              serialIds.length,
              invoiceId,
              `Returned & restored to in-stock from deleted row on edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]
          );
        } else {
          await connection.query(
            "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', lead_id = NULL, remarks = ?, updated_at = NOW() WHERE id IN (?)",
            [invoice.seller_id, `Restored to in-stock from deleted row on edited invoice ${invoice.invoice_no}`, serialIds]
          );
          await connection.query(
            `INSERT INTO stock_movements (
              product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
            ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?, ?)`,
            [
              old.product_id,
              invoice.seller_id,
              invoice.seller_id,
              serialIds.length,
              invoiceId,
              invoice.lead_id || invoice.buyer_id,
              `Restored to in-stock from deleted row on edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]
          );
        }
        await connection.query('DELETE FROM invoice_item_serials WHERE invoice_item_id = ?', [old.id]);
      } else {
        // Non-serial product deleted row: restore entire quantity to seller
        const [[oldProduct]] = await connection.query(
          'SELECT p.id, p.name, c.requires_serials FROM products p JOIN product_categories c ON c.id = p.category_id WHERE p.id = ?',
          [old.product_id]
        );
        const delQty = Number(old.quantity || 0);
        if (oldProduct && !oldProduct.requires_serials && delQty > 0) {
          // Restore to seller
          await connection.query(`
            INSERT INTO user_product_stock (user_id, product_id, quantity)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
          `, [invoice.seller_id, old.product_id, delQty]);

          if (invoice.buyer_type === 'hierarchy_user') {
            await connection.query(`
              UPDATE user_product_stock
              SET quantity = GREATEST(0, quantity - ?)
              WHERE user_id = ? AND product_id = ?
            `, [delQty, invoice.buyer_id, old.product_id]);

            await connection.query(`
              INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
              ) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)
            `, [
              old.product_id,
              invoice.buyer_id,
              invoice.seller_id,
              delQty,
              invoiceId,
              `Returned ${delQty} ${old.unit_label || 'Nos'} to in-stock from deleted row on edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]);
          } else {
            // buyer is client
            await connection.query(`
              INSERT INTO stock_movements (
                product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
              ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?, ?)
            `, [
              old.product_id,
              invoice.seller_id,
              invoice.seller_id,
              delQty,
              invoiceId,
              invoice.lead_id || invoice.buyer_id,
              `Restored ${delQty} ${old.unit_label || 'Nos'} to in-stock from deleted row on edited invoice ${invoice.invoice_no}`,
              req.user.id
            ]);
          }
        }
      }
      await connection.query('DELETE FROM invoice_items WHERE id = ?', [old.id]);
    }

    const discount = Number(discountAmount) || 0;
    const taxableAmount = Math.max(0, subtotal - discount);
    const grandTotal = Math.round(taxableAmount + totalTax);

    if (invoice.buyer_type !== 'client' && grandTotal < Number(invoice.paid_amount)) {
      throw Object.assign(new Error('Invoice total cannot be less than the amount already paid'), { status: 422 });
    }

    const balance = grandTotal - Number(invoice.paid_amount);
    const paymentStatus = balance <= 0 ? 'paid' : Number(invoice.paid_amount) > 0 ? 'partially_paid' : 'unpaid';

    await connection.query(
      `UPDATE invoices SET
        invoice_date = ?, due_date = ?, subtotal = ?, discount_amount = ?, taxable_amount = ?,
        cgst_amount = ?, sgst_amount = ?, igst_amount = 0, tax_amount = ?, grand_total = ?,
        balance_amount = ?, payment_status = ?, terms_and_conditions = ?, notes = ?,
        attachment_url = ?, attachment_name = ?, updated_at = NOW()
      WHERE id = ?`,
      [
        invoiceDate || invoice.invoice_date,
        dueDate || null,
        subtotal,
        discount,
        taxableAmount,
        totalTax / 2,
        totalTax / 2,
        totalTax,
        grandTotal,
        balance,
        paymentStatus,
        termsAndConditions || invoice.terms_and_conditions,
        notes || null,
        attachmentUrl !== undefined ? (attachmentUrl || null) : invoice.attachment_url,
        attachmentName !== undefined ? (attachmentName || null) : invoice.attachment_name,
        invoiceId
      ]
    );

    await connection.query(
      "UPDATE billing_ledgers SET debit_amount = ?, credit_amount = 0 WHERE reference_type = 'invoice' AND reference_id = ? AND user_id = ?",
      [grandTotal, invoiceId, invoice.seller_id]
    );

    if (invoice.buyer_type === 'hierarchy_user') {
      await connection.query(
        "UPDATE billing_ledgers SET debit_amount = 0, credit_amount = ? WHERE reference_type = 'invoice' AND reference_id = ? AND user_id = ?",
        [grandTotal, invoiceId, invoice.buyer_id]
      );
    }

    if (invoice.buyer_type === 'client') {
      await syncLeadBilling(connection, invoice.lead_id || invoice.buyer_id);
    }

    await audit(req.user.id, 'invoice.updated', 'invoices', invoiceId, {
      invoiceNo: invoice.invoice_no,
      oldTotal: Number(invoice.grand_total),
      newTotal: grandTotal
    }, req);

    await connection.commit();
    res.json({
      message: `Invoice ${invoice.invoice_no} updated successfully`,
      invoiceId,
      invoiceNo: invoice.invoice_no,
      grandTotal
    });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}));

// POST /api/billing/invoices/:id/cancel (and /revert) - Cancel an Invoice & Restock Items to Issuer
const cancelInvoiceHandler = asyncHandler(async (req, res) => {
  const invoiceId = Number(req.params.id);
  const { reason } = req.body || {};

  const connection = await pool.getConnection();
  await connection.beginTransaction();

  try {
    const [invoices] = await connection.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
    if (!invoices.length) {
      throw Object.assign(new Error('Invoice not found'), { status: 404 });
    }

    const invoice = invoices[0];
    if (invoice.status === 'cancelled') {
      throw Object.assign(new Error('This invoice has already been cancelled'), { status: 422 });
    }

    // Permission check
    const { userIds, hasGlobalScope, dataOwnerId } = await billingAccess(req);
    const canCancel = req.user.role_code === 'ADMIN'
      || hasGlobalScope
      || Number(invoice.seller_id) === Number(dataOwnerId)
      || Number(invoice.created_by || invoice.seller_id) === Number(req.user.id);

    if (!canCancel) {
      throw Object.assign(new Error('Only the invoice issuer or an administrator can cancel this invoice'), { status: 403 });
    }

    // 1. Fetch all serials associated with this invoice
    const [invSerials] = await connection.query(
      'SELECT serial_id, product_id FROM invoice_item_serials WHERE invoice_id = ?',
      [invoiceId]
    );
    const serialIds = invSerials.map(s => s.serial_id);

    // 2. Restock all equipment serials back to invoice.seller_id (the bill issuer)
    if (serialIds.length > 0) {
      await connection.query(
        "UPDATE product_serials SET current_owner_id = ?, status = 'in_stock', lead_id = NULL, remarks = ?, updated_at = NOW() WHERE id IN (?)",
        [invoice.seller_id, `Restocked to issuer - invoice ${invoice.invoice_no} cancelled`, serialIds]
      );
    }

    // 3. Log stock movements returning all invoice items back to the issuer
    const [invItems] = await connection.query(`
      SELECT ii.product_id, ii.quantity, c.requires_serials
      FROM invoice_items ii
      JOIN products p ON p.id = ii.product_id
      JOIN product_categories c ON c.id = p.category_id
      WHERE ii.invoice_id = ?
    `, [invoiceId]);

    for (const itm of invItems) {
      if (!itm.requires_serials) {
        // Restock non-serial stock back to seller
        await connection.query(`
          INSERT INTO user_product_stock (user_id, product_id, quantity)
          VALUES (?, ?, ?)
          ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
        `, [invoice.seller_id, itm.product_id, itm.quantity]);

        // If buyer was hierarchy_user, deduct from buyer
        if (invoice.buyer_type === 'hierarchy_user') {
          await connection.query(`
            UPDATE user_product_stock
            SET quantity = GREATEST(0, quantity - ?)
            WHERE user_id = ? AND product_id = ?
          `, [itm.quantity, invoice.buyer_id, itm.product_id]);
        }
      }

      await connection.query(
        `INSERT INTO stock_movements (
          product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, lead_id, remarks, created_by
        ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?, ?)`,
        [
          itm.product_id,
          invoice.buyer_id,
          invoice.seller_id,
          itm.quantity,
          invoiceId,
          invoice.buyer_type === 'client' ? (invoice.lead_id || invoice.buyer_id) : null,
          `Cancelled invoice ${invoice.invoice_no} - items returned to issuer stock`,
          req.user.id
        ]
      );
    }

    // 4. Update invoice status to 'cancelled', paid_amount to 0, balance to 0
    const cancelNote = reason ? ` [Cancelled: ${reason}]` : ' [Cancelled]';
    await connection.query(
      "UPDATE invoices SET status = 'cancelled', paid_amount = 0.00, balance_amount = 0.00, payment_status = 'unpaid', notes = CONCAT(COALESCE(notes, ''), ?), updated_at = NOW() WHERE id = ?",
      [cancelNote, invoiceId]
    );

    // 5. Remove ledger entries for this invoice
    await connection.query(
      "DELETE FROM billing_ledgers WHERE reference_type = 'invoice' AND reference_id = ?",
      [invoiceId]
    );

    // 6. If buyer is client, reset workflow installation stage and lead installation date
    const leadId = invoice.buyer_type === 'client' ? (invoice.lead_id || invoice.buyer_id) : null;
    if (leadId) {
      // Check if there are any other active (issued) invoices for this lead
      const [activeInvoices] = await connection.query(
        "SELECT id FROM invoices WHERE buyer_type = 'client' AND COALESCE(lead_id, buyer_id) = ? AND status = 'issued' AND id != ?",
        [leadId, invoiceId]
      );

      // If no other active invoice exists for this client, reset installation stage to 'pending'
      if (activeInvoices.length === 0) {
        await connection.query(`
          INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
          VALUES (?, 'installation', 'pending', ?, ?, NULL)
          ON DUPLICATE KEY UPDATE
            status = 'pending',
            note = VALUES(note),
            updated_by = VALUES(updated_by),
            completed_at = NULL
        `, [leadId, `Invoice ${invoice.invoice_no} cancelled - installation stage reverted to pending`, req.user.id]);

        await connection.query(
          "UPDATE leads SET installation_date = NULL WHERE id = ?",
          [leadId]
        );

        await connection.query(
          "UPDATE lead_installation_details SET installation_date = NULL WHERE lead_id = ?",
          [leadId]
        );

        // Reset any product_serials for this lead that are 'installed' back to in_stock for the issuer
        await connection.query(
          "UPDATE product_serials SET status = 'in_stock', lead_id = NULL, current_owner_id = ?, remarks = 'Removed from installation - invoice cancelled', updated_at = NOW() WHERE lead_id = ? AND status = 'installed'",
          [invoice.seller_id, leadId]
        );

        await connection.query(`
          INSERT INTO lead_workflow_history (lead_id, stage_key, old_status, new_status, note, changed_by)
          VALUES (?, 'installation', 'completed', 'pending', ?, ?)
        `, [leadId, `Tax Invoice ${invoice.invoice_no} cancelled`, req.user.id]);
      }

      await syncLeadBilling(connection, leadId);
    }

    await audit(req.user.id, 'invoice.cancelled', 'invoices', invoiceId, {
      invoiceNo: invoice.invoice_no,
      buyerType: invoice.buyer_type,
      leadId,
      reason
    }, req);

    await connection.commit();

    // Broadcast realtime updates
    if (leadId) {
      req.app.locals.broadcast?.({ type: 'leads.changed', action: 'workflow.updated', leadId, stageKey: 'installation' });
    }
    req.app.locals.broadcast?.({ type: 'billing.changed', action: 'invoice.cancelled', invoiceId });

    res.json({
      success: true,
      message: `Invoice ${invoice.invoice_no} has been cancelled successfully. All items are back in your stock.`,
      invoiceId,
      invoiceNo: invoice.invoice_no
    });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
});

router.post('/invoices/:id/cancel', authorize('billing.create'), cancelInvoiceHandler);
router.post('/invoices/:id/revert', authorize('billing.create'), cancelInvoiceHandler);

// 5. POST /api/billing/invoices/:id/payments - Record Payment & Generate Receipt
router.post('/invoices/:id/payments', authorize('billing.payment'), asyncHandler(async (req, res) => {
  const invoiceId = Number(req.params.id);
  const { amount, paymentMode, transactionRef, paymentDate, notes } = req.body;

  const payAmount = Number(amount);
  if (!payAmount || payAmount <= 0) {
    return res.status(422).json({ message: 'Valid payment amount is required' });
  }

  const [invoices] = await pool.query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
  if (!invoices.length) return res.status(404).json({ message: 'Invoice not found' });

  const invoice = invoices[0];
  const paymentOwnerId = await readDataOwnerId(req);
  const canRecordPayment = req.user.role_code === 'ADMIN'
    || Number(invoice.seller_id) === Number(paymentOwnerId)
    || Number(invoice.created_by || invoice.seller_id) === Number(req.user.id);
  if (!canRecordPayment) {
    return res.status(403).json({ message: 'Only the invoice owner can record this payment' });
  }
  const newPaidAmount = Number(invoice.paid_amount) + payAmount;
  const newBalanceAmount = Math.max(0, Number(invoice.grand_total) - newPaidAmount);

  let newPaymentStatus = 'partially_paid';
  if (newBalanceAmount <= 0) {
    newPaymentStatus = 'paid';
  } else if (newPaidAmount === 0) {
    newPaymentStatus = 'unpaid';
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const receiptNo = await generateNumber('receipt', 'RCP', { connection: conn });

    // 1. Insert Payment Receipt
    const [payResult] = await conn.query(`
      INSERT INTO invoice_payments (
        receipt_no, invoice_id, payer_id, payee_id, amount, payment_mode,
        transaction_ref, payment_date, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      receiptNo,
      invoiceId,
      invoice.buyer_id,
      invoice.seller_id,
      payAmount,
      paymentMode || 'upi',
      transactionRef || null,
      paymentDate || new Date().toISOString().split('T')[0],
      notes || null,
      req.user.id
    ]);

    // 2. Update Invoice Balance & Status
    await conn.query(`
      UPDATE invoices
      SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = NOW()
      WHERE id = ?
    `, [newPaidAmount, newBalanceAmount, newPaymentStatus, invoiceId]);

    // 3. Insert Ledger Entries
    // Buyer A/P payment reduces the payable liability (debit).
    if (invoice.buyer_type === 'hierarchy_user') {
      await conn.query(`
        INSERT INTO billing_ledgers (
          user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
          debit_amount, credit_amount, running_balance, remarks
        ) VALUES (?, ?, 'upline', 'payment', ?, ?, ?, 0.00, 0.00, ?)
      `, [
        invoice.buyer_id,
        invoice.seller_id,
        payResult.insertId,
        receiptNo,
        payAmount,
        `Payment made for invoice ${invoice.invoice_no} via ${paymentMode}`
      ]);
    }

    // Seller A/R payment reduces receivable (credit).
    await conn.query(`
      INSERT INTO billing_ledgers (
        user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
        debit_amount, credit_amount, running_balance, remarks
      ) VALUES (?, ?, ?, 'payment', ?, ?, 0.00, ?, 0.00, ?)
    `, [
      invoice.seller_id,
      invoice.buyer_id,
      invoice.buyer_type === 'client' ? 'client' : 'downline',
      payResult.insertId,
      receiptNo,
      payAmount,
      `Payment received for invoice ${invoice.invoice_no} via ${paymentMode}`
    ]);

    await conn.commit();

    await audit(req.user.id, 'payment.recorded', 'invoice_payments', payResult.insertId, {
      receiptNo,
      invoiceNo: invoice.invoice_no,
      amount: payAmount
    }, req);

    res.status(201).json({
      success: true,
      message: `Payment of ₹${payAmount} recorded successfully! Receipt #${receiptNo}`,
      receiptNo,
      newBalanceAmount,
      newPaymentStatus
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// 6. POST /api/billing/credit-notes - Issue Credit Note & Restock Returned Serials
router.post('/credit-notes', authorize('billing.credit_note'), asyncHandler(async (req, res) => {
  const sellerId = req.user.id;
  const { invoiceId, items, reason } = req.body;

  if (!invoiceId) return res.status(422).json({ message: 'Invoice ID is required' });
  if (!reason) return res.status(422).json({ message: 'Reason for return is required' });

  const [invoices] = await pool.query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
  if (!invoices.length) return res.status(404).json({ message: 'Invoice not found' });
  const invoice = invoices[0];
  if (invoice.buyer_type === 'client') {
    return res.status(422).json({
      message: 'Credit notes cannot be issued for client invoices. Client invoices must be cancelled directly.'
    });
  }
  if (Number(invoice.created_by || invoice.seller_id) !== Number(req.user.id)) {
    return res.status(403).json({ message: 'Only the user who generated this invoice can return its items' });
  }

  let subtotal = 0;
  let totalTax = 0;
  const processedCnItems = [];
  const serialsToRestock = [];

  // Fetch already returned serials and item quantities for this invoice to prevent duplicates
  const [alreadyReturnedSerials] = await pool.query(`
    SELECT cns.serial_id, ps.serial_no, cn.credit_note_no
    FROM credit_note_serials cns
    JOIN product_serials ps ON ps.id = cns.serial_id
    JOIN credit_notes cn ON cn.id = cns.credit_note_id
    WHERE cn.invoice_id = ?
  `, [invoiceId]);

  const alreadyReturnedSerialIds = new Set(alreadyReturnedSerials.map(s => s.serial_id));

  const [alreadyReturnedItemRows] = await pool.query(`
    SELECT cni.invoice_item_id, SUM(cni.quantity) as returned_qty
    FROM credit_note_items cni
    JOIN credit_notes cn ON cn.id = cni.credit_note_id
    WHERE cn.invoice_id = ?
    GROUP BY cni.invoice_item_id
  `, [invoiceId]);

  const alreadyReturnedItemQty = {};
  alreadyReturnedItemRows.forEach(r => {
    alreadyReturnedItemQty[r.invoice_item_id] = Number(r.returned_qty || 0);
  });

  for (const item of items) {
    const [invItems] = await pool.query('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?', [item.invoiceItemId, invoiceId]);
    if (!invItems.length) continue;
    const invItem = invItems[0];

    // Check serial duplicates
    if (item.serialIds && item.serialIds.length > 0) {
      for (const sid of item.serialIds) {
        if (alreadyReturnedSerialIds.has(Number(sid))) {
          const match = alreadyReturnedSerials.find(s => s.serial_id === Number(sid));
          return res.status(422).json({
            message: `Serial number "${match?.serial_no || sid}" has already been returned under Credit Note ${match?.credit_note_no}.`
          });
        }
      }
    }

    // Check bulk quantity limit
    const prevReturned = alreadyReturnedItemQty[invItem.id] || 0;
    const availableToReturn = Math.max(0, Number(invItem.quantity) - prevReturned);
    const returnQty = Number(item.quantity || item.serialIds?.length || 1);

    if (returnQty > availableToReturn) {
      return res.status(422).json({
        message: `Cannot return ${returnQty} units of ${invItem.product_name}. Only ${availableToReturn} unreturned units remain.`
      });
    }
    const unitPrice = Number(invItem.unit_price);
    const gstRate = Number(invItem.gst_rate);

    const taxable = returnQty * unitPrice;
    const tax = (taxable * gstRate) / 100;
    const itemTotal = taxable + tax;

    subtotal += taxable;
    totalTax += tax;

    processedCnItems.push({
      invoiceItemId: invItem.id,
      productId: invItem.product_id,
      quantity: returnQty,
      unitPrice,
      gstRate,
      taxAmount: tax,
      totalAmount: itemTotal,
      serialIds: item.serialIds || []
    });

    if (item.serialIds && item.serialIds.length > 0) {
      item.serialIds.forEach(sid => serialsToRestock.push(Number(sid)));
    }
  }

  const grandTotal = Math.round(subtotal + totalTax);
  const creditNoteNo = await generateNumber('credit_note', 'CN');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 1. Insert Credit Note
    const [cnResult] = await conn.query(`
      INSERT INTO credit_notes (
        credit_note_no, invoice_id, seller_id, buyer_id, buyer_type,
        issue_date, subtotal, tax_amount, grand_total, reason, status, created_by
      ) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, 'issued', ?)
    `, [
      creditNoteNo,
      invoiceId,
      invoice.seller_id,
      invoice.buyer_id,
      invoice.buyer_type,
      subtotal,
      totalTax,
      grandTotal,
      reason,
      req.user.id
    ]);

    const creditNoteId = cnResult.insertId;

    // 2. Insert Credit Note Items & Serials
    for (const cnItem of processedCnItems) {
      const [cniResult] = await conn.query(`
        INSERT INTO credit_note_items (
          credit_note_id, invoice_item_id, product_id, quantity, unit_price, gst_rate, tax_amount, total_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        creditNoteId,
        cnItem.invoiceItemId,
        cnItem.productId,
        cnItem.quantity,
        cnItem.unitPrice,
        cnItem.gstRate,
        cnItem.taxAmount,
        cnItem.totalAmount
      ]);

      if (cnItem.serialIds.length > 0) {
        const [sRows] = await conn.query('SELECT id, serial_no FROM product_serials WHERE id IN (?)', [cnItem.serialIds]);
        const sVals = sRows.map(sr => [creditNoteId, cniResult.insertId, sr.id, sr.serial_no]);
        await conn.query(`
          INSERT INTO credit_note_serials (credit_note_id, credit_note_item_id, serial_id, serial_no)
          VALUES ?
        `, [sVals]);
      }
    }

    // 3. Restock Returned Serials back to the original Upline Seller who issued this invoice
    if (serialsToRestock.length > 0) {
      await conn.query(`
        UPDATE product_serials
        SET current_owner_id = ?, status = 'in_stock', lead_id = NULL, remarks = ?, updated_at = NOW()
        WHERE id IN (?)
      `, [invoice.seller_id, `Returned & Restocked to Upline Seller via Credit Note ${creditNoteNo}`, serialsToRestock]);

      // Stock movement return log
      await conn.query(`
        INSERT INTO stock_movements (
          product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
        ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?)
      `, [
        processedCnItems[0].productId,
        invoice.buyer_id,
        invoice.seller_id,
        serialsToRestock.length,
        invoiceId,
        `Restocked ${serialsToRestock.length} units via Credit Note ${creditNoteNo}`,
        req.user.id
      ]);
    }

    // Restock Non-Serial Products back to the seller and deduct from buyer
    for (const cnItem of processedCnItems) {
      if (cnItem.serialIds.length === 0 && cnItem.quantity > 0) {
        await conn.query(`
          INSERT INTO user_product_stock (user_id, product_id, quantity)
          VALUES (?, ?, ?)
          ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
        `, [invoice.seller_id, cnItem.productId, cnItem.quantity]);

        if (invoice.buyer_type === 'hierarchy_user') {
          await conn.query(`
            UPDATE user_product_stock
            SET quantity = GREATEST(0, quantity - ?)
            WHERE user_id = ? AND product_id = ?
          `, [cnItem.quantity, invoice.buyer_id, cnItem.productId]);
        }

        await conn.query(`
          INSERT INTO stock_movements (
            product_id, from_owner_id, to_owner_id, movement_type, quantity, reference_invoice_id, remarks, created_by
          ) VALUES (?, ?, ?, 'returned', ?, ?, ?, ?)
        `, [
          cnItem.productId,
          invoice.buyer_id,
          invoice.seller_id,
          cnItem.quantity,
          invoiceId,
          `Restocked ${cnItem.quantity} units via Credit Note ${creditNoteNo}`,
          req.user.id
        ]);
      }
    }

    // 4. Adjust Invoice Balance and Ledger
    const newBalance = Math.max(0, Number(invoice.balance_amount) - grandTotal);
    await conn.query('UPDATE invoices SET balance_amount = ? WHERE id = ?', [newBalance, invoiceId]);

    // Buyer credit note reduces A/P (debit).
    if (invoice.buyer_type === 'hierarchy_user') {
      await conn.query(`
        INSERT INTO billing_ledgers (
          user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
          debit_amount, credit_amount, running_balance, remarks
        ) VALUES (?, ?, 'upline', 'credit_note', ?, ?, ?, 0.00, 0.00, ?)
      `, [
        invoice.buyer_id,
        invoice.seller_id,
        creditNoteId,
        creditNoteNo,
        grandTotal,
        `Credit Note ${creditNoteNo} against ${invoice.invoice_no}`
      ]);
    }
    // Seller credit note reduces A/R (credit).
    await conn.query(`INSERT INTO billing_ledgers (
      user_id,counterparty_id,counterparty_type,reference_type,reference_id,reference_no,debit_amount,credit_amount,running_balance,remarks
    ) VALUES (?,?,?,'credit_note',?,?,0.00,?,0.00,?)`,[
      invoice.seller_id,invoice.buyer_id,invoice.buyer_type==='client'?'client':'downline',creditNoteId,creditNoteNo,grandTotal,`Credit Note ${creditNoteNo} against ${invoice.invoice_no}`
    ]);

    if (invoice.buyer_type === 'client') {
      const leadId = invoice.lead_id || invoice.buyer_id;

      // Check remaining active (installed) serials for this lead
      const [[activeSerialRow]] = await conn.query(
        "SELECT COUNT(*) as count FROM product_serials WHERE lead_id = ? AND status = 'installed'",
        [leadId]
      );

      // Check total credited across all credit notes for this invoice
      const [[cnSumRow]] = await conn.query(
        "SELECT COALESCE(SUM(grand_total), 0) as total_credited FROM credit_notes WHERE invoice_id = ?",
        [invoiceId]
      );

      const isFullyCredited = Number(cnSumRow?.total_credited || 0) >= Number(invoice.grand_total || 0);
      const noRemainingSerials = Number(activeSerialRow?.count || 0) === 0;

      if (isFullyCredited || noRemainingSerials) {
        await conn.query(`
          INSERT INTO lead_workflow_progress (lead_id, stage_key, status, note, updated_by, completed_at)
          VALUES (?, 'installation', 'pending', ?, ?, NULL)
          ON DUPLICATE KEY UPDATE
            status = 'pending',
            note = VALUES(note),
            updated_by = VALUES(updated_by),
            completed_at = NULL
        `, [leadId, `Reverted to pending via Credit Note ${creditNoteNo}`, req.user.id]);

        await conn.query(
          "UPDATE leads SET installation_date = NULL WHERE id = ?",
          [leadId]
        );

        await conn.query(
          "UPDATE lead_installation_details SET installation_date = NULL WHERE lead_id = ?",
          [leadId]
        );

        await conn.query(`
          INSERT INTO lead_workflow_history (lead_id, stage_key, old_status, new_status, note, changed_by)
          VALUES (?, 'installation', 'completed', 'pending', ?, ?)
        `, [leadId, `Credit Note ${creditNoteNo} issued against Tax Invoice ${invoice.invoice_no}`, req.user.id]);
      }

      await syncLeadBilling(conn, leadId);
    }

    await conn.commit();

    if (invoice.buyer_type === 'client') {
      const leadId = invoice.lead_id || invoice.buyer_id;
      req.app.locals.broadcast?.({ type: 'leads.changed', action: 'workflow.updated', leadId, stageKey: 'installation' });
    }

    await audit(req.user.id, 'credit_note.created', 'credit_notes', creditNoteId, {
      creditNoteNo,
      invoiceNo: invoice.invoice_no,
      grandTotal
    }, req);

    res.status(201).json({
      success: true,
      message: `Credit Note ${creditNoteNo} issued successfully. Serials restocked!`,
      creditNoteNo
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// 7. GET /api/billing/credit-notes - List Credit Notes
router.get('/credit-notes', authorize('billing.view'), asyncHandler(async (req, res) => {
  const { userIds, hasGlobalScope } = await billingAccess(req);
  const clause = hasGlobalScope
    ? ''
    : `WHERE cn.seller_id IN (?)
       OR (cn.buyer_type='hierarchy_user' AND cn.buyer_id IN (?))`;
  const params = hasGlobalScope ? [] : [userIds, userIds];

  const [creditNotes] = await pool.query(`
    SELECT
      cn.*,
      i.invoice_no,
      seller.name as seller_name,
      buyer_u.name as buyer_user_name,
      buyer_l.name as client_name
    FROM credit_notes cn
    JOIN invoices i ON i.id = cn.invoice_id
    JOIN users seller ON seller.id = cn.seller_id
    LEFT JOIN users buyer_u ON (cn.buyer_type = 'hierarchy_user' AND buyer_u.id = cn.buyer_id)
    LEFT JOIN leads buyer_l ON (cn.buyer_type = 'client' AND buyer_l.id = cn.buyer_id)
    ${clause}
    ORDER BY cn.id DESC
    LIMIT 200
  `, params);

  res.json({
    data: creditNotes.map(cn => ({
      ...cn,
      subtotal: Number(cn.subtotal),
      taxAmount: Number(cn.tax_amount),
      grandTotal: Number(cn.grand_total),
      buyerName: cn.buyer_type === 'client' ? cn.client_name : cn.buyer_user_name
    }))
  });
}));

// 8. GET /api/billing/ledger - Member's Financial Ledger & Statements
router.get('/ledger', authorize('billing.ledger'), asyncHandler(async (req, res) => {
  const { userIds, dataOwnerId } = await billingAccess(req);
  const userId = req.query.user_id
    ? assertBillingOwner(userIds, req.query.user_id)
    : (req.user.role_code === 'ADMIN' || req.user.role_code === 'EMPLOYEE' ? dataOwnerId : Number(req.user.id));

  const [entries] = await pool.query(`
    SELECT
      bl.*,
      cp_u.name as counterparty_user_name, cp_role.name as counterparty_role,
      cp_l.name as client_name
    FROM billing_ledgers bl
    LEFT JOIN users cp_u ON (bl.counterparty_type != 'client' AND cp_u.id = bl.counterparty_id)
    LEFT JOIN roles cp_role ON (bl.counterparty_type != 'client' AND cp_role.id = cp_u.role_id)
    LEFT JOIN leads cp_l ON (bl.counterparty_type = 'client' AND cp_l.id = bl.counterparty_id)
    WHERE bl.user_id = ?
    ORDER BY bl.id ASC
  `, [userId]);

  // Calculate Running Balances
  let running = 0;
  const ledgerData = entries.map(e => {
    const debit = Number(e.debit_amount || 0);
    const credit = Number(e.credit_amount || 0);
    running = running + debit - credit;

    return {
      id: e.id,
      date: e.created_at,
      referenceType: e.reference_type,
      referenceId: e.reference_id,
      referenceNo: e.reference_no,
      counterpartyType: e.counterparty_type,
      counterpartyName: e.counterparty_type === 'client' ? e.client_name : e.counterparty_user_name,
      counterpartyRole: e.counterparty_type === 'client' ? 'Client' : e.counterparty_role,
      debitAmount: debit,
      creditAmount: credit,
      runningBalance: running,
      remarks: e.remarks
    };
  });

  // Payables to Upline vs Receivables from Downline
  const [payables] = await pool.query(`
    SELECT COALESCE(SUM(balance_amount), 0) as total_payable
    FROM invoices
    WHERE buyer_type = 'hierarchy_user' AND buyer_id = ?
  `, [userId]);

  const [receivables] = await pool.query(`
    SELECT COALESCE(SUM(balance_amount), 0) as total_receivable
    FROM invoices
    WHERE seller_id = ?
  `, [userId]);

  res.json({
    data: ledgerData.reverse(), // latest first for UI table
    summary: {
      totalPayables: Number(payables[0]?.total_payable || 0),
      totalReceivables: Number(receivables[0]?.total_receivable || 0),
      netBalance: Number(receivables[0]?.total_receivable || 0) - Number(payables[0]?.total_payable || 0)
    }
  });
}));


// 6. GET /api/billing/ledger/accounts - User-wise total purchased, collected, returns & outstanding
router.get('/ledger/accounts', authorize('billing.view'), asyncHandler(async (req, res) => {
  const { userIds, hasGlobalScope, dataOwnerId } = await billingAccess(req);
  let sellerIds;
  if (req.query.user_id && req.query.user_id !== 'mine' && req.query.user_id !== 'all') {
    const ownerTargetId = assertBillingOwner(userIds, req.query.user_id);
    const downlineUserIds = await descendantIds(ownerTargetId, pool, false);
    sellerIds = Array.isArray(downlineUserIds) && downlineUserIds.length > 0
      ? downlineUserIds.filter(id => userIds.includes(Number(id)))
      : [ownerTargetId];
  } else if (req.query.scope === 'all' || req.query.user_id === 'all' || !hasGlobalScope) {
    sellerIds = userIds;
  } else {
    sellerIds = [dataOwnerId];
  }
  const sellerFilter = "WHERE i.seller_id IN (?) AND (i.buyer_type != 'client' OR i.status != 'cancelled')";
  const creditSellerFilter = 'WHERE cn.seller_id IN (?)';
  const params = [sellerIds];
  const cnParams = [sellerIds];

  const [accounts] = await pool.query(`
    SELECT
      i.seller_id,
      seller.name as seller_name,
      seller_role.name as seller_role,
      i.buyer_type,
      i.buyer_id,
      COALESCE(u.name, l.name, 'Unknown') as buyer_name,
      COALESCE(u.phone, l.phone, '') as buyer_phone,
      COALESCE(r.name, 'Client Site') as buyer_role,
      COUNT(i.id) as total_invoices,
      COALESCE(SUM(i.grand_total), 0) as total_invoiced,
      COALESCE(SUM(i.paid_amount), 0) as total_paid,
      COALESCE(SUM(i.balance_amount), 0) as total_outstanding,
      MAX(i.invoice_date) as last_invoice_date
    FROM invoices i
    JOIN users seller ON seller.id=i.seller_id
    JOIN roles seller_role ON seller_role.id=seller.role_id
    LEFT JOIN users u ON (i.buyer_type = 'hierarchy_user' AND u.id = i.buyer_id)
    LEFT JOIN roles r ON (i.buyer_type = 'hierarchy_user' AND r.id = u.role_id)
    LEFT JOIN leads l ON (i.buyer_type = 'client' AND l.id = i.buyer_id)
    ${sellerFilter}
    GROUP BY i.seller_id, seller_name, seller_role, i.buyer_type, i.buyer_id, buyer_name, buyer_phone, buyer_role
    ORDER BY total_outstanding DESC, total_invoiced DESC
  `, params);

  // Fetch client stage payments map for exact collected amounts
  const [clientPayments] = await pool.query(`
    SELECT lead_id, COALESCE(SUM(amount), 0) as total_paid
    FROM lead_payments
    GROUP BY lead_id
  `);
  const clientPayMap = {};
  clientPayments.forEach(cp => {
    clientPayMap[cp.lead_id] = Number(cp.total_paid);
  });

  // Calculate Credit Notes per buyer
  const [creditNotes] = await pool.query(`
    SELECT
      cn.seller_id,
      cn.buyer_type,
      cn.buyer_id,
      COALESCE(SUM(cn.grand_total), 0) as total_credited
    FROM credit_notes cn
    ${creditSellerFilter}
    GROUP BY cn.seller_id, cn.buyer_type, cn.buyer_id
  `, cnParams);

  const cnMap = {};
  creditNotes.forEach(cn => {
    cnMap[`${cn.seller_id}_${cn.buyer_type}_${cn.buyer_id}`] = Number(cn.total_credited);
  });

  const formattedAccounts = accounts.map(acc => {
    const key = `${acc.seller_id}_${acc.buyer_type}_${acc.buyer_id}`;
    const totalCreditNotes = cnMap[key] || 0;
    const totalInvoiced = Number(acc.total_invoiced);
    const clientPaid = acc.buyer_type === 'client'
      ? (clientPayMap[acc.buyer_id] !== undefined ? clientPayMap[acc.buyer_id] : Number(acc.total_paid))
      : Number(acc.total_paid);
    const totalPaid = clientPaid;
    const totalOutstanding = Math.max(0, totalInvoiced - totalPaid - totalCreditNotes);

    return {
      sellerId: acc.seller_id,
      sellerName: acc.seller_name,
      sellerRole: acc.seller_role,
      buyerType: acc.buyer_type,
      buyerId: acc.buyer_id,
      buyerName: acc.buyer_name,
      buyerPhone: acc.buyer_phone,
      buyerRole: acc.buyer_role,
      totalInvoices: Number(acc.total_invoices),
      totalInvoiced,
      totalPaid,
      totalCreditNotes,
      totalOutstanding,
      lastInvoiceDate: acc.last_invoice_date
    };
  });

  let totalReceivables = 0;
  let totalCollected = 0;
  let totalCreditNotes = 0;
  let netOutstanding = 0;

  formattedAccounts.forEach(a => {
    totalReceivables += a.totalInvoiced;
    totalCollected += a.totalPaid;
    totalCreditNotes += a.totalCreditNotes;
    netOutstanding += a.totalOutstanding;
  });

  res.json({
    accounts: formattedAccounts,
    summary: {
      totalReceivables,
      totalCollected,
      totalCreditNotes,
      netOutstanding
    }
  });
}));

// GET /api/billing/dashboard-summary - Top Pending Ledger & Direct Billing summary for Dashboard
router.get('/dashboard-summary', authorizeAny(['billing.view', 'billing.ledger', 'leads.view', '*']), asyncHandler(async (req, res) => {
  const { userIds, hasGlobalScope, dataOwnerId } = await billingAccess(req);
  let sellerIds;
  if (req.query.user_id) {
    sellerIds = [assertBillingOwner(userIds, req.query.user_id)];
  } else if (req.query.scope === 'all' || !hasGlobalScope) {
    sellerIds = userIds;
  } else {
    sellerIds = [dataOwnerId];
  }
  const sellerFilter = "WHERE i.seller_id IN (?) AND (i.buyer_type != 'client' OR i.status != 'cancelled')";
  const params = [sellerIds];

  // Fetch client stage payments map for exact collected amounts
  const [clientPayments] = await pool.query(`
    SELECT lead_id, COALESCE(SUM(amount), 0) as total_paid
    FROM lead_payments
    GROUP BY lead_id
  `);
  const clientPayMap = {};
  clientPayments.forEach(cp => {
    clientPayMap[cp.lead_id] = Number(cp.total_paid);
  });

  // 1. Overall Account Groupings
  const [allAccounts] = await pool.query(`
    SELECT
      i.seller_id,
      seller.name as seller_name,
      seller_role.name as seller_role,
      i.buyer_type,
      i.buyer_id,
      COALESCE(u.name, l.name, 'Unknown') as buyer_name,
      COALESCE(u.phone, l.phone, '') as buyer_phone,
      COALESCE(r.name, 'Direct Client') as buyer_role,
      COUNT(i.id) as total_invoices,
      COALESCE(SUM(i.grand_total), 0) as total_invoiced,
      COALESCE(SUM(i.paid_amount), 0) as total_paid,
      COALESCE(SUM(i.balance_amount), 0) as total_outstanding,
      COALESCE(SUM(CASE WHEN i.payment_status = 'unpaid' THEN 1 ELSE 0 END), 0) as unpaid_invoices_count,
      COALESCE(SUM(CASE WHEN i.payment_status = 'partial' THEN 1 ELSE 0 END), 0) as partial_invoices_count,
      COALESCE(SUM(CASE WHEN i.payment_status = 'paid' THEN 1 ELSE 0 END), 0) as paid_invoices_count,
      MAX(i.invoice_date) as last_invoice_date
    FROM invoices i
    JOIN users seller ON seller.id = i.seller_id
    JOIN roles seller_role ON seller_role.id = seller.role_id
    LEFT JOIN users u ON (i.buyer_type = 'hierarchy_user' AND u.id = i.buyer_id)
    LEFT JOIN roles r ON (i.buyer_type = 'hierarchy_user' AND r.id = u.role_id)
    LEFT JOIN leads l ON (i.buyer_type = 'client' AND l.id = i.buyer_id)
    ${sellerFilter}
    GROUP BY i.seller_id, seller_name, seller_role, i.buyer_type, i.buyer_id, buyer_name, buyer_phone, buyer_role
  `, params);

  let totalInvoices = 0;
  let totalInvoiced = 0;
  let totalCollected = 0;
  let totalOutstanding = 0;
  let directClientPending = 0;
  let hierarchyUserPending = 0;
  let unpaidCount = 0;
  let partialCount = 0;
  let paidCount = 0;

  const pendingAccountsList = [];

  allAccounts.forEach(a => {
    totalInvoices += Number(a.total_invoices || 0);
    const invoiced = Number(a.total_invoiced || 0);
    const clientPaid = a.buyer_type === 'client'
      ? (clientPayMap[a.buyer_id] !== undefined ? clientPayMap[a.buyer_id] : Number(a.total_paid || 0))
      : Number(a.total_paid || 0);
    const paid = clientPaid;
    const outstanding = Math.max(0, invoiced - paid);

    totalInvoiced += invoiced;
    totalCollected += paid;
    totalOutstanding += outstanding;
    if (a.buyer_type === 'client') {
      directClientPending += outstanding;
    } else {
      hierarchyUserPending += outstanding;
    }
    unpaidCount += Number(a.unpaid_invoices_count || 0);
    partialCount += Number(a.partial_invoices_count || 0);
    paidCount += Number(a.paid_invoices_count || 0);

    if (outstanding > 0) {
      pendingAccountsList.push({
        sellerId: a.seller_id,
        sellerName: a.seller_name,
        sellerRole: a.seller_role,
        buyerType: a.buyer_type,
        buyerId: a.buyer_id,
        buyerName: a.buyer_name,
        buyerPhone: a.buyer_phone,
        buyerRole: a.buyer_role,
        totalInvoices: Number(a.total_invoices),
        totalInvoiced: invoiced,
        totalPaid: paid,
        totalOutstanding: outstanding,
        unpaidInvoicesCount: Number(a.unpaid_invoices_count || 0),
        partialInvoicesCount: Number(a.partial_invoices_count || 0),
        lastInvoiceDate: a.last_invoice_date
      });
    }
  });

  pendingAccountsList.sort((a, b) => b.totalOutstanding - a.totalOutstanding);

  // 3. Top Recent Unpaid / Partial Invoices
  const [pendingInvoices] = await pool.query(`
    SELECT
      i.id,
      i.invoice_no,
      i.invoice_date,
      i.seller_id,
      i.buyer_type,
      i.buyer_id,
      i.grand_total,
      i.paid_amount,
      i.balance_amount,
      i.payment_status,
      seller.name as seller_name,
      COALESCE(u.name, l.name, 'Unknown') as buyer_name,
      COALESCE(u.phone, l.phone, '') as buyer_phone,
      COALESCE(r.name, 'Direct Client') as buyer_role
    FROM invoices i
    JOIN users seller ON seller.id = i.seller_id
    LEFT JOIN users u ON (i.buyer_type = 'hierarchy_user' AND u.id = i.buyer_id)
    LEFT JOIN roles r ON (i.buyer_type = 'hierarchy_user' AND r.id = u.role_id)
    LEFT JOIN leads l ON (i.buyer_type = 'client' AND l.id = i.buyer_id)
    ${sellerFilter} AND i.balance_amount > 0
    ORDER BY i.balance_amount DESC, i.id DESC
    LIMIT 20
  `, params);

  res.json({
    summary: {
      totalInvoices,
      totalInvoiced,
      totalCollected,
      totalOutstanding,
      directClientPending,
      hierarchyUserPending,
      unpaidCount,
      partialCount,
      paidCount,
      recoveryRate: totalInvoiced > 0 ? ((totalCollected / totalInvoiced) * 100).toFixed(1) : '0.0'
    },
    accounts: pendingAccountsList.slice(0, 25),
    pendingInvoices: pendingInvoices.map(inv => ({
      id: inv.id,
      invoiceNo: inv.invoice_no,
      invoiceDate: inv.invoice_date,
      sellerId: inv.seller_id,
      sellerName: inv.seller_name,
      buyerType: inv.buyer_type,
      buyerId: inv.buyer_id,
      buyerName: inv.buyer_name,
      buyerPhone: inv.buyer_phone,
      buyerRole: inv.buyer_role,
      grandTotal: Number(inv.grand_total),
      paidAmount: Number(inv.paid_amount),
      balanceAmount: Number(inv.balance_amount),
      paymentStatus: inv.payment_status
    }))
  });
}));


// 7. POST /api/billing/ledger/collect-payment - Collect payment against user account & auto-allocate across invoices
router.post('/ledger/collect-payment', authorize('billing.payment'), asyncHandler(async (req, res) => {
  const {
    sellerId: requestedSellerId,
    buyerType, // 'hierarchy_user' or 'client'
    buyerId,
    amount,
    paymentMode = 'upi',
    transactionRef,
    paymentDate = new Date().toISOString().split('T')[0],
    notes
  } = req.body;
  const { userIds } = await billingAccess(req);
  const sellerId = requestedSellerId
    ? assertBillingOwner(userIds, requestedSellerId)
    : await readDataOwnerId(req);

  const paymentAmount = Number(amount);
  if (!buyerType || !buyerId || isNaN(paymentAmount) || paymentAmount <= 0) {
    return res.status(422).json({ message: 'Valid buyer and positive payment amount are required' });
  }

  // Fetch Buyer Details
  let buyerName = '';
  let buyerRole = '';
  let buyerPhone = '';
  if (buyerType === 'client') {
    const [leads] = await pool.query(`
      SELECT name, phone FROM leads
      WHERE id=? AND deleted_at IS NULL
        AND (lead_owner_id IN (?) OR added_by IN (?) OR assigned_to_id IN (?) OR supervisor_id IN (?))
    `, [buyerId, userIds, userIds, userIds, userIds]);
    if (!leads.length) return res.status(403).json({ message: 'Client is outside your hierarchy' });
    buyerName = leads[0]?.name || 'Client Site';
    buyerRole = 'Client Site';
    buyerPhone = leads[0]?.phone || '';
  } else {
    assertBillingOwner(userIds, buyerId);
    const [users] = await pool.query(`
      SELECT u.name, u.phone, r.name as role_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE u.id = ?
    `, [buyerId]);
    buyerName = users[0]?.name || 'Team Partner';
    buyerRole = users[0]?.role_name || 'Downline Partner';
    buyerPhone = users[0]?.phone || '';
  }

  // Fetch Seller Details
  const [sellerRows] = await pool.query(`
    SELECT u.name, r.name as role_name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?
  `, [sellerId]);
  const sellerName = sellerRows[0]?.name || 'System Admin';
  const sellerRole = sellerRows[0]?.role_name || 'Admin';

  // Fetch unpaid invoices for this buyer in FIFO order
  const [unpaidInvoices] = await pool.query(`
    SELECT id, invoice_no, grand_total, paid_amount, balance_amount
    FROM invoices
    WHERE seller_id = ? AND buyer_type = ? AND buyer_id = ? AND balance_amount > 0 AND status = 'issued'
    ORDER BY id ASC
  `, [sellerId, buyerType, buyerId]);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let remainingToAllocate = paymentAmount;
    const allocatedReceipts = [];
    let mainReceiptNo = await generateNumber('receipt', 'RCP', { connection: conn });

    if (unpaidInvoices.length > 0) {
      for (const inv of unpaidInvoices) {
        if (remainingToAllocate <= 0) break;

        const currentBalance = Number(inv.balance_amount);
        const allocation = Math.min(remainingToAllocate, currentBalance);
        const newPaid = Number(inv.paid_amount) + allocation;
        const newBalance = Math.max(0, currentBalance - allocation);
        const newStatus = newBalance === 0 ? 'paid' : 'partially_paid';

        // 1. Update Invoice
        await conn.query(`
          UPDATE invoices
          SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = NOW()
          WHERE id = ?
        `, [newPaid, newBalance, newStatus, inv.id]);

        // 2. Insert Payment Record with payer_id and payee_id
        await conn.query(`
          INSERT INTO invoice_payments (
            receipt_no, invoice_id, payer_id, payee_id, amount, payment_mode, transaction_ref,
            payment_date, notes, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          mainReceiptNo,
          inv.id,
          buyerId,
          sellerId,
          allocation,
          paymentMode,
          transactionRef || null,
          paymentDate,
          notes || null,
          sellerId
        ]);

        allocatedReceipts.push({
          invoiceNo: inv.invoice_no,
          receiptNo: mainReceiptNo,
          amount: allocation,
          remainingInvoiceBalance: newBalance
        });

        remainingToAllocate -= allocation;
      }
    } else {
      // Advance Payment without active invoice
      await conn.query(`
        INSERT INTO invoice_payments (
          receipt_no, invoice_id, payer_id, payee_id, amount, payment_mode, transaction_ref,
          payment_date, notes, created_by
        ) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        mainReceiptNo,
        buyerId,
        sellerId,
        paymentAmount,
        paymentMode,
        transactionRef || null,
        paymentDate,
        notes || 'Advance Ledger Payment',
        sellerId
      ]);
    }

    // 3. Record in billing_ledgers
    const [lastLedger] = await conn.query(
      'SELECT running_balance FROM billing_ledgers WHERE user_id = ? ORDER BY id DESC LIMIT 1',
      [buyerId]
    );
    const lastBalance = Number(lastLedger[0]?.running_balance || 0);
    const newRunningBalance = lastBalance - paymentAmount;

    await conn.query(`
      INSERT INTO billing_ledgers (
        user_id, counterparty_id, counterparty_type, reference_type, reference_id, reference_no,
        debit_amount, credit_amount, running_balance, remarks
      ) VALUES (?, ?, 'upline', 'payment', 0, ?, ?, 0.00, ?, ?)
    `, [
      buyerId,
      sellerId,
      mainReceiptNo,
      paymentAmount,
      newRunningBalance,
      notes || `Payment received via ${paymentMode.toUpperCase()}`
    ]);
    await conn.query(`INSERT INTO billing_ledgers (
      user_id,counterparty_id,counterparty_type,reference_type,reference_id,reference_no,debit_amount,credit_amount,running_balance,remarks
    ) VALUES (?,?,?,'payment',0,?,0.00,?,0.00,?)`,[
      sellerId,buyerId,buyerType==='client'?'client':'downline',mainReceiptNo,paymentAmount,notes||`Payment received via ${paymentMode.toUpperCase()}`
    ]);

    await conn.commit();

    // Fetch total remaining outstanding for buyer
    const [dueRows] = await pool.query(`
      SELECT COALESCE(SUM(balance_amount), 0) as total_due
      FROM invoices
      WHERE seller_id = ? AND buyer_type = ? AND buyer_id = ? AND status = 'issued'
    `, [sellerId, buyerType, buyerId]);

    const remainingOutstanding = Number(dueRows[0]?.total_due || 0);

    res.json({
      success: true,
      message: `Payment of ₹${paymentAmount.toLocaleString('en-IN')} recorded successfully!`,
      receipt: {
        receiptNo: mainReceiptNo,
        receiptDate: paymentDate,
        buyerName,
        buyerRole,
        buyerPhone,
        buyerType,
        buyerId,
        amount: paymentAmount,
        paymentMode,
        transactionRef,
        notes,
        sellerName,
        sellerRole,
        allocatedInvoices: allocatedReceipts,
        remainingOutstanding
      },
      allocatedReceipts
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// 8. GET /api/billing/receipts/:receiptNo - Detailed Payment Voucher Receipt
router.get('/receipts/:receiptNo', authorize('billing.view'), asyncHandler(async (req, res) => {
  const receiptNo = req.params.receiptNo;

  const [payments] = await pool.query(`
    SELECT
      ip.*,
      i.invoice_no, i.buyer_type as invoice_buyer_type, i.buyer_id as invoice_buyer_id,
      i.grand_total as invoice_total, i.balance_amount as current_invoice_balance,
      payer_u.name as payer_user_name, payer_u.phone as payer_user_phone, payer_role.name as payer_role,
      payer_l.name as payer_client_name, payer_l.phone as payer_client_phone,
      payee_u.name as payee_name, payee_role.name as payee_role, payee_u.phone as payee_phone
    FROM invoice_payments ip
    LEFT JOIN invoices i ON i.id = ip.invoice_id
    LEFT JOIN users payer_u ON payer_u.id = ip.payer_id
    LEFT JOIN roles payer_role ON payer_role.id = payer_u.role_id
    LEFT JOIN leads payer_l ON payer_l.id = ip.payer_id
    LEFT JOIN users payee_u ON payee_u.id = ip.payee_id
    LEFT JOIN roles payee_role ON payee_role.id = payee_u.role_id
    WHERE ip.receipt_no = ?
  `, [receiptNo]);

  if (!payments.length) {
    return res.status(404).json({ message: 'Payment receipt voucher not found' });
  }

  const { userIds, hasGlobalScope } = await billingAccess(req);
  if (!hasGlobalScope && !payments.some((payment) =>
    userIds.includes(Number(payment.payee_id))
      || (payment.invoice_buyer_type === 'hierarchy_user' && userIds.includes(Number(payment.invoice_buyer_id)))
  )) {
    return res.status(403).json({ message: 'This receipt is outside your hierarchy' });
  }

  const p = payments[0];
  const buyerName = p.payer_user_name || p.payer_client_name || 'Buyer';
  const buyerRole = p.payer_role || (p.payer_client_name ? 'Client Site' : 'Downline Member');
  const buyerPhone = p.payer_user_phone || p.payer_client_phone || '';

  // Sum total amount under this receipt
  let totalAmount = 0;
  const appliedInvoices = [];
  payments.forEach(row => {
    totalAmount += Number(row.amount);
    if (row.invoice_no) {
      appliedInvoices.push({
        invoiceNo: row.invoice_no,
        amount: Number(row.amount),
        currentBalance: Number(row.current_invoice_balance || 0)
      });
    }
  });

  // Fetch Company Settings
  const [settingsRows] = await pool.query(
    "SELECT setting_key, setting_value FROM app_settings WHERE category IN ('web', 'financial')"
  );
  const settings = {};
  settingsRows.forEach(r => { settings[r.setting_key] = r.setting_value; });

  res.json({
    receipt: {
      receiptNo: p.receipt_no,
      receiptDate: p.payment_date,
      paymentMode: p.payment_mode,
      transactionRef: p.transaction_ref,
      notes: p.notes,
      amount: totalAmount,
      buyerName,
      buyerRole,
      buyerPhone,
      sellerName: p.payee_name || 'System Admin',
      sellerRole: p.payee_role || 'Admin',
      sellerPhone: p.payee_phone || '',
      appliedInvoices,
      companyProfile: settings
    }
  });
}));

// 8. GET /api/billing/ledger/statement/:buyerType/:buyerId - Chronological user statement
router.get('/ledger/statement/:buyerType/:buyerId', authorize('billing.view'), asyncHandler(async (req, res) => {
  const { buyerType, buyerId } = req.params;
  const { userIds } = await billingAccess(req);
  const sellerIds = req.query.seller_id
    ? [assertBillingOwner(userIds, req.query.seller_id)]
    : userIds;

  // Invoices
  const [invoices] = await pool.query(`
    SELECT
      i.id, i.invoice_no, i.invoice_date, i.grand_total, i.paid_amount, i.balance_amount, i.payment_status, i.status
    FROM invoices i
    WHERE i.buyer_type = ? AND i.buyer_id = ? AND i.seller_id IN (?)
      AND (i.buyer_type != 'client' OR i.status != 'cancelled')
    ORDER BY i.id ASC
  `, [buyerType, buyerId, sellerIds]);

  // Payments
  const [payments] = await pool.query(`
    SELECT
      ip.id, ip.receipt_no, ip.payment_date, ip.amount, ip.payment_mode, ip.transaction_ref, i.invoice_no, ip.invoice_id
    FROM invoice_payments ip
    JOIN invoices i ON i.id = ip.invoice_id
    WHERE i.buyer_type = ? AND i.buyer_id = ? AND i.seller_id IN (?)
      AND (i.buyer_type != 'client' OR i.status != 'cancelled')
    ORDER BY ip.id ASC
  `, [buyerType, buyerId, sellerIds]);

  // Lead Stage Payments (for clients)
  let clientLeadPayments = [];
  if (buyerType === 'client') {
    const [lps] = await pool.query(`
      SELECT 
        lp.id, 
        lp.amount, 
        DATE_FORMAT(lp.payment_date, '%Y-%m-%d') as payment_date, 
        lp.transaction_id, 
        lp.description,
        pm.name as payment_mode_name
      FROM lead_payments lp
      LEFT JOIN payment_modes pm ON pm.id = lp.payment_mode_id
      WHERE lp.lead_id = ?
      ORDER BY lp.payment_date ASC, lp.id ASC
    `, [buyerId]);
    clientLeadPayments = lps;
  }

  // Credit Notes
  const [creditNotes] = await pool.query(`
    SELECT
      cn.id, cn.credit_note_no, cn.issue_date, cn.grand_total, cn.reason, i.invoice_no
    FROM credit_notes cn
    JOIN invoices i ON i.id = cn.invoice_id
    WHERE cn.buyer_type = ? AND cn.buyer_id = ? AND cn.seller_id IN (?)
    ORDER BY cn.id ASC
  `, [buyerType, buyerId, sellerIds]);

  const recordedInvoiceIds = new Set(payments.map(p => p.invoice_id));

  // Merge into chronological transaction ledger
  const transactions = [];

  invoices.forEach(inv => {
    transactions.push({
      date: inv.invoice_date,
      type: 'Invoice (Dr)',
      refNo: inv.invoice_no,
      debit: Number(inv.grand_total),
      credit: 0,
      notes: `Tax Invoice Generated [Status: ${inv.payment_status}]`
    });

    // If client invoice was settled via lead workflow payments directly (and not in lead_payments or invoice_payments)
    if (buyerType === 'client' && clientLeadPayments.length === 0 && Number(inv.paid_amount) > 0 && !recordedInvoiceIds.has(inv.id)) {
      transactions.push({
        date: inv.invoice_date,
        type: 'Payment (Cr)',
        refNo: `REC-${inv.invoice_no}`,
        debit: 0,
        credit: Number(inv.paid_amount),
        notes: `Payment settled via lead workflow collection for ${inv.invoice_no}`
      });
    }
  });

  if (buyerType === 'client') {
    clientLeadPayments.forEach(lp => {
      transactions.push({
        date: lp.payment_date || new Date().toISOString().split('T')[0],
        type: 'Payment (Cr)',
        refNo: lp.transaction_id || `LP-${lp.id}`,
        debit: 0,
        credit: Number(lp.amount),
        notes: `Payment collected in Payment Stage via ${lp.payment_mode_name || 'Direct Collection'}${lp.description ? ` (${lp.description})` : ''}`
      });
    });
  } else {
    payments.forEach(p => {
      transactions.push({
        date: p.payment_date,
        type: 'Payment (Cr)',
        refNo: p.receipt_no,
        debit: 0,
        credit: Number(p.amount),
        notes: `Payment received for ${p.invoice_no} via ${(p.payment_mode || 'DIRECT').toUpperCase()} ${p.transaction_ref ? `(${p.transaction_ref})` : ''}`
      });
    });
  }

  creditNotes.forEach(cn => {
    transactions.push({
      date: cn.issue_date,
      type: 'Credit Note (Cr)',
      refNo: cn.credit_note_no,
      debit: 0,
      credit: Number(cn.grand_total),
      notes: `Goods Return / Credit Note for ${cn.invoice_no} (${cn.reason})`
    });
  });

  transactions.sort((a, b) => new Date(a.date) - new Date(b.date));

  let runningBalance = 0;
  transactions.forEach(t => {
    runningBalance += (t.debit - t.credit);
    t.runningBalance = runningBalance;
  });

  res.json({
    transactions,
    currentBalance: runningBalance
  });
}));

module.exports = router;
