// Repairs tables whose `id` column lost AUTO_INCREMENT (or its PRIMARY KEY), which happens when a
// database is moved with a dump/tool that strips those attributes. Symptom in the app:
//   "Field 'id' doesn't have a default value"  (e.g. saving column preferences on the live server)
//
// Safe by design:
//   - only integer `id` columns that are NOT NULL, have no default and no AUTO_INCREMENT
//   - the column type is kept exactly (e.g. "bigint unsigned"); AUTO_INCREMENT continues after MAX(id)
//   - a table is skipped (and reported) when its ids are not unique, so no data is touched
//   - tables whose ids are always given explicitly are left alone (MANUAL_ID_TABLES)

const MANUAL_ID_TABLES = new Set(['discoms']);
const INT_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint']);

async function repairAutoIncrement(pool, { dryRun = false, log = console } = {}) {
  const conn = await pool.getConnection();
  const report = [];
  try {
    const [cols] = await conn.query(
      `SELECT c.TABLE_NAME t, c.COLUMN_TYPE type, c.DATA_TYPE dt, c.IS_NULLABLE nullable, c.COLUMN_DEFAULT def, c.EXTRA extra, c.COLUMN_KEY ckey
       FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES tb ON tb.TABLE_SCHEMA=c.TABLE_SCHEMA AND tb.TABLE_NAME=c.TABLE_NAME
       WHERE c.TABLE_SCHEMA=DATABASE() AND tb.TABLE_TYPE='BASE TABLE' AND c.COLUMN_NAME='id'`,
    );
    const broken = cols.filter((c) => INT_TYPES.has(String(c.dt).toLowerCase())
      && !/auto_increment/i.test(String(c.extra || ''))
      && c.def === null
      && !MANUAL_ID_TABLES.has(c.t));
    if (!broken.length) return report;

    await conn.query('SET FOREIGN_KEY_CHECKS=0');
    for (const c of broken) {
      const table = `\`${String(c.t).replace(/`/g, '')}\``;
      try {
        const [[stats]] = await conn.query(`SELECT COUNT(*) total, COUNT(DISTINCT id) uniq, SUM(id IS NULL) nulls FROM ${table}`);
        if (Number(stats.total) !== Number(stats.uniq) || Number(stats.nulls) > 0) {
          report.push({ table: c.t, action: 'SKIPPED – duplicate or empty ids, fix manually', rows: Number(stats.total) });
          continue;
        }
        const [pk] = await conn.query(
          `SELECT COLUMN_NAME col FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY'`, [c.t],
        );
        const [idIndexes] = await conn.query(`SHOW INDEX FROM ${table} WHERE Column_name='id' AND Seq_in_index=1`);
        const parts = [`MODIFY id ${c.type} NOT NULL AUTO_INCREMENT`];
        if (!pk.length) parts.push('ADD PRIMARY KEY (id)');
        else if (!idIndexes.length) parts.push('ADD UNIQUE KEY uq_' + String(c.t).slice(0, 50) + '_id (id)');
        const sql = `ALTER TABLE ${table} ${parts.join(', ')}`;
        if (!dryRun) await conn.query(sql);
        report.push({ table: c.t, action: dryRun ? `WOULD RUN: ${sql}` : 'FIXED', rows: Number(stats.total) });
      } catch (err) {
        report.push({ table: c.t, action: `FAILED: ${err.message}` });
      }
    }
  } finally {
    await conn.query('SET FOREIGN_KEY_CHECKS=1').catch(() => {});
    conn.release();
  }
  if (report.length && log) log.warn('[schemaRepair] id AUTO_INCREMENT repair:', JSON.stringify(report));
  return report;
}

// user_table_preferences needs its unique key for "save" (ON DUPLICATE KEY UPDATE) to update instead of adding rows
async function repairTablePreferences(pool) {
  const [[tbl]] = await pool.query("SELECT 1 found FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='user_table_preferences'");
  if (!tbl) return;
  const [idx] = await pool.query("SHOW INDEX FROM user_table_preferences WHERE Non_unique=0 AND Column_name IN ('user_id','table_key')");
  const uniqueNames = new Set(idx.map((i) => i.Key_name));
  const hasPair = [...uniqueNames].some((name) => idx.filter((i) => i.Key_name === name).length >= 2);
  if (hasPair) return;
  // keep the newest row per user/table, then add the key
  await pool.query(`DELETE p1 FROM user_table_preferences p1 JOIN user_table_preferences p2
    ON p1.user_id=p2.user_id AND p1.table_key=p2.table_key AND p1.id < p2.id`);
  await pool.query('ALTER TABLE user_table_preferences ADD UNIQUE KEY uniq_user_table (user_id, table_key)');
  console.warn('[schemaRepair] user_table_preferences unique key restored');
}

module.exports = { repairAutoIncrement, repairTablePreferences };
