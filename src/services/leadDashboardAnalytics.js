const pool = require('../config/db');
const { WORKFLOW_STAGES } = require('./workflowStages');

/**
 * Computes Web-Panel-identical dashboard analytics for any lead scope SQL clause.
 * Used by mobile /dashboard-counts so all non-customer roles see the exact
 * same Lead Summary, Active Leads Intelligence, 11-Stage Funnel (per-stage
 * Completed / In Progress / Pending / Rejected), and Capacity Breakdown
 * as the web panel, scoped strictly to the logged-in user's own visibility.
 */
async function computeLeadDashboardAnalytics({ sql = '1=1', values = [] } = {}) {
  const scopeWhere = `l.deleted_at IS NULL AND (${sql})`;
  const activeScopeWhere = `${scopeWhere} AND l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted')`;

  const [
    [[overall]],
    [activeLeadRows],
    [stageProgressRows],
    [capacityBreakdownRows],
    [[unassignedRow]],
    [[activeStatsRow]],
  ] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) AS total_leads,
         COALESCE(SUM(CASE WHEN l.approval_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_approval,
         COALESCE(SUM(CASE WHEN l.approval_status = 'approved' AND l.lifecycle_status = 'open' AND l.conversion_status IN ('lead','conversion_pending','reverted') THEN 1 ELSE 0 END), 0) AS active_leads,
         COALESCE(SUM(CASE WHEN l.lifecycle_status = 'closed' OR (l.loss_reason IS NOT NULL AND TRIM(l.loss_reason) <> '') THEN 1 ELSE 0 END), 0) AS closed_leads,
         COALESCE(SUM(CASE WHEN l.conversion_status = 'client' THEN 1 ELSE 0 END), 0) AS won_clients,
         COALESCE(SUM(CASE WHEN (l.loss_reason IS NOT NULL AND TRIM(l.loss_reason) <> '') OR (l.lifecycle_status = 'closed' AND l.conversion_status <> 'client') THEN 1 ELSE 0 END), 0) AS lost_leads,
         COALESCE(SUM(CAST(l.applied_capacity AS DECIMAL(10,2))), 0) AS total_applied_capacity,
         COALESCE(SUM(CAST(l.sanctioned_load AS DECIMAL(10,2))), 0) AS total_sanctioned_load
       FROM leads l
       WHERE ${scopeWhere}`,
      values
    ),
    pool.query(
      `SELECT l.id
       FROM leads l
       WHERE ${activeScopeWhere}`,
      values
    ),
    pool.query(
      `SELECT wp.lead_id, wp.stage_key, wp.status
       FROM lead_workflow_progress wp
       JOIN leads l ON l.id = wp.lead_id
       WHERE ${activeScopeWhere}`,
      values
    ),
    pool.query(
      `SELECT
         CAST(ROUND(COALESCE(q.approved_capacity, l.applied_capacity), 1) AS DECIMAL(10,1)) AS capacity,
         COUNT(l.id) AS total_leads,
         COALESCE(SUM(CAST(COALESCE(q.approved_capacity, l.applied_capacity) AS DECIMAL(10,2))), 0) AS total_kw,
         SUM(CASE WHEN wp_inst.status = 'completed' THEN 1 ELSE 0 END) AS inst_completed,
         SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND wp_inst.status = 'in_progress' THEN 1 ELSE 0 END) AS inst_in_progress,
         SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND (wp_inst.status IN ('pending', 'new') OR wp_inst.status IS NULL) THEN 1 ELSE 0 END) AS inst_pending
       FROM leads l
       LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
       LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
       WHERE ${activeScopeWhere}
         AND COALESCE(q.approved_capacity, l.applied_capacity) IS NOT NULL
         AND TRIM(COALESCE(q.approved_capacity, l.applied_capacity)) <> ''
         AND COALESCE(q.approved_capacity, l.applied_capacity) REGEXP '^[0-9]*\\.?[0-9]+$'
       GROUP BY CAST(ROUND(COALESCE(q.approved_capacity, l.applied_capacity), 1) AS DECIMAL(10,1))
       ORDER BY capacity ASC`,
      values
    ),
    pool.query(
      `SELECT
         COUNT(l.id) AS total_leads,
         SUM(CASE WHEN wp_inst.status = 'completed' THEN 1 ELSE 0 END) AS inst_completed,
         SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) THEN 1 ELSE 0 END) AS inst_pending
       FROM leads l
       LEFT JOIN lead_qualified_profiles q ON q.lead_id = l.id
       LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
       WHERE ${activeScopeWhere}
         AND (
           COALESCE(q.approved_capacity, l.applied_capacity) IS NULL
           OR TRIM(COALESCE(q.approved_capacity, l.applied_capacity)) = ''
           OR COALESCE(q.approved_capacity, l.applied_capacity) NOT REGEXP '^[0-9]*\\.?[0-9]+$'
         )`,
      values
    ),
    pool.query(
      `SELECT
         COUNT(DISTINCT l.id) AS active_leads_count,
         COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN 1 ELSE 0 END), 0) AS pm_disbursed_leads,
         COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_disbursed_amount,
         COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_eligible_leads,
         COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_eligible_amount,
         COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_not_eligible_leads,
         COALESCE(SUM(CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END), 0) AS pm_not_eligible_amount,
         COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN 1 ELSE 0 END), 0) AS pm_not_applied_leads,

         COALESCE(SUM(CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN 1 ELSE 0 END), 0) AS cm_disbursed_leads,
         COALESCE(SUM(CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_disbursed_amount,
         COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_eligible_leads,
         COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_eligible_amount,
         COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_not_eligible_leads,
         COALESCE(SUM(CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END), 0) AS cm_not_eligible_amount,
         COALESCE(SUM(CASE WHEN (qp.cm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND l.cm_subsidy_approval_date IS NULL THEN 1 ELSE 0 END), 0) AS cm_not_applied_leads,

         COALESCE(SUM(CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL OR l.cm_subsidy_approval_date IS NOT NULL THEN 1 ELSE 0 END), 0) AS total_disbursed_leads,
         COALESCE(SUM((CASE WHEN COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NOT NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN l.cm_subsidy_approval_date IS NOT NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_disbursed_amount,
         COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_eligible_leads,
         COALESCE(SUM((CASE WHEN qp.pm_subsidy_eligible = 1 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN qp.cm_subsidy_eligible = 1 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_eligible_amount,
         COALESCE(SUM(CASE WHEN (qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR (qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_not_eligible_leads,
         COALESCE(SUM((CASE WHEN qp.pm_subsidy_eligible = 0 AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL THEN COALESCE(qp.pm_subsidy_amount, 0) ELSE 0 END) + (CASE WHEN qp.cm_subsidy_eligible = 0 AND l.cm_subsidy_approval_date IS NULL THEN COALESCE(qp.cm_subsidy_amount, 0) ELSE 0 END)), 0) AS total_not_eligible_amount,
         COALESCE(SUM(CASE WHEN ((qp.pm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND COALESCE(l.pm_subsidy_approval_date, l.subsidy_approval_date) IS NULL) OR ((qp.cm_subsidy_eligible IS NULL OR qp.lead_id IS NULL) AND l.cm_subsidy_approval_date IS NULL) THEN 1 ELSE 0 END), 0) AS total_not_applied_leads,

         COALESCE(SUM(CASE WHEN wp_pay.status = 'completed' AND COALESCE(p.paid, 0) > 0 THEN 1 ELSE 0 END), 0) AS full_payment_leads,
         COALESCE(SUM(CASE WHEN wp_pay.status = 'completed' AND COALESCE(p.paid, 0) > 0 THEN p.paid ELSE 0 END), 0) AS full_payment_amount,
         COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND COALESCE(p.paid, 0) > 0 THEN 1 ELSE 0 END), 0) AS partial_payment_leads,
         COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND COALESCE(p.paid, 0) > 0 THEN p.paid ELSE 0 END), 0) AS partial_payment_amount,
         COALESCE(SUM(CASE WHEN (wp_pay.status != 'completed' OR wp_pay.status IS NULL) AND (COALESCE(p.paid, 0) = 0 OR p.paid IS NULL) THEN 1 ELSE 0 END), 0) AS no_payment_leads,
         COALESCE(SUM(p.paid), 0) AS total_payment_received,

         COALESCE(SUM(CASE WHEN wp_inst.status = 'completed' THEN 1 ELSE 0 END), 0) AS installation_done_leads,
         COALESCE(SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND (COALESCE(serials.serial_cnt, 0) > 0 OR COALESCE(lid.inverter_quantity, 0) > 0 OR COALESCE(lid.pv_quantity, 0) > 0) THEN 1 ELSE 0 END), 0) AS installation_in_review_leads,
         COALESCE(SUM(CASE WHEN (wp_inst.status != 'completed' OR wp_inst.status IS NULL) AND COALESCE(serials.serial_cnt, 0) = 0 AND COALESCE(lid.inverter_quantity, 0) = 0 AND COALESCE(lid.pv_quantity, 0) = 0 THEN 1 ELSE 0 END), 0) AS installation_pending_leads
       FROM leads l
       LEFT JOIN lead_qualified_profiles qp ON qp.lead_id = l.id
       LEFT JOIN lead_installation_details lid ON lid.lead_id = l.id
       LEFT JOIN lead_workflow_progress wp_inst ON wp_inst.lead_id = l.id AND wp_inst.stage_key = 'installation'
       LEFT JOIN lead_workflow_progress wp_pay ON wp_pay.lead_id = l.id AND wp_pay.stage_key = 'payment'
       LEFT JOIN (
         SELECT lead_id, SUM(amount) AS paid FROM lead_payments GROUP BY lead_id
       ) p ON p.lead_id = l.id
       LEFT JOIN (
         SELECT lead_id, COUNT(*) AS serial_cnt FROM product_serials WHERE lead_id IS NOT NULL GROUP BY lead_id
       ) serials ON serials.lead_id = l.id
       WHERE ${activeScopeWhere}`,
      values
    ),
  ]);

  // Build 11-Stage Sequential Funnel (exact match to /leads/dashboard-analytics)
  const leadMap = {};
  const allLeadIds = [];
  for (const row of activeLeadRows) {
    leadMap[row.id] = {};
    allLeadIds.push(row.id);
  }
  for (const row of stageProgressRows) {
    if (leadMap[row.lead_id]) {
      leadMap[row.lead_id][row.stage_key] = row.status || 'pending';
    }
  }

  let currentEligible = [...allLeadIds];
  const initialPool = currentEligible.length;
  const stages = WORKFLOW_STAGES.map((s, idx) => {
    const inputPool = currentEligible.length;
    const passedSet = new Set();
    let completed = 0;
    let pending = 0;
    let in_progress = 0;
    let rejected = 0;
    let newCount = 0;

    for (const leadId of currentEligible) {
      const st = leadMap[leadId]?.[s.key] || 'pending';
      if (st === 'completed') {
        completed += 1;
        passedSet.add(leadId);
      } else if (st === 'in_progress') {
        in_progress += 1;
        if (s.key === 'payment') {
          passedSet.add(leadId);
        }
      } else if (st === 'rejected') {
        rejected += 1;
      } else if (st === 'new') {
        newCount += 1;
      } else {
        pending += 1;
      }
    }

    const passed = passedSet.size;
    const compPercent = inputPool > 0 ? Math.round((passed / inputPool) * 100) : 0;
    const overallPercent = initialPool > 0 ? Math.round((passed / initialPool) * 100) : 0;
    currentEligible = Array.from(passedSet);

    return {
      key: s.key,
      label: s.label,
      order: idx,
      inputPool,
      total: inputPool,
      completed,
      passed,
      pending,
      in_progress,
      rejected,
      new: newCount,
      compPercent,
      overallPercent,
    };
  });

  const totalLeads = Number(overall?.total_leads || 0);
  const wonClients = Number(overall?.won_clients || 0);
  const convRate = totalLeads > 0 ? Number(((wonClients / totalLeads) * 100).toFixed(1)) : 0;

  const activeCount = Number(activeStatsRow?.active_leads_count || 0);
  const instDone = Number(activeStatsRow?.installation_done_leads || 0);
  const instInReview = Number(activeStatsRow?.installation_in_review_leads || 0);
  const instPending = Number(
    activeStatsRow?.installation_pending_leads ?? Math.max(0, activeCount - instDone - instInReview)
  );
  const fullLeads = Number(activeStatsRow?.full_payment_leads || 0);
  const partialLeads = Number(activeStatsRow?.partial_payment_leads || 0);
  const paidLeadsCount = fullLeads + partialLeads;

  const summary = {
    totalLeads,
    pendingApproval: Number(overall?.pending_approval || 0),
    activeLeads: Number(overall?.active_leads || 0),
    closedLeads: Number(overall?.closed_leads || 0),
    wonClients,
    lostLeads: Number(overall?.lost_leads || 0),
    totalAppliedCapacity: Number(overall?.total_applied_capacity || 0),
    totalSanctionedLoad: Number(overall?.total_sanctioned_load || 0),
    conversionRate: convRate,
  };

  const activeMetrics = {
    activeLeadsCount: activeCount,
    pmDisbursedLeads: Number(activeStatsRow?.pm_disbursed_leads || 0),
    pmDisbursedAmount: Number(activeStatsRow?.pm_disbursed_amount || 0),
    pmEligibleLeads: Number(activeStatsRow?.pm_eligible_leads || 0),
    pmEligibleAmount: Number(activeStatsRow?.pm_eligible_amount || 0),
    pmNotEligibleLeads: Number(activeStatsRow?.pm_not_eligible_leads || 0),
    pmNotEligibleAmount: Number(activeStatsRow?.pm_not_eligible_amount || 0),
    pmNotAppliedLeads: Number(activeStatsRow?.pm_not_applied_leads || 0),

    cmDisbursedLeads: Number(activeStatsRow?.cm_disbursed_leads || 0),
    cmDisbursedAmount: Number(activeStatsRow?.cm_disbursed_amount || 0),
    cmEligibleLeads: Number(activeStatsRow?.cm_eligible_leads || 0),
    cmEligibleAmount: Number(activeStatsRow?.cm_eligible_amount || 0),
    cmNotEligibleLeads: Number(activeStatsRow?.cm_not_eligible_leads || 0),
    cmNotEligibleAmount: Number(activeStatsRow?.cm_not_eligible_amount || 0),
    cmNotAppliedLeads: Number(activeStatsRow?.cm_not_applied_leads || 0),

    totalDisbursedLeads: Number(activeStatsRow?.total_disbursed_leads || 0),
    totalDisbursedAmount: Number(activeStatsRow?.total_disbursed_amount || 0),
    totalEligibleLeads: Number(activeStatsRow?.total_eligible_leads || 0),
    totalEligibleAmount: Number(activeStatsRow?.total_eligible_amount || 0),
    totalNotEligibleLeads: Number(activeStatsRow?.total_not_eligible_leads || 0),
    totalNotEligibleAmount: Number(activeStatsRow?.total_not_eligible_amount || 0),
    totalNotAppliedLeads: Number(activeStatsRow?.total_not_applied_leads || 0),

    fullPaymentLeads: fullLeads,
    fullPaymentAmount: Number(activeStatsRow?.full_payment_amount || 0),
    partialPaymentLeads: partialLeads,
    partialPaymentAmount: Number(activeStatsRow?.partial_payment_amount || 0),
    noPaymentLeads: Number(activeStatsRow?.no_payment_leads || 0),
    totalPaymentReceived: Number(activeStatsRow?.total_payment_received || 0),
    totalPaidLeads: paidLeadsCount,

    installationDoneLeads: instDone,
    installationInReviewLeads: instInReview,
    installationPendingLeads: instPending,
    collectionRate: activeCount > 0 ? Number(((paidLeadsCount / activeCount) * 100).toFixed(1)) : 0,
    installationRate: activeCount > 0 ? Number(((instDone / activeCount) * 100).toFixed(1)) : 0,
  };

  const capacityBreakdown = capacityBreakdownRows.map((r) => {
    const capNum = parseFloat(r.capacity);
    const capLabel = Number.isInteger(capNum) ? `${capNum} kW` : `${capNum.toFixed(1)} kW`;
    const leads = Number(r.total_leads || 0);
    const done = Number(r.inst_completed || 0);
    return {
      capacity: capNum,
      label: capLabel,
      totalLeads: leads,
      totalKw: Number(r.total_kw || 0),
      instCompleted: done,
      instInProgress: Number(r.inst_in_progress || 0),
      instPending: Number(r.inst_pending || 0),
      completionPct: leads > 0 ? Math.round((done / leads) * 100) : 0,
    };
  });

  const unassignedCapacity =
    unassignedRow && Number(unassignedRow.total_leads || 0) > 0
      ? {
          totalLeads: Number(unassignedRow.total_leads || 0),
          instCompleted: Number(unassignedRow.inst_completed || 0),
          instPending: Number(unassignedRow.inst_pending || 0),
        }
      : null;

  return {
    summary,
    activeMetrics,
    stages,
    capacityBreakdown,
    unassignedCapacity,
  };
}

module.exports = { computeLeadDashboardAnalytics };
