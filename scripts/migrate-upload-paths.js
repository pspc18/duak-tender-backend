require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('../src/config/db');
const { normalizeUploadPath, resolveUploadPath } = require('../src/services/storage');

const apply = process.argv.includes('--apply');
const laravelRoot = path.resolve('C:/docker/php-stack/htdocs/duak_restructure_2');
const legacyDb = process.env.LEGACY_DB_NAME || 'duak_restructure_2';
if (!/^[a-zA-Z0-9_]+$/.test(legacyDb)) throw new Error('Invalid LEGACY_DB_NAME');
const stats = { scanned: 0, linked: 0, copied: 0, missing: 0, jsonRows: 0 };

function mimeType(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return ({'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.pdf':'application/pdf','.doc':'application/msword','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}[ext] || 'application/octet-stream');
}

function sourcePath(original) {
  if (!original) return null;
  const clean = String(original).replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(laravelRoot, ...clean.split('/'));
  return resolved.startsWith(`${laravelRoot}${path.sep}`) ? resolved : null;
}

function ensureLinked(original) {
  stats.scanned++;
  const relative = normalizeUploadPath(original);
  const destination = resolveUploadPath(relative);
  if (!relative || !destination) { stats.missing++; return null; }
  if (fs.existsSync(destination)) { stats.linked++; return relative; }
  const source = sourcePath(original);
  if (source && fs.existsSync(source)) {
    if (apply) { fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(source, destination); }
    stats.copied++;
    return relative;
  }
  stats.missing++;
  return null;
}

function normalizeJson(value) {
  let changed = false;
  const walk = current => {
    if (Array.isArray(current)) return current.map(walk);
    if (current && typeof current === 'object') return Object.fromEntries(Object.entries(current).map(([key,val]) => [key, walk(val)]));
    if (typeof current !== 'string' || !/(storage\/app\/public|public\/storage|\/uploads\/)/i.test(current)) return current;
    const linked = ensureLinked(current);
    if (!linked) return current;
    changed = true;
    return linked;
  };
  const result = walk(typeof value === 'string' ? JSON.parse(value) : value);
  return { changed, result };
}

(async () => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const spec of [
      ['lead_documents','id','legacy_path'],
      ['user_profiles','user_id','profile_photo'],
      ['tickets','id','attachment'],
    ]) {
      const [table,key,column] = spec;
      const [rows] = await connection.query(`SELECT \`${key}\` recordId,\`${column}\` value FROM \`${table}\` WHERE \`${column}\` IS NOT NULL AND TRIM(\`${column}\`)<>' '`);
      for (const row of rows) {
        const linked = ensureLinked(row.value);
        if (apply && linked && linked !== row.value) await connection.query(`UPDATE \`${table}\` SET \`${column}\`=? WHERE \`${key}\`=?`, [linked,row.recordId]);
      }
    }
    for (const [table,key] of [['leads','id'],['users','id']]) {
      const [rows] = await connection.query(`SELECT \`${key}\` recordId,legacy_data value FROM \`${table}\` WHERE legacy_data IS NOT NULL AND CAST(legacy_data AS CHAR) LIKE '%storage/app/public/%'`);
      for (const row of rows) {
        const normalized = normalizeJson(row.value);
        if (normalized.changed) {
          stats.jsonRows++;
          if (apply) await connection.query(`UPDATE \`${table}\` SET legacy_data=? WHERE \`${key}\`=?`, [JSON.stringify(normalized.result),row.recordId]);
        }
      }
    }

    // Import active Laravel user documents into the Node document table.
    const [legacyUserDocuments] = await connection.query(`
      SELECT d.user_id legacyUserId,d.category,d.file_name,d.file_path,d.created_at,u.id nodeUserId
      FROM \`${legacyDb}\`.documents d
      JOIN users u ON u.legacy_source_id=d.user_id
      WHERE d.deleted_at IS NULL AND d.model_name='User' AND d.file_path IS NOT NULL
    `);
    for (const document of legacyUserDocuments) {
      const linked = ensureLinked(document.file_path);
      if (!linked) continue;
      const filePath = resolveUploadPath(linked);
      const size = filePath && fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
      if (apply) await connection.query(`
        INSERT INTO user_documents(user_id,category,original_name,stored_name,mime_type,size_bytes,created_at)
        SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(
          SELECT 1 FROM user_documents WHERE user_id=? AND stored_name=?
        )
      `,[document.nodeUserId,document.category||'Other',document.file_name||path.basename(linked),linked,mimeType(linked),size,document.created_at,document.nodeUserId,linked]);
    }

    // Installation files were columns on the legacy lead, not lead_documents.
    const [legacyInstallationFiles] = await connection.query(`
      SELECT nodeLead.id nodeLeadId,legacyLead.geo_tagged_photo,legacyLead.dcr_file
      FROM \`${legacyDb}\`.leads legacyLead
      JOIN leads nodeLead ON nodeLead.legacy_source_id=legacyLead.id
      WHERE legacyLead.geo_tagged_photo IS NOT NULL OR legacyLead.dcr_file IS NOT NULL
    `);
    for (const lead of legacyInstallationFiles) {
      for (const [category,original] of [['geo_tagged_photo',lead.geo_tagged_photo],['dcr_file',lead.dcr_file]]) {
        if (!original) continue;
        const linked = ensureLinked(original);
        if (!linked) continue;
        const filePath = resolveUploadPath(linked);
        const size = filePath && fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
        if (apply) await connection.query(`
          INSERT INTO lead_documents(lead_id,stage_key,category_key,original_name,legacy_path,mime_type,size_bytes)
          VALUES (?,'installation',?,?,?,?,?)
          ON DUPLICATE KEY UPDATE legacy_path=IF(stored_name IS NULL,VALUES(legacy_path),legacy_path),mime_type=COALESCE(mime_type,VALUES(mime_type)),size_bytes=COALESCE(size_bytes,VALUES(size_bytes))
        `,[lead.nodeLeadId,category,path.basename(linked),linked,mimeType(linked),size]);
      }
    }
    apply ? await connection.commit() : await connection.rollback();
    console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry-run', ...stats }, null, 2));
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); await pool.end(); }
})().catch(error => { console.error(error); process.exit(1); });
