import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, newRequestId, type PaymentReceipt, type PaymentRequest, type Receipt, type TransferRequest } from '../api';
import { Approve } from '../approve';
import { amountInput, formatDate, formatMoney, groupDigits, withCommas } from '../format';
import { PaymentReceiptView, RecentPayments } from '../payments';
import { ErrorNotice, Field, Loading, Money, Notice, PageHeader, SelectField } from '../ui';

type Step = 'details' | 'review' | 'done';
type Kind = 'own' | 'beneficiary' | 'external';

/** Looks up who owns an account at another bank as soon as the bank and a 10-digit number are in. */
function useNameEnquiry(bankCode: string, accountNumber: string) {
  const ready = !!bankCode && /^\d{10}$/.test(accountNumber);
  return useQuery({
    queryKey: ['name-enquiry', bankCode, accountNumber],
    queryFn: () => api.nameEnquiry(bankCode, accountNumber),
    enabled: ready,
    staleTime: 10 * 60_000,
    retry: false
  });
}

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
  const [payment, setPayment] = useState<PaymentRequest | null>(null);
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [fee, setFee] = useState<number | null>(null);
  const [paid, setPaid] = useState<PaymentReceipt | null>(null);
  const banks = useQuery({ queryKey: ['banks'], queryFn: api.banks, staleTime: 3_600_000, enabled: kind === 'external' });
  const payee = useNameEnquiry(bankCode, accountNumber);

  // Pre-select from the link that opened the page (?from=3, ?to=loan-1, ?beneficiary=<saved beneficiary id>).
  useEffect(() => {
    const data = options.data;
    if (!data) return;
    const from = params.get('from');
    const first = data.from[0];
    setFromId(from && data.from.some((a) => String(a.id) === from) ? from : first ? String(first.id) : '');
    const to = params.get('to');
    const beneficiary = params.get('beneficiary');
    if (params.get('kind') === 'external') setKind('external');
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

  if (step === 'done' && paid) {
    return (
      <div className="narrow">
        <PaymentReceiptView
          receipt={paid}
          againLabel="Make another transfer"
          onAgain={() => {
            setPaid(null);
            setAmount('');
            setNarration('');
            setPayment(null);
            setStep('details');
          }}
        />
      </div>
    );
  }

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

  async function review(e: FormEvent) {
    e.preventDefault();
    const next: Record<string, string> = {};
    const value = Number(amount || 0);
    if (!from) next.from = 'Choose an account to pay from.';
    if (kind === 'external') {
      if (!bankCode) next.bank = 'Choose the bank.';
      if (!/^\d{10}$/.test(accountNumber)) next.accountNumber = 'Account numbers have 10 digits.';
      else if (payee.isError) next.accountNumber = payee.error instanceof ApiError ? payee.error.message : "We couldn't confirm this account.";
      else if (!payee.data) next.accountNumber = 'Wait for the account name to show.';
      if (!amount || !(value > 0)) next.amount = 'Enter an amount.';
      setErrors(next);
      if (Object.keys(next).length) return;
      try {
        const f = await api.fee('transfer', amount);
        if (from && value + f.total > from.balance) {
          setErrors({ amount: `With the ${formatMoney(f.total)} fee you need ${formatMoney(value + f.total)}; this account has ${formatMoney(from.balance)}.` });
          return;
        }
        setFee(f.total);
      } catch {
        setFee(null);
      }
      setPayment({ requestId: newRequestId(), kind: 'external', fromAccountId: from!.id, bankCode, accountNumber, amount, narration: narration.trim() });
      setStep('review');
      return;
    }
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

  if (step === 'review' && payment && payment.kind === 'external' && from && payee.data) {
    const total = Number(payment.amount) + (fee ?? 0);
    return (
      <div className="narrow">
        <PageHeader title="Check and confirm" />
        <section className="panel form-panel review" aria-live="polite">
          <p className="review-amount">
            <Money amount={Number(payment.amount)} />
          </p>
          <dl className="summary-list">
            <div>
              <dt>To</dt>
              <dd>
                {payee.data.accountName}
                <span className="sub tnum">
                  {payee.data.bankName} · {groupDigits(payment.accountNumber)}
                </span>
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
              <dt>Fee</dt>
              <dd>{fee === null ? 'Shown on your receipt' : `${formatMoney(fee)} (incl. 7.5% VAT)`}</dd>
            </div>
            <div className="summary-total">
              <dt>Total</dt>
              <dd>
                <Money amount={total} />
              </dd>
            </div>
            {payment.narration && (
              <div>
                <dt>Description</dt>
                <dd>{payment.narration}</dd>
              </div>
            )}
          </dl>
          <p className="muted small">Money sent to another bank can't be called back. Check the name: it comes from the receiving bank.</p>
          <button type="button" className="link-button" onClick={() => setStep('details')}>
            Edit details
          </button>
          <Approve
            label={`Send ${formatMoney(Number(payment.amount))}`}
            amount={Number(payment.amount)}
            submit={(approval) => api.pay(payment, approval)}
            challenge={() => api.challenge(payment)}
            onDone={(r: PaymentReceipt) => {
              setPaid(r);
              setStep('done');
              client.invalidateQueries({ queryKey: ['overview'] });
              client.invalidateQueries({ queryKey: ['transfer-options'] });
              client.invalidateQueries({ queryKey: ['payments'] });
            }}
          />
        </section>
      </div>
    );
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
            label={`${ownTarget?.kind === 'loan' && kind === 'own' ? 'Repay' : 'Send'} ${formatMoney(Number(request.amount))}`}
            amount={Number(request.amount)}
            submit={(approval) => api.transfer(request, approval)}
            challenge={() => api.challenge(request)}
            onDone={sent}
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
            <button type="button" aria-pressed={kind === 'external'} onClick={() => (setKind('external'), setToKey(''))}>
              Another bank
            </button>
          </div>
          {kind === 'external' ? (
            banks.isPending ? (
              <Loading label="Loading banks" />
            ) : banks.isError ? (
              <ErrorNotice error={banks.error} retry={() => banks.refetch()} />
            ) : (
              <>
                {banks.data.simulated && <Notice tone="warning">Test mode: transfers to other banks are simulated and no money leaves the bank.</Notice>}
                <SelectField label="Bank" value={bankCode} onChange={setBankCode} error={errors.bank}>
                  <option value="">Choose the bank</option>
                  {banks.data.banks.filter((b) => !b.own).map((b) => (
                    <option key={b.code} value={b.code}>
                      {b.name}
                    </option>
                  ))}
                </SelectField>
                <Field
                  label="Account number"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={10}
                  value={accountNumber}
                  onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
                  error={errors.accountNumber ?? (payee.isError ? (payee.error instanceof ApiError ? payee.error.message : "We couldn't confirm this account.") : null)}
                  hint={
                    payee.isFetching ? (
                      'Checking the account name…'
                    ) : payee.data ? (
                      <strong className="payee-name">✓ {payee.data.accountName}</strong>
                    ) : (
                      'The account name shows here once the bank confirms it.'
                    )
                  }
                />
              </>
            )
          ) : kind === 'own' ? (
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
            ) : kind === 'external' ? (
              'A fee of ₦10 to ₦50 plus VAT applies, shown before you approve.'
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
      {kind === 'external' && <RecentPayments kind="transfer" />}
    </div>
  );
}
