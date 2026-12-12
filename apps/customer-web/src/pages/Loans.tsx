import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { AccountNumber, ErrorNotice, Loading, Money, PageHeader, StatusPill } from '../ui';
import { loanTone } from './Overview';

export function LoansPage() {
  const overview = useQuery({ queryKey: ['overview'], queryFn: api.overview });
  if (overview.isPending) return <Loading label="Loading loans" />;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => overview.refetch()} />;
  const loans = overview.data.loans;

  return (
    <div>
      <PageHeader title="Loans">
        <Link to="/loans/apply" className="button">
          Apply for a loan
        </Link>
      </PageHeader>
      {loans.length === 0 ? (
        <section className="empty panel">
          <h2>No loans yet</h2>
          <p className="muted">Need working capital or money for a goal? See what you can borrow and what you would repay before you apply.</p>
          <Link to="/loans/apply" className="button">
            See loan options
          </Link>
        </section>
      ) : (
        <ul className="list panel">
          {loans.map((l) => {
            const status = loanTone(l);
            return (
              <li key={l.id}>
                <Link to={`/loans/${l.id}`} className="list-row">
                  <span className="list-main">
                    <span className="list-title">{l.product}</span>
                    <span className="list-meta">
                      <AccountNumber value={l.accountNo} /> · <StatusPill tone={status.tone}>{status.label}</StatusPill>
                    </span>
                  </span>
                  <span className="list-side">
                    <span className="list-meta">{l.active ? 'Left to repay' : 'Requested'}</span>
                    <Money amount={l.active ? l.balance : l.principal} currency={l.currency} className="list-amount" />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
