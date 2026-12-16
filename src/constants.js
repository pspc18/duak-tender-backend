const ROLES = Object.freeze({
  ADMIN: { rank: 0, label: 'Admin' },
  STATE_DISTRIBUTOR: { rank: 1, label: 'State Circle' },
  DISTRICT_DISTRIBUTOR: { rank: 2, label: 'District Circle' },
  DEALER: { rank: 3, label: 'Division' },
  RM: { rank: 4, label: 'Sub Division' },
  SUPERVISOR: { rank: 4, label: 'Feeder' },
  SUPERVISOR: { rank: 4, label: 'Supervisor' },
  EMPLOYEE: { rank: 5, label: 'Employee' },
  INSTALLER: { rank: 5, label: 'Installer' },
  BANKER: { rank: 5, label: 'Banker' },
  CLIENT: { rank: 6, label: 'Client' },
  SUPPLIER: { rank: 6, label: 'Supplier' },
});

const PERMISSIONS = Object.freeze([
  // Dashboard
  ['dashboard.view', 'Dashboard', 'View analytics dashboard and KPIs'],

  // User Management
  ['users.view', 'User Management', 'View users and profiles'],
  ['users.create', 'User Management', 'Create users in downline hierarchy'],
  ['users.update', 'User Management', 'Update visible downline users'],
  ['users.delete', 'User Management', 'Deactivate or delete downline users'],
  ['hierarchy.view', 'User Management', 'View organizational hierarchy tree'],

  // Lead Management
  ['leads.view', 'Lead Management', 'View visible leads in pipeline'],
  ['leads.create', 'Lead Management', 'Create new solar leads and import records'],
  ['leads.approve', 'Lead Management', 'Approve or reject leads in approval stage'],
  ['leads.close', 'Lead Management', 'Close approved leads / mark won or lost'],
  ['leads.delete', 'Lead Management', 'Trash, restore or permanently delete leads'],

  // Product & Inventory Management
  ['products.view', 'Product Management', 'View products, accessories, and stock inventory'],
  ['products.create', 'Product Management', 'Create new products, kits, and accessories'],
  ['products.update', 'Product Management', 'Update existing product specifications and pricing'],
  ['products.delete', 'Product Management', 'Delete products and accessories'],
  ['categories.view', 'Product Management', 'View product categories'],
  ['categories.manage', 'Product Management', 'Create, update and delete product categories'],
  ['serials.view', 'Product Management', 'View serial numbers inventory'],
  ['serials.inward', 'Product Management', 'Inward serial numbers from suppliers/manufacturers'],
  ['serials.manage', 'Product Management', 'Manage and assign serial numbers to orders/leads'],
  ['serials.track', 'Product Management', 'Scan and track barcode / serial lifecycle'],

  // Billing & Ledger
  ['billing.view', 'Billing Management', 'View invoices, receipts, and billing summaries'],
  ['billing.create', 'Billing Management', 'Generate and edit invoices'],
  ['billing.payment', 'Billing Management', 'Collect payments and record receipts'],
  ['billing.credit_note', 'Billing Management', 'Issue and manage credit notes'],
  ['billing.ledger', 'Billing Management', 'Access financial ledger and party statements'],

  // Ticket Management
  ['tickets.view', 'Ticket Management', 'View support and service tickets'],
  ['tickets.create', 'Ticket Management', 'Create and raise service tickets'],
  ['tickets.update', 'Ticket Management', 'Update ticket comments, progress and status'],
  ['tickets.assign', 'Ticket Management', 'Assign tickets to technicians / users'],
  ['tickets.delete', 'Ticket Management', 'Delete support tickets'],

  // Administration & Settings
  ['settings.manage', 'Settings', 'Manage organization, states, financial and web settings'],
  ['permissions.manage', 'Administration', 'Configure role defaults and user permissions'],
  ['audit.view', 'Administration', 'View security and system audit trail'],

  // Workflow Stages (11 Stages)
  ['workflow.stage.lead', 'Workflow Stages', 'Stage 1: Lead Information & Intake'],
  ['workflow.stage.document', 'Workflow Stages', 'Stage 2: Customer Document Verification'],
  ['workflow.stage.qualified', 'Workflow Stages', 'Stage 3: Qualification, Capacity & Quotation'],
  ['workflow.stage.bank_documents', 'Workflow Stages', 'Stage 4: Bank Loan Documents'],
  ['workflow.stage.bank_loan_process', 'Workflow Stages', 'Stage 5: Bank Loan Processing & Sanctions'],
  ['workflow.stage.payment', 'Workflow Stages', 'Stage 6: Customer Payment Collections'],
  ['workflow.stage.discom', 'Workflow Stages', 'Stage 7: DISCOM Net-Metering Approval'],
  ['workflow.stage.installation', 'Workflow Stages', 'Stage 8: Rooftop Solar Installation'],
  ['workflow.stage.project_commissioning', 'Workflow Stages', 'Stage 9: Plant Commissioning & Certificate'],
  ['workflow.stage.subsidy', 'Workflow Stages', 'Stage 10: PM & CM Subsidy Claim'],
  ['workflow.stage.disbursed', 'Workflow Stages', 'Stage 11: Final Disbursement & Settlement'],
]);

// Standard Workflow Defaults mapped by Role Code
const WORKFLOW_ROLE_DEFAULTS = Object.freeze({
  ADMIN: {
    menuIds: [100, 101, 102, 103, 104, 110, 105, 106, 107, 108, 109, 200, 201, 202, 203, 204, 205, 300, 301, 302, 303, 400, 401, 500, 501, 502, 503, 504, 505, 600],
    permissions: PERMISSIONS.map(([key]) => key),
  },
  STATE_DISTRIBUTOR: {
    menuIds: [100, 101, 102, 103, 104, 110, 105, 106, 107, 108, 200, 201, 202, 203, 204, 205, 400, 401, 500, 501, 502, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'users.create', 'users.update', 'hierarchy.view',
      'leads.view', 'leads.create', 'leads.approve', 'leads.close',
      'products.view', 'categories.view', 'serials.view', 'serials.track',
      'billing.view', 'billing.create', 'billing.payment', 'billing.ledger', 'billing.credit_note',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  DISTRICT_DISTRIBUTOR: {
    menuIds: [100, 103, 104, 110, 105, 106, 107, 108, 200, 201, 202, 203, 204, 205, 400, 401, 500, 501, 502, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'users.create', 'users.update', 'hierarchy.view',
      'leads.view', 'leads.create', 'leads.approve', 'leads.close',
      'products.view', 'categories.view', 'serials.view', 'serials.track',
      'billing.view', 'billing.create', 'billing.payment', 'billing.ledger', 'billing.credit_note',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  DEALER: {
    menuIds: [100, 104, 110, 105, 107, 108, 200, 201, 202, 203, 204, 205, 400, 401, 500, 501, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'users.create', 'users.update', 'hierarchy.view',
      'leads.view', 'leads.create', 'leads.approve', 'leads.close',
      'products.view', 'categories.view', 'serials.view', 'serials.track',
      'billing.view', 'billing.create', 'billing.payment', 'billing.ledger',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  RM: {
    menuIds: [100, 105, 107, 108, 200, 201, 203, 204, 205, 400, 401, 500, 501, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'users.create', 'users.update', 'hierarchy.view',
      'leads.view', 'leads.create', 'leads.close',
      'products.view', 'serials.view', 'serials.track',
      'billing.view', 'billing.payment', 'billing.ledger',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  SUPERVISOR: {
    menuIds: [100, 105, 107, 108, 110, 200, 203, 400, 401, 500, 501, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'hierarchy.view',
      'leads.view',
      'products.view', 'serials.view', 'serials.track',
      'billing.view', 'billing.ledger',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  INSTALLER: {
    menuIds: [200, 203, 400, 401, 500, 501, 504, 505],
    permissions: [
      'dashboard.view',
      'leads.view',
      'products.view', 'serials.view', 'serials.track',
      'tickets.view', 'tickets.create', 'tickets.update',
      'workflow.stage.lead', 'workflow.stage.document',
      'workflow.stage.installation', 'workflow.stage.project_commissioning',
    ],
  },
  BANKER: {
    menuIds: [200, 203],
    permissions: [
      'dashboard.view',
      'leads.view',
      'workflow.stage.lead', 'workflow.stage.bank_documents',
      'workflow.stage.bank_loan_process', 'workflow.stage.disbursed',
    ],
  },
  EMPLOYEE: {
    menuIds: [100, 101, 102, 103, 104, 110, 105, 106, 107, 108, 200, 201, 202, 203, 204, 205, 400, 401, 500, 501, 502, 503, 504, 505, 600],
    permissions: [
      'dashboard.view',
      'users.view', 'users.create', 'users.update', 'hierarchy.view',
      'leads.view', 'leads.create', 'leads.approve', 'leads.close',
      'products.view', 'categories.view', 'serials.view', 'serials.inward', 'serials.manage', 'serials.track',
      'billing.view', 'billing.create', 'billing.payment', 'billing.ledger',
      'tickets.view', 'tickets.create', 'tickets.update', 'tickets.assign',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.bank_documents', 'workflow.stage.bank_loan_process', 'workflow.stage.payment',
      'workflow.stage.discom', 'workflow.stage.installation', 'workflow.stage.project_commissioning',
      'workflow.stage.subsidy', 'workflow.stage.disbursed',
    ],
  },
  CLIENT: {
    menuIds: [200, 203, 400, 401],
    permissions: [
      'dashboard.view',
      'leads.view',
      'tickets.view', 'tickets.create',
      'workflow.stage.lead', 'workflow.stage.document', 'workflow.stage.qualified',
      'workflow.stage.installation', 'workflow.stage.project_commissioning', 'workflow.stage.subsidy',
    ],
  },
  SUPPLIER: {
    menuIds: [500, 501, 503, 504, 600],
    permissions: [
      'products.view',
      'serials.view', 'serials.inward', 'serials.track',
      'billing.view',
    ],
  },
});

module.exports = { ROLES, PERMISSIONS, WORKFLOW_ROLE_DEFAULTS };
