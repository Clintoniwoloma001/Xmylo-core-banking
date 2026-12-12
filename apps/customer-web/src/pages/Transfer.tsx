import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, newRequestId, type Approval, type Receipt, type Security, type TransferRequest } from '../api';
import { useAuth } from '../App';
import { amountInput, formatDate, formatMoney, groupDigits, withCommas } from '../format';
import { PIN_LENGTH, PinField, SetPinForm } from '../security';
import { ErrorNotice, Field, Loading, Money, Notice, PageHeader, SelectField } from '../ui';
import { approveWithDevice, biometricProblem, biometricsSupported, deviceKeys } from '../webauthn';

type Step = 'details' | 'review' | 'done';
type Kind = 'own' | 'beneficiary';

function ReceiptView({ receipt, onAgain }: { receipt: Receipt; onAgain: () => void }) {
  return (
    <section className="result-card receipt" aria-labelledby="receipt-heading">
      <span className="result-icon" aria-hidden="true">
        ✓
      </span>
      <h1 id="receipt-heading">{receipt.toKind === 'loan' ? 'Repayment made' : 'Money sent'}</h1>
      <Money amount={receipt.amount} currency={receipt.currency} className="result-amount" />
      <dl className="summary-list">
        <div>
          <dt>To</dt>
          <dd>
            {receipt.to.name}
            {receipt.to.holder && receipt.to.holder !== receipt.to.name ? ` (${receipt.to.holder})` : ''}
            <span className="sub tnum">{groupDigits(receipt.to.accountNo)}</span>
          </dd>
        </div>
        <div>
          <dt>From</dt>
          <dd>
            {receipt.from.name}
            <span className="sub tnum">{groupDigits(receipt.from.accountNo)}</span>
          </dd>
        </div>
        {receipt.narration && (
          <div>
            <dt>Description</dt>
            <dd>{receipt.narration}</dd>
          </div>
        )}
        <div>
          <dt>Date</dt>
          <dd>{formatDate(receipt.date, true)}</dd>
        </div>
        <div>
          <dt>Reference</dt>
          <dd className="tnum">XMY-{receipt.reference}</dd>
        </div>
      </dl>
      <div className="button-row no-print">
        <button type="button" className="button button-quiet" onClick={() => window.print()}>
          Print receipt
        </button>
        <button type="button" className="button button-quiet" onClick={onAgain}>
          Make another transfer
        </button>
        <Link to="/" className="button">
          Done
        </Link>
      </div>
    </section>
  );
}

/**
 * The last step: every transfer is approved with the transfer PIN, or with the fingerprint / face of a
 * device the customer set up. Customers without a PIN set one here first.
 */
function Approve({ request, label, onSent }: { request: TransferRequest; label: string; onSent: (r: Receipt) => void }) {
  const { session, refresh } = useAuth();
  const client = useQueryClient();
  const username = session?.customer.username ?? '';
  const security = useQuery({ queryKey: ['security'], queryFn: api.security });
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const [canUseDevice, setCanUseDevice] = useState(false);
  const [waiting, setWaiting] = useState(false);

  const send = useMutation({
    mutationFn: (approval: Approval) => api.transfer(request, approval),
    onSuccess: onSent,
    onError: (error) => {
      setPin('');
      const e = error instanceof ApiError ? error : new ApiError(0, 'Something went wrong. Please try again.');
      if (e.code === 'PIN_WRONG') setPinError(e.message);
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
        <p className="muted">You need a {PIN_LENGTH}-digit PIN to send money. You'll use it to approve every transfer.</p>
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
      const options = await api.transferChallenge(request);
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
      <PinField
        label="Transfer PIN"
        value={pin}
        onChange={setPin}
        error={pinError}
        hint={`Enter your ${PIN_LENGTH}-digit PIN to approve this transfer.`}
        autoFocus
      />
      {problem && (
        <Notice tone="error">
          {problem.message}
          {problem.code === 'PIN_LOCKED' && (
            <>
              {' '}
              <Link to="/profile#security">Reset your PIN</Link>
            </>
          )}
        </Notice>
      )}
      <div className="button-row">
        <button type="submit" className="button" disabled={busy}>
          {send.isPending ? 'Sending…' : label}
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

export function TransferPage() {
  const [params] = useSearchParams();
  const client = useQueryClient();
  const options = useQuery({ queryKey: ['transfer-options'], queryFn: api.transferOptions });
  const [step, setStep] = useState<Step>('details');
  const [kind, setKind] = useState<Kind>('own');
  const [fromId, setFromId] = useState('');
  const [toKey, setToKey] = useState('');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [request, setRequest] = useState<TransferRequest | null>(null);

  // Pre-select from the link that opened the page (?from=3, ?to=loan-1, ?beneficiary=<saved beneficiary id>).
  useEffect(() => {
    const data = options.data;
    if (!data) return;
    const from = params.get('from');
    const first = data.from[0];
    setFromId(from && data.from.some((a) => String(a.id) === from) ? from : first ? String(first.id) : '');
    const to = params.get('to');
    const beneficiary = params.get('beneficiary');
    const saved = beneficiary ? data.beneficiaries.find((b) => String(b.id) === beneficiary) : undefined;
    if (saved) {
      setKind('beneficiary');
      setToKey(String(saved.accountId));
    } else if (to && data.own.some((a) => `${a.kind}-${a.id}` === to)) {
      setKind('own');
      setToKey(to);
    }
    // Only on first load of the options.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.data]);

  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const sent = (r: Receipt) => {
    setReceipt(r);
    setStep('done');
    client.invalidateQueries({ queryKey: ['overview'] });
    client.invalidateQueries({ queryKey: ['savings'] });
    client.invalidateQueries({ queryKey: ['loan'] });
    client.invalidateQueries({ queryKey: ['transfer-options'] });
  };

  const data = options.data;
  const from = useMemo(() => data?.from.find((a) => String(a.id) === fromId) ?? null, [data, fromId]);
  const ownTargets = useMemo(() => (data?.own ?? []).filter((a) => !(a.kind === 'savings' && String(a.id) === fromId)), [data, fromId]);
  const ownTarget = ownTargets.find((a) => `${a.kind}-${a.id}` === toKey) ?? null;
  const beneficiary = data?.beneficiaries.find((b) => String(b.accountId) === toKey) ?? null;

  if (options.isPending) return <Loading label="Loading your accounts" />;
  if (options.isError) return <ErrorNotice error={options.error} retry={() => options.refetch()} />;
  if (!data) return null;

  if (step === 'done' && receipt) {
    return (
      <div className="narrow">
        <ReceiptView
          receipt={receipt}
          onAgain={() => {
            setReceipt(null);
            setAmount('');
            setNarration('');
            setRequest(null);
            setStep('details');
          }}
        />
      </div>
    );
  }

  if (data.from.length === 0) {
    return (
      <div className="narrow">
        <PageHeader title="Transfer money" />
        <Notice>You need an active savings account to send money. Your branch can open one for you.</Notice>
      </div>
    );
  }

  function review(e: FormEvent) {
    e.preventDefault();
    const next: Record<string, string> = {};
    const value = Number(amount || 0);
    if (!from) next.from = 'Choose an account to pay from.';
    if (kind === 'own' && !ownTarget) next.to = 'Choose an account to pay into.';
    if (kind === 'beneficiary' && !beneficiary) next.to = 'Choose a beneficiary.';
    if (!amount || !(value > 0)) next.amount = 'Enter an amount.';
    else if (from && value > from.balance) next.amount = `That is more than the ${formatMoney(from.balance)} in this account.`;
    else if (kind === 'beneficiary' && beneficiary?.transferLimit && value > beneficiary.transferLimit) {
      next.amount = `Your limit for ${beneficiary.name} is ${formatMoney(beneficiary.transferLimit)} per transfer.`;
    } else if (kind === 'own' && ownTarget?.kind === 'loan' && value > ownTarget.balance) {
      next.amount = `You only owe ${formatMoney(ownTarget.balance)} on this loan.`;
    }
    setErrors(next);
    if (Object.keys(next).length) return;
    setRequest({
      requestId: newRequestId(),
      kind,
      fromAccountId: from!.id,
      toAccountId: kind === 'own' ? ownTarget!.id : beneficiary!.accountId,
      toKind: kind === 'own' ? ownTarget!.kind : 'savings',
      amount,
      narration: narration.trim()
    });
    setStep('review');
  }

  if (step === 'review' && request && from) {
    return (
      <div className="narrow">
        <PageHeader title="Check and confirm" />
        <section className="panel form-panel review" aria-live="polite">
          <p className="review-amount">
            <Money amount={Number(request.amount)} />
          </p>
          <dl className="summary-list">
            <div>
              <dt>To</dt>
              <dd>
                {kind === 'own' ? ownTarget?.product : beneficiary?.name}
                {kind === 'beneficiary' && beneficiary?.holder ? ` (${beneficiary.holder})` : ''}
                <span className="sub tnum">{groupDigits(kind === 'own' ? ownTarget!.accountNo : beneficiary!.accountNo)}</span>
              </dd>
            </div>
            <div>
              <dt>From</dt>
              <dd>
                {from.product}
                <span className="sub tnum">{groupDigits(from.accountNo)}</span>
              </dd>
            </div>
            <div>
              <dt>Balance after</dt>
              <dd>
                <Money amount={from.balance - Number(request.amount)} />
              </dd>
            </div>
            {request.narration && (
              <div>
                <dt>Description</dt>
                <dd>{request.narration}</dd>
              </div>
            )}
            <div>
              <dt>When</dt>
              <dd>Now</dd>
            </div>
          </dl>
          {kind === 'beneficiary' && <p className="muted small">Transfers to other customers cannot be reversed from internet banking. Check the name and account number.</p>}
          <button type="button" className="link-button" onClick={() => setStep('details')}>
            Edit details
          </button>
          <Approve
            request={request}
            label={`${ownTarget?.kind === 'loan' && kind === 'own' ? 'Repay' : 'Send'} ${formatMoney(Number(request.amount))}`}
            onSent={sent}
          />
        </section>
      </div>
    );
  }

  return (
    <div className="narrow">
      <PageHeader title="Transfer money" />
      <form className="panel form-panel" onSubmit={review} noValidate>
        <SelectField label="From" value={fromId} onChange={(v) => setFromId(v)} error={errors.from}>
          {data.from.map((a) => (
            <option key={a.id} value={a.id}>
              {a.product} · {a.accountNo.slice(-4)} · {formatMoney(a.balance, a.currency)}
            </option>
          ))}
        </SelectField>

        <fieldset className="fieldset">
          <legend>To</legend>
          <div className="segmented" role="group" aria-label="Send to">
            <button type="button" aria-pressed={kind === 'own'} onClick={() => (setKind('own'), setToKey(''))}>
              My accounts
            </button>
            <button type="button" aria-pressed={kind === 'beneficiary'} onClick={() => (setKind('beneficiary'), setToKey(''))}>
              A beneficiary
            </button>
          </div>
          {kind === 'own' ? (
            ownTargets.length === 0 ? (
              <p className="muted">You have no other account to pay into.</p>
            ) : (
              <SelectField label="Account" value={toKey} onChange={setToKey} error={errors.to}>
                <option value="">Choose an account</option>
                {ownTargets.map((a) => (
                  <option key={`${a.kind}-${a.id}`} value={`${a.kind}-${a.id}`}>
                    {a.kind === 'loan' ? `Repay loan: ${a.product} (owing ${formatMoney(a.balance, a.currency)})` : `${a.product} · ${a.accountNo.slice(-4)}`}
                  </option>
                ))}
              </SelectField>
            )
          ) : data.beneficiaries.length === 0 ? (
            <Notice>
              You have no saved beneficiaries. <Link to="/beneficiaries">Add one</Link> first, then come back.
            </Notice>
          ) : (
            <SelectField
              label="Beneficiary"
              value={toKey}
              onChange={setToKey}
              error={errors.to}
              hint={<Link to="/beneficiaries">Manage beneficiaries</Link>}
            >
              <option value="">Choose a beneficiary</option>
              {data.beneficiaries.map((b) => (
                <option key={b.id} value={b.accountId}>
                  {b.name} · {b.holder} · {b.accountNo}
                </option>
              ))}
            </SelectField>
          )}
        </fieldset>

        <Field
          label="Amount"
          prefix="₦"
          inputMode="decimal"
          autoComplete="off"
          value={withCommas(amount)}
          onChange={(e) => setAmount(amountInput(e.target.value))}
          error={errors.amount}
          hint={
            kind === 'own' && ownTarget?.kind === 'loan' ? (
              <button type="button" className="link-button" onClick={() => setAmount(ownTarget.balance.toFixed(2))}>
                Pay off in full: {formatMoney(ownTarget.balance)}
              </button>
            ) : kind === 'beneficiary' && beneficiary?.transferLimit ? (
              `Limit ${formatMoney(beneficiary.transferLimit)} per transfer`
            ) : from ? (
              `Available ${formatMoney(from.balance, from.currency)}`
            ) : undefined
          }
        />
        <Field label="Description (optional)" maxLength={100} value={narration} onChange={(e) => setNarration(e.target.value)} placeholder="e.g. Stock for the shop" />
        <button type="submit" className="button button-block">
          Continue
        </button>
      </form>
    </div>
  );
}
