const express=require('express');const pool=require('../config/db');const asyncHandler=require('../utils/asyncHandler');const {authorizeAny}=require('../middleware/authorize');
const {notificationSummary,broadcastNotificationChange}=require('../services/notificationRealtime');
const router=express.Router();
const canViewNotifications=authorizeAny(['leads.view','tickets.view']);
router.get('/summary',canViewNotifications,asyncHandler(async(req,res)=>res.json(await notificationSummary(req.user.id))));
router.get('/alert-preferences',canViewNotifications,asyncHandler(async(req,res)=>{
  const [users]=await pool.query(`SELECT u.id,u.name,COALESCE(p.alert_enabled,TRUE) alertEnabled FROM users u LEFT JOIN user_notification_preferences p ON p.user_id=u.id WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL`,[req.user.id]);
  res.json({canManageAll:false,users:users.map(user=>({...user,alertEnabled:Boolean(user.alertEnabled)}))});
}));
router.put('/alert-preferences',canViewNotifications,asyncHandler(async(req,res)=>{
  if(typeof req.body.enabled!=='boolean')return res.status(422).json({message:'Alert status must be enabled or disabled'});
  const userId=Number(req.user.id);
  await pool.query('INSERT INTO user_notification_preferences(user_id,alert_enabled,updated_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE alert_enabled=VALUES(alert_enabled),updated_by=VALUES(updated_by)',[userId,req.body.enabled?1:0,userId]);
  req.app.locals.broadcast?.({type:'notification.preferences.changed',recipientUserIds:[userId],alertEnabled:req.body.enabled});
  res.json({message:`Popup alerts ${req.body.enabled?'enabled':'disabled'} successfully`,updatedUserIds:[userId],alertEnabled:req.body.enabled});
}));
router.get('/', canViewNotifications, asyncHandler(async (req, res) => {
  const tab = String(req.query.tab || 'all');
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(50, Math.max(5, Number(req.query.pageSize || 15)));
  const filter = String(req.query.filter || 'all');
  const search = String(req.query.search || '').trim();

  const clauses = ['n.recipient_user_id = ?'];
  const params = [req.user.id];

  if (tab === 'followups') {
    clauses.push("n.category = 'followup'");
  } else if (tab === 'activity') {
    clauses.push("n.category = 'workflow'");
  }

  if (filter === 'unread') {
    clauses.push('n.read_at IS NULL');
  } else if (filter === 'today') {
    clauses.push('DATE(COALESCE(n.scheduled_for, n.created_at)) = CURDATE()');
  } else if (filter === 'upcoming') {
    clauses.push('n.scheduled_for >= NOW()');
  } else if (filter === 'overdue') {
    clauses.push("n.scheduled_for < NOW() AND n.category = 'followup'");
  } else if (filter === 'lead') {
    clauses.push('n.lead_id IS NOT NULL');
  } else if (filter === 'ticket') {
    clauses.push('n.ticket_id IS NOT NULL');
  }

  if (search) {
    clauses.push('(n.title LIKE ? OR n.message LIKE ? OR l.name LIKE ? OR l.phone LIKE ? OR actor.name LIKE ? OR a.action LIKE ? OR t.ticket_number LIKE ? OR t.subject LIKE ? OR client.name LIKE ? OR client.phone LIKE ?)');
    params.push(...Array(10).fill(`%${search}%`));
  }

  const where = clauses.join(' AND ');
  const auditJoin = `LEFT JOIN audit_logs a ON a.id=CASE WHEN n.event_key REGEXP '^audit:[0-9]+:' THEN CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(n.event_key,':',2),':',-1) AS UNSIGNED) ELSE NULL END LEFT JOIN users actor ON actor.id=a.actor_user_id`;
  const entityJoins = `LEFT JOIN leads l ON l.id=n.lead_id LEFT JOIN users owner ON owner.id=l.lead_owner_id LEFT JOIN tickets t ON t.id=n.ticket_id LEFT JOIN users client ON client.id=t.client_id LEFT JOIN users ticketAssignee ON ticketAssignee.id=t.assigned_to`;

  const [[count]] = await pool.query(`SELECT COUNT(*) total FROM system_notifications n ${entityJoins} ${auditJoin} WHERE ${where}`, params);
  const [rows] = await pool.query(
    `SELECT n.event_key eventKey,n.id,n.lead_id leadId,n.ticket_id ticketId,l.public_id leadPublicId,COALESCE(l.name,client.name) customerName,COALESCE(l.phone,client.phone) phone,l.application_number applicationNumber,l.consumer_no consumerNumber,owner.name leadOwnerName,t.ticket_number ticketNumber,t.subject ticketSubject,t.priority ticketPriority,ticketAssignee.name ticketAssigneeName,n.category,n.title,n.message notes,n.url,a.action,a.details auditDetails,actor.name actorName,ar.name actorRole,DATE_FORMAT(n.scheduled_for, '%Y-%m-%d %H:%i:%s') scheduledAt,DATE_FORMAT(n.created_at, '%Y-%m-%d %H:%i:%s') createdAt,(n.read_at IS NULL) unread 
     FROM system_notifications n ${entityJoins} ${auditJoin} LEFT JOIN roles ar ON ar.id=actor.role_id 
     WHERE ${where} 
     ORDER BY n.id DESC 
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );

  res.json({
    data: rows.map(row => ({
      ...row,
      auditDetails: typeof row.auditDetails === 'string' ? JSON.parse(row.auditDetails || '{}') : (row.auditDetails || {})
    })),
    pagination: {
      page,
      pageSize,
      total: Number(count.total),
      pages: Math.ceil(Number(count.total) / pageSize)
    }
  });
}));
router.post(['/read', '/mark-read', '/:id/read'], canViewNotifications, asyncHandler(async (req, res) => {
  const key = String(req.body.eventKey || '');
  const id = req.params.id || req.body.id || req.body.notificationId;
  let result;
  if (key) {
    [result] = await pool.query('UPDATE system_notifications SET read_at=COALESCE(read_at,NOW()) WHERE recipient_user_id=? AND event_key=?', [req.user.id, key]);
  } else if (id) {
    [result] = await pool.query('UPDATE system_notifications SET read_at=COALESCE(read_at,NOW()) WHERE recipient_user_id=? AND id=?', [req.user.id, id]);
  } else {
    return res.status(422).json({ message: 'Event key or ID is required' });
  }
  if (!result || !result.affectedRows) return res.status(404).json({ message: 'Notification not found' });
  await broadcastNotificationChange(req.app.locals.broadcast, [req.user.id]);
  res.json({ message: 'Notification marked as read', summary: await notificationSummary(req.user.id) });
}));
router.post('/read-all',canViewNotifications,asyncHandler(async(req,res)=>{await pool.query('UPDATE system_notifications SET read_at=NOW() WHERE recipient_user_id=? AND read_at IS NULL',[req.user.id]);await broadcastNotificationChange(req.app.locals.broadcast,[req.user.id]);res.json({message:'All notifications marked as read',summary:await notificationSummary(req.user.id)});}));
module.exports=router;
