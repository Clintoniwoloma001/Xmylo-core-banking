// Sends plain-text email over SMTP with Node's standard library (no dependencies).
// Used for security emails (PIN and device changes). Supports plain SMTP (local test mailbox), STARTTLS and implicit TLS.
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

const EMAIL = /^[^\s@<>"',;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function isEmail(value) {
  return typeof value === 'string' && value.length <= 254 && EMAIL.test(value);
}

/** a•••••@xmylo.test */
export function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  return `${name.slice(0, 1)}${'•'.repeat(Math.max(3, Math.min(name.length - 1, 6)))}@${domain}`;
}

/**
 * @param {{ host: string, port: number, security: 'none'|'starttls'|'tls', user?: string, password?: string,
 *           from: string, timeoutMs?: number }} options
 */
export function createSmtpMailer({ host, port, security, user, password, from, timeoutMs = 15_000 }) {
  const fromAddress = (/<([^>]+)>/.exec(from) || [, from])[1].trim();
  if (!isEmail(fromAddress)) throw new Error('XMYLO_MAIL_FROM must contain a valid email address.');

  function connect() {
    return new Promise((resolve, reject) => {
      const socket =
        security === 'tls' ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timed out')));
      socket.once(security === 'tls' ? 'secureConnect' : 'connect', () => resolve(socket));
      socket.once('error', reject);
    });
  }

  /** Reads SMTP replies (multi-line aware) one at a time. */
  function replies(socket) {
    let buffer = '';
    let lines = [];
    const ready = [];
    const waiting = [];
    const fail = (error) => {
      while (waiting.length) waiting.shift().reject(error);
    };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let at;
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at).replace(/\r$/, '');
        buffer = buffer.slice(at + 1);
        lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) {
          const reply = { code: Number(line.slice(0, 3)), text: lines.join('\n') };
          lines = [];
          const next = waiting.shift();
          if (next) next.resolve(reply);
          else ready.push(reply);
        }
      }
    };
    const onError = (error) => fail(error);
    const onClose = () => fail(new Error('SMTP connection closed'));
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    return {
      next: () =>
        ready.length ? Promise.resolve(ready.shift()) : new Promise((resolve, reject) => waiting.push({ resolve, reject })),
      detach() {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      }
    };
  }

  function message({ to, subject, text }) {
    const body = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8')
      .toString('base64')
      .replace(/.{76}/g, '$&\r\n');
    return [
      `From: ${from}`,
      `To: <${to}>`,
      `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${randomUUID()}@${fromAddress.split('@')[1]}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      body,
      ''
    ].join('\r\n');
  }

  async function send({ to, subject, text }) {
    if (!isEmail(to)) throw new Error('Refusing to send to an invalid address');
    let socket = await connect();
    let reader = replies(socket);
    // Labels, not the commands themselves, go into errors so credentials never reach a log.
    const step = async (line, ok, label) => {
      if (line !== null) socket.write(`${line}\r\n`);
      const reply = await reader.next();
      if (!ok.includes(reply.code)) throw new Error(`SMTP ${label} refused (${reply.code})`);
      return reply;
    };
    try {
      await step(null, [220], 'greeting');
      let hello = await step(`EHLO xmylo`, [250], 'EHLO');
      if (security === 'starttls') {
        await step('STARTTLS', [220], 'STARTTLS');
        reader.detach();
        socket = await new Promise((resolve, reject) => {
          const secure = tls.connect({ socket, servername: host }, () => resolve(secure));
          secure.once('error', reject);
        });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timed out')));
        reader = replies(socket);
        hello = await step('EHLO xmylo', [250], 'EHLO');
      }
      if (user && password) {
        if (!/AUTH[ =][^\n]*PLAIN/i.test(hello.text)) throw new Error('SMTP server does not offer AUTH PLAIN');
        await step(`AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`, 'utf8').toString('base64')}`, [235], 'AUTH');
      }
      await step(`MAIL FROM:<${fromAddress}>`, [250], 'MAIL FROM');
      await step(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO');
      await step('DATA', [354], 'DATA');
      await step(`${message({ to, subject, text })}.`, [250], 'message');
      socket.write('QUIT\r\n');
    } finally {
      socket.end();
    }
  }

  return { send };
}

/** Development only: prints the message instead of sending it. */
export function createLogMailer(log = console.log) {
  return {
    async send({ to, subject, text }) {
      log(`[dev mail] to ${to} | ${subject}\n${text}`);
    }
  };
}
