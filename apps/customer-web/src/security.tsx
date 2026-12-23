// Transfer PIN pieces shared by the transfer and profile pages.
import { useState, type FormEvent } from 'react';
import { api, ApiError, type Security } from './api';
import { Field, Notice } from './ui';

export const PIN_LENGTH = 4;

/** The same rules the server applies, so people hear about an easy PIN before they submit it. */
export function pinProblem(pin: string): string | null {
  if (!new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin)) return `Use exactly ${PIN_LENGTH} digits.`;
  if (/^(\d)\1+$/.test(pin)) return 'Do not use the same digit for every number.';
  if ('01234567890'.includes(pin) || '09876543210'.includes(pin)) return 'Do not use digits in a row, such as 1234.';
  if (/^(\d\d)\1$/.test(pin)) return 'Do not repeat a pair of digits, such as 1212.';
  return null;
}

type PinFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  hint?: string;
  autoFocus?: boolean;
  autoComplete?: string;
};

/** A masked, numbers-only PIN box. */
export function PinField({ label, value, onChange, error, hint, autoFocus, autoComplete = 'off' }: PinFieldProps) {
  return (
    <Field
      label={label}
      className="pin-field"
      type="password"
      inputMode="numeric"
      pattern="[0-9]*"
      autoComplete={autoComplete}
      maxLength={PIN_LENGTH}
      value={value}
      error={error}
      hint={hint}
      autoFocus={autoFocus}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH))}
    />
  );
}

/**
 * Choose a new PIN twice. `mode` decides what else is asked:
 *   first  the first PIN (nothing else)
 *   change the current PIN as well
 *   reset  nothing else: the customer has just signed in again with password and code
 */
export function SetPinForm({ mode, onDone, submitLabel }: { mode: 'first' | 'change' | 'reset'; onDone: (s: Security) => void; submitLabel?: string }) {
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (mode === 'change' && current.length !== PIN_LENGTH) next.currentPin = `Enter your current ${PIN_LENGTH}-digit PIN.`;
    const problem = pinProblem(pin);
    if (problem) next.pin = problem;
    else if (repeat !== pin) next.repeat = 'The two PINs do not match.';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const result = await api.setPin(pin, mode === 'change' ? current : undefined);
      setCurrent('');
      setPin('');
      setRepeat('');
      onDone(result);
    } catch (err) {
      const apiError = err instanceof ApiError ? err : new ApiError(0, 'Something went wrong. Please try again.');
      setCurrent('');
      setErrors({ [apiError.field ?? 'form']: apiError.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="pin-form">
      {mode === 'change' && (
        <PinField label="Current PIN" value={current} onChange={setCurrent} error={errors.currentPin} autoComplete="current-password" />
      )}
      <PinField
        label={mode === 'change' ? 'New PIN' : 'Choose a PIN'}
        value={pin}
        onChange={setPin}
        error={errors.pin}
        hint={`${PIN_LENGTH} digits. Avoid 1234, 1111 and your birth year.`}
        autoComplete="new-password"
        autoFocus={mode !== 'change'}
      />
      <PinField label="Type the PIN again" value={repeat} onChange={setRepeat} error={errors.repeat} autoComplete="new-password" />
      {errors.form && <Notice tone="error">{errors.form}</Notice>}
      <button type="submit" className="button" disabled={busy}>
        {busy ? 'Saving…' : (submitLabel ?? (mode === 'change' ? 'Change PIN' : 'Save PIN'))}
      </button>
    </form>
  );
}
