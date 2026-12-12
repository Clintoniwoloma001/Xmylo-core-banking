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
  customer: { name: string; username: string };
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
export type Approval = { method: 'pin'; pin: string } | { method: 'biometric'; credential: unknown };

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
  applyForLoan: (a: { productId: number; principal: string; repayments: number }) =>
    call<{ loanId: number | null }>('POST', '/api/loans', a),
  profile: () => call<Profile>('GET', '/api/profile'),
  security: () => call<Security>('GET', '/api/security'),
  /** Sets the first PIN, changes it (with currentPin), or resets it shortly after signing in again. */
  setPin: (pin: string, currentPin?: string) => call<Security>('POST', '/api/pin', { pin, currentPin }),
  biometricOptions: (pin: string) => call<CreationOptions>('POST', '/api/biometrics/options', { pin }),
  addBiometric: (credential: unknown, label: string) => call<Security>('POST', '/api/biometrics', { credential, label }),
  removeBiometric: (id: string) => call<Security>('DELETE', `/api/biometrics/${encodeURIComponent(id)}`)
};

/** A random v4 UUID, also on plain-HTTP pages where crypto.randomUUID is missing. */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
