// Xmylo test mailbox: catches the emails Fineract sends (sign-in codes) so they can be read locally.
// Nothing is relayed anywhere. Messages live in memory and disappear on restart.
//
//   SMTP  :1025  (inside the Docker network only; Fineract sends here)
//   Web   :8025  (published on http://localhost:4202) lists messages, /api/messages returns JSON
//
// Only for a local demo. In production, point Fineract at a real email or SMS provider.
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const SMTP_PORT = Number(process.env.SMTP_PORT || 1025);
const HTTP_PORT = Number(process.env.HTTP_PORT || 8025);
const HOST = process.env.HOST || '0.0.0.0';
const KEEP = 200;
const MAX_MESSAGE = 1024 * 1024;

/** @type {Array<{id:string, receivedAt:string, from:string, to:string[], subject:string, text:string, code:string|null}>} */
const messages = [];

// ---------- MIME, just enough for plain notification emails

function decodeWords(value) {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, enc, data) => {
    const bytes =
      enc.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return decodeBytes(bytes, charset);
  });
}

function decodeBytes(bytes, charset = 'utf-8') {
  try {
    return new TextDecoder(charset.toLowerCase() === 'us-ascii' ? 'utf-8' : charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function splitHeaders(raw) {
  const at = raw.search(/\r?\n\r?\n/);
  const head = at === -1 ? raw : raw.slice(0, at);
  const body = at === -1 ? '' : raw.slice(at).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { headers, body };
}

function param(header, name) {
  const match = new RegExp(`${name}="?([^";]+)"?`, 'i').exec(header || '');
  return match ? match[1] : undefined;
}

function decodeBody(body, headers) {
  const encoding = (headers['content-transfer-encoding'] || '').toLowerCase();
  const charset = param(headers['content-type'], 'charset') || 'utf-8';
  let bytes;
  if (encoding === 'base64') bytes = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  else if (encoding === 'quoted-printable') {
    bytes = Buffer.from(
      body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))),
      'latin1'
    );
  } else bytes = Buffer.from(body, 'latin1');
  return decodeBytes(bytes, charset);
}

function textOf(raw) {
  const { headers, body } = splitHeaders(raw);
  const type = (headers['content-type'] || 'text/plain').toLowerCase();
  if (type.startsWith('multipart/')) {
    const boundary = param(headers['content-type'], 'boundary');
    if (!boundary) return { headers, text: body };
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith('--'));
    const decoded = parts.map((p) => textOf(p.replace(/^\r?\n/, '')));
    const plain = decoded.find((p) => (p.headers['content-type'] || 'text/plain').toLowerCase().startsWith('text/plain'));
    return { headers, text: (plain || decoded[0] || { text: '' }).text };
  }
  let text = decodeBody(body, headers);
  if (type.startsWith('text/html')) text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ');
  return { headers, text: text.trim() };
}

function store(envelope, raw) {
  const { headers, text } = textOf(raw);
  const subject = decodeWords(headers.subject || '(no subject)');
  // Sign-in emails say "code is 123456"; fall back to the first 4 to 8 digit run.
  const code = (/(?:code|token)(?: is|:)\s*([A-Za-z0-9]{4,10})\b/i.exec(text) || /\b(\d{4,8})\b/.exec(text) || [])[1] || null;
  const message = {
    id: randomUUID(),
    receivedAt: new Date().toISOString(),
    from: envelope.from,
    to: envelope.to,
    subject,
    text,
    code
  };
  messages.unshift(message);
  messages.length = Math.min(messages.length, KEEP);
  console.log(`mail to ${message.to.join(', ')}: ${subject}`);
  return message;
}

// ---------- SMTP

export const smtp = net.createServer((socket) => {
  socket.setTimeout(60_000, () => socket.destroy());
  let buffer = '';
  let mode = 'command'; // command | data | auth-plain | auth-login-user | auth-login-pass
  let envelope = { from: '', to: [] };
  let data = '';
  const say = (line) => socket.write(`${line}\r\n`);
  say('220 xmylo-mailbox ESMTP test mailbox');

  function onLine(line) {
    if (mode === 'data') {
      if (line === '.') {
        store(envelope, data);
        envelope = { from: '', to: [] };
        data = '';
        mode = 'command';
        say('250 2.0.0 Stored');
        return;
      }
      data += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
      if (data.length > MAX_MESSAGE) {
        say('552 5.3.4 Message too big');
        socket.end();
      }
      return;
    }
    if (mode === 'auth-plain' || mode === 'auth-login-pass') {
      mode = 'command';
      say('235 2.7.0 Accepted');
      return;
    }
    if (mode === 'auth-login-user') {
      mode = 'auth-login-pass';
      say('334 UGFzc3dvcmQ6');
      return;
    }
    const [verb, ...rest] = line.split(' ');
    const arg = rest.join(' ');
    switch (verb.toUpperCase()) {
      case 'EHLO':
        socket.write('250-xmylo-mailbox\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SIZE 1048576\r\n');
        break;
      case 'HELO':
        say('250 xmylo-mailbox');
        break;
      case 'AUTH': {
        const [mech, initial] = arg.split(' ');
        if (/^PLAIN$/i.test(mech)) {
          if (initial) say('235 2.7.0 Accepted');
          else {
            mode = 'auth-plain';
            say('334 ');
          }
        } else if (/^LOGIN$/i.test(mech)) {
          mode = initial ? 'auth-login-pass' : 'auth-login-user';
          say(initial ? '334 UGFzc3dvcmQ6' : '334 VXNlcm5hbWU6');
        } else say('504 5.5.4 Unsupported mechanism');
        break;
      }
      case 'MAIL':
        envelope = { from: (/<([^>]*)>/.exec(arg) || [, ''])[1], to: [] };
        say('250 2.1.0 OK');
        break;
      case 'RCPT': {
        const to = (/<([^>]*)>/.exec(arg) || [, ''])[1];
        if (envelope.to.length >= 50) say('452 4.5.3 Too many recipients');
        else {
          envelope.to.push(to.toLowerCase());
          say('250 2.1.5 OK');
        }
        break;
      }
      case 'DATA':
        if (!envelope.to.length) say('503 5.5.1 RCPT first');
        else {
          mode = 'data';
          data = '';
          say('354 End data with <CR><LF>.<CR><LF>');
        }
        break;
      case 'RSET':
        envelope = { from: '', to: [] };
        say('250 2.0.0 OK');
        break;
      case 'NOOP':
        say('250 2.0.0 OK');
        break;
      case 'STARTTLS':
        say('454 4.7.0 TLS not available');
        break;
      case 'QUIT':
        say('221 2.0.0 Bye');
        socket.end();
        break;
      default:
        say('502 5.5.2 Command not recognised');
    }
  }

  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    if (buffer.length > MAX_MESSAGE * 2) return socket.destroy();
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at).replace(/\r$/, '');
      buffer = buffer.slice(at + 1);
      onLine(line);
    }
  });
  socket.on('error', () => {});
});

// ---------- web

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CSS = `
body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f5fa;color:#1a1a2e}
header{background:#1a1a2e;color:#fff;padding:16px 24px;display:flex;align-items:baseline;gap:16px;flex-wrap:wrap}
header h1{font-size:18px;margin:0}header p{margin:0;color:#c9cce0;font-size:13px}
main{max-width:860px;margin:24px auto;padding:0 16px}
.empty{background:#fff;border:1px solid #e2e4ee;border-radius:12px;padding:32px;text-align:center;color:#4f5370}
article{background:#fff;border:1px solid #e2e4ee;border-radius:12px;padding:16px 20px;margin-bottom:12px}
.meta{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;color:#6e7290;font-size:13px}
h2{font-size:16px;margin:4px 0 8px}
.code{display:inline-block;font:600 28px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.18em;background:#dfe3fb;color:#243085;border-radius:8px;padding:6px 14px;margin:4px 0 8px;user-select:all}
pre{white-space:pre-wrap;margin:0;font:inherit;color:#4f5370}
`;

function page() {
  const items = messages.length
    ? messages
        .map(
          (m) => `<article>
  <div class="meta"><span>To ${esc(m.to.join(', '))}</span><time datetime="${esc(m.receivedAt)}">${esc(
            new Date(m.receivedAt).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'medium' })
          )}</time></div>
  <h2>${esc(m.subject)}</h2>
  ${m.code ? `<div class="code" aria-label="Code">${esc(m.code)}</div>` : ''}
  <pre>${esc(m.text)}</pre>
</article>`
        )
        .join('\n')
    : '<p class="empty">No messages yet. Sign in to the staff console or internet banking and the sign-in code will appear here.</p>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="4"><meta name="robots" content="noindex">
<title>Xmylo test mailbox</title><link rel="stylesheet" href="/style.css"></head>
<body><header><h1>Xmylo test mailbox</h1><p>Local only. Emails Fineract sends land here instead of real inboxes. Refreshes every few seconds.</p></header>
<main>${items}</main></body></html>`;
}

export const web = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mailbox');
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, headers).end();
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(page());
  } else if (url.pathname === '/style.css') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/css; charset=utf-8' }).end(CSS);
  } else if (url.pathname === '/api/messages') {
    const to = url.searchParams.get('to')?.toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit')) || 20, KEEP);
    const list = (to ? messages.filter((m) => m.to.includes(to)) : messages).slice(0, limit);
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify(list));
  } else if (url.pathname === '/healthz') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' }).end('ok');
  } else {
    res.writeHead(404, headers).end();
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  smtp.listen(SMTP_PORT, HOST, () => console.log(`SMTP on ${HOST}:${SMTP_PORT}`));
  web.listen(HTTP_PORT, HOST, () => console.log(`Mailbox on http://${HOST}:${HTTP_PORT}`));
  const stop = () => {
    smtp.close();
    web.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
