// The last step of every payment: the transfer PIN, or the fingerprint / face of a device the customer set
// up. Customers without a PIN set one here first. The server checks the approval against these exact details.
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Approval, type RequestOptions, type Security } from './api';
import { useAuth } from './App';
import { PIN_LENGTH, PinField, SetPinForm } from './security';
import { Selfie } from './selfie';
import { ErrorNotice, Loading, Notice } from './ui';
import { approveWithDevice, biometricProblem, biometricsSupported, deviceKeys } from './webauthn';

export function Approve<T>({
  label,
  submit,
  challenge,
  onDone,
  what = 'transfer',
  amount = 0
}: {
  label: string;
  submit: (approval: Approval) => Promise<T>;
  challenge: () => Promise<RequestOptions>;
  onDone: (result: T) => void;
  what?: string;
  /** The selfie check for large payments covers up to this amount. */
  amount?: number;
}) {
  const { session, refresh } = useAuth();
  const client = useQueryClient();
  const username = session?.customer.username ?? '';
  const security = useQuery({ queryKey: ['security'], queryFn: api.security });
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const [canUseDevice, setCanUseDevice] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [needSelfie, setNeedSelfie] = useState(false);
  const [selfieId, setSelfieId] = useState<string | undefined>();

  const send = useMutation({
    mutationFn: (approval: Approval) => submit({ ...approval, livenessId: selfieId }),
    onSuccess: onDone,
    onError: (error) => {
      setPin('');
      const e = error instanceof ApiError ? error : new ApiError(0, 'Something went wrong. Please try again.');
      if (e.code === 'LIVENESS_REQUIRED') {
        setSelfieId(undefined);
        setNeedSelfie(true);
      } else if (e.code === 'PIN_WRONG') setPinError(e.message);
      else setProblem(e);
      if (e.code === 'PIN_LOCKED' || e.code === 'PIN_REQUIRED') client.invalidateQueries({ queryKey: ['security'] });
    }
  });

  const keys = security.data?.biometrics.map((d) => d.id) ?? [];
  useEffect(() => {
    const mine = deviceKeys(username).filter((id) => keys.includes(id));
    if (!mine.length) return setCanUseDevice(false);
    biometricsSupported().then(setCanUseDevice);
    // keys is derived from the query data
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, security.data]);

  if (security.isPending) return <Loading label="Checking your PIN" />;
  if (security.isError) return <ErrorNotice error={security.error} retry={() => security.refetch()} />;
  const status = security.data.pin;
  const busy = send.isPending || waiting;

  if (!status.set) {
    return (
      <div className="approve">
        <h2>Set up your transfer PIN</h2>
        <p className="muted">You need a {PIN_LENGTH}-digit PIN to move money. You'll use it to approve every {what}.</p>
        <SetPinForm
          mode="first"
          submitLabel="Save PIN and continue"
          onDone={(s: Security) => {
            client.setQueryData(['security'], s);
            refresh().catch(() => {});
          }}
        />
      </div>
    );
  }
  if (status.locked) {
    return (
      <Notice tone="error">
        Your transfer PIN is locked after too many wrong tries. <Link to="/profile#security">Reset it in your profile</Link>, then come back.
      </Notice>
    );
  }

  if (needSelfie) {
    return (
      <div className="approve">
        <h2>Quick selfie check</h2>
        <p className="muted">For your safety, large payments need a live selfie. Nothing has been sent yet.</p>
        <Selfie
          what="record"
          onPicture={async (image) => {
            const r = await api.selfie(image, amount);
            setSelfieId(r.livenessId);
            setNeedSelfie(false);
          }}
        />
      </div>
    );
  }

  function withPin(e: FormEvent) {
    e.preventDefault();
    setProblem(null);
    if (pin.length !== PIN_LENGTH) return setPinError(`Enter your ${PIN_LENGTH}-digit transfer PIN.`);
    setPinError(null);
    send.mutate({ method: 'pin', pin });
  }

  async function withDevice() {
    setProblem(null);
    setPinError(null);
    setWaiting(true);
    try {
      const options = await challenge();
      const credential = await approveWithDevice(options, deviceKeys(username));
      send.mutate({ method: 'biometric', credential });
    } catch (err) {
      if (err instanceof ApiError) setProblem(err);
      else {
        const why = biometricProblem(err);
        if (why) setProblem(new ApiError(0, why));
      }
    } finally {
      setWaiting(false);
    }
  }

  return (
    <form className="approve" onSubmit={withPin} noValidate>
      {selfieId && <Notice tone="success">Selfie confirmed. Approve once more to finish.</Notice>}
      <PinField label="Transfer PIN" value={pin} onChange={setPin} error={pinError} hint={`Enter your ${PIN_LENGTH}-digit PIN to approve this ${what}.`} autoFocus />
      {problem && (
        <Notice tone="error">
          {problem.message}
          {problem.code === 'PIN_LOCKED' && (
            <>
              {' '}
              <Link to="/profile#security">Reset your PIN</Link>
            </>
          )}
          {/(LIMIT|KYC)/.test(problem.code ?? '') && (
            <>
              {' '}
              <Link to="/kyc">Raise your limits</Link>
            </>
          )}
        </Notice>
      )}
      <div className="button-row">
        <button type="submit" className="button" disabled={busy}>
          {send.isPending ? 'Working…' : label}
        </button>
      </div>
      {canUseDevice && (
        <>
          <p className="or-divider">
            <span>or</span>
          </p>
          <button type="button" className="button button-quiet button-block" onClick={withDevice} disabled={busy}>
            {waiting ? 'Waiting for your device…' : 'Approve with fingerprint or face'}
          </button>
        </>
      )}
    </form>
  );
}
