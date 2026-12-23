// Writes the hashes of the staff console's own inline scripts, so the browser runs those and no injected one.
// Usage: node csp.mjs <index.html> <out.conf>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const html = readFileSync(process.argv[2], 'utf8');
const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => hash(m[1]));
const handlers = [...html.matchAll(/\son\w+="([^"]*)"/g)].map((m) => hash(m[1]));
const all = [...new Set([...scripts, ...(handlers.length ? ["'unsafe-hashes'", ...handlers] : [])])];
if (!scripts.length) throw new Error('No inline scripts found: is this the built index.html?');
writeFileSync(process.argv[3], `set $xmylo_script_hashes "${all.join(' ')}";\n`);
console.log(`${scripts.length} inline scripts and ${handlers.length} handlers allowed by hash`);
