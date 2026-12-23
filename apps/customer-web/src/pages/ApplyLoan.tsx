import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type LoanPreview, type LoanProduct } from '../api';
import { amountInput, formatDate, formatMoney, withCommas } from '../format';
import { ErrorNotice, Field, Loading, Money, Notice, PageHeader, SelectField } from '../ui';

function plural(n: number, unit: string) {
  const u = unit.toLowerCase().replace(/s$/, '');
  return `${n} ${u}${n === 1 ? '' : 's'}`;
}

export function ApplyLoanPage() {
  const products = useQuery({ queryKey: ['loan-products'], queryFn: api.loanProducts, staleTime: 5 * 60_000 });
  const client = useQueryClient();
  const [product, setProduct] = useState<LoanProduct | null>(null);
  const [principal, setPrincipal] = useState('');
  const [repayments, setRepayments] = useState(0);
  const [preview, setPreview] = useState<LoanPreview | null>(null);
  const [fieldError, setFieldError] = useState<{ field?: string; message: string } | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [income, setIncome] = useState('');
  const [consent, setConsent] = useState(false);

  useEffect(() => {
    if (products.data?.products.length === 1 && !product) choose(products.data.products[0]);
  }, [products.data, product]);

  function choose(p: LoanProduct) {
    setProduct(p);
    setPrincipal(String(p.principal.default));
    setRepayments(p.repayments.default);
    setPreview(null);
    setFieldError(null);
  }

  const previewMutation = useMutation({
    mutationFn: () => api.previewLoan({ productId: product!.id, principal, repayments }),
    onSuccess: (data) => {
      setPreview(data);
      setAgreed(false);
    },
    onError: (error) => setFieldError({ field: error instanceof ApiError ? error.field : undefined, message: (error as Error).message })
  });

  const apply = useMutation({
    mutationFn: () => api.applyForLoan({ productId: product!.id, principal, repayments, monthlyIncome: income, creditConsent: consent }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['overview'] });
    }
  });

  if (products.isPending) return <Loading label="Loading loan options" />;
  if (products.isError) return <ErrorNotice error={products.error} retry={() => products.refetch()} />;

  if (apply.isSuccess && apply.data.decision === 'decline') {
    return (
      <div className="narrow">
        <PageHeader title="We can't offer this loan right now" back={{ to: '/loans', label: 'Loans' }} />
        <section className="panel form-panel">
          <p>No application was put on file. Here is why, and what can help:</p>
          <ul className="reason-list">
            {apply.data.reasons.map((r) => (
              <li key={r.code}>
                <strong>{r.message}</strong>
                <span className="sub">{r.advice}</span>
              </li>
            ))}
          </ul>
          <p className="muted small">You can ask for a person to look at this decision at any branch.</p>
          <div className="button-row">
            <button type="button" className="button" onClick={() => (apply.reset(), setPreview(null))}>
              Try a different amount
            </button>
          </div>
        </section>
      </div>
    );
  }

  if (apply.isSuccess) {
    return (
      <div className="narrow">
        <section className="result-card">
          <span className="result-icon" aria-hidden="true">
            ✓
          </span>
          <h1>Application sent</h1>
          <p>
            You asked for <strong>{formatMoney(Number(principal), product!.currency)}</strong> over {plural(repayments, product!.frequency)}. {' '}
            {apply.data.decision === 'approve' ? 'It passed our credit check. Your branch will confirm it and pay it out.' : 'A loan officer will look at it, usually within two working days, and may call you.'}
          </p>
          <div className="button-row">
            <Link to={apply.data.loanId ? `/loans/${apply.data.loanId}` : '/loans'} className="button">
              Follow your application
            </Link>
            <Link to="/" className="button button-quiet">
              Back to accounts
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const list = products.data.products;
  const amountNumber = Number(principal || 0);
  const outOfRange = product && principal !== '' && (amountNumber < product.principal.min || amountNumber > product.principal.max);

  function submitPreview(e: FormEvent) {
    e.preventDefault();
    setFieldError(null);
    if (!product) return;
    if (!principal || outOfRange) {
      setFieldError({
        field: 'principal',
        message: `Choose an amount between ${formatMoney(product.principal.min, product.currency)} and ${formatMoney(product.principal.max, product.currency)}.`
      });
      return;
    }
    previewMutation.mutate();
  }

  return (
    <div className="narrow">
      <PageHeader title="Apply for a loan" back={{ to: '/loans', label: 'Loans' }} />
      {list.length === 0 ? (
        <Notice>There are no loan products you can apply for online right now. Please speak to your branch.</Notice>
      ) : (
        <>
          {list.length > 1 && (
            <div className="choice-grid" role="radiogroup" aria-label="Loan product">
              {list.map((p) => (
                <button key={p.id} type="button" role="radio" aria-checked={product?.id === p.id} className="choice" onClick={() => choose(p)}>
                  <span className="choice-title">{p.name}</span>
                  <span className="choice-meta">
                    {formatMoney(p.principal.min, p.currency)} – {formatMoney(p.principal.max, p.currency)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {product && (
            <form className="panel form-panel" onSubmit={submitPreview} noValidate>
              <h2>{product.name}</h2>
              {product.description && <p className="muted">{product.description}</p>}
              <p className="rate-line">
                Interest {product.interestRatePerPeriod}% {product.interestPeriod.toLowerCase()}
                {product.annualInterestRate !== null ? ` (${product.annualInterestRate}% a year)` : ''}
              </p>
              <Field
                label="How much do you need?"
                hint={`Between ${formatMoney(product.principal.min, product.currency)} and ${formatMoney(product.principal.max, product.currency)}`}
                prefix="₦"
                inputMode="decimal"
                value={withCommas(principal)}
                onChange={(e) => {
                  setPrincipal(amountInput(e.target.value));
                  setPreview(null);
                }}
                error={fieldError?.field === 'principal' ? fieldError.message : outOfRange ? 'This amount is outside the range for this loan.' : null}
              />
              <SelectField
                label="Repay over"
                value={String(repayments)}
                onChange={(v) => {
                  setRepayments(Number(v));
                  setPreview(null);
                }}
                error={fieldError?.field === 'repayments' ? fieldError.message : null}
              >
                {Array.from({ length: product.repayments.max - product.repayments.min + 1 }, (_, i) => product.repayments.min + i).map((n) => (
                  <option key={n} value={n}>
                    {plural(n * product.repaymentEvery, product.frequency)} ({n} repayments)
                  </option>
                ))}
              </SelectField>
              {fieldError && !fieldError.field && <Notice tone="error">{fieldError.message}</Notice>}
              {!preview && (
                <button type="submit" className="button" disabled={previewMutation.isPending}>
                  {previewMutation.isPending ? 'Working it out…' : 'See what I would repay'}
                </button>
              )}
            </form>
          )}

          {product && preview && (
            <section className="panel form-panel" aria-labelledby="preview-heading">
              <h2 id="preview-heading">What you would repay</h2>
              <dl className="summary-list">
                <div>
                  <dt>You borrow</dt>
                  <dd>
                    <Money amount={preview.principal} currency={preview.currency} />
                  </dd>
                </div>
                <div>
                  <dt>Interest</dt>
                  <dd>
                    <Money amount={preview.interest} currency={preview.currency} />
                  </dd>
                </div>
                <div className="summary-total">
                  <dt>Total to repay</dt>
                  <dd>
                    <Money amount={preview.total} currency={preview.currency} />
                  </dd>
                </div>
                <div>
                  <dt>Each repayment</dt>
                  <dd>
                    about <Money amount={preview.periods[0]?.total ?? 0} currency={preview.currency} />, first due{' '}
                    {formatDate(preview.periods[0]?.dueDate)}
                  </dd>
                </div>
              </dl>
              <details className="schedule-details">
                <summary>See all {preview.periods.length} repayments</summary>
                <ol className="mini-schedule">
                  {preview.periods.map((p) => (
                    <li key={p.number}>
                      <span>{formatDate(p.dueDate)}</span>
                      <Money amount={p.total} currency={preview.currency} />
                    </li>
                  ))}
                </ol>
              </details>
              <p className="muted small">
                Dates assume the loan is paid out today. Your branch confirms the final terms when it approves the loan.
              </p>
              <label className="check">
                <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                <span>I understand these repayments and want to apply.</span>
              </label>
              <Field label="Your monthly income" hint="After tax. Include salary and business income." prefix="₦" inputMode="decimal" value={withCommas(income)} onChange={(e) => setIncome(amountInput(e.target.value))} />
              <label className="check">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                <span>I agree to the bank getting my credit report from the credit bureaus (CRC, FirstCentral, CreditRegistry) to decide on this loan.</span>
              </label>
              {apply.isError && <ErrorNotice error={apply.error} />}
              <div className="button-row">
                <button type="button" className="button button-quiet" onClick={() => setPreview(null)}>
                  Change amount
                </button>
                <button type="button" className="button" disabled={!agreed || !consent || !Number(income) || apply.isPending} onClick={() => apply.mutate()}>
                  {apply.isPending ? 'Checking your credit…' : 'Send application'}
                </button>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
