// node --test docker/mailbox/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { smtp, web } from './mailbox.mjs';

let smtpPort;
let webUrl;

before(async () => {
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  smtpPort = smtp.address().port;
  webUrl = `http://127.0.0.1:${web.address().port}`;
});

after(() => {
  smtp.close();
  web.close();
});

/** Plays an SMTP conversation, waiting for each reply before the next line. */
function converse(lines) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(smtpPort, '127.0.0.1');
    const replies = [];
    let pending = '';
    let i = 0;
    socket.on('data', (chunk) => {
      pending += chunk.toString();
      // A reply is complete when its last line has a space after the code.
      if (!/(^|\n)\d{3} [^\n]*\r\n$/.test(pending)) return;
      replies.push(pending.trim());
      pending = '';
      if (i < lines.length) socket.write(lines[i++] + '\r\n');
      else socket.end();
    });
    socket.on('end', () => resolve(replies));
    socket.on('error', reject);
  });
}

test('stores a message sent with AUTH LOGIN and quoted-printable text', async () => {
  const replies = await converse([
    'EHLO fineract',
    'AUTH LOGIN',
    Buffer.from('xmylo').toString('base64'),
    Buffer.from('secret').toString('base64'),
    'MAIL FROM:<no-reply@xmylo.test>',
    'RCPT TO:<Ada@Xmylo.test>',
    'DATA',
    [
      'Subject: =?UTF-8?Q?Your_Xmylo_sign-in_code?=',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello ada. Your Xmylo sign-in code is 482913. It expires in 5 minutes=',
      '.. Thank you',
      '.'
    ].join('\r\n'),
    'QUIT'
  ]);
  assert.match(replies.at(-2), /^250/);
  const list = await (await fetch(`${webUrl}/api/messages?to=ada@xmylo.test`)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].subject, 'Your Xmylo sign-in code');
  assert.equal(list[0].code, '482913');
  assert.match(list[0].text, /expires in 5 minutes\. Thank you$/);
});

test('the web page escapes message content', async () => {
  await converse(['HELO x', 'MAIL FROM:<a@b>', 'RCPT TO:<x@xmylo.test>', 'DATA', 'Subject: <script>alert(1)</script>\r\n\r\nhi\r\n.', 'QUIT']);
  const html = await (await fetch(webUrl)).text();
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('refuses DATA before a recipient and writes', async () => {
  const replies = await converse(['HELO x', 'DATA', 'QUIT']);
  assert.match(replies[2], /^503/);
  assert.equal((await fetch(`${webUrl}/api/messages`, { method: 'POST' })).status, 405);
});
