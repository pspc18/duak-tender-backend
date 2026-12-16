const stageRows = [
  ['lead', 'Lead'],
  ['document', 'Document'],
  ['qualified', 'Qualified'],
  ['bank_documents', 'Bank Documents'],
  ['bank_loan_process', 'Bank Loan Process'],
  ['payment', 'Payment'],
  ['discom', 'Discom'],
  ['installation', 'Installation'],
  ['project_commissioning', 'Project Commissioning'],
  ['subsidy', 'Subsidy'],
  ['disbursed', 'Disbursed'],
];

function getWorkflowStatuses(stageKey) {
  if (stageKey === 'bank_loan_process') {
    return ['new', 'pending', 'in_progress', 'completed', 'rejected'];
  }
  return ['pending', 'in_progress', 'completed', 'rejected'];
}

const WORKFLOW_STAGES = stageRows.map(([key, label], order) => ({
  key,
  label,
  order,
  statuses: getWorkflowStatuses(key),
}));

const workflowStageMap = new Map(WORKFLOW_STAGES.map((stage) => [stage.key, stage]));

module.exports = { WORKFLOW_STAGES, workflowStageMap, getWorkflowStatuses };
