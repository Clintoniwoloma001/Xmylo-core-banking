// Open an account online, following the CBN's tiered KYC rules:
//  1. BVN and / or NIN first. They are checked at once against NIBSS / NIMC.
//  2. A code goes to the phone number on that ID record, or a live selfie is matched to the ID photo when the
//     customer no longer has that number. Only then do we show the details from the record (nothing leaks to
//     someone who merely knows a BVN).
//  3. The selfie is compulsory for every account opened online (CBN circular PSP/DIR/PUB/CIR/001/001).
//  4. Name, date of birth and gender come from the record and cannot be edited. Phone and address are filled
//     in too but can be changed; a new number is confirmed with a code.
// The account opens at Tier 1; an ID document and address (Account level page) move it to Tier 2.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError, goToSignIn, type OpenDone, type OpenVerified, type Problem } from '../api';
import { formatDate, groupDigits } from '../format';
import { Selfie } from '../selfie';
import { Field, Notice, StatusPill, Wordmark } from '../ui';

type Errors = Record<string, string>;
const digits = (v: string, n: number) => v.replace(/\D/g, '').slice(0, n);
const ID_FIELDS = ['bvn', 'nin'];

function errorsFrom(error: unknown): Errors {
  if (error instanceof ApiError) return { [error.field && error.field !== 'applicationId' ? error.field : 'form']: error.message };
  return { form: 'Something went wrong. Please try again.' };
}

function problemsToErrors(problems: Problem[]): Errors {
  const out: Errors = {};
  for (const p of problems) out[ID_FIELDS.includes(p.field) ? p.field : 'form'] = out[p.field] ? `${out[p.field]} ${p.message}` : p.message;
  return out;
}

export function OpenAccountPage() {
  const [bvn, setBvn] = useState('');
  const [nin, setNin] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [existing, setExisting] = useState(false);
  const [application, setApplication] = useState<{ id: string; sentTo: string | null } | null>(null);
  const [verified, setVerified] = useState<OpenVerified | null>(null);
  const [done, setDone] = useState<OpenDone | null>(null);
  const lastTried = useRef('');

  const start = useMutation({
    mutationFn: () => api.openStart({ bvn: bvn || undefined, nin: nin || undefined }),
    onSuccess: (r) => {
      if (r.ok) {
        setApplication({ id: r.applicationId, sentTo: r.sentTo });
        setErrors({});
      } else {
        setExisting(!!r.existing);
        setErrors(problemsToErrors(r.problems));
      }
    },
    onError: (e) => setErrors(errorsFrom(e))
  });

  // Both numbers in: check straight away, once per pair.
  useEffect(() => {
    const key = `${bvn}:${nin}`;
    if (bvn.length === 11 && nin.length === 11 && !start.isPending && !application && lastTried.current !== key) {
      lastTried.current = key;
      start.mutate();
    }
  }, [bvn, nin, start, application]);

  function submitIds(e: FormEvent) {
    e.preventDefault();
    const next: Errors = {};
    if (!bvn && !nin) next.bvn = 'Enter your BVN, your NIN or both.';
    if (bvn && bvn.length !== 11) next.bvn = 'A BVN has 11 digits.';
    if (nin && nin.length !== 11) next.nin = 'A NIN has 11 digits.';
    setErrors(next);
    setExisting(false);
    if (Object.keys(next).length) return;
    lastTried.current = `${bvn}:${nin}`;
    start.mutate();
  }

  return (
    <div className="login open-account">
      <section className="login-art" aria-hidden="true">
        <div className="login-art-pattern" />
        <div className="login-art-copy">
          <p className="eyebrow">Open an account</p>
          <p className="login-art-title">Open a savings account in minutes, from your phone.</p>
          <ul>
            <li>Your BVN or NIN opens a Tier 1 account straight away</li>
            <li>Add an ID and your address any time to move up to Tier 2</li>
            <li>Approve every transfer with your PIN or fingerprint</li>
          </ul>
        </div>
      </section>
      <section className="login-panel">
        <div className="login-card wide">
          <Wordmark />
          <ol className="steps" aria-label="Steps">
            <li aria-current={!application ? 'step' : undefined}>Your ID</li>
            <li aria-current={application && !verified ? 'step' : undefined}>Confirm it's you</li>
            <li aria-current={verified && !verified.faceDone ? 'step' : undefined}>Selfie</li>
            <li aria-current={verified?.faceDone && !done ? 'step' : undefined}>Your details</li>
          </ol>

          {done ? (
            <Done result={done} />
          ) : verified && application && !verified.faceDone ? (
            <div>
              <h1>Take a selfie</h1>
              <p className="muted">The Central Bank asks for a live selfie on every account opened online.</p>
              <Selfie what="record" onPicture={async (image) => setVerified(await api.openFace(application.id, image))} />
            </div>
          ) : verified && application ? (
            <Details applicationId={application.id} who={verified} bvn={bvn} nin={nin} onDone={setDone} onVerified={setVerified} />
          ) : application ? (
            <ConfirmCode
              key={application.id}
              application={application}
              onVerified={setVerified}
              onRestart={() => {
                setApplication(null);
                lastTried.current = '';
              }}
            />
          ) : (
            <form onSubmit={submitIds} noValidate>
              <h1>Start with your BVN and NIN</h1>
              <p className="muted">
                Enter both if you have them: your name and date of birth are filled in from them and your account starts with higher limits sooner. One is
                enough to open a Tier 1 account.
              </p>
              <Field
                label="BVN (Bank Verification Number)"
                inputMode="numeric"
                autoComplete="off"
                maxLength={11}
                value={bvn}
                onChange={(e) => setBvn(digits(e.target.value, 11))}
                error={errors.bvn}
                hint="11 digits. Dial *565*0# on the phone you registered it with to see it."
                autoFocus
              />
              <Field
                label="NIN (National Identification Number)"
                inputMode="numeric"
                autoComplete="off"
                maxLength={11}
                value={nin}
                onChange={(e) => setNin(digits(e.target.value, 11))}
                error={errors.nin}
                hint="11 digits, on your NIN slip or the NIMC app. Dial *346# to see it."
              />
              {errors.form && <Notice tone="error">{errors.form}</Notice>}
              {existing && (
                <Notice tone="info">
                  <button type="button" className="link-button" onClick={() => goToSignIn('signin', '/')}>
                    Sign in to internet banking
                  </button>
                </Notice>
              )}
              <button type="submit" className="button button-block" disabled={start.isPending}>
                {start.isPending ? 'Checking with NIBSS and NIMC…' : bvn && nin ? 'Check my BVN and NIN' : bvn ? 'Continue with BVN only' : nin ? 'Continue with NIN only' : 'Continue'}
              </button>
              <p className="login-help">
                We check your numbers with NIBSS (BVN) and NIMC (NIN) and send a code to the phone number on that record. By continuing you agree to this check.
                Already a customer? <Link to="/login">Sign in</Link>.
              </p>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}

function ConfirmCode({ application, onVerified, onRestart }: { application: { id: string; sentTo: string | null }; onVerified: (v: OpenVerified) => void; onRestart: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState(application.sentTo);
  const [wait, setWait] = useState(30);
  const tried = useRef('');

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const verify = useMutation({
    mutationFn: (c: string) => api.openVerify(application.id, c),
    onSuccess: onVerified,
    onError: (e) => {
      setCode('');
      setError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
    }
  });
  const resend = useMutation({
    mutationFn: () => api.openResend(application.id),
    onSuccess: (r) => {
      setSentTo(r.sentTo);
      setWait(60);
      setError(null);
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'We could not send a new code.')
  });

  useEffect(() => {
    if (code.length === 6 && tried.current !== code && !verify.isPending) {
      tried.current = code;
      verify.mutate(code);
    }
  }, [code, verify]);

  const [bySelfie, setBySelfie] = useState(!application.sentTo);
  if (bySelfie) {
    return (
      <div>
        <h1>Confirm it's you with a selfie</h1>
        <p className="muted">We'll match it to the photo on your ID record. You can give us your current phone number next.</p>
        <Selfie what="record" onPicture={async (image) => onVerified(await api.openFace(application.id, image))} />
        <div className="button-row">
          {application.sentTo && (
            <button type="button" className="link-button" onClick={() => setBySelfie(false)}>
              Use the code instead
            </button>
          )}
          <button type="button" className="link-button" onClick={onRestart}>
            Use different numbers
          </button>
        </div>
      </div>
    );
  }

  const expired = verify.error instanceof ApiError && /TOO_MANY|EXPIRED/.test(verify.error.code ?? '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (code.length !== 6) return setError('Enter the 6-digit code.');
        tried.current = code;
        verify.mutate(code);
      }}
      noValidate
    >
      <h1>Confirm it's you</h1>
      <p className="muted">
        We sent a 6-digit code by SMS to <strong className="tnum">{sentTo}</strong>, the phone number on your ID record. It expires in 10 minutes.
      </p>
      <Field
        label="Code"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(digits(e.target.value, 6))}
        error={error}
        className="code-field"
        autoFocus
      />
      <button type="submit" className="button button-block" disabled={verify.isPending}>
        {verify.isPending ? 'Checking…' : 'Confirm'}
      </button>
      <div className="button-row">
        <button type="button" className="link-button" disabled={wait > 0 || resend.isPending} onClick={() => resend.mutate()}>
          {wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
        </button>
        <button type="button" className="link-button" onClick={onRestart}>
          {expired ? 'Start again' : 'Use different numbers'}
        </button>
      </div>
      <p className="login-help">
        No longer have this phone number?{' '}
        <button type="button" className="link-button" onClick={() => setBySelfie(true)}>
          Confirm with a selfie instead
        </button>
      </p>
    </form>
  );
}

const PASSWORD_RULES: [RegExp | ((p: string) => boolean), string][] = [
  [(p) => p.length >= 12, 'At least 12 characters'],
  [/[A-Z]/, 'An uppercase letter'],
  [/[a-z]/, 'A lowercase letter'],
  [/\d/, 'A number'],
  [/[^A-Za-z0-9]/, 'A symbol']
];

function Details({ applicationId, who, bvn, nin, onDone, onVerified }: { applicationId: string; who: OpenVerified; bvn: string; nin: string; onDone: (d: OpenDone) => void; onVerified: (v: OpenVerified) => void }) {
  const p = who.person;
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState(() => `${p.firstName}.${p.lastName}`.toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 30));
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [line, setLine] = useState(p.address?.line ?? '');
  const [city, setCity] = useState(p.address?.city ?? '');
  const [state, setState] = useState(p.address?.state ?? '');
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<Errors>({});

  const complete = useMutation({
    mutationFn: () =>
      api.openComplete({ applicationId, email: email.trim(), username: username.trim().toLowerCase(), password, consent, address: line.trim() ? { line: line.trim(), city: city.trim(), state: state.trim() } : null }),
    onSuccess: onDone,
    onError: (e) => setErrors(errorsFrom(e))
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const next: Errors = {};
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) next.email = 'Enter a valid email address.';
    if (!/^[a-z][a-z0-9._-]{3,29}$/.test(username.trim().toLowerCase())) next.username = 'Use 4-30 lowercase letters, numbers, dots, dashes or underscores, starting with a letter.';
    if (!PASSWORD_RULES.every(([rule]) => (typeof rule === 'function' ? rule(password) : rule.test(password)))) next.password = 'Your password does not meet every rule below.';
    else if (password.toLowerCase().includes(username.trim().toLowerCase())) next.password = "Your password can't contain your username.";
    if (line.trim() && line.trim().length < 8) next.address = 'Enter your full street address, or leave it for later.';
    if (!who.phoneConfirmed) next.phone = 'Confirm your phone number first.';
    if (!consent) next.consent = 'Please agree to continue.';
    setErrors(next);
    if (!Object.keys(next).length) complete.mutate();
  }

  const fullName = [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ');
  return (
    <form onSubmit={submit} noValidate>
      <h1>Welcome, {p.firstName}</h1>
      <p className="muted">Your name, date of birth and gender come from your ID record and can't be changed here. You can change your phone number and address below.</p>
      <div className="verified-ids">
        {bvn && (
          <span>
            BVN <span className="tnum">{groupDigits(bvn)}</span> <StatusPill tone={who.verified.includes('bvn') ? 'good' : 'neutral'}>{who.verified.includes('bvn') ? 'Verified' : 'Not checked'}</StatusPill>
          </span>
        )}
        {nin && (
          <span>
            NIN <span className="tnum">{groupDigits(nin)}</span> <StatusPill tone={who.verified.includes('nin') ? 'good' : 'neutral'}>{who.verified.includes('nin') ? 'Verified' : 'Not checked'}</StatusPill>
          </span>
        )}
      </div>
      <div className="locked-grid">
        <Field label="First name" value={p.firstName} readOnly />
        <Field label="Middle name" value={p.middleName ?? ''} placeholder="None" readOnly />
        <Field label="Surname" value={p.lastName} readOnly />
        <Field label="Date of birth" value={p.dateOfBirth ? formatDate(p.dateOfBirth, true) : ''} readOnly />
        <Field label="Gender" value={p.gender ?? ''} readOnly />
      </div>
      <Notice tone="info">
        Your account opens at <strong>{who.tier}</strong> (up to ₦50,000 a day, balance up to ₦300,000). {who.nextTier}
      </Notice>

      <h2>Sign-in and contact</h2>
      <Phone applicationId={applicationId} current={who.phoneConfirmed ? (p.phone ?? null) : null} error={errors.phone} onVerified={(v) => (setErrors({}), onVerified(v))} />
      <Field label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email} hint="Statements and security alerts go here." />
      <Field label="Username" autoComplete="username" autoCapitalize="none" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} error={errors.username} />
      <div className="password-field">
        <Field label="Password" type={show ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} />
        <button type="button" className="reveal" onClick={() => setShow((s) => !s)} aria-pressed={show}>
          {show ? 'Hide' : 'Show'}
        </button>
      </div>
      <ul className="rules" aria-label="Password rules">
        {PASSWORD_RULES.map(([rule, label]) => {
          const ok = typeof rule === 'function' ? rule(password) : rule.test(password);
          return (
            <li key={label} className={ok ? 'ok' : ''}>
              {ok ? '✓' : '·'} {label}
            </li>
          );
        })}
      </ul>

      <h2>Home address</h2>
      <p className="muted small">{p.address?.line ? 'Filled in from your ID record. Change it if you have moved.' : 'Needed for Tier 2. You can add it later.'}</p>
      <Field label="Street address" autoComplete="street-address" value={line} onChange={(e) => setLine(e.target.value)} error={errors.address} />
      <div className="locked-grid">
        <Field label="City or town" autoComplete="address-level2" value={city} onChange={(e) => setCity(e.target.value)} />
        <Field label="State" autoComplete="address-level1" value={state} onChange={(e) => setState(e.target.value)} />
      </div>

      <label className="check">
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span>
          I agree to the account terms, and to the bank keeping my BVN and NIN details and checking them against sanctions and watch lists, as the
          CBN requires.
        </span>
      </label>
      {errors.consent && <p className="field-error">{errors.consent}</p>}
      {errors.form && <Notice tone="error">{errors.form}</Notice>}
      <button type="submit" className="button button-block" disabled={complete.isPending}>
        {complete.isPending ? 'Opening your account…' : 'Open my account'}
      </button>
      <p className="login-help">{fullName}, opening this account confirms the details above are yours.</p>
    </form>
  );
}

/** The confirmed number, and a way to change it: a code goes to the new number before it is used. */
function Phone({ applicationId, current, error, onVerified }: { applicationId: string; current: string | null; error?: string; onVerified: (v: OpenVerified) => void }) {
  const [editing, setEditing] = useState(!current);
  const [phone, setPhone] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (e) {
      setProblem(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  if (!editing) {
    return (
      <div className="with-action">
        <Field label="Phone" value={current ?? ''} readOnly />
        <button type="button" className="link-button" onClick={() => setEditing(true)}>
          Change number
        </button>
      </div>
    );
  }
  return (
    <div className="phone-change">
      <Field label="Phone" type="tel" autoComplete="tel" inputMode="tel" value={phone} onChange={(e) => (setPhone(e.target.value), setSentTo(null))} error={(!sentTo && (problem ?? error)) || null} hint="We'll send a code to this number." />
      {sentTo && (
        <Field label={`Code sent to ${sentTo}`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(digits(e.target.value, 6))} error={problem} />
      )}
      <div className="button-row button-row-start">
        {sentTo ? (
          <button
            type="button"
            className="button"
            disabled={busy || code.length !== 6}
            onClick={() =>
              run(async () => {
                onVerified(await api.openPhoneCode(applicationId, code));
                setEditing(false);
                setSentTo(null);
                setCode('');
              })
            }
          >
            Confirm number
          </button>
        ) : (
          <button type="button" className="button" disabled={busy || !phone} onClick={() => run(async () => setSentTo((await api.openPhone(applicationId, phone)).sentTo))}>
            Send code
          </button>
        )}
        {current && (
          <button type="button" className="link-button" onClick={() => setEditing(false)}>
            Keep {current}
          </button>
        )}
      </div>
    </div>
  );
}

function Done({ result }: { result: OpenDone }) {
  if (result.status === 'review') {
    return (
      <div>
        <h1>Almost there</h1>
        <Notice tone="info">{result.message}</Notice>
        <Link to="/login" className="button button-block">
          Back to sign-in
        </Link>
      </div>
    );
  }
  return (
    <div>
      <h1>Your account is open</h1>
      <dl className="summary-list">
        <div>
          <dt>Account number</dt>
          <dd className="tnum account-number-big">{result.accountNo}</dd>
        </div>
        <div>
          <dt>Account name</dt>
          <dd>{result.accountName}</dd>
        </div>
        <div>
          <dt>Username</dt>
          <dd>{result.username}</dd>
        </div>
      </dl>
      <div className="login-steps">
        <h2>Next: sign in</h2>
        <ol>
          <li>Install an authenticator app: Google Authenticator, Microsoft Authenticator or FreeOTP.</li>
          <li>Sign in with your username and password, then scan the QR code shown.</li>
          <li>Set your 4-digit transfer PIN the first time you send money.</li>
        </ol>
      </div>
      <button type="button" className="button button-block" onClick={() => goToSignIn('signin', '/')}>
        Sign in now
      </button>
    </div>
  );
}
