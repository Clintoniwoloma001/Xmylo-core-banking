#!/usr/bin/env node
// Prints the demo sign-ins from demo-data.mjs, plus the bank's administrator. Local test accounts only.
import { staffUsers, customers } from './demo-data.mjs';

const adminUser = process.env.FINERACT_ADMIN_USER || 'xmylo';
const rows = [
  { app: 'Staff console   http://localhost:4201', username: adminUser, password: process.env.FINERACT_ADMIN_PASSWORD || '(FINERACT_ADMIN_PASSWORD in .env.fineract)', who: 'Bank administrator, Super user' },
  ...staffUsers.map((u) => ({ app: 'Staff console   http://localhost:4201', username: u.username, password: u.password, who: `${u.firstname} ${u.lastname}, ${u.role}` })),
  ...customers.map((c) => ({ app: 'Internet banking http://localhost:4200', username: c.login.username, password: c.login.password, who: `${c.firstname} ${c.lastname}, customer` }))
];
const width = (k) => Math.max(k.length, ...rows.map((r) => r[k].length));
const cols = ['app', 'username', 'password', 'who'];
const line = (r) => cols.map((k) => r[k].padEnd(width(k))).join('  ');
console.log(line({ app: 'App', username: 'Username', password: 'Password', who: 'Person' }));
console.log(cols.map((k) => '-'.repeat(width(k))).join('  '));
for (const r of rows) console.log(line(r));
console.log(`
Tenant: default. These are the seeded passwords; anyone who changes theirs keeps the new one.
Sign-in also needs a 6-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator,
FreeOTP...). The first sign-in shows a QR code to scan. Keycloak admin: http://localhost:4203/admin/
Customers set a 4-digit transfer PIN before their first transfer.`);
