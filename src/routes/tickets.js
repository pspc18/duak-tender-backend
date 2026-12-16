const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { z } = require('zod');
const pool = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { authorize } = require('../middleware/authorize');
const { userVisibilityScope } = require('../services/visibility');
const audit = require('../services/audit');
const { absoluteUploadUrl, normalizeUploadPath } = require('../services/storage');
const { toMysqlUtc } = require('../utils/scheduledDateTime');
const { broadcastNotificationChange } = require('../services/notificationRealtime');
const compat = require('../services/mobileCompatibility');

const router = express.Router();

const uploadDir = path.join(__dirname, '../../uploads/tickets');
fs.mkdirSync(uploadDir, { recursive: true });

const ticketUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, done) => {
      done(null, uploadDir);
    },
    filename: (_req, file, done) => {
      const ext = path.extname(file.originalname).toLowerCase();
      done(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, done) => {
    if (['image/jpeg', 'image/png', 'image/webp', 'image/jpg', 'application/pdf'].includes(file.mimetype.toLowerCase())) {
      return done(null, true);
    }
    const err = new Error('Only PDF, JPG, PNG or WEBP files are allowed');
    err.status = 422;
    done(err);
  }
});

const SOLAR_CATEGORIES = [
  {
    category: "Technical & Inverter Issues",
    subCategories: [
      "Inverter Display Blank / Not Starting",
      "Inverter Error / Fault Code",
      "Low Solar Generation / Underperformance",
      "WiFi Dongle / App Monitoring Offline",
      "Rooftop Solar Panel Damage / Cracked Glass",
      "Structure / Cable / Earthing Fault",
      "ACDB / DCDB Tripping Issue"
    ]
  },
  {
    category: "Net Metering & DISCOM",
    subCategories: [
      "Net Meter Installation Pending",
      "Sanction Load Enhancement Delay",
      "DISCOM File / Feasibility Query",
      "Meter Synchronization & Testing",
      "Wrong Electricity Bill / Generation Credit Issue"
    ]
  },
  {
    category: "PM Surya Ghar Subsidy",
    subCategories: [
      "National Portal Registration Issue",
      "Subsidy Application Status Query",
      "Joint Inspection Report (JIR) Pending",
      "Bank Account Verification Delay",
      "Direct Benefit Transfer (DBT) Subsidy Credit Delay"
    ]
  },
  {
    category: "Bank Loan & Jan Samarth",
    subCategories: [
      "Jan Samarth Digital In-Principle Approval Query",
      "Bank Branch Loan Processing Delay",
      "Disbursement & Margin Money Query",
      "Bank Account / IFSC Change Request"
    ]
  },
  {
    category: "Billing, Payment & Invoices",
    subCategories: [
      "Tax Invoice Copy Request",
      "Customer Payment Receipt Issue",
      "Payment Milestone Clarification",
      "Ledger Statement Request"
    ]
  },
  {
    category: "Documentation & KYC",
    subCategories: [
      "Electricity Bill Name Correction",
      "Aadhaar / KYC Update",
      "Bank Cheque / Passbook Resubmission",
      "NOC / Ownership Document Submission"
    ]
  },
  {
    category: "General Support & Inquiry",
    subCategories: [
      "Project Completion Timeline Query",
      "Warranty & AMC Terms Clarification",
      "Scheduled Maintenance Request",
      "Other Support Request"
    ]
  }
];

// Helper to filter tickets visible to user based on role / hierarchy
async function getTicketVisibilityCondition(user, connection = pool) {
  let { userIds, hasGlobalScope } = await userVisibilityScope(user, connection);
  if (user.role_code === 'SUPER_ADMIN' || Number(user.role_id) === 1) {
    hasGlobalScope = true;
    const [rows] = await connection.query('SELECT id FROM users WHERE deleted_at IS NULL');
    userIds = rows.map((row) => Number(row.id));
  }
  if (hasGlobalScope) return { clause: '1=1', params: [], userIds, hasGlobalScope };

  const isCustomer = user.role_code === 'CLIENT' || Number(user.role_id) === 13 || Number(user.role_id) === 16 || user.role_name === 'Customer';
  if (isCustomer) {
    return {
      clause: `(t.client_id = ? OR t.client_id IN (SELECT id FROM leads WHERE (client_id = ? OR (phone = ? AND phone IS NOT NULL AND phone != '')) AND deleted_at IS NULL))`,
      params: [user.id, user.id, user.phone || ''],
      userIds: [user.id],
      hasGlobalScope: false,
    };
  }

  // Regular staff / other users: strictly assigned tickets (or created by them)
  return {
    clause: `(t.assigned_to = ? OR t.assigned_by = ?)`,
    params: [user.id, user.id],
    userIds: [user.id],
    hasGlobalScope: false,
  };
}

async function requireVisibleTicket(user, ticketId, connection = pool) {
  const visibility = await getTicketVisibilityCondition(user, connection);
  const [[ticket]] = await connection.query(
    `SELECT t.* FROM tickets t WHERE t.id=? AND t.deleted_at IS NULL AND ${visibility.clause}`,
    [Number(ticketId), ...visibility.params],
  );
  if (!ticket) {
    const error = new Error('Ticket not found or outside your hierarchy');
    error.status = 403;
    throw error;
  }
  return { ticket, visibility };
}

async function createTicketFollowupNotice({ticketId,ticketNumber,subject,assignedTo,scheduledAt,broadcast}){
  if(!assignedTo||!scheduledAt)return;
  const scheduleKey=scheduledAt.replace(/\D/g,'');
  await pool.query(`INSERT IGNORE INTO system_notifications(recipient_user_id,ticket_id,category,event_key,title,message,url,scheduled_for) VALUES (?,?,'followup',?,?,?,?,?)`,[assignedTo,ticketId,`ticket-followup:${ticketId}:${scheduleKey}:scheduled:${assignedTo}`,'Ticket follow-up scheduled',`${ticketNumber} · ${subject}`,`/tickets?ticketId=${ticketId}`,scheduledAt]);
  await broadcastNotificationChange(broadcast,[Number(assignedTo)]);
}

// 0. GET /api/tickets/dashboard-summary
router.get('/dashboard-summary', authorize('tickets.view'), asyncHandler(async (req, res) => {
  const visibility = await getTicketVisibilityCondition(req.user);

  // Status breakdown
  const [statusRows] = await pool.query(`
    SELECT ts.id, ts.name, ts.color, COUNT(t.id) AS count
    FROM ticket_statuses ts
    LEFT JOIN tickets t ON t.status = ts.id AND t.deleted_at IS NULL AND (${visibility.clause})
    WHERE ts.deleted_at IS NULL
    GROUP BY ts.id, ts.name, ts.color
    ORDER BY ts.id ASC
  `, visibility.params);

  // Priority breakdown
  const [priorityRows] = await pool.query(`
    SELECT t.priority, COUNT(*) AS count
    FROM tickets t
    WHERE t.deleted_at IS NULL AND (${visibility.clause})
    GROUP BY t.priority
    ORDER BY FIELD(t.priority,'Urgent','High','Medium','Low')
  `, visibility.params);

  // Latest 5 tickets
  const [latestRows] = await pool.query(`
    SELECT
      t.id, t.ticket_number AS ticketNumber,
      COALESCE(direct_lead.name, client_user.name, linked_lead.name, lead_user.name, '-') AS clientName,
      COALESCE(direct_lead.phone, client_user.phone, linked_lead.phone, lead_user.phone, '') AS clientPhone,
      COALESCE(direct_lead.id, linked_lead.id) AS leadId,
      t.priority, t.subject,
      ts.name AS statusName, ts.color AS statusColor,
      DATE_FORMAT(CONVERT_TZ(t.created_at,'+00:00','+05:30'), '%Y-%m-%d %H:%i') AS createdAt,
      DATE_FORMAT(CONVERT_TZ(t.updated_at,'+00:00','+05:30'), '%Y-%m-%d %H:%i') AS updatedAt
    FROM tickets t
    LEFT JOIN users client_user ON (client_user.id = t.client_id AND client_user.role_id IN (13, 16))
    LEFT JOIN leads direct_lead ON (direct_lead.id = t.client_id AND client_user.id IS NULL)
    LEFT JOIN leads linked_lead ON (
      client_user.id IS NOT NULL 
      AND linked_lead.id = (
        SELECT sub_l.id FROM leads sub_l 
        WHERE (sub_l.client_id = client_user.id OR (client_user.phone IS NOT NULL AND client_user.phone != '' AND sub_l.phone = client_user.phone))
        AND sub_l.deleted_at IS NULL 
        ORDER BY sub_l.id DESC LIMIT 1
      )
    )
    LEFT JOIN users lead_user ON (
      direct_lead.id IS NOT NULL
      AND lead_user.id = (
        SELECT sub_u.id FROM users sub_u
        WHERE (sub_u.id = direct_lead.client_id OR (direct_lead.phone IS NOT NULL AND direct_lead.phone != '' AND sub_u.phone = direct_lead.phone))
        AND sub_u.deleted_at IS NULL
        ORDER BY sub_u.id DESC LIMIT 1
      )
    )
    LEFT JOIN ticket_statuses ts ON ts.id = t.status
    WHERE t.deleted_at IS NULL AND (${visibility.clause})
    GROUP BY t.id
    ORDER BY t.updated_at DESC
    LIMIT 5
  `, visibility.params);

  const total = statusRows.reduce((s, r) => s + Number(r.count || 0), 0);

  res.json({
    total,
    statuses: statusRows.map(s => ({ id: s.id, name: s.name, color: s.color, count: Number(s.count || 0) })),
    priorities: priorityRows.map(p => ({ priority: p.priority, count: Number(p.count || 0) })),
    latest: latestRows,
  });
}));

// 1. GET /api/tickets/meta
router.get('/meta', authorize('tickets.view'), asyncHandler(async (req, res) => {
  const visibility = await getTicketVisibilityCondition(req.user);
  const [statuses] = await pool.query('SELECT id, name, color, description FROM ticket_statuses WHERE deleted_at IS NULL ORDER BY id ASC');
  const [states] = await pool.query('SELECT id, name FROM geographic_states ORDER BY name ASC');
  const [districts] = await pool.query('SELECT id, state_id, name FROM geographic_districts ORDER BY name ASC');
  const [users] = await pool.query(`
    SELECT u.id, u.name, u.phone, u.legacy_unique_id, r.name role_name, r.code role_code
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE u.id IN (?) AND u.deleted_at IS NULL AND u.status = 'active' AND r.code != 'CLIENT'
    ORDER BY u.name ASC
  `, [visibility.userIds]);

  res.json({
    statuses,
    priorities: ['Low', 'Medium', 'High', 'Urgent'],
    states,
    districts,
    users,
    categories: SOLAR_CATEGORIES,
  });
}));

// 2. GET /api/tickets/clients - Search Clients / Leads for Ticket Creation
router.get('/clients', authorize('tickets.view'), asyncHandler(async (req, res) => {
  const isCustomer = req.user.role_code === 'CLIENT' || Number(req.user.role_id) === 13 || Number(req.user.role_id) === 16;
  if (isCustomer) {
    return res.json({ clients: [] });
  }

  const visibility = await getTicketVisibilityCondition(req.user);
  const search = String(req.query.search || '').trim();
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));

  const clauses = [
    'l.deleted_at IS NULL',
    'l.name IS NOT NULL',
    'TRIM(l.name) != ""',
  ];
  const params = [];

  if (!visibility.hasGlobalScope) {
    const isInstaller = req.user.role_code === 'INSTALLER' || req.user.role_id === 8 || req.user.role_id === 6;
    const isBanker = req.user.role_code === 'BANKER' || req.user.role_id === 9 || req.user.role_id === 4;
    const ownerCode = req.user.legacy_unique_id || req.user.unique_id || '';

    if (isInstaller) {
      clauses.push('(l.installer_id = ? OR l.assigned_to_id = ? OR l.assigned_to = ?)');
      params.push(req.user.id, req.user.id, req.user.id);
    } else if (isBanker) {
      clauses.push('(l.banker_id = ? OR l.assigned_to_id = ? OR l.assigned_to = ?)');
      params.push(req.user.id, req.user.id, req.user.id);
    } else {
      // RM, Manager, etc. - restrict strictly to user's leads
      const userIds = visibility.userIds && visibility.userIds.length > 0 ? visibility.userIds : [req.user.id];
      clauses.push(`(l.lead_owner_id IN (?) OR l.assigned_to_id IN (?) OR l.assigned_to IN (?) OR l.added_by IN (?) ${ownerCode ? 'OR l.lead_owner = ?' : ''})`);
      params.push(userIds, userIds, userIds, userIds);
      if (ownerCode) params.push(ownerCode);
    }
  }

  if (search) {
    const kw = `%${search}%`;
    clauses.push('(l.name LIKE ? OR l.phone LIKE ? OR l.consumer_no LIKE ? OR l.application_number LIKE ?)');
    params.push(kw, kw, kw, kw);
  }

  const [rows] = await pool.query(`
    SELECT l.id,
           l.name,
           l.phone,
           l.email,
           l.id as lead_id,
           l.consumer_no as consumerNo,
           l.application_number as applicationNumber,
           l.state_id as stateId,
           l.district_id as districtId,
           l.client_id as clientId,
           gs.name as stateName,
           gd.name as districtName
    FROM leads l
    LEFT JOIN geographic_states gs ON gs.id = l.state_id
    LEFT JOIN geographic_districts gd ON gd.id = l.district_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY l.name ASC
    LIMIT ?
  `, [...params, limit]);

  res.json({ clients: rows });
}));

// 3. POST /api/tickets/upload - Upload Ticket Attachment
router.post('/upload', authorize('tickets.create'), ticketUpload.any(), asyncHandler(async (req, res) => {
  const file = (req.files && req.files.length > 0) ? req.files[0] : req.file;
  if (!file) return res.status(400).json({ message: 'No file uploaded' });
  const relative = `tickets/${file.filename}`;
  res.json({
    relativePath: relative,
    url: absoluteUploadUrl(req, relative),
    filename: file.originalname,
  });
}));

// 4. GET /api/tickets - List with filters, search, pagination, summary
router.get('/', authorize('tickets.view'), asyncHandler(async (req, res) => {
  const visibility = await getTicketVisibilityCondition(req.user);
  const clauses = ['t.deleted_at IS NULL', visibility.clause];
  const params = [...visibility.params];

  // Filters
  if (req.query.keyword) {
    const kw = `%${String(req.query.keyword).trim()}%`;
    clauses.push(`(
      t.ticket_number LIKE ? OR
      direct_lead.name LIKE ? OR
      direct_lead.phone LIKE ? OR
      client_user.name LIKE ? OR
      client_user.phone LIKE ? OR
      au.name LIKE ? OR
      t.subject LIKE ? OR
      t.description LIKE ? OR
      t.remarks LIKE ?
    )`);
    params.push(kw, kw, kw, kw, kw, kw, kw, kw, kw);
  }

  if (req.query.status) {
    if (isNaN(Number(req.query.status))) {
      clauses.push('LOWER(ts.name) = LOWER(?)');
      params.push(String(req.query.status).trim());
    } else {
      clauses.push('t.status = ?');
      params.push(Number(req.query.status));
    }
  }

  if (req.query.priority) {
    clauses.push('LOWER(t.priority) = LOWER(?)');
    params.push(String(req.query.priority).trim());
  }

  if (req.query.stateId) {
    clauses.push('t.role_state_id = ?');
    params.push(Number(req.query.stateId));
  }

  if (req.query.districtId) {
    clauses.push('t.role_district_id = ?');
    params.push(Number(req.query.districtId));
  }

  if (req.query.assignedTo) {
    clauses.push('t.assigned_to = ?');
    params.push(Number(req.query.assignedTo));
  }

  if (req.query.clientId) {
    clauses.push('t.client_id = ?');
    params.push(Number(req.query.clientId));
  }
  if (req.query.ticketId) {
    clauses.push('t.id = ?');
    params.push(Number(req.query.ticketId));
  }

  const whereSql = clauses.join(' AND ');

  // Pagination
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.max(1, Math.min(100, Number(req.query.pageSize || 25)));
  const offset = (page - 1) * pageSize;

  // Sorting
  const sortColMap = {
    id: 't.id',
    ticketNumber: 't.ticket_number',
    priority: 't.priority',
    subject: 't.subject',
    status: 't.status',
    createdAt: 't.created_at',
    updatedAt: 't.updated_at',
  };
  const sortCol = sortColMap[req.query.sort] || 't.id';
  const sortDir = String(req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const selectFields = `
    t.id, t.ticket_number AS ticketNumber, t.client_id AS clientId,
    COALESCE(direct_lead.name, client_user.name, linked_lead.name, lead_user.name, '-') AS clientName,
    COALESCE(direct_lead.phone, client_user.phone, linked_lead.phone, lead_user.phone, '') AS clientPhone,
    COALESCE(direct_lead.id, linked_lead.id) AS leadId,
    COALESCE(direct_lead.name, linked_lead.name) AS leadName,
    COALESCE(t.assigned_to, CASE WHEN creator.id IS NOT NULL AND creator.role_id NOT IN (13, 16) AND (creator_role.code != 'CLIENT' OR creator_role.code IS NULL) THEN creator.id ELSE NULL END) AS assignedToId,
    COALESCE(au.name, CASE WHEN creator.id IS NOT NULL AND creator.role_id NOT IN (13, 16) AND (creator_role.code != 'CLIENT' OR creator_role.code IS NULL) THEN creator.name ELSE NULL END) AS assignedUserName,
    COALESCE(aur.name, CASE WHEN creator.id IS NOT NULL AND creator.role_id NOT IN (13, 16) AND (creator_role.code != 'CLIENT' OR creator_role.code IS NULL) THEN creator_role.name ELSE NULL END) AS assignedUserRole,
    t.priority, t.category, t.sub_category AS subCategory,
    t.subject, t.description,
    DATE_FORMAT(t.next_follow_up, '%Y-%m-%d %H:%i') AS nextFollowUp,
    t.status AS statusId, ts.name AS statusName, ts.color AS statusColor,
    t.role_state_id AS stateId, gs.name AS stateName,
    t.role_district_id AS districtId, gd.name AS districtName,
    t.attachment, t.remarks,
    DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i') AS createdAt,
    DATE_FORMAT(t.updated_at, '%Y-%m-%d %H:%i') AS updatedAt
  `;

  const joins = `
    FROM tickets t
    LEFT JOIN users client_user ON (client_user.id = t.client_id AND client_user.role_id IN (13, 16))
    LEFT JOIN leads direct_lead ON (direct_lead.id = t.client_id AND client_user.id IS NULL)
    LEFT JOIN leads linked_lead ON (
      client_user.id IS NOT NULL 
      AND linked_lead.id = (
        SELECT sub_l.id FROM leads sub_l 
        WHERE (sub_l.client_id = client_user.id OR (client_user.phone IS NOT NULL AND client_user.phone != '' AND sub_l.phone = client_user.phone))
        AND sub_l.deleted_at IS NULL 
        ORDER BY sub_l.id DESC LIMIT 1
      )
    )
    LEFT JOIN users lead_user ON (
      direct_lead.id IS NOT NULL
      AND lead_user.id = (
        SELECT sub_u.id FROM users sub_u
        WHERE (sub_u.id = direct_lead.client_id OR (direct_lead.phone IS NOT NULL AND direct_lead.phone != '' AND sub_u.phone = direct_lead.phone))
        AND sub_u.deleted_at IS NULL
        ORDER BY sub_u.id DESC LIMIT 1
      )
    )
    LEFT JOIN users au ON au.id = t.assigned_to
    LEFT JOIN roles aur ON aur.id = au.role_id
    LEFT JOIN users creator ON creator.id = COALESCE(t.assigned_by, t.updated_by)
    LEFT JOIN roles creator_role ON creator_role.id = creator.role_id
    LEFT JOIN ticket_statuses ts ON ts.id = t.status
    LEFT JOIN geographic_states gs ON gs.id = t.role_state_id
    LEFT JOIN geographic_districts gd ON gd.id = t.role_district_id
  `;

  const [rows] = await pool.query(
    `SELECT ${selectFields} ${joins} WHERE ${whereSql} ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(DISTINCT t.id) as total ${joins} WHERE ${whereSql}`,
    params
  );

  // Status Summary Counts
  const [summaryRows] = await pool.query(`
    SELECT ts.id, ts.name, ts.color, COUNT(t.id) as count
    FROM ticket_statuses ts
    LEFT JOIN tickets t ON t.status = ts.id AND t.deleted_at IS NULL AND (${visibility.clause})
    WHERE ts.deleted_at IS NULL
    GROUP BY ts.id, ts.name, ts.color
    ORDER BY ts.id ASC
  `, visibility.params);

  res.json({
    tickets: rows.map(row => ({ ...row, attachment: row.attachment ? absoluteUploadUrl(req, row.attachment) : null })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
    summary: {
      total,
      statuses: summaryRows.map((s) => ({
        id: s.id,
        name: s.name,
        color: s.color,
        count: Number(s.count || 0),
      })),
    },
  });
}));

// 5. GET /api/tickets/:id/history - Timeline of updates
router.get('/:id/history', authorize('tickets.view'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await requireVisibleTicket(req.user, id);
  const [rows] = await pool.query(`
    SELECT
      h.id, h.ticket_id AS ticketId,
      h.old_status AS oldStatus, h.new_status AS newStatus,
      ts_old.name AS oldStatusName, ts_old.color AS oldStatusColor,
      ts_new.name AS newStatusName, ts_new.color AS newStatusColor,
      DATE_FORMAT(h.next_follow_up, '%Y-%m-%d %H:%i') AS nextFollowUp,
      h.old_notes AS oldNotes, h.new_notes AS newNotes,
      DATE_FORMAT(h.created_at, '%Y-%m-%d %H:%i') AS createdAt,
      u.name AS updatedByName, r.name AS updatedByRole
    FROM ticket_status_history h
    LEFT JOIN ticket_statuses ts_old ON ts_old.id = h.old_status
    LEFT JOIN ticket_statuses ts_new ON ts_new.id = h.new_status
    LEFT JOIN users u ON u.id = h.updated_by
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE h.ticket_id = ? AND h.deleted_at IS NULL
    ORDER BY h.created_at DESC
  `, [id]);

  res.json({ history: rows });
}));

// 6. PUT /api/tickets/:id/status - Update Ticket Status & Add History
router.put('/:id/status', authorize('tickets.update'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const input = z.object({
    newStatus: z.coerce.number().int().positive(),
    newNotes: z.string().trim().min(1, 'Notes are required'),
    nextFollowUp: z.string().trim().nullish().transform((v) => v || null),
  }).parse(req.body);

  const { ticket } = await requireVisibleTicket(req.user, id);
  const scheduledAt = toMysqlUtc(input.nextFollowUp);

  const oldStatus = ticket.status;

  // Insert into history
  await pool.query(`
    INSERT INTO ticket_status_history (ticket_id, old_status, new_status, next_follow_up, updated_by, old_notes, new_notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [id, oldStatus, input.newStatus, scheduledAt, req.user.id, ticket.remarks, input.newNotes]);

  // Auto-assign to user updating status if not customer and ticket is currently unassigned
  const isCustomer = req.user.role_code === 'CLIENT' || Number(req.user.role_id) === 13 || Number(req.user.role_id) === 16;
  const newAssignedTo = ticket.assigned_to || (!isCustomer ? req.user.id : null);
  const newAssignedBy = ticket.assigned_by || (!isCustomer ? req.user.id : null);

  // Update ticket
  await pool.query(`
    UPDATE tickets
    SET status = ?, remarks = ?, next_follow_up = ?, assigned_to = ?, assigned_by = ?, updated_by = ?, updated_at = NOW()
    WHERE id = ?
  `, [input.newStatus, input.newNotes, scheduledAt, newAssignedTo, newAssignedBy, req.user.id, id]);

  await audit(req.user.id, 'ticket.status_updated', 'ticket', id, { oldStatus, newStatus: input.newStatus, notes: input.newNotes }, req);

  // Notify assigned user if someone replied to their ticket
  const recipientUserId = Number(newAssignedTo || ticket.assigned_to || ticket.assigned_by);
  if (recipientUserId && recipientUserId !== Number(req.user.id) && input.newNotes) {
    const senderName = req.user.name || (isCustomer ? 'Customer' : 'User');
    const ticketNumber = ticket.ticket_number || `TKT-${id}`;
    const notifTitle = `New reply on ticket #${ticketNumber}`;
    const notifMsg = `${senderName}: ${String(input.newNotes).slice(0, 300)}`;
    const notifUrl = `/tickets?ticketId=${id}`;
    const eventKey = `ticket-reply:${id}:${Date.now()}`;

    try {
      await pool.query(`
        INSERT INTO system_notifications (recipient_user_id, ticket_id, category, event_key, title, message, url, created_at)
        VALUES (?, ?, 'system', ?, ?, ?, ?, NOW())
      `, [recipientUserId, id, eventKey, notifTitle, notifMsg, notifUrl]);
      await broadcastNotificationChange(req.app.locals?.broadcast, [recipientUserId]);
    } catch (_) {}
  }

  if(scheduledAt)await createTicketFollowupNotice({ticketId:id,ticketNumber:ticket.ticket_number,subject:ticket.subject,assignedTo:ticket.assigned_to||ticket.assigned_by||req.user.id,scheduledAt,broadcast:req.app.locals.broadcast});
  req.app.locals.broadcast?.({ type: 'tickets.changed', action: 'status.updated', ticketId: id });

  res.json({ success: true, message: 'Ticket status updated successfully' });
}));

// 7. POST /api/tickets/assign - Bulk Ticket Assignment
router.post('/assign', authorize('tickets.assign'), asyncHandler(async (req, res) => {
  const input = z.object({
    selectedIds: z.array(z.coerce.number().int().positive()).min(1, 'Please select at least one ticket'),
    userId: z.coerce.number().int().positive(),
  }).parse(req.body);

  const visibility = await getTicketVisibilityCondition(req.user);
  if (!visibility.hasGlobalScope && !visibility.userIds.includes(Number(input.userId))) {
    return res.status(403).json({ message: 'Selected assignee is outside your hierarchy' });
  }
  const [[targetUser]] = await pool.query(`
    SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id
    WHERE u.id=? AND u.deleted_at IS NULL AND u.status='active' AND r.code!='CLIENT'
  `, [input.userId]);
  if (!targetUser) return res.status(404).json({ message: 'Selected assignee user not found' });

  const selectedIds = [...new Set(input.selectedIds.map(Number))];
  const [[visibleTickets]] = await pool.query(`
    SELECT COUNT(*) total FROM tickets t
    WHERE t.id IN (?) AND t.deleted_at IS NULL AND ${visibility.clause}
  `, [selectedIds, ...visibility.params]);
  if (Number(visibleTickets.total) !== selectedIds.length) {
    return res.status(403).json({ message: 'One or more selected tickets are outside your hierarchy' });
  }

  await pool.query(`
    UPDATE tickets
    SET assigned_to = ?, assigned_by = ?, updated_by = ?, updated_at = NOW()
    WHERE id IN (?)
  `, [input.userId, req.user.id, req.user.id, selectedIds]);

  await audit(req.user.id, 'ticket.assigned', 'ticket', selectedIds[0], { assignee: targetUser.name, ticketIds: selectedIds }, req);
  req.app.locals.broadcast?.({ type: 'tickets.changed', action: 'assigned', ticketIds: selectedIds });

  res.json({
    success: true,
    message: `Assigned ${selectedIds.length} ticket(s) to ${targetUser.name} successfully`,
  });
}));

// 8. POST /api/tickets - Create Ticket on behalf of Customer
router.post('/', authorize('tickets.create'), ticketUpload.any(), asyncHandler(async (req, res) => {
  const input = z.object({
    subject: z.string().trim().min(2, 'Subject is required'),
    clientId: z.coerce.number().int().positive().nullish().transform((v) => v || null),
    priority: z.enum(['Low', 'Medium', 'High', 'Urgent']).default('Medium'),
    category: z.string().trim().nullish().transform((v) => v || null),
    subCategory: z.string().trim().nullish().transform((v) => v || null),
    description: z.string().trim().nullish().transform((v) => v || null),
    roleStateId: z.coerce.number().int().positive().nullish().transform((v) => v || null),
    roleDistrictId: z.coerce.number().int().positive().nullish().transform((v) => v || null),
    assignedTo: z.coerce.number().int().positive().nullish().transform((v) => v || null),
    nextFollowUp: z.string().trim().nullish().transform((v) => v || null),
    attachment: z.string().trim().nullish().transform((v) => v || null),
  }).parse(req.body);
  const scheduledAt = toMysqlUtc(input.nextFollowUp);

  const isCustomer = req.user.role_code === 'CLIENT' || Number(req.user.role_id) === 13 || Number(req.user.role_id) === 16;
  if (!isCustomer && !input.clientId) {
    return res.status(422).json({ message: 'Client selection is required' });
  }
  let effectiveClientId = input.clientId;
  if (isCustomer) {
    const [[custLead]] = await pool.query(
      'SELECT id FROM leads WHERE (client_id = ? OR (phone = ? AND phone IS NOT NULL AND phone != "")) AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
      [req.user.id, req.user.phone || '']
    );
    effectiveClientId = custLead?.id || req.user.id;
  }

  const visibility = await getTicketVisibilityCondition(req.user);
  if (effectiveClientId && !isCustomer && !visibility.hasGlobalScope) {
    const access = await compat.scope(req.user, 'l');
    const [[leadCheck]] = await pool.query(`
      SELECT l.id, l.client_id FROM leads l
      WHERE (l.id = ? OR l.client_id = ?) AND l.deleted_at IS NULL AND ${access.sql}
      LIMIT 1
    `, [Number(effectiveClientId), Number(effectiveClientId), ...access.values]);

    if (!leadCheck) {
      const [[clientCheck]] = await pool.query(`
        SELECT u.id FROM users u
        JOIN leads l ON (l.client_id = u.id OR (l.phone = u.phone AND u.phone IS NOT NULL AND u.phone != '')) AND l.deleted_at IS NULL
        WHERE u.id = ? AND u.deleted_at IS NULL AND ${access.sql}
        LIMIT 1
      `, [Number(effectiveClientId), ...access.values]);

      if (!clientCheck && !visibility.userIds.includes(Number(effectiveClientId))) {
        return res.status(403).json({ message: 'Selected client is outside your leads / hierarchy' });
      }
    }
  }
  if (input.assignedTo && !visibility.hasGlobalScope && !visibility.userIds.includes(Number(input.assignedTo))) {
    return res.status(403).json({ message: 'Selected assignee is outside your hierarchy' });
  }

  // Handle uploaded file (from multipart/form-data) or attachment path
  let attachmentPath = null;
  const uploadedFile = (req.files && req.files.length > 0)
    ? (req.files.find(f => f.fieldname === 'file' || f.fieldname === 'attachment') || req.files[0])
    : req.file;

  if (uploadedFile) {
    attachmentPath = `tickets/${uploadedFile.filename}`;
  } else if (input.attachment) {
    attachmentPath = normalizeUploadPath(input.attachment);
  }

  // Generate next ticket number TCKT-XXXX
  const [[maxRow]] = await pool.query("SELECT MAX(id) as maxId FROM tickets");
  const nextNumber = `TCKT-${1000 + (Number(maxRow?.maxId || 0) + 1)}`;

  // Fetch actual existing columns in tickets table to avoid ER_BAD_FIELD_ERROR
  const [columnsRows] = await pool.query('SHOW COLUMNS FROM tickets');
  const availableCols = new Set(columnsRows.map((c) => c.Field));

  const rowData = {
    ticket_number: nextNumber,
    client_id: effectiveClientId,
    status: 1,
  };

  if (availableCols.has('subject')) rowData.subject = input.subject;
  if (availableCols.has('description')) rowData.description = input.description;
  if (availableCols.has('priority')) rowData.priority = input.priority;
  if (availableCols.has('category')) rowData.category = input.category;
  if (availableCols.has('sub_category')) rowData.sub_category = input.subCategory;
  if (availableCols.has('assigned_to')) {
    rowData.assigned_to = input.assignedTo || (!isCustomer ? req.user.id : null);
  }
  if (availableCols.has('assigned_by')) rowData.assigned_by = req.user.id;
  if (availableCols.has('updated_by')) rowData.updated_by = req.user.id;
  if (availableCols.has('next_follow_up')) rowData.next_follow_up = scheduledAt;
  if (availableCols.has('role_state_id')) rowData.role_state_id = input.roleStateId;
  if (availableCols.has('role_district_id')) rowData.role_district_id = input.roleDistrictId;
  if (availableCols.has('attachment') && attachmentPath) rowData.attachment = attachmentPath;
  if (availableCols.has('created_at')) rowData.created_at = new Date();
  if (availableCols.has('updated_at')) rowData.updated_at = new Date();

  const keys = Object.keys(rowData).filter((k) => availableCols.has(k));
  const values = keys.map((k) => rowData[k]);
  const placeholders = keys.map(() => '?').join(', ');

  const [result] = await pool.query(
    `INSERT INTO tickets (${keys.join(', ')}) VALUES (${placeholders})`,
    values
  );

  const newId = result.insertId;

  // Insert initial history
  await pool.query(`
    INSERT INTO ticket_status_history (ticket_id, old_status, new_status, next_follow_up, updated_by, old_notes, new_notes)
    VALUES (?, NULL, 1, ?, ?, NULL, 'Ticket raised on behalf of customer')
  `, [newId, scheduledAt, req.user.id]);

  await audit(req.user.id, 'ticket.created', 'ticket', newId, { ticketNumber: nextNumber, subject: input.subject, clientId: input.clientId }, req);
  if(scheduledAt)await createTicketFollowupNotice({ticketId:newId,ticketNumber:nextNumber,subject:input.subject,assignedTo:input.assignedTo||req.user.id,scheduledAt,broadcast:req.app.locals.broadcast});
  req.app.locals.broadcast?.({ type: 'tickets.changed', action: 'created', ticketId: newId });

  res.status(201).json({
    success: true,
    message: `Ticket ${nextNumber} created successfully`,
    ticket: { id: newId, ticketNumber: nextNumber },
  });
}));

// 9. DELETE /api/tickets/:id - Soft Delete
router.delete('/:id', authorize('tickets.delete'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await requireVisibleTicket(req.user, id);
  const [result] = await pool.query('UPDATE tickets SET deleted_at = NOW() WHERE id = ?', [id]);
  if (!result.affectedRows) return res.status(404).json({ message: 'Ticket not found' });

  await audit(req.user.id, 'ticket.deleted', 'ticket', id, null, req);
  req.app.locals.broadcast?.({ type: 'tickets.changed', action: 'deleted', ticketId: id });

  res.json({ success: true, message: 'Ticket deleted successfully' });
}));

module.exports = router;
