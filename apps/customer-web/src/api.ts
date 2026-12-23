// Typed calls to the app's own server. Sign-in tokens live there; the browser holds only an httpOnly session cookie.

export type Savings = {
  id: number;
  kind: 'savings';
  accountNo: string;
  product: string;
  status: string;
  active: boolean;
  balance: number;
  currency: string;
};

export type LoanSummary = {
  id: number;
  kind: 'loan';
  accountNo: string;
  product: string;
  status: string;
  active: boolean;
  pendingApproval: boolean;
  awaitingDisbursal: boolean;
  closed: boolean;
  principal: number;
  balance: number;
  paid: number;
  inArrears: boolean;
  currency: string;
};

export type Transaction = {
  id: number;
  date: string | null;
  type: string;
  direction: 'in' | 'out';
  amount: number;
  balance: number;
  reversed: boolean;
  description: string;
  accountId?: number;
  accountNo?: string;
};

/** Signed in through Keycloak (password and authenticator code). */
export type ReadySession = {
  stage: 'ready';
  customer: { name: string; username: string; loginName: string };
  security: { pinSet: boolean; pinLocked: boolean; biometrics: number };
  expiresAt: string;
};

export type Session = ReadySession;

export type Device = { id: string; label: string; createdAt: string; lastUsedAt: string | null };

export type Security = {
  pin: { set: boolean; locked: boolean; triesLeft: number; updatedAt: string | null };
  pinLength: number;
  biometrics: Device[];
  /** True for a few minutes after signing in again, which allows a PIN reset. */
  canResetPin: boolean;
};

/** How the customer approves one transfer. */
export type Approval = { livenessId?: string } & ({ method: 'pin'; pin: string } | { method: 'biometric'; credential: unknown });

/** WebAuthn options from the server, with binary values as base64url text. */
export type CreationOptions = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  authenticatorSelection: AuthenticatorSelectionCriteria;
  excludeCredentials: { type: 'public-key'; id: string }[];
  attestation: AttestationConveyancePreference;
  timeout: number;
};
export type RequestOptions = {
  challenge: string;
  rpId: string;
  allowCredentials: { type: 'public-key'; id: string }[];
  userVerification: UserVerificationRequirement;
  timeout: number;
};

export type SignInPurpose = 'signin' | 'reauth' | 'password' | 'authenticator';

/** Sends the browser to Keycloak's sign-in page (and back to `returnTo` afterwards). */
export function goToSignIn(purpose: SignInPurpose = 'signin', returnTo = '/') {
  const params = new URLSearchParams({ purpose, return: returnTo });
  window.location.assign(`/api/auth/login?${params}`);
}

export type Overview = {
  customer: { name: string; firstName: string; branch: string };
  totalSavings: number;
  totalLoans: number;
  savings: Savings[];
  loans: LoanSummary[];
  recent: Transaction[];
};

export type SavingsDetail = {
  id: number;
  accountNo: string;
  product: string;
  status: string;
  active: boolean;
  currency: string;
  balance: number;
  available: number;
  interestRate: number | null;
  openedOn: string | null;
  totals: { deposits: number; withdrawals: number; interest: number };
  transactions: Transaction[];
};

export type LoanDetail = {
  id: number;
  accountNo: string;
  product: string;
  status: string;
  active: boolean;
  pendingApproval: boolean;
  awaitingDisbursal: boolean;
  closed: boolean;
  currency: string;
  principal: number;
  annualInterestRate: number | null;
  numberOfRepayments: number;
  repaymentEvery: number;
  repaymentFrequency: string;
  submittedOn: string | null;
  disbursedOn: string | null;
  maturesOn: string | null;
  inArrears: boolean;
  summary: {
    outstanding: number;
    principalOutstanding: number;
    interestOutstanding: number;
    overdue: number;
    paid: number;
    expected: number;
  } | null;
  nextDue: { date: string | null; amount: number } | null;
  schedule: {
    number: number;
    dueDate: string | null;
    principal: number;
    interest: number;
    fees: number;
    total: number;
    paid: number;
    outstanding: number;
    balance: number;
    complete: boolean;
    overdue: boolean;
  }[];
  transactions: {
    id: number;
    date: string | null;
    type: string;
    amount: number;
    principal: number;
    interest: number;
    balance: number;
    reversed: boolean;
  }[];
};

export type Beneficiary = {
  id: number;
  name: string;
  accountNo: string;
  holder: string;
  branch: string;
  transferLimit: number | null;
};

export type TransferOptions = {
  from: Savings[];
  own: (Savings | LoanSummary)[];
  beneficiaries: { id: number; accountId: number; name: string; accountNo: string; holder: string; transferLimit: number | null }[];
};

export type TransferRequest = {
  requestId: string;
  kind: 'own' | 'beneficiary';
  fromAccountId: number;
  toAccountId: number;
  toKind: 'savings' | 'loan';
  amount: string;
  narration: string;
};

export type Receipt = {
  reference: string;
  date: string;
  amount: number;
  currency: string;
  narration: string;
  from: { name: string; accountNo: string };
  to: { name: string; accountNo: string; holder?: string };
  toKind: 'savings' | 'loan';
};

export type LoanProduct = {
  id: number;
  name: string;
  description: string;
  currency: string;
  principal: { min: number; default: number; max: number };
  repayments: { min: number; default: number; max: number };
  repaymentEvery: number;
  frequency: string;
  interestRatePerPeriod: number;
  interestPeriod: string;
  annualInterestRate: number | null;
};

export type LoanPreview = {
  currency: string;
  principal: number;
  interest: number;
  total: number;
  periods: { number: number; dueDate: string | null; total: number }[];
};

export type Profile = {
  name: string;
  username: string;
  customerNo: string;
  mobile: string | null;
  email: string | null;
  branch: string;
  memberSince: string | null;
};

// ---------------------------------------------------------------- opening an account, KYC tiers

export type Person = { firstName: string; middleName: string | null; lastName: string; dateOfBirth: string | null; gender: string | null; phone?: string | null; age?: number | null; address?: { line: string | null; city: string | null; state: string | null } | null };
export type Controls = { instantTransfers: boolean; optedOutUntil: string | null; perTransfer: number | null; daily: number | null; tier: string; tierLimits: { perTransfer: number; daily: number } };
export type LoanResult = { loanId: number | null; decision: 'approve' | 'refer' | 'decline'; reasons: { code: string; message: string; advice: string }[] };
export type Problem = { field: string; message: string };
export type OpenStart =
  | { ok: true; applicationId: string; sentTo: string | null; verified: ('bvn' | 'nin')[]; expiresInSeconds: number }
  | { ok: false; problems: Problem[]; existing?: boolean };
export type OpenVerified = { ok: true; person: Person; verified: ('bvn' | 'nin')[]; tier: string; nextTier: string; phoneConfirmed: boolean; faceDone: boolean };
export type OpenDone = { status: 'open'; accountNo: string; accountName: string; username: string } | { status: 'review'; message: string };

export type Kyc = {
  tier: 'Unverified' | 'Tier 1' | 'Tier 2' | 'Tier 3';
  limits: { perTransfer: number; daily: number; maxBalance: number | null; usedToday: number };
  status: string;
  has: { bvn: boolean; nin: boolean; idDocument: boolean; address: boolean; addressProof: boolean };
  profile: { idDocumentType: string | null; address: string | null; city: string | null; state: string | null; status: string | null } | null;
  documents: { name: string; fileName: string }[];
  next: string | null;
  needs: ('bvn' | 'nin' | 'id_document' | 'address' | 'address_proof')[];
  waitingForReview: boolean;
  idDocumentTypes: string[];
};
export type Upload = { type: string; data: string; name?: string };
export type KycSubmission = {
  bvn?: string;
  nin?: string;
  idDocument?: { type: string; number: string; expiry: string; file: Upload };
  address?: { line: string; city: string; state: string };
  addressProof?: { type: string; file: Upload };
};

// ---------------------------------------------------------------- other banks and bills

export type Bank = { code: string; name: string; own?: boolean };
export type Fee = { fee: number; vat: number; total: number };
export type PaymentReceipt = {
  reference: string;
  kind: 'transfer' | 'bill';
  status: 'created' | 'debited' | 'sending' | 'pending' | 'successful' | 'failed' | 'reversed' | 'needs_review';
  statusText: string;
  amount: number;
  fee: number;
  total: number;
  currency: string;
  date: string;
  narration: string;
  from: { accountNo: string | null };
  to: { name?: string; bank?: string; accountNo?: string; biller?: string; item?: string; customerId?: string; customerName?: string | null };
  token: string | null;
  message: string | null;
  via: string | null;
};
export type PaymentRequest =
  | { requestId: string; kind: 'external'; fromAccountId: number; bankCode: string; accountNumber: string; amount: string; narration: string }
  | { requestId: string; kind: 'bill'; fromAccountId: number; category: string; billerId: string; itemId: string; customerId: string; amount: string; phone?: string };
export type Biller = { id: string; name: string; category: string; customerLabel: string; validates: boolean };
export type BillItem = { id: string; name: string; amount: number | null };

// ---------------------------------------------------------------- children's, joint and corporate accounts

export type ManagedAccount = {
  accountId: number;
  accountNo: string | null;
  name: string;
  product: string | null;
  balance: number | null;
  available: number | null;
  currency: string;
  active: boolean;
  kind: 'minor' | 'joint' | 'corporate';
  myRole: string;
  rule: string;
  signatories: { name: string; role: string; me: boolean }[];
  until: string | null;
  waitingForMe: number;
  pending: number;
};
export type Instruction = {
  id: string;
  accountId: number;
  accountName: string | null;
  status: 'pending' | 'executing' | 'executed' | 'failed' | 'rejected' | 'expired';
  amount: number;
  to: { bankCode: string; bankName: string; accountNumber: string; accountName: string };
  narration: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  approvals: { name: string; at: string; me: boolean }[];
  needed: number;
  canApprove: boolean;
  result: { ok: boolean; reference?: string; status?: string; statusText?: string; message?: string } | null;
};
export type Invitation = { id: string; kind: 'joint'; status: string; incoming: boolean; from: string; to: string; rule: string; createdAt: string; expiresAt: string };
export type Managed = { accounts: ManagedAccount[]; instructions: Instruction[]; invitations: Invitation[] };
export type InstructionRequest = { requestId: string; kind: 'instruction'; fromAccountId: number; bankCode: string; accountNumber: string; amount: string; narration: string };
export type ApproveRequest = { requestId: string; kind: 'approve'; instructionId: string };

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public field?: string,
    public code?: string
  ) {
    super(message);
  }
}

/** Called when the server says the session is gone, so the app can return to sign-in. */
let onSignedOut: (reason: string) => void = () => {};
export function setSignedOutHandler(handler: (reason: string) => void) {
  onSignedOut = handler;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'xmylo',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    throw new ApiError(0, 'You appear to be offline. Check your connection and try again.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = data?.error ?? {};
    const apiError = new ApiError(
      response.status,
      error.message ?? 'Something went wrong. Please try again.',
      error.field,
      error.code
    );
    if (response.status === 401 && error.code === 'SIGNED_OUT' && path !== '/api/session') onSignedOut(apiError.message);
    throw apiError;
  }
  return data as T;
}

export const api = {
  session: () => call<Session>('GET', '/api/session'),
  signOut: () => call<{ signedOut: true }>('DELETE', '/api/session'),
  overview: () => call<Overview>('GET', '/api/overview'),
  savings: (id: number) => call<SavingsDetail>('GET', `/api/savings/${id}`),
  loan: (id: number) => call<LoanDetail>('GET', `/api/loans/${id}`),
  transferOptions: () => call<TransferOptions>('GET', '/api/transfers/options'),
  transferChallenge: (request: TransferRequest) => call<RequestOptions>('POST', '/api/transfers/challenge', request),
  transfer: (request: TransferRequest, authorisation: Approval) => call<Receipt>('POST', '/api/transfers', { ...request, authorisation }),
  beneficiaries: () => call<{ beneficiaries: Beneficiary[]; defaultBranch: string }>('GET', '/api/beneficiaries'),
  addBeneficiary: (b: { name: string; accountNo: string; branch: string; transferLimit: string }) =>
    call<{ id: number }>('POST', '/api/beneficiaries', b),
  updateBeneficiary: (id: number, b: { name: string; transferLimit: string }) =>
    call<{ id: number }>('PUT', `/api/beneficiaries/${id}`, b),
  deleteBeneficiary: (id: number) => call<{ id: number }>('DELETE', `/api/beneficiaries/${id}`),
  loanProducts: () => call<{ products: LoanProduct[] }>('GET', '/api/loan-products'),
  previewLoan: (a: { productId: number; principal: string; repayments: number }) =>
    call<LoanPreview>('POST', '/api/loans/preview', a),
  applyForLoan: (a: { productId: number; principal: string; repayments: number; monthlyIncome: string; creditConsent: boolean }) =>
    call<LoanResult>('POST', '/api/loans', a),
  profile: () => call<Profile>('GET', '/api/profile'),
  security: () => call<Security>('GET', '/api/security'),
  /** Sets the first PIN, changes it (with currentPin), or resets it shortly after signing in again. */
  setPin: (pin: string, currentPin?: string) => call<Security>('POST', '/api/pin', { pin, currentPin }),
  biometricOptions: (pin: string) => call<CreationOptions>('POST', '/api/biometrics/options', { pin }),
  addBiometric: (credential: unknown, label: string) => call<Security>('POST', '/api/biometrics', { credential, label }),
  removeBiometric: (id: string) => call<Security>('DELETE', `/api/biometrics/${encodeURIComponent(id)}`),

  // Opening an account (no sign-in): BVN / NIN, a code to the phone on that record, then the details.
  openStart: (ids: { bvn?: string; nin?: string }) => call<OpenStart>('POST', '/api/open/start', ids),
  openResend: (applicationId: string) => call<{ ok: true; sentTo: string }>('POST', '/api/open/resend', { applicationId }),
  openVerify: (applicationId: string, code: string) => call<OpenVerified>('POST', '/api/open/verify', { applicationId, code }),
  openFace: (applicationId: string, image: string) => call<OpenVerified>('POST', '/api/open/face', { applicationId, image }),
  openPhone: (applicationId: string, phone: string) => call<{ ok: true; sentTo: string }>('POST', '/api/open/phone', { applicationId, phone }),
  openPhoneCode: (applicationId: string, code: string) => call<OpenVerified>('POST', '/api/open/phone', { applicationId, code }),
  openComplete: (a: { applicationId: string; email: string; username: string; password: string; consent: boolean; address: { line: string; city: string; state: string } | null }) =>
    call<OpenDone>('POST', '/api/open/complete', a),

  selfie: (image: string, amount: number) => call<{ livenessId: string }>('POST', '/api/liveness', { image, amount }),
  controls: () => call<Controls>('GET', '/api/controls'),
  setControls: (c: { pin: string; instantTransfers?: boolean; optOutDays?: number | null; perTransfer?: string | null; daily?: string | null }) => call<Controls>('POST', '/api/controls', c),

  kyc: () => call<Kyc>('GET', '/api/kyc'),
  submitKyc: (k: KycSubmission) => call<Kyc & { added: string[]; tierBefore: string; upgraded: boolean }>('POST', '/api/kyc', k),

  banks: () => call<{ banks: Bank[]; simulated: boolean }>('GET', '/api/banks'),
  nameEnquiry: (bankCode: string, accountNumber: string) =>
    call<{ accountName: string; bankName: string; bankCode: string; accountNumber: string; internal?: boolean }>('POST', '/api/name-enquiry', { bankCode, accountNumber }),
  fee: (kind: 'transfer' | 'bill', amount: string) => call<Fee>('GET', `/api/fees?${new URLSearchParams({ kind, amount })}`),
  payments: () => call<{ payments: PaymentReceipt[] }>('GET', '/api/payments'),
  payment: (reference: string) => call<PaymentReceipt>('GET', `/api/payments/${encodeURIComponent(reference)}`),
  pay: (request: PaymentRequest, authorisation: Approval) => call<PaymentReceipt>('POST', '/api/payments', { ...request, authorisation }),
  billCategories: () => call<{ categories: { id: string; name: string }[]; provider: { name: string; label: string; mode: string } }>('GET', '/api/bills/categories'),
  billers: (category: string) => call<{ billers: Biller[] }>('GET', `/api/bills/billers?${new URLSearchParams({ category })}`),
  billItems: (billerId: string) => call<{ items: BillItem[] }>('GET', `/api/bills/items?${new URLSearchParams({ billerId })}`),
  validateBill: (b: { category: string; billerId: string; itemId: string; customerId: string }) =>
    call<{ customerId: string; customerName: string | null; biller: string }>('POST', '/api/bills/validate', b),

  childLookup: (nin: string) => call<{ nin: string; person: Person }>('POST', '/api/children/lookup', { nin }),
  openChild: (a: { nin: string; relationship: string; consent: boolean }) => call<OpenDone>('POST', '/api/children', a),
  managed: () => call<Managed>('GET', '/api/managed'),
  inviteJoint: (a: { accountNo: string; lastName: string; rule: 'either' | 'both' }) => call<{ id: string; to: string; status: string }>('POST', '/api/joint', a),
  answerJoint: (id: string, accept: boolean) => call<{ status: string; accountNo?: string; name?: string }>('POST', `/api/joint/${encodeURIComponent(id)}`, { accept }),
  applyCorporate: (a: { company: { name: string; rcNumber: string; businessLine: string }; signatories: { accountNo: string; lastName: string }[]; rule: { type: 'any' | 'all' | 'count'; count?: number } }) =>
    call<{ status: string; message: string }>('POST', '/api/corporate', a),
  instruct: (request: InstructionRequest, authorisation: Approval) => call<Instruction>('POST', '/api/instructions', { ...request, authorisation }),
  approveInstruction: (request: ApproveRequest, authorisation: Approval) =>
    call<Instruction>('POST', `/api/instructions/${encodeURIComponent(request.instructionId)}/approve`, { ...request, authorisation }),
  rejectInstruction: (id: string) => call<Instruction>('POST', `/api/instructions/${encodeURIComponent(id)}/reject`, {}),
  /** Fingerprint / face prompt for any payment: the server binds it to these exact details. */
  challenge: (request: TransferRequest | PaymentRequest | InstructionRequest | ApproveRequest) => call<RequestOptions>('POST', '/api/transfers/challenge', request)
};

/** Reads a file the customer picked as base64, for a KYC upload (photos and PDFs up to 3 MB). */
export function readUpload(file: File): Promise<Upload> {
  return new Promise((resolve, reject) => {
    if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file.type)) return reject(new ApiError(0, 'Choose a photo (JPEG or PNG) or a PDF.', 'file'));
    if (file.size > 3 * 1024 * 1024) return reject(new ApiError(0, 'Files can be up to 3 MB. Take a smaller photo or scan.', 'file'));
    const reader = new FileReader();
    reader.onload = () => resolve({ type: file.type, name: file.name, data: String(reader.result).split(',')[1] ?? '' });
    reader.onerror = () => reject(new ApiError(0, "We couldn't read that file.", 'file'));
    reader.readAsDataURL(file);
  });
}

/** A random v4 UUID, also on plain-HTTP pages where crypto.randomUUID is missing. */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
