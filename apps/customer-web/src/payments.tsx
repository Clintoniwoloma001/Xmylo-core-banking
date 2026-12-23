// Receipts and history for payments that leave the bank: transfers to other banks and bills.
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type PaymentReceipt } from './api';
import { formatDate, formatMoney, groupDigits } from './format';
import { Money, StatusPill } from './ui';

const FINAL = ['successful', 'failed', 'reversed', 'needs_review'];

export function statusTone(p: PaymentReceipt): 'good' | 'wait' | 'bad' | 'neutral' {
  if (p.status === 'successful') return 'good';
  if (p.status === 'failed' || p.status === 'reversed') return 'bad';
  return 'wait';
}

/** Follows a payment that is still waiting for the other bank or the biller, until it settles. */
export function usePaymentUntilFinal(initial: PaymentReceipt) {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['payment', initial.reference],
    queryFn: () => api.payment(initial.reference),
    initialData: initial,
    refetchInterval: (query) => (FINAL.includes(query.state.data?.status ?? '') ? false : 5000)
  });
  const status = q.data.status;
  useEffect(() => {
    if (FINAL.includes(status)) {
      client.invalidateQueries({ queryKey: ['overview'] });
      client.invalidateQueries({ queryKey: ['savings'] });
      client.invalidateQueries({ queryKey: ['payments'] });
    }
  }, [status, client]);
  return q.data;
}

export function PaymentReceiptView({ receipt: first, onAgain, againLabel }: { receipt: PaymentReceipt; onAgain: () => void; againLabel: string }) {
  const p = usePaymentUntilFinal(first);
  const ok = p.status === 'successful';
  const bad = p.status === 'failed' || p.status === 'reversed';
  return (
    <section className="result-card receipt" aria-labelledby="receipt-heading" aria-live="polite">
      <span className="result-icon" aria-hidden="true">
        {ok ? '✓' : bad ? '!' : '…'}
      </span>
      <h1 id="receipt-heading">{ok ? (p.kind === 'bill' ? 'Payment made' : 'Money sent') : bad ? 'Not sent' : 'On its way'}</h1>
      <Money amount={p.amount} currency={p.currency} className="result-amount" />
      <p>
        <StatusPill tone={statusTone(p)}>{p.statusText}</StatusPill>
      </p>
      {p.message && !ok && <p className="muted">{p.message}</p>}
      {p.token && (
        <div className="fact-highlight token">
          <p className="small muted">Your token</p>
          <p className="token-value tnum">{p.token}</p>
        </div>
      )}
      <dl className="summary-list">
        {p.kind === 'transfer' ? (
          <div>
            <dt>To</dt>
            <dd>
              {p.to.name}
              <span className="sub tnum">
                {p.to.bank} · {groupDigits(p.to.accountNo ?? '')}
              </span>
            </dd>
          </div>
        ) : (
          <div>
            <dt>For</dt>
            <dd>
              {p.to.biller}: {p.to.item}
              <span className="sub tnum">
                {p.to.customerId}
                {p.to.customerName ? ` · ${p.to.customerName}` : ''}
              </span>
            </dd>
          </div>
        )}
        <div>
          <dt>Fee</dt>
          <dd>{p.fee ? `${formatMoney(p.fee)} (incl. VAT)` : 'Free'}</dd>
        </div>
        {p.narration && (
          <div>
            <dt>Description</dt>
            <dd>{p.narration}</dd>
          </div>
        )}
        <div>
          <dt>Date</dt>
          <dd>{formatDate(p.date.slice(0, 10), true)}</dd>
        </div>
        <div>
          <dt>Reference</dt>
          <dd className="tnum">{p.reference}</dd>
        </div>
        {p.via && (
          <div>
            <dt>Sent through</dt>
            <dd>{p.via}</dd>
          </div>
        )}
      </dl>
      {bad && p.status === 'reversed' && <p className="muted small">The amount and fee are back in your account.</p>}
      <div className="button-row no-print">
        <button type="button" className="button button-quiet" onClick={() => window.print()}>
          Print receipt
        </button>
        <button type="button" className="button button-quiet" onClick={onAgain}>
          {againLabel}
        </button>
        <Link to="/" className="button">
          Done
        </Link>
      </div>
    </section>
  );
}

export function RecentPayments({ kind }: { kind: 'transfer' | 'bill' }) {
  const q = useQuery({ queryKey: ['payments'], queryFn: api.payments });
  const list = (q.data?.payments ?? []).filter((p) => p.kind === kind).slice(0, 8);
  if (!list.length) return null;
  return (
    <section className="section">
      <div className="section-head">
        <h2>{kind === 'bill' ? 'Recent bills' : 'Recent transfers to other banks'}</h2>
      </div>
      <ul className="list panel">
        {list.map((p) => (
          <li key={p.reference}>
            <div className="list-row">
              <div className="list-main">
                <span className="list-title">{p.kind === 'bill' ? `${p.to.biller}: ${p.to.customerId}` : `${p.to.name} · ${p.to.bank}`}</span>
                <span className="list-meta">
                  {formatDate(p.date.slice(0, 10))} · {p.reference}
                  {p.token ? ` · token ${p.token}` : ''}
                </span>
              </div>
              <div className="list-side">
                <span className="list-amount">{formatMoney(p.amount)}</span>
                <StatusPill tone={statusTone(p)}>{p.statusText}</StatusPill>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
