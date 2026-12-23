// What the compliance service keeps in Fineract, shared with scripts/demo/seed.mjs, which creates it.
//
// Staff see all of it in the staff console, on the customer's page (the datatable tabs), and
// Fineract's own roles decide who may change what:
//  - xmylo_screening: the latest outcome, written only by the compliance service.
//  - xmylo_compliance_review: decisions by compliance officers (screening decision, KYC tier, note).
//  - xmylo_compliance_clearance: written by the service when a customer may be activated. Fineract
//    refuses to activate a customer without it (an entity datatable check on client activation).
// BVN and NIN are customer identifiers (the Identities tab), of these types:

export const IDENTIFIER_TYPES = { bvn: 'BVN', nin: 'NIN' }; // values of Fineract's "Customer Identifier" code

export const DECISIONS = {
  clear: 'False positive - clear',
  edd: 'PEP - approve with enhanced due diligence',
  restrict: 'True match - restrict account'
};
export const TIERS = ['Tier 1', 'Tier 2', 'Tier 3'];
/** The higher of two tiers (either may be null or 'Unverified'). */
export const higherTier = (a, b) => (TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b);

export const CODES = {
  decision: { name: 'XmyloScreeningDecision', values: Object.values(DECISIONS) },
  tier: { name: 'XmyloKycTier', values: TIERS }
};

export const RESULTS = {
  clear: 'Clear',
  waiting: 'Waiting for BVN or NIN',
  review: 'Needs review',
  cleared: 'Cleared by compliance',
  edd: 'PEP - enhanced due diligence',
  restricted: 'Restricted',
  failed: 'Screening failed'
};

const string = (name, length) => ({ name, type: 'string', length, mandatory: false });
const of = (name, type) => ({ name, type, mandatory: false });

export const DATATABLES = {
  screening: {
    name: 'xmylo_screening',
    columns: [
      string('result', 40),
      string('transfers', 60),
      string('sanctions', 80),
      string('pep', 80),
      string('adverse_media', 80),
      string('bvn_check', 60),
      string('nin_check', 60),
      string('risk_rating', 20),
      string('kyc_tier', 20),
      of('match_details', 'text'),
      string('provider', 40),
      string('reference', 100),
      of('screened_at', 'datetime'),
      of('next_screening', 'date')
    ]
  },
  review: {
    name: 'xmylo_compliance_review',
    columns: [
      { name: 'screening_decision', type: 'dropdown', code: CODES.decision.name, mandatory: false },
      { name: 'kyc_tier', type: 'dropdown', code: CODES.tier.name, mandatory: false },
      of('note', 'text')
    ]
  },
  clearance: {
    name: 'xmylo_compliance_clearance',
    columns: [of('cleared_at', 'datetime'), string('basis', 100)]
  },
  // What the customer gave for a higher KYC tier (written by the hub when they submit it in internet
  // banking or staff key it in; the documents themselves are on the customer's Documents tab).
  kyc: {
    name: 'xmylo_kyc_profile',
    columns: [
      string('residential_address', 200),
      string('city', 60),
      string('state', 40),
      string('id_document_type', 40),
      string('id_document_number', 40),
      of('id_document_expiry', 'date'),
      string('id_document_ref', 60),
      string('address_proof_type', 60),
      string('address_proof_ref', 60),
      string('status', 60),
      of('submitted_at', 'datetime')
    ]
  }
};

/** Datatable permissions in Fineract are named ACTION_tablename, with the table name as created (lower case). */
export const tablePermissions = (table, actions) => actions.map((a) => `${a}_${table}`);

/** What the compliance service itself may do in Fineract, and nothing more. */
export const SERVICE_PERMISSIONS = [
  'READ_CLIENT', 'READ_CLIENTIDENTIFIER', 'READ_SAVINGSACCOUNT', 'BLOCKDEBIT_SAVINGSACCOUNT', 'UNBLOCKDEBIT_SAVINGSACCOUNT',
  'READ_CLIENTNOTE', 'CREATE_CLIENTNOTE', 'READ_CODE', 'READ_CODEVALUE', 'READ_DATATABLE', 'READ_OFFICE',
  ...tablePermissions(DATATABLES.screening.name, ['READ', 'CREATE', 'UPDATE']),
  ...tablePermissions(DATATABLES.clearance.name, ['READ', 'CREATE', 'DELETE']),
  ...tablePermissions(DATATABLES.review.name, ['READ']),
  ...tablePermissions(DATATABLES.kyc.name, ['READ'])
];

/** Added to every staff role so everyone can see where a customer stands. */
export const STAFF_READ_PERMISSIONS = [
  ...tablePermissions(DATATABLES.kyc.name, ['READ']),
  ...tablePermissions(DATATABLES.screening.name, ['READ']),
  ...tablePermissions(DATATABLES.clearance.name, ['READ']),
  ...tablePermissions(DATATABLES.review.name, ['READ'])
];

/** A compliance officer reviews matches and sets KYC tiers; they cannot write the screening result or the clearance. */
export const OFFICER_PERMISSIONS = [
  ...STAFF_READ_PERMISSIONS,
  ...tablePermissions(DATATABLES.review.name, ['CREATE', 'UPDATE']),
  'READ_CLIENT', 'READ_CLIENTIDENTIFIER', 'CREATE_CLIENTIDENTIFIER', 'UPDATE_CLIENTIDENTIFIER', 'READ_CLIENTNOTE', 'CREATE_CLIENTNOTE',
  'READ_CLIENTCHARGE', 'READ_CLIENTIMAGE', 'READ_OFFICE', 'READ_STAFF', 'READ_SAVINGSACCOUNT', 'READ_SAVINGSPRODUCT',
  'READ_LOAN', 'READ_LOANPRODUCT', 'READ_ACCOUNTTRANSFER', 'READ_PAYMENTTYPE', 'READ_CURRENCY', 'READ_CODE', 'READ_CODEVALUE',
  'READ_CONFIGURATION', 'READ_DATATABLE', 'READ_GROUP', 'READ_CENTER', 'READ_ROLE', 'READ_AUDIT'
];

/** Events the Fineract webhook sends to the compliance service, so it reacts in seconds instead of at the next sweep. */
export const HOOK_EVENTS = [
  ['CLIENT', 'CREATE'], ['CLIENT', 'UPDATE'], ['CLIENT', 'ACTIVATE'], ['CLIENT', 'REACTIVATE'],
  ['CLIENTIDENTIFIER', 'CREATE'], ['CLIENTIDENTIFIER', 'UPDATE'], ['CLIENTIDENTIFIER', 'DELETE'],
  // Datatable entries are commands whose entity is the datatable's own name.
  [DATATABLES.review.name, 'CREATE'], [DATATABLES.review.name, 'UPDATE'], [DATATABLES.review.name, 'DELETE'],
  [DATATABLES.kyc.name, 'CREATE'], [DATATABLES.kyc.name, 'UPDATE']
];
