// Accounts the customer operates for or with others: children, joint holders and companies.
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, newRequestId, type Instruction, type InstructionRequest, type ManagedAccount, type Person } from '../api';
import { Approve } from '../approve';
import { amountInput, formatDate, formatMoney, groupDigits, withCommas } from '../format';
import { Dialog, ErrorNotice, Field, Loading, Notice, PageHeader, SelectField, StatusPill } from '../ui';

type Open = 'child' | 'joint' | 'company' | null;
const asError = (e: unknown) => (e instanceof ApiError ? e : new ApiError(0, 'Something went wrong. Please try again.'));
const TONE = { pending: 'wait', executing: 'wait', executed: 'good', failed: 'bad', rejected: 'bad', expired: 'neutral' } as const;
const WORD = { pending: 'Waiting for approval', executing: 'Sending', executed: 'Paid', failed: 'Not sent', rejected: 'Rejected', expired: 'Expired' };

function ChildForm({ onDone }: { onDone: (m: string) => void }) {
  const [nin, setNin] = useState('');
  const [child, setChild] = useState<Person | null>(null);
  const [relationship, setRelationship] = useState('Mother');
  const [consent, setConsent] = useState(false);
  const look = useMutation({ mutationFn: () => api.childLookup(nin), onSuccess: (r) => setChild(r.person) });
  const open = useMutation({
    mutationFn: () => api.openChild({ nin, relationship, consent }),
    onSuccess: (r) => onDone(r.status === 'open' ? `The account is open: ${r.accountNo}.` : r.message)
  });
  const error = look.error ?? open.error;
  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (child) open.mutate();
        else look.mutate();
      }}
      noValidate
    >
      <Field label="Your child's NIN" inputMode="numeric" maxLength={11} value={nin} readOnly={!!child} onChange={(e) => setNin(e.target.value.replace(/\D/g, ''))} hint="Their name and date of birth are filled in from it." />
      {child && (
        <>
          <div className="locked-grid">
            <Field label="Name" value={[child.firstName, child.middleName, child.lastName].filter(Boolean).join(' ')} readOnly />
            <Field label="Date of birth" value={child.dateOfBirth ? formatDate(child.dateOfBirth, true) : ''} readOnly />
          </div>
          <SelectField label="You are their" value={relationship} onChange={setRelationship}>
            {['Mother', 'Father', 'Legal guardian'].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </SelectField>
          <label className="check">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>I am this child's parent or legal guardian and agree to the bank keeping their details.</span>
          </label>
        </>
      )}
      {error && <Notice tone="error">{asError(error).message}</Notice>}
      <button type="submit" className="button" disabled={look.isPending || open.isPending || (child ? !consent : nin.length !== 11)}>
        {look.isPending ? 'Checking…' : open.isPending ? 'Opening…' : child ? 'Open the account' : 'Check NIN'}
      </button>
    </form>
  );
}

function JointForm({ onDone }: { onDone: (m: string) => void }) {
  const [accountNo, setAccountNo] = useState('');
  const [lastName, setLastName] = useState('');
  const [rule, setRule] = useState<'either' | 'both'>('both');
  const send = useMutation({ mutationFn: () => api.inviteJoint({ accountNo, lastName, rule }), onSuccess: (r) => onDone(`We've invited ${r.to}. The account opens when they accept.`) });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate();
      }}
      noValidate
    >
      <p className="muted small">The other person must already bank with us.</p>
      <Field label="Their account number" inputMode="numeric" value={accountNo} onChange={(e) => setAccountNo(e.target.value.replace(/\D/g, ''))} />
      <Field label="Their surname" value={lastName} onChange={(e) => setLastName(e.target.value)} />
      <SelectField label="Who approves payments" value={rule} onChange={(v) => setRule(v as 'either' | 'both')}>
        <option value="both">Both of us, every time</option>
        <option value="either">Either of us</option>
      </SelectField>
      {send.isError && <Notice tone="error">{asError(send.error).message}</Notice>}
      <button type="submit" className="button" disabled={send.isPending || !accountNo || !lastName}>
        Send invitation
      </button>
    </form>
  );
}

function CompanyForm({ onDone }: { onDone: (m: string) => void }) {
  const [name, setName] = useState('');
  const [rcNumber, setRc] = useState('');
  const [businessLine, setLine] = useState('');
  const [people, setPeople] = useState<{ accountNo: string; lastName: string }[]>([]);
  const [need, setNeed] = useState('1');
  const total = people.length + 1;
  const count = Math.min(Number(need), total);
  const send = useMutation({
    mutationFn: () => api.applyCorporate({ company: { name, rcNumber, businessLine }, signatories: people, rule: { type: 'count', count } }),
    onSuccess: (r) => onDone(r.message)
  });
  const edit = (i: number, key: 'accountNo' | 'lastName', value: string) => setPeople((l) => l.map((p, n) => (n === i ? { ...p, [key]: value } : p)));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate();
      }}
      noValidate
    >
      <Field label="Registered company name" value={name} onChange={(e) => setName(e.target.value)} />
      <Field label="CAC registration number" value={rcNumber} onChange={(e) => setRc(e.target.value)} hint="Starts with RC, BN or IT." />
      <Field label="What the business does" value={businessLine} onChange={(e) => setLine(e.target.value)} />
      <h3>Other signatories</h3>
      {people.map((p, i) => (
        <div key={i} className="locked-grid">
          <Field label="Account number" inputMode="numeric" value={p.accountNo} onChange={(e) => edit(i, 'accountNo', e.target.value.replace(/\D/g, ''))} />
          <Field label="Surname" value={p.lastName} onChange={(e) => edit(i, 'lastName', e.target.value)} />
        </div>
      ))}
      {people.length < 5 && (
        <button type="button" className="link-button" onClick={() => setPeople((l) => [...l, { accountNo: '', lastName: '' }])}>
          Add a signatory
        </button>
      )}
      <SelectField label="Approvals needed for each payment" value={String(count)} onChange={setNeed}>
        {Array.from({ length: total }, (_, i) => (
          <option key={i} value={i + 1}>
            {i + 1} of {total}
          </option>
        ))}
      </SelectField>
      <p className="muted small">Bring the CAC certificate, status report and board resolution to your branch. The account opens after they are checked.</p>
      {send.isError && <Notice tone="error">{asError(send.error).message}</Notice>}
      <button type="submit" className="button" disabled={send.isPending || !name || !rcNumber}>
        Apply
      </button>
    </form>
  );
}

function PayFrom({ account, onDone }: { account: ManagedAccount; onDone: (m: string) => void }) {
  const banks = useQuery({ queryKey: ['banks'], queryFn: api.banks, staleTime: 3_600_000 });
  const [bankCode, setBank] = useState('');
  const [accountNumber, setNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [review, setReview] = useState<{ request: InstructionRequest; name: string; bank: string } | null>(null);
  const code = bankCode || banks.data?.banks[0]?.code || '';
  const check = useMutation({
    mutationFn: () => api.nameEnquiry(code, accountNumber),
    onSuccess: (p) =>
      setReview({ name: p.accountName, bank: p.bankName, request: { requestId: newRequestId(), kind: 'instruction', fromAccountId: account.accountId, bankCode: code, accountNumber, amount, narration } })
  });
  if (review) {
    return (
      <>
        <p>
          Pay <strong>{formatMoney(Number(review.request.amount))}</strong> to <strong>{review.name}</strong> ({review.bank}, {review.request.accountNumber}).
        </p>
        <Approve
          label="Approve"
          what="payment"
          amount={Number(review.request.amount)}
          submit={(a) => api.instruct(review.request, a)}
          challenge={() => api.challenge(review.request)}
          onDone={(i: Instruction) => onDone(i.status === 'executed' ? 'Payment made.' : i.status === 'failed' ? (i.result?.message ?? 'The payment was not made.') : 'Approved. We have asked the other signatories.')}
        />
      </>
    );
  }
  if (banks.isPending) return <Loading />;
  if (banks.isError) return <ErrorNotice error={banks.error} />;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        check.mutate();
      }}
      noValidate
    >
      <SelectField label="Bank" value={code} onChange={setBank}>
        {banks.data.banks.map((b) => (
          <option key={b.code} value={b.code}>
            {b.name}
          </option>
        ))}
      </SelectField>
      <Field label="Account number" inputMode="numeric" maxLength={12} value={accountNumber} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))} />
      <Field label="Amount" prefix="₦" inputMode="decimal" value={withCommas(amount)} onChange={(e) => setAmount(amountInput(e.target.value))} hint={account.available !== null ? `${formatMoney(account.available)} available` : undefined} />
      <Field label="Description" maxLength={100} value={narration} onChange={(e) => setNarration(e.target.value)} />
      {check.isError && <Notice tone="error">{asError(check.error).message}</Notice>}
      <button type="submit" className="button" disabled={check.isPending || !accountNumber || !Number(amount)}>
        {check.isPending ? 'Checking the name…' : 'Continue'}
      </button>
    </form>
  );
}

export function ManagedPage() {
  const client = useQueryClient();
  const q = useQuery({ queryKey: ['managed'], queryFn: api.managed });
  const [open, setOpen] = useState<Open>(null);
  const [paying, setPaying] = useState<ManagedAccount | null>(null);
  const [approving, setApproving] = useState<{ instruction: Instruction; requestId: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const done = (m: string) => {
    setMessage(m);
    setError(null);
    setOpen(null);
    setPaying(null);
    setApproving(null);
    client.invalidateQueries({ queryKey: ['managed'] });
    client.invalidateQueries({ queryKey: ['overview'] });
  };
  const act = (work: Promise<unknown>, m: string) => work.then(() => done(m), (e) => setError(asError(e).message));

  if (q.isPending) return <Loading label="Loading accounts you manage" />;
  if (q.isError) return <ErrorNotice error={q.error} retry={() => q.refetch()} />;
  const { accounts, instructions, invitations } = q.data;
  const incoming = invitations.filter((i) => i.incoming && i.status === 'pending');
  return (
    <div>
      <PageHeader title="Accounts you manage" back={{ to: '/', label: 'Home' }} />
      {message && <Notice tone="success">{message}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {incoming.map((i) => (
        <section key={i.id} className="panel form-panel">
          <p>
            <strong>{i.from}</strong> invites you to open a joint account ({i.rule}). The invitation ends {formatDate(i.expiresAt.slice(0, 10))}.
          </p>
          <div className="button-row button-row-start">
            <button type="button" className="button" onClick={() => act(api.answerJoint(i.id, true), 'The joint account is open.')}>
              Accept
            </button>
            <button type="button" className="button button-quiet" onClick={() => act(api.answerJoint(i.id, false), 'Invitation declined.')}>
              Decline
            </button>
          </div>
        </section>
      ))}
      {accounts.length === 0 ? (
        <Notice>You don't manage any other accounts yet.</Notice>
      ) : (
        <ul className="list panel">
          {accounts.map((a) => (
            <li key={a.accountId}>
              <div className="list-row">
                <div className="list-main">
                  <span className="list-title">{a.name}</span>
                  <span className="list-meta">
                    {groupDigits(a.accountNo ?? '')} · {a.rule}
                    {a.until ? ` · until ${formatDate(a.until)}` : ''}
                  </span>
                </div>
                <div className="list-side">
                  <span className="list-amount">{a.balance === null ? '' : formatMoney(a.balance)}</span>
                  <button type="button" className="button button-small" disabled={!a.active} onClick={() => (setMessage(null), setPaying(a))}>
                    Pay
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {instructions.length > 0 && (
        <section className="section">
          <h2>Payments</h2>
          <ul className="list panel">
            {instructions.map((i) => (
              <li key={i.id}>
                <div className="list-row">
                  <div className="list-main">
                    <span className="list-title">
                      {formatMoney(i.amount)} to {i.to.accountName}
                    </span>
                    <span className="list-meta">
                      {i.accountName} · {i.createdBy} · {formatDate(i.createdAt.slice(0, 10))}
                      {i.result?.message ? ` · ${i.result.message}` : ''}
                    </span>
                  </div>
                  <div className="list-side">
                    <StatusPill tone={TONE[i.status]}>{WORD[i.status]}</StatusPill>
                    {i.canApprove && (
                      <span className="button-row">
                        <button type="button" className="button button-small" onClick={() => setApproving({ instruction: i, requestId: newRequestId() })}>
                          Approve
                        </button>
                        <button type="button" className="link-button" onClick={() => act(api.rejectInstruction(i.id), 'Payment rejected.')}>
                          Reject
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="section">
        <h2>Open another account</h2>
        <div className="button-row button-row-start">
          <button type="button" className="button button-quiet" onClick={() => setOpen('child')}>
            For my child
          </button>
          <button type="button" className="button button-quiet" onClick={() => setOpen('joint')}>
            Joint account
          </button>
          <button type="button" className="button button-quiet" onClick={() => setOpen('company')}>
            For my company
          </button>
        </div>
      </section>
      <Dialog open={!!open} onClose={() => setOpen(null)} title={open === 'child' ? "Open a child's account" : open === 'joint' ? 'Open a joint account' : 'Open a company account'}>
        {open === 'child' && <ChildForm onDone={done} />}
        {open === 'joint' && <JointForm onDone={done} />}
        {open === 'company' && <CompanyForm onDone={done} />}
      </Dialog>
      <Dialog open={!!paying} onClose={() => setPaying(null)} title={`Pay from ${paying?.name ?? ''}`}>
        {paying && <PayFrom key={paying.accountId} account={paying} onDone={done} />}
      </Dialog>
      <Dialog open={!!approving} onClose={() => setApproving(null)} title="Approve this payment">
        {approving && (
          <Approve
            label={`Approve ${formatMoney(approving.instruction.amount)}`}
            what="payment"
            amount={approving.instruction.amount}
            submit={(a) => api.approveInstruction({ requestId: approving.requestId, kind: 'approve', instructionId: approving.instruction.id }, a)}
            challenge={() => api.challenge({ requestId: approving.requestId, kind: 'approve', instructionId: approving.instruction.id })}
            onDone={(i: Instruction) => done(i.status === 'executed' ? 'Payment made.' : i.status === 'failed' ? (i.result?.message ?? 'The payment was not made.') : 'Approved.')}
          />
        )}
      </Dialog>
    </div>
  );
}
