import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, type SavingsDetail } from '../api';
import { csvCell, formatDate } from '../format';
import { AccountNumber, ErrorNotice, Loading, Money, PageHeader, StatusPill } from '../ui';
import { TransactionRow } from './Overview';
import { useAuth } from '../App';

type Direction = 'all' | 'in' | 'out';

function downloadCsv(account: SavingsDetail, rows: SavingsDetail['transactions']) {
  const lines = [
    ['Date', 'Description', 'Type', 'Money in', 'Money out', 'Balance', 'Reversed'].join(','),
    ...rows.map((t) =>
      [
        csvCell(t.date ?? ''),
        csvCell(t.description || t.type),
        csvCell(t.type),
        t.direction === 'in' ? t.amount.toFixed(2) : '',
        t.direction === 'out' ? t.amount.toFixed(2) : '',
        t.balance.toFixed(2),
        t.reversed ? 'yes' : ''
      ].join(',')
    )
  ];
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `xmylo-statement-${account.accountNo}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SavingsPage() {
  const id = Number(useParams().id);
  const { session } = useAuth();
  const account = useQuery({ queryKey: ['savings', id], queryFn: () => api.savings(id), enabled: Number.isInteger(id) && id > 0 });
  const [search, setSearch] = useState('');
  const [direction, setDirection] = useState<Direction>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const rows = useMemo(() => {
    const list = account.data?.transactions ?? [];
    const q = search.trim().toLowerCase();
    return list.filter(
      (t) =>
        (direction === 'all' || t.direction === direction) &&
        (!from || (t.date ?? '') >= from) &&
        (!to || (t.date ?? '') <= to) &&
        (!q || `${t.description} ${t.type} ${t.amount}`.toLowerCase().includes(q))
    );
  }, [account.data, search, direction, from, to]);

  if (account.isPending) return <Loading label="Loading account" />;
  if (account.isError) return <ErrorNotice error={account.error} retry={() => account.refetch()} />;
  const a = account.data;
  const totals = rows.reduce(
    (sum, t) => (t.reversed ? sum : t.direction === 'in' ? { ...sum, in: sum.in + t.amount } : { ...sum, out: sum.out + t.amount }),
    { in: 0, out: 0 }
  );
  const filtered = !!(search || direction !== 'all' || from || to);

  return (
    <div className="statement">
      <PageHeader title={a.product} back={{ to: '/', label: 'Accounts' }}>
        {a.active && (
          <Link to={`/transfer?from=${a.id}`} className="button">
            Transfer from this account
          </Link>
        )}
      </PageHeader>

      <section className="detail-card">
        <div>
          <p className="detail-label">Available balance</p>
          <Money amount={a.available} currency={a.currency} className="detail-amount" />
        </div>
        <dl className="facts">
          <div>
            <dt>Account number</dt>
            <dd>
              <AccountNumber value={a.accountNo} copy />
            </dd>
          </div>
          <div>
            <dt>Ledger balance</dt>
            <dd>
              <Money amount={a.balance} currency={a.currency} />
            </dd>
          </div>
          <div>
            <dt>Interest rate</dt>
            <dd className="tnum">{a.interestRate === null ? '—' : `${a.interestRate}% a year`}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <StatusPill tone={a.active ? 'good' : 'wait'}>{a.status}</StatusPill>
            </dd>
          </div>
          <div>
            <dt>Opened</dt>
            <dd>{formatDate(a.openedOn)}</dd>
          </div>
          <div>
            <dt>Interest earned</dt>
            <dd>
              <Money amount={a.totals.interest} currency={a.currency} />
            </dd>
          </div>
        </dl>
      </section>

      <section className="section" aria-labelledby="statement-heading">
        <div className="section-head">
          <h2 id="statement-heading">Statement</h2>
          <div className="section-actions no-print">
            <button type="button" className="button button-quiet" onClick={() => downloadCsv(a, rows)} disabled={!rows.length}>
              Download CSV
            </button>
            <button type="button" className="button button-quiet" onClick={() => window.print()} disabled={!rows.length}>
              Print
            </button>
          </div>
        </div>

        <div className="print-only print-head">
          <p>
            <strong>Xmylo statement</strong> · {session?.customer.name} · {a.product} · {a.accountNo}
          </p>
          <p>
            {from || to ? `${from ? formatDate(from) : 'Opening'} to ${to ? formatDate(to) : 'today'}` : 'All transactions'} · printed{' '}
            {formatDate(new Date().toISOString().slice(0, 10))}
          </p>
        </div>

        <form className="filters no-print" onSubmit={(e) => e.preventDefault()} role="search">
          <label className="filter-search">
            <span className="visually-hidden">Search transactions</span>
            <input type="search" placeholder="Search description or amount" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <div className="segmented" role="group" aria-label="Show">
            {(['all', 'in', 'out'] as const).map((d) => (
              <button key={d} type="button" aria-pressed={direction === d} onClick={() => setDirection(d)}>
                {d === 'all' ? 'All' : d === 'in' ? 'Money in' : 'Money out'}
              </button>
            ))}
          </div>
          <label className="filter-date">
            <span>From</span>
            <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="filter-date">
            <span>To</span>
            <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </label>
          {filtered && (
            <button
              type="button"
              className="button button-quiet"
              onClick={() => {
                setSearch('');
                setDirection('all');
                setFrom('');
                setTo('');
              }}
            >
              Clear
            </button>
          )}
        </form>

        <p className="statement-totals">
          <span>
            {rows.length} transaction{rows.length === 1 ? '' : 's'}
          </span>
          <span>
            In <Money amount={totals.in} currency={a.currency} className="is-in" />
          </span>
          <span>
            Out <Money amount={totals.out} currency={a.currency} />
          </span>
        </p>

        {rows.length === 0 ? (
          <p className="muted">{filtered ? 'No transactions match these filters.' : 'No transactions yet.'}</p>
        ) : (
          <>
            <ul className="txn-list panel screen-only">
              {rows.map((t) => (
                <TransactionRow key={t.id} t={t} />
              ))}
            </ul>
            <table className="print-table print-only">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Description</th>
                  <th>In</th>
                  <th>Out</th>
                  <th>Balance</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id}>
                    <td>{formatDate(t.date)}</td>
                    <td>
                      {t.description || t.type}
                      {t.reversed ? ' (reversed)' : ''}
                    </td>
                    <td>{t.direction === 'in' ? <Money amount={t.amount} currency={a.currency} /> : ''}</td>
                    <td>{t.direction === 'out' ? <Money amount={t.amount} currency={a.currency} /> : ''}</td>
                    <td>
                      <Money amount={t.balance} currency={a.currency} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
    </div>
  );
}
