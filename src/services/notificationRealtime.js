const pool = require('../config/db');

async function notificationSummary(userId, connection = pool) {
  const [[row]] = await connection.query(`SELECT COUNT(*) unread,SUM(category='followup') followups,SUM(category='followup' AND scheduled_for<NOW()) overdue,SUM(category='workflow') activity,SUM(category='followup' AND ticket_id IS NOT NULL) ticketFollowups,SUM(category='followup' AND lead_id IS NOT NULL) leadFollowups FROM system_notifications WHERE recipient_user_id=? AND read_at IS NULL`, [userId]);
  return {unread:Number(row.unread||0),followups:Number(row.followups||0),overdue:Number(row.overdue||0),activity:Number(row.activity||0),ticketFollowups:Number(row.ticketFollowups||0),leadFollowups:Number(row.leadFollowups||0)};
}

async function broadcastNotificationChange(broadcast, recipientUserIds) {
  const ids=[...new Set((recipientUserIds||[]).filter(Boolean).map(Number))];
  for(const userId of ids){const summary=await notificationSummary(userId);broadcast?.({type:'notifications.changed',recipientUserIds:[userId],summary,unreadCount:summary.unread});}
}

module.exports={notificationSummary,broadcastNotificationChange};
