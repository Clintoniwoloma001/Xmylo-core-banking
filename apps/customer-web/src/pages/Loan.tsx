import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { formatDate } from '../format';
import { AccountNumber, ErrorNotice, Loading, Money, Notice, PageHeader, StatusPill } from '../ui';
import { loanTone } from './Overview';

export function LoanPage() {
  const id = Number(useParams().id);
  const loan = useQuery({ queryKey: ['loan', id], queryFn: () => api.loan(id), enabled: Number.isInteger(id) && id > 0 });
  const [tab, setTab] = useState<'schedule' | 'payments'>('schedule');

  if (loan.isPending) return <Loading label="Loading loan" />;
  if (loan.isError) return <ErrorNotice error={loan.error} retry={() => loan.refetch()} />;
  const l = loan.data;
  const status = loanTone(l);
  const paidShare = l.summary && l.summary.expected > 0 ? Math.min(100, Math.round((l.summary.paid / l.summary.expected) * 100)) : 0;

  return (
    <div className="loan">
      <PageHeader title={l.product} back={{ to: '/loans', label: 'Loans' }}>
        {l.active && (
          <Link to={`/transfer?to=loan-${l.id}`} className="button">
            Make a repayment
          </Link>
        )}
      </PageHeader>

      {l.pendingApproval && (
        <Notice tone="info">
          Your application for <Money amount={l.principal} currency={l.currency} /> was received on {formatDate(l.submittedOn)}. Your branch
          will review it; this page will update when it is approved.
        </Notice>
      )}
      {l.awaitingDisbursal && <Notice tone="success">Your loan is approved. Your branch will pay it out soon.</Notice>}
      {l.inArrears && (
        <Notice tone="error">
          You have <Money amount={l.summary?.overdue ?? 0} currency={l.currency} /> overdue. Please repay as soon as you can to avoid
          penalties.
        </Notice>
      )}

      <section className="detail-card">
        <div>
          <p className="detail-label">{l.summary ? 'Left to repay' : 'Amount requested'}</p>
          <Money amount={l.summary ? l.summary.outstanding : l.principal} currency={l.currency} className="detail-amount" />
          {l.summary && (
            <>
              <span className="progress progress-light" aria-label={`${paidShare}% repaid`}>
                <span style={{ width: `${paidShare}%` }} />
              </span>
              <p className="detail-sub">
                <Money amount={l.summary.paid} currency={l.currency} /> paid of <Money amount={l.summary.expected} currency={l.currency} />
              </p>
            </>
          )}
        </div>
        <dl className="facts">
          {l.nextDue && (
            <div className="fact-highlight">
              <dt>Next repayment</dt>
              <dd>
                <Money amount={l.nextDue.amount} currency={l.currency} /> on {formatDate(l.nextDue.date)}
              </dd>
            </div>
          )}
          <div>
            <dt>Loan number</dt>
            <dd>
              <AccountNumber value={l.accountNo} />
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <StatusPill tone={status.tone}>{status.label}</StatusPill>
            </dd>
          </div>
          <div>
            <dt>Amount borrowed</dt>
            <dd>
              <Money amount={l.principal} currency={l.currency} />
            </dd>
          </div>
          <div>
            <dt>Interest</dt>
            <dd className="tnum">{l.annualInterestRate === null ? '—' : `${l.annualInterestRate}% a year`}</dd>
          </div>
          <div>
            <dt>Repayments</dt>
            <dd>
              {l.numberOfRepayments} × every {l.repaymentEvery > 1 ? `${l.repaymentEvery} ` : ''}
              {l.repaymentFrequency.toLowerCase().replace(/s$/, l.repaymentEvery > 1 ? 's' : '')}
            </dd>
          </div>
          {l.disbursedOn && (
            <div>
              <dt>Paid out</dt>
              <dd>{formatDate(l.disbursedOn)}</dd>
            </div>
          )}
          {l.maturesOn && (
            <div>
              <dt>Final repayment</dt>
              <dd>{formatDate(l.maturesOn)}</dd>
            </div>
          )}
        </dl>
      </section>

      <section className="section">
        <div className="segmented tabs" role="tablist" aria-label="Loan details">
          <button type="button" role="tab" aria-selected={tab === 'schedule'} onClick={() => setTab('schedule')}>
            Repayment schedule
          </button>
          <button type="button" role="tab" aria-selected={tab === 'payments'} onClick={() => setTab('payments')}>
            Payments
          </button>
        </div>

        {tab === 'schedule' ? (
          l.schedule.length === 0 ? (
            <p className="muted">The schedule will appear once the loan is approved.</p>
          ) : (
            <div className="table-wrap panel" role="tabpanel">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Due</th>
                    <th scope="col" className="num">
                      Principal
                    </th>
                    <th scope="col" className="num">
                      Interest
                    </th>
                    <th scope="col" className="num">
                      Total due
                    </th>
                    <th scope="col" className="num">
                      Still to pay
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {l.schedule.map((p) => (
                    <tr key={p.number} className={p.complete ? 'is-done' : ''}>
                      <td className="tnum">{p.number}</td>
                      <td>{formatDate(p.dueDate)}</td>
                      <td className="num">
                        <Money amount={p.principal} currency={l.currency} />
                      </td>
                      <td className="num">
                        <Money amount={p.interest + p.fees} currency={l.currency} />
                      </td>
                      <td className="num">
                        <Money amount={p.total} currency={l.currency} />
                      </td>
                      <td className="num">
                        <Money amount={p.outstanding} currency={l.currency} />
                      </td>
                      <td>
                        {p.complete ? (
                          <StatusPill tone="good">Paid</StatusPill>
                        ) : p.overdue ? (
                          <StatusPill tone="bad">Overdue</StatusPill>
                        ) : (
                          <StatusPill tone="neutral">Upcoming</StatusPill>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : l.transactions.length === 0 ? (
          <p className="muted">No payments yet.</p>
        ) : (
          <div className="table-wrap panel" role="tabpanel">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col" className="num">
                    Principal
                  </th>
                  <th scope="col" className="num">
                    Interest
                  </th>
                  <th scope="col" className="num">
                    Balance after
                  </th>
                </tr>
              </thead>
              <tbody>
                {[...l.transactions].reverse().map((t) => (
                  <tr key={t.id} className={t.reversed ? 'is-reversed' : ''}>
                    <td>{formatDate(t.date)}</td>
                    <td>
                      {t.type}
                      {t.reversed ? ' (reversed)' : ''}
                    </td>
                    <td className="num">
                      <Money amount={t.amount} currency={l.currency} />
                    </td>
                    <td className="num">
                      <Money amount={t.principal} currency={l.currency} />
                    </td>
                    <td className="num">
                      <Money amount={t.interest} currency={l.currency} />
                    </td>
                    <td className="num">
                      <Money amount={t.balance} currency={l.currency} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
