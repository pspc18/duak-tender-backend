const fs = require('fs');
const path = require('path');
const pool = require('../src/config/db');

function parseArgs(argv) {
  const args = {
    csv: 'd:\\Vendor_My_Applications_List_20261224_171631.csv',
    reason: 'Not present in Vendor My Applications List (2026-12-24)',
    apply: false,
    allowZeroMatches: false,
    batchSize: 500,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--dry-run') args.apply = false;
    else if (arg === '--allow-zero-matches') args.allowZeroMatches = true;
    else if (arg === '--csv' && argv[i + 1]) {
      args.csv = argv[i + 1];
      i += 1;
    } else if (arg === '--reason' && argv[i + 1]) {
      args.reason = argv[i + 1];
      i += 1;
    } else if (arg === '--batch-size' && argv[i + 1]) {
      args.batchSize = Math.max(50, Number(argv[i + 1]) || 500);
      i += 1;
    }
  }
  return args;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cur);
      cur = '';
    } else if (ch === '\r') {
      // ignore CR
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.length || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

const normalizeAppNo = (val) =>
  String(val || '')
    .trim()
    .replace(/^#+/, '')
    .trim()
    .toUpperCase();

const stripNpPrefix = (val) => val.replace(/^NP[-/]?/i, '');

const normalizeConsumerNo = (val) =>
  String(val || '')
    .trim()
    .replace(/^'+/, '')
    .trim()
    .toUpperCase();

const chunkArray = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
};

async function resolveActorId(conn) {
  const [[admin]] = await conn.query(
    `SELECT u.id FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL
     ORDER BY u.id LIMIT 1`
  );
  if (admin?.id) return Number(admin.id);
  const [[anyUser]] = await conn.query(
    'SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id LIMIT 1'
  );
  return anyUser?.id ? Number(anyUser.id) : 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.csv)) {
    throw new Error(`CSV file not found: ${opts.csv}`);
  }

  const raw = fs.readFileSync(opts.csv, 'utf8');
  const rows = parseCsv(raw).filter((r) => r.some((c) => String(c).trim() !== ''));
  if (rows.length < 2) {
    throw new Error('CSV has no data rows');
  }

  const headers = rows[0].map((h) => h.trim());
  const regIdx = headers.findIndex((h) => h.toLowerCase() === 'consumer registration number');
  const appIdx = headers.findIndex((h) => h.toLowerCase() === 'application number');
  const consIdx = headers.findIndex((h) => h.toLowerCase() === 'consumer number');
  if (appIdx === -1) {
    throw new Error('CSV column "Application Number" not found');
  }

  const csvExactSet = new Set();
  const csvStrippedSet = new Set();
  const csvRegSet = new Set();
  const csvConsumerSet = new Set();
  for (const r of rows.slice(1)) {
    const norm = normalizeAppNo(r[appIdx]);
    if (norm) {
      csvExactSet.add(norm);
      const stripped = stripNpPrefix(norm);
      if (stripped.length >= 6) csvStrippedSet.add(stripped);
    }
    if (regIdx !== -1) {
      const reg = normalizeAppNo(r[regIdx]);
      if (reg) csvRegSet.add(reg);
    }
    if (consIdx !== -1) {
      const cons = normalizeConsumerNo(r[consIdx]);
      if (cons) csvConsumerSet.add(cons);
    }
  }

  const [leads] = await pool.query(
    `SELECT id, name, phone, application_number, consumer_no, client_id,
            conversion_status, approval_status, lifecycle_status,
            loss_reason, closed_by, closed_at, is_client, legacy_data
     FROM leads
     WHERE deleted_at IS NULL`
  );

  const isMatchedInVendor = (lead) => {
    const norm = normalizeAppNo(lead.application_number);
    if (norm) {
      if (csvExactSet.has(norm) || csvRegSet.has(norm)) return true;
      const stripped = stripNpPrefix(norm);
      if (stripped.length >= 6 && csvStrippedSet.has(stripped)) return true;
    }
    const cons = normalizeConsumerNo(lead.consumer_no);
    return Boolean(cons && csvConsumerSet.has(cons));
  };

  const matched = [];
  const notMatched = [];
  for (const lead of leads) {
    if (isMatchedInVendor(lead)) matched.push(lead);
    else notMatched.push(lead);
  }

  const needsLostUpdate = (lead) =>
    lead.lifecycle_status !== 'closed' ||
    lead.approval_status !== 'rejected' ||
    lead.conversion_status === 'client' ||
    lead.conversion_status === 'conversion_pending' ||
    Number(lead.is_client) === 1 ||
    !lead.loss_reason ||
    !String(lead.loss_reason).trim();

  const targets = notMatched.filter(needsLostUpdate);
  const alreadyCleanLost = notMatched.length - targets.length;

  const summary = {
    mode: opts.apply ? 'APPLY' : 'DRY_RUN',
    database: process.env.DB_NAME || '(unknown)',
    csvPath: opts.csv,
    csvUniqueApplicationNumbers: csvExactSet.size,
    totalNonDeletedLeads: leads.length,
    matchedVendorKeepActive: matched.length,
    notInVendorTotal: notMatched.length,
    alreadyProperlyMarkedLost: alreadyCleanLost,
    willUpdateToLost: targets.length,
    willUpdateBreakdown: {
      activeApproved: targets.filter((l) => l.approval_status === 'approved' && l.lifecycle_status === 'open').length,
      pendingApproval: targets.filter((l) => l.approval_status === 'pending' && l.lifecycle_status === 'open').length,
      convertedClients: targets.filter((l) => l.conversion_status === 'client' || Number(l.is_client) === 1).length,
      conversionPending: targets.filter((l) => l.conversion_status === 'conversion_pending').length,
      closedNeedingFieldCleanup: targets.filter((l) => l.lifecycle_status === 'closed').length,
    },
  };

  console.log(JSON.stringify(summary, null, 2));

  if (!opts.apply || targets.length === 0) {
    await pool.end();
    return;
  }

  if (matched.length === 0 && !opts.allowZeroMatches) {
    throw new Error('Safety stop: 0 leads matched the CSV. Re-run with --allow-zero-matches if intentional.');
  }

  // Save pre-update JSON backup before modifying any rows
  const tmpDir = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const backupFile = path.join(tmpDir, `backup_before_lost_${Date.now()}.json`);
  fs.writeFileSync(backupFile, JSON.stringify({ summary, targets }, null, 2));
  console.log('Backup written:', backupFile);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const actorId = await resolveActorId(conn);

    for (const batch of chunkArray(targets, opts.batchSize)) {
      const ids = batch.map((l) => l.id);
      const clientIds = [...new Set(batch.filter((l) => l.client_id).map((l) => Number(l.client_id)))];

      await conn.query(
        `UPDATE leads
         SET lifecycle_status = 'closed',
             approval_status = 'rejected',
             conversion_status = CASE
               WHEN conversion_status IN ('client', 'conversion_pending') THEN 'reverted'
               ELSE conversion_status
             END,
             is_client = 0,
             loss_reason = COALESCE(NULLIF(TRIM(loss_reason), ''), ?),
             closed_by = COALESCE(closed_by, ?),
             closed_at = COALESCE(closed_at, NOW()),
             legacy_data = IF(legacy_data IS NULL, NULL, JSON_SET(legacy_data, '$.status', 2, '$.is_client', 0))
         WHERE id IN (?)`,
        [opts.reason, actorId, ids]
      );

      await conn.query(
        `UPDATE lead_conversion_requests
         SET status = 'reverted',
             review_note = ?,
             reviewed_by = ?,
             reviewed_at = NOW()
         WHERE lead_id IN (?) AND status IN ('pending', 'approved')`,
        [opts.reason.slice(0, 500), actorId, ids]
      );

      if (clientIds.length > 0) {
        await conn.query(
          `UPDATE users u
           JOIN roles r ON r.id = u.role_id
           SET u.status = 'inactive'
           WHERE u.id IN (?) AND r.code = 'CLIENT'`,
          [clientIds]
        );
      }

      const newlyClosedBatch = batch.filter((l) => l.lifecycle_status !== 'closed');
      if (newlyClosedBatch.length > 0) {
        const followupValues = newlyClosedBatch.map((l) => [
          l.id,
          'status_change',
          'Lead Marked as Lost',
          opts.reason,
          actorId,
        ]);
        await conn.query(
          'INSERT INTO lead_followups (lead_id, type, title, notes, created_by) VALUES ?',
          [followupValues]
        );
      }

      const auditValues = batch.map((l) => [
        actorId,
        'lead.lost',
        'lead',
        String(l.id),
        JSON.stringify({
          reason: opts.reason,
          source: 'vendor_csv_sync',
          prevLifecycleStatus: l.lifecycle_status,
          prevApprovalStatus: l.approval_status,
          prevConversionStatus: l.conversion_status,
        }),
      ]);
      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES ?',
        [auditValues]
      );
    }

    await conn.commit();
    console.log(`SUCCESS: Marked ${targets.length} leads as Lead Lost (actorId=${actorId}).`);
  } catch (err) {
    await conn.rollback();
    console.error('ROLLED BACK due to error:', err);
    process.exitCode = 1;
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});
