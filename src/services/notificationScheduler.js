const pool=require('../config/db');
const {notificationSummary}=require('./notificationRealtime');

async function insertAlert({recipient,leadId=null,ticketId=null,eventKey,title,message,url,scheduledFor}){
  if(!recipient)return false;
  const [result]=await pool.query(
    `INSERT IGNORE INTO system_notifications(recipient_user_id,lead_id,ticket_id,category,event_key,title,message,url,scheduled_for)
     VALUES (?,?,?,'followup',?,?,?,?,?)`,
    [recipient,leadId,ticketId,eventKey,title,message,url,scheduledFor],
  );
  return result.affectedRows>0;
}

async function activeAdmins(){
  const [rows]=await pool.query("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='ADMIN' AND u.status='active' AND u.deleted_at IS NULL");
  return rows.map(row=>Number(row.id));
}

async function emitAlert(broadcast,alert){
  if(!await insertAlert({ ...alert, scheduledFor: alert.rawScheduledFor || alert.scheduledFor }))return;
  const [[preference]]=await pool.query('SELECT alert_enabled alertEnabled FROM user_notification_preferences WHERE user_id=?',[alert.recipient]);
  if(preference && !Boolean(preference.alertEnabled))return;
  const summary=await notificationSummary(alert.recipient);
  broadcast?.({type:'notification.alert',recipientUserIds:[Number(alert.recipient)],summary,unreadCount:summary.unread,notification:{eventKey:alert.eventKey,title:alert.title,message:alert.message,leadId:alert.leadId,ticketId:alert.ticketId,url:alert.url,scheduledAt:alert.scheduledFor,stage:alert.stage,entityType:alert.ticketId?'ticket':'lead'}});
}

async function processLeadFollowups(broadcast,admins){
  const [rows]=await pool.query(`
    SELECT f.id,f.lead_id,f.title,f.notes,f.next_followup_at,
           DATE_FORMAT(f.next_followup_at, '%Y-%m-%d %H:%i:%s') scheduled_for,
           f.created_by,l.name,l.phone,l.assigned_to_id,l.lead_owner_id,
           TIMESTAMPDIFF(SECOND,f.next_followup_at,NOW()) seconds_overdue,
           TIMESTAMPDIFF(MINUTE,f.next_followup_at,NOW()) minutes_overdue
    FROM lead_followups f JOIN leads l ON l.id=f.lead_id
    WHERE f.next_followup_at IS NOT NULL AND f.next_followup_at<=DATE_ADD(NOW(),INTERVAL 5 MINUTE)
      AND l.deleted_at IS NULL AND l.lifecycle_status='open'
      AND NOT EXISTS(SELECT 1 FROM lead_followups newer WHERE newer.lead_id=f.lead_id AND newer.id>f.id)
    ORDER BY f.next_followup_at LIMIT 500`);
  for(const row of rows){
    const recipients=[...new Set([row.assigned_to_id, row.lead_owner_id, row.created_by, ...admins].filter(Boolean).map(Number))];
    const minutes=Number(row.minutes_overdue);
    const seconds=Number(row.seconds_overdue);
    const base={leadId:row.lead_id,scheduledFor:row.scheduled_for||row.next_followup_at,rawScheduledFor:row.next_followup_at,url:`/leads/${row.lead_id}/workflow`,message:`${row.name} (${row.phone||'phone unavailable'}) · ${row.title||'Scheduled follow-up'}${row.notes?` · ${row.notes}`:''}`};
    const alerts=[];
    for(const recipient of recipients){
      // 1. 5 minutes before scheduled time
      if(minutes>=-5&&minutes<0)alerts.push({...base,recipient,stage:'pre',eventKey:`lead-followup:${row.id}:pre:${recipient}`,title:'Lead follow-up due in 5 minutes'});
      // 2. Exact scheduled time (due now)
      if(seconds>=0&&minutes<15)alerts.push({...base,recipient,stage:'due',eventKey:`lead-followup:${row.id}:due:${recipient}`,title:'Lead follow-up due now'});
      // 3. 15 minutes overdue
      if(minutes>=15&&minutes<1440)alerts.push({...base,recipient,stage:'overdue-15',eventKey:`lead-followup:${row.id}:overdue:${recipient}`,title:'Lead follow-up overdue by 15 minutes'});
      // 4. Overdue since yesterday
      if(minutes>=1440)alerts.push({...base,recipient,stage:'next-day',eventKey:`lead-followup:${row.id}:next-day:${recipient}`,title:'Lead follow-up is still due since yesterday'});
    }
    for(const alert of alerts)await emitAlert(broadcast,alert);
  }
}

async function processTicketFollowups(broadcast,admins){
  const [rows]=await pool.query(`
    SELECT t.id,t.ticket_number,t.subject,t.priority,t.next_follow_up,
           DATE_FORMAT(t.next_follow_up, '%Y-%m-%d %H:%i:%s') scheduled_for,
           t.assigned_to,t.assigned_by,t.updated_by,
           client.name client_name,client.phone client_phone,assignee.parent_id supervisor_id,
           TIMESTAMPDIFF(SECOND,t.next_follow_up,NOW()) seconds_overdue,
           TIMESTAMPDIFF(MINUTE,t.next_follow_up,NOW()) minutes_overdue,
           DATE_FORMAT(t.next_follow_up,'%Y%m%d%H%i%s') schedule_key
    FROM tickets t LEFT JOIN users client ON client.id=t.client_id LEFT JOIN users assignee ON assignee.id=t.assigned_to
    LEFT JOIN ticket_statuses status ON status.id=t.status
    WHERE t.next_follow_up IS NOT NULL AND t.next_follow_up<=DATE_ADD(NOW(),INTERVAL 5 MINUTE)
      AND t.deleted_at IS NULL AND LOWER(COALESCE(status.name,'')) NOT IN ('closed','resolved','cancelled','canceled')
    ORDER BY t.next_follow_up LIMIT 500`);
  for(const row of rows){
    const recipients=[...new Set([row.assigned_to, row.assigned_by, row.updated_by, row.supervisor_id, ...admins].filter(Boolean).map(Number))];
    const minutes=Number(row.minutes_overdue);
    const seconds=Number(row.seconds_overdue);
    const base={ticketId:row.id,scheduledFor:row.scheduled_for||row.next_follow_up,rawScheduledFor:row.next_follow_up,url:`/tickets?ticketId=${row.id}`,message:`${row.ticket_number} · ${row.subject} · ${row.client_name||'No client'}${row.client_phone?` (${row.client_phone})`:''} · Priority: ${row.priority}`,scheduleKey:row.schedule_key};
    const alerts=[];
    for(const recipient of recipients){
      // 1. 5 minutes before scheduled time
      if(minutes>=-5&&minutes<0)alerts.push({...base,recipient,stage:'pre',eventKey:`ticket-followup:${row.id}:${row.schedule_key}:pre:${recipient}`,title:'Ticket follow-up due in 5 minutes'});
      // 2. Exact scheduled time (due now)
      if(seconds>=0&&minutes<15)alerts.push({...base,recipient,stage:'due',eventKey:`ticket-followup:${row.id}:${row.schedule_key}:due:${recipient}`,title:'Ticket follow-up due now'});
      // 3. 15 minutes overdue
      if(minutes>=15&&minutes<1440)alerts.push({...base,recipient,stage:'overdue-15',eventKey:`ticket-followup:${row.id}:${row.schedule_key}:overdue:${recipient}`,title:'Ticket follow-up overdue by 15 minutes'});
      // 4. Overdue since yesterday
      if(minutes>=1440)alerts.push({...base,recipient,stage:'next-day',eventKey:`ticket-followup:${row.id}:${row.schedule_key}:next-day:${recipient}`,title:'Ticket follow-up is still due since yesterday'});
    }
    for(const alert of alerts)await emitAlert(broadcast,alert);
  }
}

async function run(broadcast){const admins=await activeAdmins();await processLeadFollowups(broadcast,admins);await processTicketFollowups(broadcast,admins);}
function startNotificationScheduler(broadcast){run(broadcast).catch(console.error);const timer=setInterval(()=>run(broadcast).catch(console.error),10000);timer.unref?.();return timer;}
module.exports={startNotificationScheduler,run};
