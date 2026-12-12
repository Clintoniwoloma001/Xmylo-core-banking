// Development: the API on :4300 and Vite with hot reload on :5173, which forwards /api to it.
// Signs in through the stack's Keycloak (./scripts/xmylo.sh up). The client secret and PIN pepper are
// read from the repository's .env.fineract unless they are already set in the environment.
import { readFileSync } from 'node:fs';
import { createServer as createVite } from 'vite';
import { createServer, loadConfig } from './index.mjs';

function fromEnvFile(names) {
  try {
    const text = readFileSync(new URL('../../../.env.fineract', import.meta.url), 'utf8');
    return Object.fromEntries(
      text.split('\n').map((line) => line.split(/=(.*)/s)).filter(([k, v]) => names[k] && v).map(([k, v]) => [names[k], v.trim()])
    );
  } catch {
    return {};
  }
}

// Security emails are printed in this terminal instead of being sent (set XMYLO_MAIL_DELIVERY=smtp to send them).
const config = loadConfig({
  FINERACT_ALLOW_SELF_SIGNED: 'true',
  XMYLO_MAIL_DELIVERY: 'log',
  XMYLO_PUBLIC_URL: 'http://localhost:5173',
  ...fromEnvFile({ XMYLO_IB_CLIENT_SECRET: 'XMYLO_OIDC_CLIENT_SECRET', XMYLO_PIN_PEPPER: 'XMYLO_PIN_PEPPER' }),
  ...process.env,
  PORT: process.env.API_PORT || '4300',
  HOST: '127.0.0.1'
});
createServer(config, { serveFiles: false }).listen(config.port, config.host, async () => {
  const vite = await createVite({ server: { port: 5173, strictPort: true } });
  await vite.listen();
  vite.printUrls();
});
