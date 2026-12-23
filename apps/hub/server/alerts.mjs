// Emails to customers about their money: every deposit, withdrawal, fee and reversal (whichever way it was made:
// branch, internet banking, another bank), and loan repayments that are due or missed. Read from core banking every
// minute through two hidden reports (scripts/reports/reports.sql), so nothing that posts there is missed.
const LAGOS = 3_600_000;
const REMIND_EVERY = 3_600_000;
const NAMES = { 1: ['Credit', 'was paid into'], 2: ['Debit', 'was taken from'], 3: ['Interest', 'was paid into'], 4: ['Fee', 'was charged to'], 5: ['Fee', 'was charged to'], 7: ['Fee', 'was charged to'] };

export function createAlerts({ core, store, notify, bankName, enabled = true, log = () => {}, now = () => Date.now() }) {
  const money = (n) => `NGN ${Number(n).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const hidden = (no) => `****${String(no).slice(-4)}`;
  let polledAt = now() - 5 * 60_000;
  let remindedAt = 0;

  async function read(name, params) {
    const a = await core.get(`runreports/${encodeURIComponent(name)}?${new URLSearchParams({ genericResultSet: 'true', ...params })}`);
    const columns = (a?.columnHeaders ?? []).map((c) => c.columnName);
    return (a?.data ?? []).map((d) => Object.fromEntries(columns.map((c, i) => [c, d.row[i]])));
  }
  /** Sends once per key. A mail failure is tried again at the next look, for as long as core banking still lists it. */
  async function once(key, to, subject, text) {
    if (!to || store.alerted(key)) return 0;
    try {
      await notify.email(to, subject, text);
    } catch (error) {
      log(`alert not sent: ${error.message}`);
      return 0;
    }
    store.markAlerted(key);
    return 1;
  }
  const foot = `\n\nIf you do not recognise this, call ${bankName} at once. We never ask for your password, PIN or codes.`;

  return {
    async tick() {
      if (!enabled) return 0;
      const t = now();
      if (t - polledAt < 60_000) return 0;
      let sent = 0;
      // Looks back over the whole gap since the last good look plus ten minutes, so an outage loses nothing (up to a day).
      const minutes = Math.min(1440, Math.ceil((t - polledAt) / 60_000) + 10);
      for (const x of await read('Xmylo Transaction Alerts', { R_minutes: String(minutes) })) {
        const [word, verb] = NAMES[x.type] ?? NAMES[1];
        const account = hidden(x.account);
        const told = store.alerted(`tx:${x.id}`);
        if (x.reversed === true || x.reversed === 'true') {
          // Taken and given back before we looked: nothing happened as far as the customer is concerned.
          if (told) sent += await once(`rev:${x.id}`, x.email, `${bankName}: ${word.toLowerCase()} of ${money(x.amount)} reversed`, `Dear ${x.name},\n\nThe ${word.toLowerCase()} of ${money(x.amount)} on account ${account} has been reversed.${foot}`);
          continue;
        }
        sent += await once(`tx:${x.id}`, x.email, `${bankName}: ${word.toLowerCase()} of ${money(x.amount)}`, `Dear ${x.name},\n\n${money(x.amount)} ${verb} your account ${account}.\n\nReference: ${x.reference || x.id}\nBalance: ${money(x.balance)}${foot}`);
      }
      polledAt = t;
      const hour = new Date(t + LAGOS).getUTCHours();
      if (hour >= 8 && hour < 18 && t - remindedAt >= REMIND_EVERY) {
        for (const x of await read('Xmylo Repayment Reminders', {})) {
          const when = Number(x.days) > 0 ? `is due in ${x.days} days` : Number(x.days) === 0 ? 'is due today' : 'was due yesterday and has not been paid';
          sent += await once(`due:${x.loan}:${x.installment}:${x.days}`, x.email, `${bankName}: loan repayment ${Number(x.days) < 0 ? 'overdue' : 'due'}`, `Dear ${x.name},\n\nYour repayment of ${money(x.amount)} on loan ${hidden(x.loan)} ${when}. Please keep enough money in your account, or pay at any branch.\n\n${bankName}`);
        }
        remindedAt = t;
      }
      store.forgetAlerts(t - 40 * 86_400_000);
      return sent;
    }
  };
}
