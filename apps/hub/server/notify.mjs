// Text messages and emails to customers: one-time codes, account numbers, approval requests.
//  - SMS through Termii (XMYLO_SMS_PROVIDER=termii, TERMII_API_KEY, TERMII_SENDER_ID), a Nigerian SMS
//    gateway: POST {base}/api/sms/send with to, from, sms, type "plain", channel "dnd" and api_key.
//    Check the sender ID is registered and the DND route is enabled on the Termii account.
//  - Locally (XMYLO_SMS_PROVIDER=mailbox) each text message lands in the test mailbox as an email to
//    <phone>@sms.xmylo.test, so the demo needs no SMS account.
export function createNotifier({ mailer, sms = { provider: 'mailbox', domain: 'sms.xmylo.test' }, log = console.log, fetchImpl = fetch }) {
  const intl = (phone) => `234${String(phone).replace(/\D/g, '').replace(/^234/, '').replace(/^0/, '')}`;
  return {
    async email(to, subject, text) {
      if (!to) return;
      await mailer.send({ to, subject, text });
    },
    async sms(phone, text) {
      if (sms.provider === 'termii') {
        const res = await fetchImpl(new URL('/api/sms/send', sms.baseUrl ?? 'https://api.ng.termii.com'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: intl(phone), from: sms.senderId, sms: text, type: 'plain', channel: 'dnd', api_key: sms.apiKey }),
          signal: AbortSignal.timeout(15_000)
        });
        if (!res.ok) throw new Error(`Termii refused the message (${res.status}).`);
        return;
      }
      if (sms.provider === 'log') return log(`[sms] to ${phone}: ${text}`);
      await mailer.send({ to: `${String(phone).replace(/\D/g, '')}@${sms.domain ?? 'sms.xmylo.test'}`, subject: `SMS to ${phone}`, text });
    }
  };
}
