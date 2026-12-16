require('dotenv').config();
const pool = require('../src/config/db');

async function main() {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query(`
      UPDATE leads l
      LEFT JOIN lead_conversion_requests cr ON cr.id=(
        SELECT latest.id FROM lead_conversion_requests latest
        WHERE latest.lead_id=l.id ORDER BY latest.id DESC LIMIT 1
      )
      SET l.conversion_status=CASE
            WHEN cr.status='pending' THEN 'conversion_pending'
            WHEN cr.status='reverted' THEN 'reverted'
            WHEN COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data,'$.is_client')) AS UNSIGNED),0)=1 THEN 'client'
            ELSE 'lead'
          END,
          l.lifecycle_status=CASE
            WHEN COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(l.legacy_data,'$.status')) AS UNSIGNED),1)=2 THEN 'closed'
            ELSE 'open'
          END
      WHERE l.legacy_source_id IS NOT NULL
    `);
    const [[oldFlagColumn]] = await connection.query("SELECT 1 found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='leads' AND COLUMN_NAME='is_client'");
    if (oldFlagColumn) {
      await connection.query("UPDATE leads SET is_client=(conversion_status='client')");
    }
    await connection.commit();
    const [[counts]] = await connection.query(`
      SELECT COUNT(*) total,
        SUM(lifecycle_status='closed') lost,
        SUM(lifecycle_status='open' AND conversion_status='client') clients,
        SUM(lifecycle_status='open' AND conversion_status IN ('lead','conversion_pending','reverted')) activeLeads
      FROM leads WHERE deleted_at IS NULL
    `);
    const [[sourceCounts]] = await connection.query(`
      SELECT COUNT(*) total, SUM(status=2) lost,
        SUM(status<>2 AND is_client=1) clients,
        SUM(status<>2 AND is_client=0) activeLeads
      FROM duak_restructure_2.leads WHERE deleted_at IS NULL
    `);
    const [intentionalChanges] = await connection.query(`
      SELECT l.id,l.legacy_source_id,l.lifecycle_status,l.conversion_status,a.action,a.created_at
      FROM leads l
      JOIN duak_restructure_2.leads source ON source.id=l.legacy_source_id
      LEFT JOIN audit_logs a ON a.id=(SELECT latest.id FROM audit_logs latest WHERE latest.entity_type='lead' AND latest.entity_id=CAST(l.id AS CHAR) AND latest.action IN ('lead.lost','lead.reactivated','lead.converted_client','lead.reverted_lead') ORDER BY latest.id DESC LIMIT 1)
      WHERE l.deleted_at IS NULL AND source.deleted_at IS NULL AND (
        (source.status=2)<>(l.lifecycle_status='closed') OR
        (source.is_client=1)<>(l.conversion_status='client')
      ) ORDER BY l.id
    `);
    console.log({ backend: counts, source: sourceCounts, intentionalChanges });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
