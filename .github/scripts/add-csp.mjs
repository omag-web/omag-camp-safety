// Adds a Content-Security-Policy to every HTML page before the site is published.
//
// Ranger's pages keep their script inside the page, so the policy allows exactly those scripts by
// their SHA-256 hash (computed here on every publish, so edits never need a list updated by hand),
// plus the one library the admin page loads (the QR code for two-step sign-in). Any other script
// that found its way into a page, such as one injected through a bug, would not run.
//
// The pages may only send data to Ranger's own API, AWS sign-in (Cognito) and Ranger's own upload
// bucket. Pip allows any Lambda function URL and any S3 bucket; Ranger narrows both to its own
// when the publish step can tell which they are:
//   CSP_API_URL       Ranger's API (the stack's ApiUrl output). Falls back to apiUrl in web/config.js.
//   CSP_UPLOAD_BUCKET Ranger's data bucket (the stack's DataBucketName output), where admins upload files.
// Without them it uses the wider AWS patterns, as Pip does.
//
// Usage: node .github/scripts/add-csp.mjs <folder>   (rewrites the .html files in place)

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const REGION = 'us-east-1';

/** Ranger's API origin: from the environment, else from config.js in the folder being published. */
export function apiOrigin(dir, env = process.env) {
  let url = (env.CSP_API_URL || '').trim();
  if (!url && dir && existsSync(join(dir, 'config.js'))) {
    url = readFileSync(join(dir, 'config.js'), 'utf8').match(/apiUrl:\s*['"]([^'"]+)['"]/)?.[1] || '';
  }
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : '';
  } catch { return ''; }
}

/** Where admin uploads go: the data bucket's own addresses (both forms a signed upload link can use). */
export function uploadOrigins(env = process.env) {
  const b = (env.CSP_UPLOAD_BUCKET || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b) || b === 'none') return [];
  return [`https://${b}.s3.amazonaws.com`, `https://${b}.s3.${REGION}.amazonaws.com`];
}

export function policy(scriptHashes, { api = '', uploads = [] } = {}) {
  const connect = [
    "'self'",
    api || `https://*.lambda-url.${REGION}.on.aws`,
    `https://cognito-idp.${REGION}.amazonaws.com`,
    ...(uploads.length ? uploads : [`https://*.s3.amazonaws.com`, `https://*.s3.${REGION}.amazonaws.com`])
  ];
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.map((h) => `'sha256-${h}'`).join(' ')} https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    `connect-src ${connect.join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-src 'none'",
    "worker-src 'none'",
    'upgrade-insecure-requests'
  ].join('; ');
}

export function addCsp(html, opts = {}) {
  const hashes = [];
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    hashes.push(createHash('sha256').update(m[1], 'utf8').digest('base64'));
  }
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy(hashes, opts)}">`;
  const without = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, '');
  // Right after <meta charset>, before any script or style.
  if (/<meta charset[^>]*>/i.test(without)) return without.replace(/(<meta charset[^>]*>)/i, `$1\n${meta}`);
  return without.replace(/<head[^>]*>/i, (h) => `${h}\n${meta}`);
}

function walk(dir, opts) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, opts);
    else if (name.endsWith('.html')) { writeFileSync(p, addCsp(readFileSync(p, 'utf8'), opts)); console.log('CSP added:', p); }
  }
}

if (process.argv[2]) {
  const dir = process.argv[2];
  const opts = { api: apiOrigin(dir), uploads: uploadOrigins() };
  console.log(`CSP connect-src: API ${opts.api || '(any Lambda URL)'}, uploads ${opts.uploads.join(' ') || '(any S3 bucket)'}`);
  walk(dir, opts);
}
