// What the hub keeps in Fineract, created by scripts/demo/seed.mjs. Names here are how the hub finds them.
import { DATATABLES as COMPLIANCE_TABLES, tablePermissions } from '../../compliance/server/schema.mjs';

const string = (name, length) => ({ name, type: 'string', length, mandatory: false });
const of = (name, type) => ({ name, type, mandatory: false });

export const HUB_TABLES = {
  // On a child's customer record: who operates the account and until when.
  guardian: {
    name: 'xmylo_guardian',
    apptable: 'm_client',
    columns: [of('guardian_client_id', 'number'), string('guardian_name', 100), string('relationship', 40), of('consent_at', 'datetime'), of('majority_on', 'date')]
  },
  // On a savings account operated under a mandate (child's, joint, corporate).
  mandate: {
    name: 'xmylo_account_mandate',
    apptable: 'm_savings_account',
    columns: [string('mandate_type', 60), string('operating_rule', 60), string('signatories', 500), of('valid_until', 'date'), of('set_at', 'datetime')]
  },
  // On a branch: what it should lend each month. The portfolio monitor report compares disbursements with it.
  target: {
    name: 'xmylo_disbursement_target',
    apptable: 'm_office',
    columns: [of('monthly_loans', 'number'), of('monthly_value', 'decimal')]
  },
  // On a loan: what the credit bureau check and the scorecard recommended, and any officer's override.
  credit: {
    name: 'xmylo_credit_decision',
    apptable: 'm_loan',
    columns: [
      string('decision', 40), of('score', 'number'), string('grade', 5), string('debt_to_income', 20), string('bureau', 100), of('reasons', 'text'),
      of('override_note', 'text'), string('policy_version', 40), of('decided_at', 'datetime')
    ]
  }
};

/** Identity documents accepted for Tier 2 (also added to Fineract's "Customer Identifier" list). */
export const ID_DOCUMENTS = ['International passport', "Driver's licence", "Permanent voter's card", 'National ID card'];

export const GL_ACCOUNTS = [
  // type 1 = asset. What the bank is owed by NIBSS / the provider until settlement.
  { glCode: '1310', name: 'NIP and transfer settlement (NIBSS / providers)', type: 1 },
  { glCode: '1320', name: 'Bills payment settlement (aggregators)', type: 1 }
];

export const PAYMENT_TYPES = [
  { name: 'NIP outward', description: 'Interbank transfer sent through NIBSS NIP or a payment provider', isCashPayment: false, position: 10, gl: '1310' },
  { name: 'NIP inward', description: 'Interbank transfer received', isCashPayment: false, position: 11, gl: '1310' },
  { name: 'Bills payment', description: 'Airtime, data, electricity and cable TV through a bills aggregator', isCashPayment: false, position: 12, gl: '1320' }
];

export const FEE_CHARGE = { name: 'Interbank transfer fee (incl. VAT)', amount: 10.75 };

export const PRODUCTS = {
  adult: 'Xmylo Everyday Savings', // already created by the seed for walk-in customers
  minor: { key: 'kids', name: 'Xmylo Kids Savings', shortName: 'XKID', description: "Savings for a child, operated by a parent or guardian until they turn 18", rate: 6 },
  current: { key: 'current', name: 'Xmylo Current Account', shortName: 'XCUR', description: 'Joint and corporate accounts operated under a mandate', rate: 0 }
};

/** The hub's own Fineract role: what account opening, mandates and payments need, and nothing else. */
export const HUB_PERMISSIONS = [
  'READ_CLIENT', 'CREATE_CLIENT', 'ACTIVATE_CLIENT', 'READ_CLIENTIDENTIFIER', 'CREATE_CLIENTIDENTIFIER', 'READ_CLIENTNOTE', 'CREATE_CLIENTNOTE',
  'READ_DOCUMENT', 'CREATE_DOCUMENT', 'READ_OFFICE', 'READ_CODE', 'READ_CODEVALUE', 'READ_DATATABLE', 'READ_ROLE', 'READ_USER', 'CREATE_USER',
  'READ_SAVINGSPRODUCT', 'READ_SAVINGSACCOUNT', 'CREATE_SAVINGSACCOUNT', 'APPROVE_SAVINGSACCOUNT', 'ACTIVATE_SAVINGSACCOUNT',
  'DEPOSIT_SAVINGSACCOUNT', 'WITHDRAWAL_SAVINGSACCOUNT', 'REVERSETRANSACTION_SAVINGSACCOUNT', 'UNDOTRANSACTION_SAVINGSACCOUNT',
  'READ_SAVINGSACCOUNTCHARGE', 'CREATE_SAVINGSACCOUNTCHARGE', 'PAY_SAVINGSACCOUNTCHARGE', 'DELETE_SAVINGSACCOUNTCHARGE', 'WAIVE_SAVINGSACCOUNTCHARGE',
  'READ_PAYMENTTYPE', 'READ_CHARGE', 'READ_ACCOUNTTRANSFER', 'CREATE_ACCOUNTTRANSFER',
  ...tablePermissions(COMPLIANCE_TABLES.kyc.name, ['READ', 'CREATE', 'UPDATE']),
  ...tablePermissions(COMPLIANCE_TABLES.clearance.name, ['READ']),
  ...tablePermissions(COMPLIANCE_TABLES.screening.name, ['READ']),
  ...tablePermissions(HUB_TABLES.guardian.name, ['READ', 'CREATE', 'UPDATE']),
  ...tablePermissions(HUB_TABLES.mandate.name, ['READ', 'CREATE', 'UPDATE']),
  'READ_LOAN', 'READ_LOANPRODUCT', 'UPDATE_CLIENT',
  'READ_REPORT', 'REPORTING_SUPER_USER', // scheduled reports and transaction alerts
  ...tablePermissions(HUB_TABLES.credit.name, ['READ', 'CREATE', 'UPDATE'])
];

/** Staff can see guardians and mandates on the customer's and account's pages. */
export const STAFF_READ_PERMISSIONS = [...tablePermissions(HUB_TABLES.target.name, ['READ']), ...tablePermissions(HUB_TABLES.credit.name, ['READ']), ...tablePermissions(HUB_TABLES.guardian.name, ['READ']), ...tablePermissions(HUB_TABLES.mandate.name, ['READ'])];
