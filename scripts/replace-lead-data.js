const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const sqlPath = process.argv.find((arg) => arg.toLowerCase().endsWith('.sql'));
const apply = process.argv.includes('--apply');
if (!sqlPath) throw new Error('Usage: node scripts/replace-lead-data.js <migrated.sql> [--apply]');

const importOrder = [
  'leads',
  'lead_conversion_requests',
  'lead_followups',
  'lead_workflow_progress',
  'lead_documents',
  'lead_document_profiles',
  'lead_qualified_profiles',
  'lead_payments',
  'lead_workflow_history',
];

const clearOrder = [
  'system_notifications',
  'lead_assignment_history',
  'lead_workflow_history',
  'lead_documents',
  'lead_payments',
  'lead_followups',
  'lead_installation_details',
  'lead_qualified_profiles',
  'lead_document_profiles',
  'lead_workflow_progress',
  'lead_conversion_requests',
  'leads',
];

function extractInsertStatements(sql, table) {
  const prefix = `INSERT INTO \`${table}\``;
  const statements = [];
  let offset = 0;
  while ((offset = sql.indexOf(prefix, offset)) >= 0) {
    let quoted = false;
    let escaped = false;
    let end = offset;
    for (; end < sql.length; end += 1) {
      const char = sql[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === "'") quoted = false;
      } else if (char === "'") quoted = true;
      else if (char === ';') break;
    }
    if (end >= sql.length) throw new Error(`Unterminated INSERT for ${table}`);
    statements.push(sql.slice(offset, end + 1));
    offset = end + 1;
  }
  return statements;
}

async function main() {
  if (process.env.DB_NAME !== 'duak_node') {
    throw new Error(`Refusing to run against DB_NAME=${process.env.DB_NAME}; expected duak_node`);
  }
  const sql = fs.readFileSync(path.resolve(sqlPath), 'utf8');
  const inserts = Object.fromEntries(importOrder.map((table) => [table, extractInsertStatements(sql, table)]));
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    charset: 'utf8mb4',
  });
  try {
    const [available] = await connection.query(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    const availableSet = new Set(available.map((row) => row.TABLE_NAME));
    for (const table of clearOrder) {
      if (!availableSet.has(table)) throw new Error(`Required destination table missing: ${table}`);
    }
    const before = {};
    for (const table of clearOrder) {
      const [[row]] = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``);
      before[table] = Number(row.count);
    }
    const [leadReferences] = await connection.query(
      `SELECT TABLE_NAME, COLUMN_NAME
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE REFERENCED_TABLE_SCHEMA = DATABASE()
          AND REFERENCED_TABLE_NAME = 'leads'
        ORDER BY TABLE_NAME, COLUMN_NAME`
    );
    const unexpectedReferences = leadReferences.filter((row) => !clearOrder.includes(row.TABLE_NAME));
    const unexpectedReferenceCounts = {};
    for (const { TABLE_NAME: table } of unexpectedReferences) {
      if (unexpectedReferenceCounts[table] !== undefined) continue;
      const [[row]] = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``);
      unexpectedReferenceCounts[table] = Number(row.count);
    }
    const plan = {
      database: process.env.DB_NAME,
      apply,
      before,
      leadReferences,
      unexpectedReferenceCounts,
      insertStatements: Object.fromEntries(importOrder.map((table) => [table, inserts[table].length])),
    };
    if (!apply) {
      const [approvalCounts] = await connection.query(
        'SELECT approval_status AS status, COUNT(*) AS count FROM leads GROUP BY approval_status ORDER BY approval_status'
      );
      const [lifecycleCounts] = await connection.query(
        'SELECT lifecycle_status AS status, COUNT(*) AS count FROM leads GROUP BY lifecycle_status ORDER BY lifecycle_status'
      );
      const [conversionCounts] = await connection.query(
        'SELECT conversion_status AS status, COUNT(*) AS count FROM leads GROUP BY conversion_status ORDER BY conversion_status'
      );
      const [workflowCounts] = await connection.query(
        'SELECT status, COUNT(*) AS count FROM lead_workflow_progress GROUP BY status ORDER BY status'
      );
      const [leadStageCounts] = await connection.query(
        "SELECT status, COUNT(*) AS count FROM lead_workflow_progress WHERE stage_key='lead' GROUP BY status ORDER BY status"
      );
      plan.distributions = { approvalCounts, lifecycleCounts, conversionCounts, workflowCounts, leadStageCounts };
      console.log(JSON.stringify(plan, null, 2));
      return;
    }
    const populatedUnexpected = Object.entries(unexpectedReferenceCounts).filter(([, count]) => count > 0);
    if (populatedUnexpected.length) {
      throw new Error(`Refusing to orphan related data: ${JSON.stringify(populatedUnexpected)}`);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.resolve(__dirname, '../../db_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, `duak_node_leads_${stamp}.json`);
    const backup = { database: process.env.DB_NAME, createdAt: new Date().toISOString(), tables: {} };
    for (const table of clearOrder) {
      const [rows] = await connection.query(`SELECT * FROM \`${table}\``);
      backup.tables[table] = rows;
    }
    fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2));

    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const table of clearOrder) await connection.query(`TRUNCATE TABLE \`${table}\``);
      for (const table of importOrder) {
        for (const statement of inserts[table]) await connection.query(statement);
      }
    } finally {
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    }

    const after = {};
    for (const table of clearOrder) {
      const [[row]] = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``);
      after[table] = Number(row.count);
    }
    const [approvalCounts] = await connection.query(
      'SELECT approval_status AS status, COUNT(*) AS count FROM leads GROUP BY approval_status ORDER BY approval_status'
    );
    const [lifecycleCounts] = await connection.query(
      'SELECT lifecycle_status AS status, COUNT(*) AS count FROM leads GROUP BY lifecycle_status ORDER BY lifecycle_status'
    );
    const [conversionCounts] = await connection.query(
      'SELECT conversion_status AS status, COUNT(*) AS count FROM leads GROUP BY conversion_status ORDER BY conversion_status'
    );
    const [workflowCounts] = await connection.query(
      'SELECT status, COUNT(*) AS count FROM lead_workflow_progress GROUP BY status ORDER BY status'
    );
    const [[installationStages]] = await connection.query(
      "SELECT COUNT(*) AS count FROM lead_workflow_progress WHERE LOWER(stage_key) LIKE '%installation%'"
    );
    const [[orphanDocuments]] = await connection.query(
      'SELECT COUNT(*) AS count FROM lead_documents d LEFT JOIN leads l ON l.id=d.lead_id WHERE l.id IS NULL'
    );
    const [[orphanFollowups]] = await connection.query(
      'SELECT COUNT(*) AS count FROM lead_followups f LEFT JOIN leads l ON l.id=f.lead_id WHERE l.id IS NULL'
    );
    console.log(JSON.stringify({
      ...plan,
      backupPath,
      after,
      distributions: { approvalCounts, lifecycleCounts, conversionCounts, workflowCounts },
      validation: {
        installationTableRows: after.lead_installation_details,
        installationWorkflowRows: Number(installationStages.count),
        orphanDocuments: Number(orphanDocuments.count),
        orphanFollowups: Number(orphanFollowups.count),
      },
    }, null, 2));
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
