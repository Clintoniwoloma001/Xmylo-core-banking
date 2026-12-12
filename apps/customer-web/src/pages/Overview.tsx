import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, type LoanSummary, type Transaction } from '../api';
import { formatDate, greeting } from '../format';
import { AccountNumber, ErrorNotice, Loading, Money, StatusPill } from '../ui';

export function loanTone(loan: { active: boolean; pendingApproval: boolean; awaitingDisbursal: boolean; inArrears: boolean }) {
  if (loan.inArrears) return { tone: 'bad' as const, label: 'Overdue' };
  if (loan.pendingApproval) return { tone: 'wait' as const, label: 'Awaiting approval' };
  if (loan.awaitingDisbursal) return { tone: 'wait' as const, label: 'Approved, not yet paid out' };
  if (loan.active) return { tone: 'good' as const, label: 'Active' };
  return { tone: 'neutral' as const, label: 'Closed' };
}

export function TransactionRow({ t, showAccount = false }: { t: Transaction; showAccount?: boolean }) {
  return (
    <li className={`txn ${t.reversed ? 'is-reversed' : ''}`}>
      <span className={`txn-icon txn-${t.direction}`} aria-hidden="true">
        {t.direction === 'in' ? '↓' : '↑'}
      </span>
      <span className="txn-main">
        <span className="txn-title">{t.description || t.type}</span>
        <span className="txn-meta">
          {formatDate(t.date)} · {t.type}
          {showAccount && t.accountNo ? ` · ${t.accountNo.slice(-4)}` : ''}
          {t.reversed ? ' · Reversed' : ''}
        </span>
      </span>
      <span className="txn-amount">
        <Money amount={t.amount} sign={t.direction} className={t.direction === 'in' ? 'is-in' : ''} />
      </span>
    </li>
  );
}

function LoanCard({ loan }: { loan: LoanSummary }) {
  const status = loanTone(loan);
  const progress = loan.principal > 0 && loan.active ? Math.min(100, Math.round((loan.paid / (loan.paid + loan.balance || 1)) * 100)) : 0;
  return (
    <Link to={`/loans/${loan.id}`} className="account-card loan-card">
      <span className="account-card-top">
        <span className="account-card-name">{loan.product}</span>
        <StatusPill tone={status.tone}>{status.label}</StatusPill>
      </span>
      <span className="account-card-label">{loan.active ? 'Left to repay' : 'Amount requested'}</span>
      <Money amount={loan.active ? loan.balance : loan.principal} currency={loan.currency} className="account-card-balance" />
      {loan.active && (
        <span className="progress" aria-label={`${progress}% repaid`}>
          <span style={{ width: `${progress}%` }} />
        </span>
      )}
      <span className="account-card-foot">
        <AccountNumber value={loan.accountNo} />
        {loan.active && <span>{progress}% repaid</span>}
      </span>
    </Link>
  );
}

export function OverviewPage() {
  const overview = useQuery({ queryKey: ['overview'], queryFn: api.overview });
  if (overview.isPending) return <Loading label="Loading your accounts" />;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => overview.refetch()} />;
  const o = overview.data;
  const activeLoan = o.loans.find((l) => l.active);

  return (
    <div className="overview">
      <section className="hero-card" aria-labelledby="total-heading">
        <p className="hero-greeting">
          {greeting()}, {o.customer.firstName}
        </p>
        <h1 id="total-heading" className="hero-label">
          Total in savings
        </h1>
        <Money amount={o.totalSavings} className="hero-amount" />
        {o.totalLoans > 0 && (
          <p className="hero-sub">
            Loans outstanding <Money amount={o.totalLoans} />
          </p>
        )}
        <div className="hero-actions">
          <Link to="/transfer" className="button button-brass">
            Transfer money
          </Link>
          {activeLoan && (
            <Link to={`/transfer?to=loan-${activeLoan.id}`} className="button button-on-dark">
              Repay loan
            </Link>
          )}
          <Link to="/loans/apply" className="button button-on-dark">
            Apply for a loan
          </Link>
        </div>
      </section>

      <section aria-labelledby="accounts-heading" className="section">
        <div className="section-head">
          <h2 id="accounts-heading">Savings accounts</h2>
        </div>
        {o.savings.length === 0 ? (
          <p className="muted">You have no savings accounts yet. Your branch can open one for you.</p>
        ) : (
          <div className="card-grid">
            {o.savings.map((a) => (
              <Link key={a.id} to={`/accounts/${a.id}`} className="account-card">
                <span className="account-card-top">
                  <span className="account-card-name">{a.product}</span>
                  {!a.active && <StatusPill tone="wait">{a.status}</StatusPill>}
                </span>
                <span className="account-card-label">Balance</span>
                <Money amount={a.balance} currency={a.currency} className="account-card-balance" />
                <span className="account-card-foot">
                  <AccountNumber value={a.accountNo} copy />
                  <span aria-hidden="true">View statement →</span>
                </span>
              </Link>
            ))}
          </div>
        )}
      </section>

      {o.loans.length > 0 && (
        <section aria-labelledby="loans-heading" className="section">
          <div className="section-head">
            <h2 id="loans-heading">Loans</h2>
            <Link to="/loans">All loans</Link>
          </div>
          <div className="card-grid">
            {o.loans.map((l) => (
              <LoanCard key={l.id} loan={l} />
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="recent-heading" className="section">
        <div className="section-head">
          <h2 id="recent-heading">Recent activity</h2>
        </div>
        {o.recent.length === 0 ? (
          <p className="muted">No transactions yet.</p>
        ) : (
          <ul className="txn-list panel">
            {o.recent.map((t) => (
              <TransactionRow key={`${t.accountId}-${t.id}`} t={t} showAccount={o.savings.length > 1} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
