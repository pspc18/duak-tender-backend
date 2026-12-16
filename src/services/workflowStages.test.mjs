import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { workflowStageMap, getWorkflowStatuses } = require('./workflowStages.js');

describe('workflow stage statuses', () => {
  it('allows rejected for the Bank Loan Process stage', () => {
    expect(getWorkflowStatuses('bank_loan_process')).toEqual([
      'new',
      'pending',
      'in_progress',
      'completed',
      'rejected',
    ]);
    expect(workflowStageMap.get('bank_loan_process').statuses).toContain('rejected');
  });

  it('does not add rejected to unrelated stages', () => {
    expect(getWorkflowStatuses('payment')).toEqual(['pending', 'in_progress', 'completed']);
    expect(getWorkflowStatuses('installation')).toEqual(['pending', 'completed']);
  });
});
