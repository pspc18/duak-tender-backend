const pool = require('../config/db');

const notificationTitles = {
  'lead.created': 'New lead created',
  'lead.approved': 'Lead approved',
  'lead.rejected': 'Lead rejected',
  'lead.bulk_verified': 'Lead approval completed',
  'lead.converted_client': 'Lead converted to client',
  'lead.closed': 'Lead closed',
  'lead.information_updated': 'Lead information updated',
  'lead.documents_updated': 'Lead documents updated',
  'lead.followup_created': 'Follow-up added',
};

const readableAction = (action) => notificationTitles[action]
  || String(action).replace(/^lead\./, '').replaceAll('_', ' ').replaceAll('.', ' · ').replace(/\b\w/g, (letter) => letter.toUpperCase());

async function audit(actorId, action, entityType, entityId, details = null, req = null, connection = pool) {
  try {
    const [result] = await connection.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [actorId || null, action, entityType, entityId ? String(entityId) : null,
        details ? JSON.stringify(details) : null, req?.ip || null, req?.get?.('user-agent')?.slice(0, 255) || null],
    );
    if (entityType === 'lead' && entityId && action.startsWith('lead.')) {
      const [[lead]] = await connection.query('SELECT name,assigned_to_id,lead_owner_id FROM leads WHERE id=?', [entityId]);
      if (lead) {
        const recipients = [...new Set([lead.assigned_to_id, lead.lead_owner_id].filter(Boolean).map(Number))];
        for (const recipient of recipients) {
          const title = readableAction(action);
          await connection.query(
            `INSERT IGNORE INTO system_notifications(recipient_user_id,lead_id,category,event_key,title,message,url)
             VALUES (?,?,'workflow',?,?,?,?)`,
            [recipient, entityId, `audit:${result.insertId}:${recipient}`, title, `${title} for ${lead.name}.`, `/leads/${entityId}/workflow`],
          );
        }
      }
    }
  } catch (err) {
    console.error('[Audit Log Warning]', err.message);
  }
}

module.exports = audit;
