// The customer's KYC tier, what it allows, and what to add to move up a tier.
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, readUpload, type Kyc, type KycSubmission } from '../api';
import { formatMoney } from '../format';
import { ErrorNotice, Field, Loading, Notice, PageHeader, SelectField, StatusPill } from '../ui';

const PROOFS = ['Utility bill', 'Bank statement', 'Tenancy agreement', 'Tax receipt'];

function FileField({ label, file, onPick, error }: { label: string; file: File | null; onPick: (f: File | null) => void; error?: string | null }) {
  return (
    <Field label={label} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => onPick(e.target.files?.[0] ?? null)} hint={file ? file.name : 'A clear photo or a PDF, up to 3 MB.'} error={error} />
  );
}

function Step({ title, done, children }: { title: string; done: boolean; children?: ReactNode }) {
  return (
    <section className="panel form-panel">
      <div className="section-head">
        <h2>{title}</h2>
        <StatusPill tone={done ? 'good' : 'wait'}>{done ? 'On file' : 'Needed'}</StatusPill>
      </div>
      {children}
    </section>
  );
}

export function KycPage() {
  const client = useQueryClient();
  const q = useQuery({ queryKey: ['kyc'], queryFn: api.kyc });
  const [v, setV] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<{ id: File | null; proof: File | null }>({ id: null, proof: null });
  const [saved, setSaved] = useState<string | null>(null);
  const [editAddress, setEditAddress] = useState(false);
  const set = (key: string) => (value: string) => setV((x) => ({ ...x, [key]: value }));
  const send = useMutation({
    mutationFn: (build: () => Promise<KycSubmission>) => build().then(api.submitKyc),
    onSuccess: (r) => {
      client.setQueryData<Kyc>(['kyc'], r);
      client.invalidateQueries({ queryKey: ['overview'] });
      setEditAddress(false);
      setSaved(r.upgraded ? `Your account is now ${r.tier}.` : 'Saved. We will check it and update your tier.');
    }
  });
  const problem = send.error instanceof ApiError ? send.error : null;
  const at = (field: string) => (problem?.field === field ? problem.message : null);
  const submit = (build: () => Promise<KycSubmission>) => (e: FormEvent) => {
    e.preventDefault();
    setSaved(null);
    send.mutate(build);
  };
  const file = (f: File | null) => (f ? readUpload(f) : Promise.reject(new ApiError(0, 'Choose the file to upload.', 'file')));

  if (q.isPending) return <Loading label="Loading your account level" />;
  if (q.isError) return <ErrorNotice error={q.error} retry={() => q.refetch()} />;
  const k = q.data;
  const save = (
    <button type="submit" className="button" disabled={send.isPending}>
      {send.isPending ? 'Checking…' : 'Save'}
    </button>
  );
  const limits: [string, string][] = [
    ['Each transfer', formatMoney(k.limits.perTransfer)],
    ['Each day', formatMoney(k.limits.daily)],
    ['Most you can hold', k.limits.maxBalance ? formatMoney(k.limits.maxBalance) : 'No limit']
  ];

  return (
    <div className="narrow">
      <PageHeader title="Account level" back={{ to: '/profile', label: 'Profile' }} />
      <section className="panel form-panel">
        <h2>{k.tier}</h2>
        <dl className="summary-list">
          {limits.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {k.next ? <p className="muted">Add what is marked "Needed" below to move to {k.next}.</p> : <p className="muted">You are on the highest level.</p>}
      </section>
      {saved && <Notice tone="success">{saved}</Notice>}
      {k.waitingForReview && <Notice tone="info">We're checking your proof of address. We'll move you to Tier 3 once it is confirmed.</Notice>}
      {problem && !problem.field && <Notice tone="error">{problem.message}</Notice>}

      {(['bvn', 'nin'] as const).map((id) => (
        <Step key={id} title={id.toUpperCase()} done={k.has[id]}>
          {!k.has[id] && (
            <form onSubmit={submit(async () => ({ [id]: v[id] ?? '' }))} noValidate>
              <Field label={`Your ${id.toUpperCase()}`} inputMode="numeric" maxLength={11} autoComplete="off" value={v[id] ?? ''} onChange={(e) => set(id)(e.target.value.replace(/\D/g, ''))} error={at(id)} hint="11 digits. It must be registered to you." />
              {save}
            </form>
          )}
        </Step>
      ))}

      <Step title="ID document" done={k.has.idDocument}>
        {k.has.idDocument ? (
          <p className="muted small">{k.profile?.idDocumentType}</p>
        ) : (
          <form
            onSubmit={submit(async () => ({ idDocument: { type: v.idType || k.idDocumentTypes[0], number: v.idNumber ?? '', expiry: v.idExpiry ?? '', file: await file(files.id) } }))}
            noValidate
          >
            <SelectField label="Type of ID" value={v.idType || k.idDocumentTypes[0]} onChange={set('idType')} error={at('idDocumentType')}>
              {k.idDocumentTypes.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </SelectField>
            <Field label="ID number" value={v.idNumber ?? ''} onChange={(e) => set('idNumber')(e.target.value)} error={at('idDocumentNumber')} />
            <Field label="Expiry date" type="date" value={v.idExpiry ?? ''} onChange={(e) => set('idExpiry')(e.target.value)} error={at('idDocumentExpiry')} hint="Leave empty if it does not expire." />
            <FileField label="Photo of the ID" file={files.id} onPick={(id) => setFiles((f) => ({ ...f, id }))} error={v.proofType ? null : at('file')} />
            {save}
          </form>
        )}
      </Step>

      <Step title="Home address" done={k.has.address}>
        {k.has.address && !editAddress ? (
          <>
            <p>{[k.profile?.address, k.profile?.city, k.profile?.state].filter(Boolean).join(', ')}</p>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setV((x) => ({ ...x, line: k.profile?.address ?? '', city: k.profile?.city ?? '', state: k.profile?.state ?? '' }));
                setEditAddress(true);
              }}
            >
              I've moved: change address
            </button>
          </>
        ) : (
          <form onSubmit={submit(async () => ({ address: { line: v.line ?? '', city: v.city ?? '', state: v.state ?? '' } }))} noValidate>
            <Field label="Street address" autoComplete="street-address" value={v.line ?? ''} onChange={(e) => set('line')(e.target.value)} error={at('address')} />
            <div className="locked-grid">
              <Field label="City or town" value={v.city ?? ''} onChange={(e) => set('city')(e.target.value)} error={at('city')} />
              <Field label="State" value={v.state ?? ''} onChange={(e) => set('state')(e.target.value)} error={at('state')} />
            </div>
            {save}
          </form>
        )}
      </Step>

      {(k.tier === 'Tier 2' || k.has.addressProof) && (
        <Step title="Proof of address" done={k.has.addressProof}>
          {!k.has.addressProof && (
            <form onSubmit={submit(async () => ({ addressProof: { type: v.proofType || PROOFS[0], file: await file(files.proof) } }))} noValidate>
              <SelectField label="Type of document" value={v.proofType || PROOFS[0]} onChange={set('proofType')} error={at('addressProofType')}>
                {PROOFS.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </SelectField>
              <FileField label="Document" file={files.proof} onPick={(proof) => setFiles((f) => ({ ...f, proof }))} error={at('file')} />
              {save}
            </form>
          )}
        </Step>
      )}
    </div>
  );
}
