import { useEffect, useId, useRef, useState, type ReactNode, type InputHTMLAttributes } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from './api';
import { groupDigits, moneyParts } from './format';

export function Money({ amount, currency = 'NGN', className = '', sign }: { amount: number; currency?: string; className?: string; sign?: 'in' | 'out' }) {
  const { whole, fraction } = moneyParts(amount, currency);
  return (
    <span className={`money ${className}`}>
      {sign === 'in' ? '+' : sign === 'out' ? '−' : ''}
      {whole}
      <span className="money-fraction">{fraction}</span>
    </span>
  );
}

export function AccountNumber({ value, copy = false }: { value: string; copy?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <span className="account-number">
      <span className="tnum">{groupDigits(value)}</span>
      {copy && navigator.clipboard && (
        <button
          type="button"
          className="copy"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            navigator.clipboard.writeText(value).then(() => setCopied(true), () => {});
          }}
          aria-label={`Copy account number ${value}`}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      )}
    </span>
  );
}

export function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="mark">
      <rect width="64" height="64" rx="15" fill="currentColor" />
      <path d="M30 30C30 19.5 22.5 12 12 12C12 22.5 19.5 30 30 30Z" fill="var(--mark-petal, #fff)" />
      <path d="M34 34C34 44.5 41.5 52 52 52C52 41.5 44.5 34 34 34Z" fill="var(--mark-petal, #fff)" />
      <path d="M30 34C19.5 34 12 41.5 12 52C22.5 52 30 44.5 30 34Z" fill="var(--mark-petal, #fff)" />
      <path d="M34 30C44.5 30 52 22.5 52 12C41.5 12 34 19.5 34 30Z" fill="#e0a23a" />
    </svg>
  );
}

export function Wordmark({ inverse = false }: { inverse?: boolean }) {
  return (
    <span className={`wordmark ${inverse ? 'inverse' : ''}`}>
      <Mark />
      <span>Xmylo</span>
    </span>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <span className="loading-mark" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </span>
      <span>{label}…</span>
    </div>
  );
}

export function ErrorNotice({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';
  return (
    <div className="notice notice-error" role="alert">
      <p>{message}</p>
      {retry && (
        <button type="button" className="button button-quiet" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'success' | 'warning' | 'error'; children: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function PageHeader({ title, back, children }: { title: string; back?: { to: string; label: string }; children?: ReactNode }) {
  return (
    <header className="page-header">
      {back && (
        <Link className="back-link" to={back.to}>
          <span aria-hidden="true">←</span> {back.label}
        </Link>
      )}
      <div className="page-header-row">
        <h1>{title}</h1>
        {children && <div className="page-header-actions">{children}</div>}
      </div>
    </header>
  );
}

type FieldProps = InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  prefix?: string;
};

export function Field({ label, hint, error, prefix, id, className = '', ...input }: FieldProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  return (
    <div className={`field ${error ? 'has-error' : ''} ${className}`}>
      <label htmlFor={inputId}>{label}</label>
      {hint && (
        <div className="field-hint" id={hintId}>
          {hint}
        </div>
      )}
      <div className={`input-wrap ${prefix ? 'has-prefix' : ''}`}>
        {prefix && <span className="input-prefix" aria-hidden="true">{prefix}</span>}
        <input id={inputId} aria-invalid={!!error} aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined} {...input} />
      </div>
      {error && (
        <p className="field-error" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}

export function SelectField({
  label,
  hint,
  error,
  value,
  onChange,
  children,
  name
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  name?: string;
}) {
  const id = useId();
  return (
    <div className={`field ${error ? 'has-error' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {hint && <div className="field-hint">{hint}</div>}
      <div className="input-wrap select-wrap">
        <select id={id} name={name} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={!!error}>
          {children}
        </select>
      </div>
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}

/** A modal built on the native dialog element, which handles focus and Escape. */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby={`${title}-title`}>
      <h2 id={`${title}-title`}>{title}</h2>
      {open && children}
    </dialog>
  );
}

export function StatusPill({ tone, children }: { tone: 'good' | 'wait' | 'bad' | 'neutral'; children: ReactNode }) {
  return <span className={`pill pill-${tone}`}>{children}</span>;
}
