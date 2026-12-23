// Xmylo internet banking server: serves the built web app and its JSON API on one origin.
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.mjs';
import { createFineract } from './fineract.mjs';
import { createOidc } from './oidc.mjs';
import { createSessionStore } from './sessions.mjs';
import { openSecurityStore } from './security-store.mjs';
import { createBrevoMailer, createLogMailer, createSmtpMailer } from './mail.mjs';
import { createCompliance, createHub } from './services.mjs';

const flag = (value) => /^(1|true|yes)$/i.test(String(value ?? ''));

export function loadConfig(env = process.env) {
  const upstream = (env.FINERACT_UPSTREAM || 'https://localhost:8443').replace(/\/+$/, '');
  const issuer = (env.XMYLO_OIDC_ISSUER || 'http://localhost:4203/realms/xmylo').replace(/\/+$/, '');
  return {
    host: env.HOST || '0.0.0.0',
    port: Number(env.PORT || 8080),
    fineractUrl: `${upstream}/fineract-provider/api/v1/`,
    tenant: env.XMYLO_TENANT || 'default',
    allowSelfSigned: flag(env.FINERACT_ALLOW_SELF_SIGNED),
    secureCookie: flag(env.XMYLO_SECURE_COOKIE),
    trustProxy: flag(env.XMYLO_TRUST_PROXY),
    idleMs: Number(env.XMYLO_IDLE_MINUTES || 10) * 60_000,
    absoluteMs: Number(env.XMYLO_SESSION_HOURS || 8) * 3_600_000,
    staticDir: env.STATIC_DIR || fileURLToPath(new URL('../dist', import.meta.url)),
    // Where customers reach this app: Keycloak returns them to <publicUrl>/api/auth/callback, and
    // fingerprint / face keys are bound to its host name.
    publicUrl: env.XMYLO_PUBLIC_URL || 'http://localhost:4200',
    oidc: {
      issuer,
      internalUrl: env.XMYLO_OIDC_INTERNAL_URL || issuer,
      clientId: env.XMYLO_OIDC_CLIENT_ID || 'xmylo-internet-banking',
      clientSecret: env.XMYLO_OIDC_CLIENT_SECRET || ''
    },
    pinPepper: env.XMYLO_PIN_PEPPER || '',
    // The integration hub and the compliance service, each called with this bank's own key.
    hub: env.XMYLO_HUB_URL ? { url: env.XMYLO_HUB_URL, key: env.XMYLO_HUB_KEY || '' } : null,
    compliance: env.XMYLO_COMPLIANCE_URL ? { url: env.XMYLO_COMPLIANCE_URL, key: env.XMYLO_COMPLIANCE_KEY || '' } : null,
    dataDir: env.XMYLO_DATA_DIR || fileURLToPath(new URL('../.data', import.meta.url)),
    // Security emails (PIN changed or locked, devices added). smtp and brevo send real email; log prints them
    // to the console and only works outside production.
    mailDelivery: env.XMYLO_MAIL_DELIVERY || 'smtp',
    brevoKey: env.BREVO_API_KEY || '',
    production: env.NODE_ENV === 'production',
    smtp: {
      host: env.XMYLO_SMTP_HOST || '',
      port: Number(env.XMYLO_SMTP_PORT || 587),
      security: env.XMYLO_SMTP_SECURITY || 'starttls',
      user: env.XMYLO_SMTP_USER || '',
      password: env.XMYLO_SMTP_PASSWORD || '',
      from: env.XMYLO_MAIL_FROM || 'Xmylo <no-reply@xmylo.test>'
    }
  };
}

/** The mailer for security emails, or null (with a warning) when no SMTP server is set. */
export function createMailer(config, log = console.log) {
  if (config.mailDelivery === 'log') {
    if (config.production) throw new Error('XMYLO_MAIL_DELIVERY=log prints security emails and is not allowed in production.');
    return createLogMailer(log);
  }
  if (config.mailDelivery === 'brevo') return createBrevoMailer({ apiKey: config.brevoKey, from: config.smtp.from });
  if (config.mailDelivery !== 'smtp') throw new Error(`Unknown XMYLO_MAIL_DELIVERY: ${config.mailDelivery}`);
  if (!config.smtp.host) {
    log('Security emails are OFF: set XMYLO_SMTP_HOST to tell customers about PIN and device changes.');
    return null;
  }
  if (!['none', 'starttls', 'tls'].includes(config.smtp.security)) throw new Error('XMYLO_SMTP_SECURITY must be none, starttls or tls.');
  return createSmtpMailer(config.smtp);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; manifest-src 'self'; worker-src 'self'; font-src 'self'; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=(), publickey-credentials-create=(self), publickey-credentials-get=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin'
};

function serveStatic(req, res, pathname, root) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let file = normalize(join(root, decodeURIComponent(pathname)));
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(400);
    res.end();
    return;
  }
  let stat = existsSync(file) ? statSync(file) : null;
  const isAsset = pathname.startsWith('/assets/');
  if (!stat || stat.isDirectory()) {
    // Unknown paths are app routes, except under /assets where a miss is a real 404.
    if (isAsset || extname(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    file = join(root, 'index.html');
    stat = existsSync(file) ? statSync(file) : null;
    if (!stat) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('The web app has not been built. Run npm run build.');
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    // Built assets carry a content hash in their name, so they never change.
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
  });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

export function createServer(config = loadConfig(), { serveFiles = true, log, mailer, now, oidc, store, limits } = {}) {
  if (!oidc && !config.oidc.clientSecret) throw new Error('XMYLO_OIDC_CLIENT_SECRET is not set.');
  const fineract = createFineract({ baseUrl: config.fineractUrl, tenant: config.tenant, allowSelfSigned: config.allowSelfSigned });
  const sessions = createSessionStore({ idleMs: config.idleMs, absoluteMs: config.absoluteMs });
  if (!store) mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const security = store ?? openSecurityStore({ file: join(config.dataDir, 'security.db'), pepper: config.pinPepper });
  const api = createApi({
    fineract,
    oidc: oidc ?? createOidc(config.oidc),
    sessions,
    store: security,
    mailer: mailer === undefined ? createMailer(config, log) : mailer,
    publicUrl: config.publicUrl,
    hub: config.hub ? createHub({ ...config.hub, tenant: config.tenant }) : null,
    compliance: config.compliance ? createCompliance({ ...config.compliance, tenant: config.tenant }) : null,
    secureCookie: config.secureCookie,
    trustProxy: config.trustProxy,
    idleMs: config.idleMs,
    absoluteMs: config.absoluteMs,
    limits,
    log,
    now
  });
  const root = resolve(config.staticDir);

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (config.secureCookie) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      decodeURIComponent(pathname); // malformed escapes are a bad request, not a server error
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('ok');
      return;
    }
    try {
      if (await api(req, res, pathname)) return;
      if (serveFiles) serveStatic(req, res, pathname, root);
      else {
        res.writeHead(404);
        res.end();
      }
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  // Slow senders do not hold connections open. A selfie over a weak mobile connection still fits.
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.on('close', () => {
    sessions.close();
    api.close();
    if (!store) security.close();
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const server = createServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`Xmylo internet banking listening on http://${config.host}:${config.port} for ${config.publicUrl}`);
    console.log(`Sign-in: Keycloak at ${config.oidc.issuer} (client ${config.oidc.clientId}).`);
    if (config.allowSelfSigned) console.log('Fineract certificate checks are off (FINERACT_ALLOW_SELF_SIGNED). Local use only.');
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
