// Airtime, data, electricity and cable TV.
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, newRequestId, type PaymentReceipt, type PaymentRequest } from '../api';
import { Approve } from '../approve';
import { amountInput, formatMoney, groupDigits, withCommas } from '../format';
import { PaymentReceiptView, RecentPayments } from '../payments';
import { ErrorNotice, Field, Loading, Money, Notice, PageHeader, SelectField } from '../ui';

type Bill = Extract<PaymentRequest, { kind: 'bill' }>;

export function BillsPage() {
  const client = useQueryClient();
  const options = useQuery({ queryKey: ['transfer-options'], queryFn: api.transferOptions });
  const categories = useQuery({ queryKey: ['bill-categories'], queryFn: api.billCategories, staleTime: 3_600_000 });
  const [category, setCategory] = useState('');
  const [billerId, setBillerId] = useState('');
  const [itemId, setItemId] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [amount, setAmount] = useState('');
  const [fromId, setFromId] = useState('');
  const [error, setError] = useState<ApiError | null>(null);
  const [review, setReview] = useState<{ request: Bill; name: string | null; biller: string; item: string; fee: number } | null>(null);
  const [paid, setPaid] = useState<PaymentReceipt | null>(null);

  const chosen = category || categories.data?.categories[0]?.id || '';
  const billers = useQuery({ queryKey: ['billers', chosen], queryFn: () => api.billers(chosen), enabled: !!chosen, staleTime: 3_600_000 });
  const biller = billers.data?.billers.find((b) => b.id === billerId) ?? billers.data?.billers[0];
  const items = useQuery({ queryKey: ['bill-items', biller?.id], queryFn: () => api.billItems(biller!.id), enabled: !!biller, staleTime: 3_600_000 });
  const item = items.data?.items.find((i) => i.id === itemId) ?? items.data?.items[0];
  const value = item?.amount ? String(item.amount) : amount;
  const from = options.data?.from.find((a) => String(a.id) === fromId) ?? options.data?.from[0];

  const check = useMutation({
    mutationFn: async () => {
      const who = biller!.validates ? await api.validateBill({ category: chosen, billerId: biller!.id, itemId: item!.id, customerId }) : null;
      return { name: who?.customerName ?? null, fee: (await api.fee('bill', value)).total };
    },
    onSuccess: ({ name, fee }) =>
      setReview({ name, fee, biller: biller!.name, item: item!.name, request: { requestId: newRequestId(), kind: 'bill', fromAccountId: from!.id, category: chosen, billerId: biller!.id, itemId: item!.id, customerId, amount: value } }),
    onError: (e) => setError(e instanceof ApiError ? e : new ApiError(0, 'Something went wrong. Please try again.'))
  });

  if (options.isPending || categories.isPending) return <Loading label="Loading bills" />;
  if (options.isError) return <ErrorNotice error={options.error} retry={() => options.refetch()} />;
  if (categories.isError) return <ErrorNotice error={categories.error} retry={() => categories.refetch()} />;
  if (!from) return <Notice>You need an active savings account to pay bills from.</Notice>;

  const at = (field: string) => (error?.field === field ? error.message : null);
  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!biller || !item) return;
    if (!/^[0-9A-Za-z-]{6,20}$/.test(customerId)) return setError(new ApiError(0, `Enter the ${biller.customerLabel.toLowerCase()}.`, 'customerId'));
    if (!(Number(value) > 0)) return setError(new ApiError(0, 'Enter an amount.', 'amount'));
    check.mutate();
  }

  if (paid) {
    return (
      <div className="narrow">
        <PaymentReceiptView
          receipt={paid}
          againLabel="Pay another bill"
          onAgain={() => {
            setPaid(null);
            setReview(null);
            setAmount('');
          }}
        />
      </div>
    );
  }
  if (review) {
    return (
      <div className="narrow">
        <PageHeader title="Check and confirm" />
        <section className="panel form-panel review">
          <p className="review-amount">
            <Money amount={Number(review.request.amount)} />
          </p>
          <dl className="summary-list">
            <div>
              <dt>For</dt>
              <dd>
                {review.biller}: {review.item}
                <span className="sub tnum">{review.request.customerId}</span>
              </dd>
            </div>
            {review.name && (
              <div>
                <dt>Name</dt>
                <dd>{review.name}</dd>
              </div>
            )}
            <div>
              <dt>From</dt>
              <dd>
                {from.product}
                <span className="sub tnum">{groupDigits(from.accountNo)}</span>
              </dd>
            </div>
            <div>
              <dt>Fee</dt>
              <dd>{review.fee ? formatMoney(review.fee) : 'Free'}</dd>
            </div>
          </dl>
          <button type="button" className="link-button" onClick={() => setReview(null)}>
            Edit details
          </button>
          <Approve
            label={`Pay ${formatMoney(Number(review.request.amount) + review.fee)}`}
            what="payment"
            amount={Number(review.request.amount)}
            submit={(approval) => api.pay(review.request, approval)}
            challenge={() => api.challenge(review.request)}
            onDone={(r: PaymentReceipt) => {
              setPaid(r);
              for (const key of ['overview', 'transfer-options', 'payments']) client.invalidateQueries({ queryKey: [key] });
            }}
          />
        </section>
      </div>
    );
  }
  return (
    <div className="narrow">
      <PageHeader title="Pay a bill" />
      {categories.data.provider.mode === 'simulator' && <Notice tone="warning">Test mode: no real bill is paid.</Notice>}
      <div className="segmented" role="radiogroup" aria-label="What to pay for">
        {categories.data.categories.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={c.id === chosen}
            onClick={() => {
              setCategory(c.id);
              setBillerId('');
              setItemId('');
              setError(null);
            }}
          >
            {c.name}
          </button>
        ))}
      </div>
      <form className="panel form-panel" onSubmit={submit} noValidate>
        {billers.isPending || (biller && items.isPending) ? (
          <Loading label="Loading options" />
        ) : billers.isError || items.isError ? (
          <ErrorNotice error={billers.error ?? items.error} retry={() => (billers.refetch(), items.refetch())} />
        ) : !biller || !item ? (
          <Notice>Nothing to pay here right now.</Notice>
        ) : (
          <>
            <SelectField label="Who to pay" value={biller.id} onChange={(x) => (setBillerId(x), setItemId(''))} error={at('billerId')}>
              {billers.data!.billers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </SelectField>
            {items.data!.items.length > 1 && (
              <SelectField label="What to buy" value={item.id} onChange={setItemId} error={at('itemId')}>
                {items.data!.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                    {i.amount ? ` (${formatMoney(i.amount)})` : ''}
                  </option>
                ))}
              </SelectField>
            )}
            <Field label={biller.customerLabel} inputMode="numeric" value={customerId} onChange={(e) => setCustomerId(e.target.value.replace(/\s+/g, ''))} error={at('customerId')} />
            {!item.amount && <Field label="Amount" prefix="₦" inputMode="decimal" value={withCommas(amount)} onChange={(e) => setAmount(amountInput(e.target.value))} error={at('amount')} />}
            <SelectField label="Pay from" value={String(from.id)} onChange={setFromId}>
              {options.data.from.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.product} · {groupDigits(a.accountNo)} · {formatMoney(a.balance)}
                </option>
              ))}
            </SelectField>
            {error && !['billerId', 'itemId', 'customerId', 'amount'].includes(error.field ?? '') && <Notice tone="error">{error.message}</Notice>}
            <button type="submit" className="button" disabled={check.isPending}>
              {check.isPending ? 'Checking…' : 'Continue'}
            </button>
          </>
        )}
      </form>
      <RecentPayments kind="bill" />
    </div>
  );
}
