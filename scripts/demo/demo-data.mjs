// Demo data for a local Xmylo stack. Everyone here is fictional and these passwords are for
// local testing only: never load this file into an environment that holds real customers.
// The passwords are Keycloak sign-in passwords. Each person also sets up an authenticator app the
// first time they sign in, and customers set a transfer PIN before their first transfer.

import { OFFICER_PERMISSIONS, STAFF_READ_PERMISSIONS as COMPLIANCE_READ } from '../../apps/compliance/server/schema.mjs';
import { STAFF_READ_PERMISSIONS as HUB_READ, PRODUCTS as HUB_PRODUCTS } from '../../apps/hub/server/schema.mjs';

// What staff can see of compliance (screening, KYC tier, clearance) and of the hub (guardians, mandates).
const STAFF_READ_PERMISSIONS = [...COMPLIANCE_READ, ...HUB_READ];

export const branch = { name: 'Xmylo Demo MFB - Yaba Branch', externalId: 'YAB-001', openingDate: '2025-01-06' };

export const glAccounts = [
  // type: 1 asset, 2 liability, 4 income. Codes follow the chart of accounts already in this database.
  { glCode: '1250', name: 'Overdraft Portfolio', type: 1 },
  { glCode: '1500', name: 'Loan Transfers in Suspense', type: 1 },
  { glCode: '2300', name: 'Transfers in Suspense', type: 2 },
  { glCode: '2400', name: 'Loan Overpayments Payable', type: 2 },
  { glCode: '3300', name: 'Recoveries Income', type: 4 }
];

export const paymentTypes = [
  { name: 'Cash', description: 'Cash over the counter', isCashPayment: true, position: 2 },
  { name: 'Bank transfer', description: 'Transfer from another bank', isCashPayment: false, position: 3 },
  { name: 'POS', description: 'Card payment at a POS terminal', isCashPayment: false, position: 4 }
];

export const savingsProducts = [
  { key: 'everyday', name: 'Xmylo Everyday Savings', shortName: 'XEVD', description: 'Daily savings account with free transfers', rate: 4 },
  { key: 'goal', name: 'Xmylo Goal Savings', shortName: 'XGOL', description: 'Higher-interest savings for a goal', rate: 9 },
  HUB_PRODUCTS.minor, // children's accounts opened by a parent or guardian in internet banking
  HUB_PRODUCTS.current // joint and corporate accounts operated under a mandate
];

export const loanProduct = {
  name: 'Trader Working Capital',
  shortName: 'XTWC',
  description: 'Short-term stock and working capital loan for traders',
  minPrincipal: 50000,
  principal: 300000,
  maxPrincipal: 2000000,
  repayments: 6,
  minRepayments: 3,
  maxRepayments: 12,
  ratePerMonth: 3.5
};

export const staffRoles = {
  teller: {
    name: 'Branch Teller',
    description: 'Cash desk: look up customers, take deposits, pay withdrawals',
    permissions: [
      'READ_CLIENT', 'READ_CLIENTIDENTIFIER', 'READ_CLIENTNOTE', 'READ_CLIENTCHARGE', 'READ_CLIENTIMAGE', 'READ_OFFICE', 'READ_STAFF', 'READ_SAVINGSACCOUNT',
      'READ_SAVINGSPRODUCT', 'READ_SAVINGSACCOUNTCHARGE', 'DEPOSIT_SAVINGSACCOUNT', 'WITHDRAWAL_SAVINGSACCOUNT',
      'READ_LOAN', 'READ_LOANPRODUCT', 'REPAYMENT_LOAN', 'READ_ACCOUNTTRANSFER', 'READ_PAYMENTTYPE', 'READ_CURRENCY',
      'READ_CODE', 'READ_CODEVALUE', 'READ_CONFIGURATION', 'READ_DATATABLE', 'READ_GROUP', 'READ_CENTER',
      'READ_ROLE', // the staff console reads the signed-in person's own role permissions to decide what to show
      ...STAFF_READ_PERMISSIONS // screening result, KYC tier and activation clearance on the customer's page
    ]
  },
  loanOfficer: {
    name: 'Loan Officer',
    description: 'Originate and manage loans; cannot approve or disburse',
    permissions: [
      'READ_CLIENT', 'CREATE_CLIENT', 'UPDATE_CLIENT', 'READ_CLIENTIDENTIFIER', 'CREATE_CLIENTIDENTIFIER', 'READ_CLIENTNOTE', 'READ_CLIENTCHARGE', 'READ_CLIENTIMAGE',
      'CREATE_CLIENTNOTE', 'READ_OFFICE', 'READ_STAFF', 'READ_LOAN', 'CREATE_LOAN', 'UPDATE_LOAN', 'READ_LOANPRODUCT',
      'READ_LOANNOTE', 'CREATE_LOANNOTE', 'READ_SAVINGSACCOUNT', 'READ_SAVINGSPRODUCT', 'READ_ACCOUNTTRANSFER',
      'READ_PAYMENTTYPE', 'READ_CURRENCY', 'READ_CODE', 'READ_CODEVALUE', 'READ_CONFIGURATION', 'READ_DATATABLE',
      'READ_GROUP', 'READ_CENTER', 'READ_FUND', 'READ_CHARGE', 'READ_ROLE', ...STAFF_READ_PERMISSIONS
    ]
  },
  compliance: {
    name: 'Compliance Officer',
    description: 'Reviews screening matches, records decisions and KYC tiers; cannot move money',
    permissions: [...OFFICER_PERMISSIONS, ...HUB_READ]
  }
};

// The compliance service's own Fineract login (Keycloak client xmylo-compliance). Narrow on purpose.
// The integration hub's own Fineract login (Keycloak client xmylo-hub): opens accounts, posts interbank
// transfers and bills, keeps mandates. See HUB_PERMISSIONS in apps/hub/server/schema.mjs.
export const hubService = { username: 'xmylo-hub', roleName: 'Channel service', roleDescription: 'Xmylo integration hub: online account opening, KYC uploads, interbank transfers, bills and mandates' };

export const complianceService = { username: 'xmylo-compliance', roleName: 'Compliance service', roleDescription: 'Xmylo compliance service: screening results, activation clearance, debit blocks' };

export const staffUsers = [
  { username: 'xmylo.admin', password: 'Lagos-Kite-27', firstname: 'Ngozi', lastname: 'Eze', role: 'Super user' },
  { username: 'xmylo.teller', password: 'Cobalt-Wave-38', firstname: 'Sade', lastname: 'Balogun', role: 'Branch Teller' },
  { username: 'xmylo.loans', password: 'Harbour-Mint-49', firstname: 'Emeka', lastname: 'Nwosu', role: 'Loan Officer' },
  { username: 'xmylo.compliance', password: 'Ledger-Owl-56', firstname: 'Halima', lastname: 'Yusuf', role: 'Compliance Officer' }
];

// Sign-in codes now come from Keycloak (authenticator app), so the old BYPASS_TWOFACTOR grant is taken away.
export const selfServicePermissions = [
  'READ_CLIENT', 'READ_SAVINGSACCOUNT', 'READ_SAVINGSPRODUCT', 'READ_LOAN', 'READ_LOANPRODUCT', 'CREATE_LOAN',
  'READ_ACCOUNTTRANSFER', 'CREATE_ACCOUNTTRANSFER', 'READ_SSBENEFICIARYTPT', 'CREATE_SSBENEFICIARYTPT',
  'UPDATE_SSBENEFICIARYTPT', 'DELETE_SSBENEFICIARYTPT'
];
export const selfServicePermissionsRemoved = ['BYPASS_TWOFACTOR'];

// Transactions: [date, amount, payment type]. Negative amounts are withdrawals.
export const customers = [
  {
    externalId: 'XMY-C-0001', firstname: 'Adaeze', lastname: 'Okafor', mobileNo: '08030000101', dateOfBirth: '1991-04-17',
    activationDate: '2026-06-01',
    email: 'adaeze@xmylo.test',
    bvn: '22212345601', nin: '70012345601', kycTier: 'Tier 3',
    login: { username: 'adaeze', password: 'Market-Drum-61' },
    savings: [
      { product: 'everyday', externalId: 'XMY-S-0001', transactions: [
        ['2026-06-01', 120000, 'Cash'], ['2026-06-19', 85000, 'Bank transfer'], ['2026-07-03', -40000, 'Cash'],
        ['2026-07-24', 96500, 'Bank transfer'], ['2026-08-07', -62000, 'POS'], ['2026-08-28', 140000, 'Bank transfer'],
        ['2026-09-11', -35500, 'POS'], ['2026-09-30', 110000, 'Cash'], ['2026-10-16', -58000, 'Cash'],
        ['2026-10-30', 132500, 'Bank transfer'], ['2026-11-13', -47250, 'POS'], ['2026-11-27', 88000, 'Cash'],
        ['2026-12-04', -21800, 'POS'] ] },
      { product: 'goal', externalId: 'XMY-S-0002', transactions: [
        ['2026-07-06', 50000, 'Cash'], ['2026-08-31', 50000, 'Cash'], ['2026-10-05', 50000, 'Cash'], ['2026-11-30', 50000, 'Cash'] ] }
    ],
    loans: [ { externalId: 'XMY-L-0001', principal: 300000, months: 6, submitted: '2026-08-31', disbursed: '2026-09-02', repayments: 3 } ]
  },
  {
    externalId: 'XMY-C-0002', firstname: 'Ibrahim', lastname: 'Musa', mobileNo: '08030000102', dateOfBirth: '1985-11-02',
    activationDate: '2026-07-13',
    email: 'ibrahim@xmylo.test',
    bvn: '22212345602', kycTier: 'Tier 2',
    login: { username: 'ibrahim', password: 'Sahel-Lamp-724' },
    savings: [
      { product: 'everyday', externalId: 'XMY-S-0003', transactions: [
        ['2026-07-13', 200000, 'Cash'], ['2026-08-21', -75000, 'Cash'], ['2026-09-25', 180000, 'Bank transfer'],
        ['2026-10-23', -92000, 'POS'], ['2026-11-20', 64000, 'Cash'] ] }
    ],
    loans: [ { externalId: 'XMY-L-0002', principal: 500000, months: 9, submitted: '2026-12-07' } ]
  },
  {
    externalId: 'XMY-C-0003', firstname: 'Folake', lastname: 'Adeyemi', mobileNo: '08030000103', dateOfBirth: '1996-08-25',
    activationDate: '2026-09-07',
    email: 'folake@xmylo.test',
    nin: '70012345603', kycTier: 'Tier 1',
    login: { username: 'folake', password: 'Orchard-Drum-83' },
    savings: [
      { product: 'everyday', externalId: 'XMY-S-0004', transactions: [
        ['2026-09-07', 45000, 'Cash'], ['2026-10-12', 30000, 'Cash'], ['2026-11-16', -12500, 'POS'] ] }
    ],
    loans: []
  }
];

// [customer with the beneficiary, beneficiary nickname, beneficiary's savings externalId, transfer limit]
export const beneficiaries = [['adaeze', 'Ibrahim (supplier)', 'XMY-S-0003', 200000]];

// A pending applicant whose name is on the simulator's (fictional) PEP list: shows the review queue.
// Without Prembly the simulator flags "Ada Peptest"; with Prembly's sandbox the answer is Prembly's sample.
export const reviewCase = {
  externalId: 'XMY-C-0009', firstname: 'Ada', lastname: 'Peptest', mobileNo: '08030000109', dateOfBirth: '1979-02-14',
  submittedOnDate: '2026-12-10', bvn: '22212345609'
};
