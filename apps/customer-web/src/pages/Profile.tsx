import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, goToSignIn, type Security } from '../api';
import { useAuth } from '../App';
import { formatDate } from '../format';
import { LimitControls } from '../limits';
import { InstallButton } from '../pwa';
import { PIN_LENGTH, PinField, SetPinForm } from '../security';
import { Dialog, ErrorNotice, Loading, Notice, PageHeader } from '../ui';
import { biometricProblem, biometricsSupported, createDeviceKey, deviceLabel, rememberDeviceKey, syncDeviceKeys } from '../webauthn';

// What happened on Keycloak's pages, from /api/auth/callback.
const RETURNS: Record<string, { tone: 'success' | 'info' | 'error'; text: string }> = {
  reauthenticated: { tone: 'success', text: "Thanks, that's confirmed. Choose your new PIN below within 5 minutes." },
  'password-changed': { tone: 'success', text: 'Your password was changed.' },
  'authenticator-changed': { tone: 'success', text: 'Your new authenticator app is set up.' },
  cancelled: { tone: 'info', text: 'Nothing was changed.' },
  'wrong-user': { tone: 'error', text: "That sign-in wasn't for this account, so nothing was changed." },
  failed: { tone: 'error', text: 'Something went wrong on the sign-in page. Please try again.' }
};

function SignInSecurity() {
  return (
    <section className="panel form-panel" aria-labelledby="signin-heading">
      <h2 id="signin-heading">Sign-in</h2>
      <p className="muted">
        You sign in with your password and a 6-digit code from your authenticator app. Both are managed on Xmylo's secure sign-in page,
        which will ask for them again before making a change.
      </p>
      <div className="button-row button-row-start">
        <button type="button" className="button button-quiet" onClick={() => goToSignIn('password', '/profile')}>
          Change password
        </button>
        <button type="button" className="button button-quiet" onClick={() => goToSignIn('authenticator', '/profile')}>
          Add another authenticator app
        </button>
      </div>
    </section>
  );
}

function PinSecurity({ security, onChange }: { security: Security; onChange: (s: Security) => void }) {
  const [changing, setChanging] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const { pin, canResetPin } = security;
  const done = (message: string) => (s: Security) => {
    setChanging(false);
    setSaved(message);
    onChange(s);
  };

  return (
    <section className="panel form-panel" aria-labelledby="pin-heading">
      <h2 id="pin-heading">Transfer PIN</h2>
      <p className="muted">
        Every transfer and loan repayment needs your {PIN_LENGTH}-digit PIN{security.biometrics.length ? ', or your fingerprint or face on a device you set up' : ''}.
      </p>
      {saved && <Notice tone="success">{saved}</Notice>}
      {!pin.set ? (
        <>
          <Notice tone="warning">You haven't set a transfer PIN yet. You need one before you can send money.</Notice>
          <SetPinForm mode="first" onDone={done('Your transfer PIN is set.')} />
        </>
      ) : canResetPin ? (
        <>
          <Notice tone="info">Choose a new PIN. This also unlocks your PIN if it was locked.</Notice>
          <SetPinForm mode="reset" onDone={done('Your new transfer PIN is set.')} submitLabel="Save new PIN" />
        </>
      ) : (
        <>
          {pin.locked ? (
            <Notice tone="error">Your PIN is locked after too many wrong tries. Reset it to send money again.</Notice>
          ) : (
            <p className="small">
              Set {pin.updatedAt ? formatDate(pin.updatedAt) : ''}.{' '}
              {pin.triesLeft < 3 && `${pin.triesLeft} ${pin.triesLeft === 1 ? 'try' : 'tries'} left before it locks.`}
            </p>
          )}
          {changing && !pin.locked && <SetPinForm mode="change" onDone={done('Your transfer PIN was changed.')} />}
          <div className="button-row button-row-start">
            {!pin.locked && !changing && (
              <button type="button" className="button button-quiet" onClick={() => (setSaved(null), setChanging(true))}>
                Change PIN
              </button>
            )}
            <button type="button" className={pin.locked ? 'button' : 'link-button'} onClick={() => goToSignIn('reauth', '/profile')}>
              {pin.locked ? 'Reset PIN' : 'Forgot your PIN?'}
            </button>
          </div>
          {pin.locked || !changing ? (
            <p className="muted small">To reset your PIN you'll sign in again with your password and authenticator code.</p>
          ) : null}
        </>
      )}
    </section>
  );
}

function BiometricSecurity({ security, onChange }: { security: Security; onChange: (s: Security) => void }) {
  const { session } = useAuth();
  const username = session?.customer.username ?? '';
  const [supported, setSupported] = useState<boolean | null>(null);
  const [onThisDevice, setOnThisDevice] = useState<string[]>([]);
  const [asking, setAsking] = useState(false);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    biometricsSupported().then(setSupported);
  }, []);
  useEffect(() => {
    setOnThisDevice(syncDeviceKeys(username, security.biometrics.map((d) => d.id)));
  }, [username, security.biometrics]);

  async function turnOn() {
    if (pin.length !== PIN_LENGTH) return setError(`Enter your ${PIN_LENGTH}-digit PIN.`);
    setBusy(true);
    setError(null);
    try {
      const options = await api.biometricOptions(pin);
      const credential = await createDeviceKey(options);
      const result = await api.addBiometric(credential, deviceLabel());
      rememberDeviceKey(username, credential.id);
      setAsking(false);
      setPin('');
      setMessage('This device can now approve transfers with your fingerprint, face or screen lock.');
      onChange(result);
    } catch (err) {
      setPin('');
      if (err instanceof ApiError) setError(err.message);
      else {
        const problem = biometricProblem(err);
        if (problem) setError(problem);
        else setAsking(false);
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    try {
      onChange(await api.removeBiometric(id));
      setMessage('That device can no longer approve transfers.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
    }
  }

  const thisDeviceOn = onThisDevice.length > 0;
  return (
    <section className="panel form-panel" aria-labelledby="bio-heading">
      <h2 id="bio-heading">Fingerprint or face approval</h2>
      <p className="muted">
        On a phone or computer with a fingerprint reader, face unlock or screen lock, you can approve transfers with it instead of typing your
        PIN. Your fingerprint and face never leave the device. Your PIN still works everywhere.
      </p>
      {message && <Notice tone="success">{message}</Notice>}
      {security.biometrics.length > 0 && (
        <ul className="device-list">
          {security.biometrics.map((d) => (
            <li key={d.id}>
              <div>
                <strong>{d.label}</strong>
                {onThisDevice.includes(d.id) && <span className="pill pill-good">This device</span>}
                <span className="sub">
                  Added {formatDate(d.createdAt)}
                  {d.lastUsedAt ? ` · last used ${formatDate(d.lastUsedAt)}` : ''}
                </span>
              </div>
              <button type="button" className="link-button" onClick={() => remove(d.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {supported === false && <p className="small">This browser or device can't check a fingerprint or face. You can still use your PIN.</p>}
      {supported && !security.pin.set && <p className="small">Set your transfer PIN first, then you can turn this on.</p>}
      {supported && security.pin.set && !thisDeviceOn && (
        <button type="button" className="button" onClick={() => (setMessage(null), setError(null), setAsking(true))} disabled={security.pin.locked}>
          Turn on for this device
        </button>
      )}
      <Dialog open={asking} onClose={() => setAsking(false)} title="Turn on fingerprint or face">
        <p>Enter your transfer PIN. Your device will then ask for your fingerprint, face or screen lock.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            turnOn();
          }}
          noValidate
        >
          <PinField label="Transfer PIN" value={pin} onChange={setPin} error={error} autoFocus />
          <div className="button-row">
            <button type="button" className="button button-quiet" onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button type="submit" className="button" disabled={busy}>
              {busy ? 'Waiting for your device…' : 'Continue'}
            </button>
          </div>
        </form>
      </Dialog>
      {!asking && error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}

export function ProfilePage() {
  const { signOut, refresh } = useAuth();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const profile = useQuery({ queryKey: ['profile'], queryFn: api.profile });
  const security = useQuery({ queryKey: ['security'], queryFn: api.security });
  const [returned] = useState(() => RETURNS[params.get('security') ?? '']);

  useEffect(() => {
    if (params.has('security')) setParams({}, { replace: true });
  }, [params, setParams]);

  const updateSecurity = (s: Security) => {
    client.setQueryData(['security'], s);
    refresh().catch(() => {});
  };

  return (
    <div className="narrow">
      <PageHeader title="Profile">
        <button type="button" className="button button-quiet" onClick={() => signOut()}>
          Sign out
        </button>
      </PageHeader>
      {returned && <Notice tone={returned.tone}>{returned.text}</Notice>}
      {profile.isPending ? (
        <Loading label="Loading your details" />
      ) : profile.isError ? (
        <ErrorNotice error={profile.error} retry={() => profile.refetch()} />
      ) : (
        <section className="panel form-panel">
          <h2>{profile.data.name}</h2>
          <dl className="summary-list">
            <div>
              <dt>Customer number</dt>
              <dd className="tnum">{profile.data.customerNo}</dd>
            </div>
            <div>
              <dt>Username</dt>
              <dd>{profile.data.username}</dd>
            </div>
            <div>
              <dt>Mobile number</dt>
              <dd className="tnum">{profile.data.mobile ?? 'Not on file'}</dd>
            </div>
            {profile.data.email && (
              <div>
                <dt>Email</dt>
                <dd>{profile.data.email}</dd>
              </div>
            )}
            <div>
              <dt>Branch</dt>
              <dd>{profile.data.branch}</dd>
            </div>
            <div>
              <dt>Customer since</dt>
              <dd>{formatDate(profile.data.memberSince)}</dd>
            </div>
          </dl>
          <div className="button-row button-row-start">
            <Link to="/kyc" className="button button-quiet">
              Account level and address
            </Link>
            <Link to="/managed" className="button button-quiet">
              Accounts you manage
            </Link>
            <InstallButton />
          </div>
          <p className="muted small">To change your name or phone number, visit your branch with a valid ID.</p>
        </section>
      )}
      <h2 className="section-title" id="security">
        Security
      </h2>
      {security.isPending ? (
        <Loading label="Loading your security settings" />
      ) : security.isError ? (
        <ErrorNotice error={security.error} retry={() => security.refetch()} />
      ) : (
        <>
          <PinSecurity security={security.data} onChange={updateSecurity} />
          <BiometricSecurity security={security.data} onChange={updateSecurity} />
          <SignInSecurity />
          {security.data.pin.set && <LimitControls />}
        </>
      )}
    </div>
  );
}

