// The customer's own transfer limits, and switching transfers to other people off and on
// (CBN circular PSP/DIR/PUB/CIR/001/001). Each change needs the transfer PIN.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { amountInput, formatDate, formatMoney, withCommas } from './format';
import { PIN_LENGTH, PinField } from './security';
import { ErrorNotice, Field, Loading, Notice, SelectField } from './ui';

export function LimitControls() {
  const client = useQueryClient();
  const q = useQuery({ queryKey: ['controls'], queryFn: api.controls });
  const [changing, setChanging] = useState<'limits' | 'switch' | null>(null);
  const [perTransfer, setPerTransfer] = useState('');
  const [daily, setDaily] = useState('');
  const [days, setDays] = useState('0');
  const [pin, setPin] = useState('');
  const [saved, setSaved] = useState(false);
  const on = q.data?.instantTransfers ?? true;
  const save = useMutation({
    mutationFn: () => api.setControls({ pin, ...(changing === 'limits' ? { perTransfer: perTransfer || null, daily: daily || null } : { instantTransfers: !on, optOutDays: Number(days) || null }) }),
    onSuccess: (r) => {
      client.setQueryData(['controls'], r);
      client.invalidateQueries({ queryKey: ['transfer-options'] });
      setChanging(null);
      setSaved(true);
    },
    onSettled: () => setPin('')
  });
  if (q.isPending) return <Loading label="Loading your limits" />;
  if (q.isError) return <ErrorNotice error={q.error} retry={() => q.refetch()} />;
  const c = q.data;
  const error = save.error instanceof ApiError ? save.error : null;
  const start = (what: 'limits' | 'switch') => {
    save.reset();
    setSaved(false);
    setPerTransfer(c.perTransfer ? String(c.perTransfer) : '');
    setDaily(c.daily ? String(c.daily) : '');
    setChanging(what);
  };
  return (
    <section className="panel form-panel" aria-labelledby="limits-heading">
      <h2 id="limits-heading">Transfer limits</h2>
      {saved && <Notice tone="success">Saved. It applies from now.</Notice>}
      {!on && <Notice tone="warning">Transfers to other people are off{c.optedOutUntil ? ` until ${formatDate(c.optedOutUntil.slice(0, 10))}` : ''}. You can still move money between your own accounts.</Notice>}
      <dl className="summary-list">
        <div>
          <dt>Each transfer</dt>
          <dd>{formatMoney(Math.min(c.perTransfer ?? Infinity, c.tierLimits.perTransfer))}</dd>
        </div>
        <div>
          <dt>Each day</dt>
          <dd>{formatMoney(Math.min(c.daily ?? Infinity, c.tierLimits.daily))}</dd>
        </div>
      </dl>
      <p className="muted small">
        Your account level is {c.tier}: up to {formatMoney(c.tierLimits.perTransfer)} a transfer and {formatMoney(c.tierLimits.daily)} a day. <Link to="/kyc">Raise your level</Link>
      </p>
      {changing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
          noValidate
        >
          {changing === 'limits' ? (
            <>
              <Field label="Most in one transfer" prefix="₦" inputMode="decimal" value={withCommas(perTransfer)} onChange={(e) => setPerTransfer(amountInput(e.target.value))} hint="Leave empty for your level's limit." error={error?.field === 'perTransfer' ? error.message : null} />
              <Field label="Most in one day" prefix="₦" inputMode="decimal" value={withCommas(daily)} onChange={(e) => setDaily(amountInput(e.target.value))} error={error?.field === 'daily' ? error.message : null} />
            </>
          ) : (
            on && (
              <SelectField label="Switch transfers off for" value={days} onChange={setDays}>
                <option value="0">Until I switch them on again</option>
                <option value="1">1 day</option>
                <option value="7">7 days</option>
                <option value="30">30 days</option>
              </SelectField>
            )
          )}
          <PinField label="Transfer PIN" value={pin} onChange={setPin} />
          {error && !['perTransfer', 'daily'].includes(error.field ?? '') && <Notice tone="error">{error.message}</Notice>}
          <div className="button-row">
            <button type="button" className="button button-quiet" onClick={() => setChanging(null)}>
              Cancel
            </button>
            <button type="submit" className="button" disabled={pin.length !== PIN_LENGTH || save.isPending}>
              {changing === 'limits' ? 'Save limits' : on ? 'Switch off' : 'Switch on'}
            </button>
          </div>
        </form>
      ) : (
        <div className="button-row button-row-start">
          <button type="button" className="button button-quiet" onClick={() => start('limits')}>
            Change limits
          </button>
          <button type="button" className="link-button" onClick={() => start('switch')}>
            {on ? 'Switch off transfers to others' : 'Switch transfers back on'}
          </button>
        </div>
      )}
    </section>
  );
}
