import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Beneficiary } from '../api';
import { amountInput, formatMoney, groupDigits, withCommas } from '../format';
import { Dialog, ErrorNotice, Field, Loading, Notice, PageHeader } from '../ui';

type Form = { name: string; accountNo: string; branch: string; transferLimit: string };

function BeneficiaryForm({
  initial,
  editing,
  onDone,
  onCancel
}: {
  initial: Form;
  editing: Beneficiary | null;
  onDone: (message: string) => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const [form, setForm] = useState<Form>(initial);
  const [error, setError] = useState<ApiError | null>(null);
  const save = useMutation({
    mutationFn: () =>
      editing
        ? api.updateBeneficiary(editing.id, { name: form.name, transferLimit: form.transferLimit })
        : api.addBeneficiary(form),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['beneficiaries'] });
      client.invalidateQueries({ queryKey: ['transfer-options'] });
      onDone(editing ? `${form.name} was updated.` : `${form.name} was added. You can now send them money.`);
    },
    onError: (e) => setError(e instanceof ApiError ? e : new ApiError(0, 'Something went wrong. Please try again.'))
  });
  const set = (key: keyof Form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));
  const fieldError = (field: string) => (error?.field === field ? error.message : null);

  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!form.name.trim()) return setError(new ApiError(400, 'Give this beneficiary a name you will recognise.', 'name'));
    if (!editing && !/^\d{1,20}$/.test(form.accountNo.trim())) return setError(new ApiError(400, 'Enter the account number using digits only.', 'accountNo'));
    if (!editing && !form.branch.trim()) return setError(new ApiError(400, 'Enter the branch that holds the account.', 'branch'));
    if (!(Number(form.transferLimit) > 0)) return setError(new ApiError(400, 'Set the most you want to send in one transfer.', 'transferLimit'));
    save.mutate();
  }

  return (
    <form onSubmit={submit} noValidate>
      <Field label="Name" hint="A name you will recognise, such as “Mama Chidi (rent)”" maxLength={50} value={form.name} onChange={(e) => set('name')(e.target.value)} error={fieldError('name')} autoFocus />
      {!editing && (
        <>
          <Field
            label="Account number"
            hint="Their Xmylo savings account number"
            inputMode="numeric"
            maxLength={20}
            value={form.accountNo}
            onChange={(e) => set('accountNo')(e.target.value.replace(/\D/g, ''))}
            error={fieldError('accountNo')}
          />
          <Field label="Branch" hint="The branch where they hold the account" maxLength={100} value={form.branch} onChange={(e) => set('branch')(e.target.value)} error={fieldError('branch')} />
        </>
      )}
      <Field
        label="Limit per transfer"
        hint="Protects you from sending too much by mistake"
        prefix="₦"
        inputMode="decimal"
        value={withCommas(form.transferLimit)}
        onChange={(e) => set('transferLimit')(amountInput(e.target.value))}
        error={fieldError('transferLimit')}
      />
      {error && !error.field && <Notice tone="error">{error.message}</Notice>}
      <div className="button-row">
        <button type="button" className="button button-quiet" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="button" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : editing ? 'Save changes' : 'Add beneficiary'}
        </button>
      </div>
    </form>
  );
}

export function BeneficiariesPage() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ['beneficiaries'], queryFn: api.beneficiaries });
  const [mode, setMode] = useState<{ type: 'add' } | { type: 'edit'; b: Beneficiary } | { type: 'delete'; b: Beneficiary } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (b: Beneficiary) => api.deleteBeneficiary(b.id),
    onSuccess: (_, b) => {
      client.invalidateQueries({ queryKey: ['beneficiaries'] });
      client.invalidateQueries({ queryKey: ['transfer-options'] });
      setMode(null);
      setMessage(`${b.name} was removed.`);
    }
  });

  if (list.isPending) return <Loading label="Loading beneficiaries" />;
  if (list.isError) return <ErrorNotice error={list.error} retry={() => list.refetch()} />;
  const { beneficiaries, defaultBranch } = list.data;

  return (
    <div className="narrow">
      <PageHeader title="Beneficiaries">
        <button type="button" className="button" onClick={() => (setMessage(null), setMode({ type: 'add' }))}>
          Add beneficiary
        </button>
      </PageHeader>
      <p className="muted">People you pay often. You can send money to other Xmylo customers once they are saved here.</p>
      {message && <Notice tone="success">{message}</Notice>}

      {beneficiaries.length === 0 ? (
        <section className="empty panel">
          <h2>No beneficiaries yet</h2>
          <p className="muted">Add a supplier, family member or anyone else who banks with Xmylo.</p>
        </section>
      ) : (
        <ul className="list panel">
          {beneficiaries.map((b) => (
            <li key={b.id} className="list-row">
              <span className="avatar" aria-hidden="true">
                {b.name.trim().charAt(0).toUpperCase()}
              </span>
              <span className="list-main">
                <span className="list-title">{b.name}</span>
                <span className="list-meta">
                  {b.holder} · <span className="tnum">{groupDigits(b.accountNo)}</span>
                </span>
                <span className="list-meta">Limit {b.transferLimit ? formatMoney(b.transferLimit) : 'not set'} per transfer</span>
              </span>
              <span className="list-actions">
                <Link className="button button-small" to={`/transfer?beneficiary=${b.id}`}>
                  Send
                </Link>
                <button type="button" className="button button-small button-quiet" onClick={() => (setMessage(null), setMode({ type: 'edit', b }))}>
                  Edit
                </button>
                <button type="button" className="button button-small button-quiet danger" onClick={() => (setMessage(null), setMode({ type: 'delete', b }))}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={mode?.type === 'add' || mode?.type === 'edit'} onClose={() => setMode(null)} title={mode?.type === 'edit' ? 'Edit beneficiary' : 'Add a beneficiary'}>
        {(mode?.type === 'add' || mode?.type === 'edit') && (
          <BeneficiaryForm
            key={mode.type === 'edit' ? mode.b.id : 'new'}
            editing={mode.type === 'edit' ? mode.b : null}
            initial={
              mode.type === 'edit'
                ? { name: mode.b.name, accountNo: mode.b.accountNo, branch: mode.b.branch, transferLimit: mode.b.transferLimit ? String(mode.b.transferLimit) : '' }
                : { name: '', accountNo: '', branch: defaultBranch, transferLimit: '' }
            }
            onDone={(m) => {
              setMode(null);
              setMessage(m);
            }}
            onCancel={() => setMode(null)}
          />
        )}
      </Dialog>

      <Dialog open={mode?.type === 'delete'} onClose={() => setMode(null)} title="Remove beneficiary?">
        {mode?.type === 'delete' && (
          <>
            <p>
              You will no longer be able to send money to <strong>{mode.b.name}</strong> until you add them again.
            </p>
            {remove.isError && <ErrorNotice error={remove.error} />}
            <div className="button-row">
              <button type="button" className="button button-quiet" onClick={() => setMode(null)}>
                Keep
              </button>
              <button type="button" className="button button-danger" disabled={remove.isPending} onClick={() => remove.mutate(mode.b)}>
                {remove.isPending ? 'Removing…' : 'Remove'}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </div>
  );
}
