// Checks for the fixes from the December 2026 security review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { installShim, makeResponseStream } from '../scripts/lambda-shim.mjs';

installShim();
process.env.MODEL_MODE = 'mock';
process.env.LOCAL_DATA_DIR = mkdtempSync(join(tmpdir(), 'ranger-security-'));
delete process.env.TABLE_NAME; delete process.env.DATA_BUCKET; delete process.env.USER_POOL_ID;
const { handler } = await import('../src/handler.mjs');
const { turnCost, addSpend, spentToday, DEFAULT_RATES } = await import('../src/store.mjs');
const { toConverseMessages } = await import('../src/agent.mjs');
const { fetchPublic } = await import('../src/web.mjs');
const { kv } = await import('../src/storage.mjs');
const { addCsp, apiOrigin, uploadOrigins } = await import('../../.github/scripts/add-csp.mjs');

async function call(method, path, body) {
  const stream = makeResponseStream();
  await handler({ rawPath: path, headers: {}, body: body ? JSON.stringify(body) : undefined, requestContext: { http: { method, sourceIp: '203.0.113.30' } } }, stream);
  await stream.done;
  const r = stream.result();
  let json; try { json = JSON.parse(r.body); } catch {}
  return { ...r, json };
}

test('cost estimate: cached input is billed at a tenth, default prices are GPT-5.6 Terra', () => {
  assert.deepEqual(DEFAULT_RATES, { in: 2.2, out: 13.2 });
  assert.equal(turnCost({ inputTokens: 1_000_000, outputTokens: 0 }), 2.2);
  assert.equal(Math.round(turnCost({ inputTokens: 1_000_000, cacheReadInputTokens: 1_000_000, outputTokens: 100_000 }) * 1000) / 1000, Math.round((0.1 * 2.2 + 0.1 * 13.2) * 1000) / 1000);
  assert.equal(turnCost({ inputTokens: 1e6 }, { in: 4, out: 20 }), 4, 'Settings prices win when set');
});

test('daily AI spending limit: members are turned away once it is reached, and answers add to it', async () => {
  assert.equal((await call('PUT', '/admin/settings', { dailySpendLimit: 1 })).statusCode, 200);
  assert.equal((await call('PUT', '/admin/settings', { dailySpendLimit: -1 })).statusCode, 400);
  const ask = () => call('POST', '/chat', { conversationId: 'conv_spend', messages: [{ role: 'user', text: 'What does HB 1675 require?' }] });
  const before = await spentToday();
  assert.equal((await ask()).statusCode, 200);
  assert.ok((await spentToday()) > before, 'the answer’s estimated cost was recorded');
  await addSpend(5);
  const r = await ask();
  assert.equal(r.statusCode, 429);
  assert.match(r.json.error, /daily limit/);
  assert.equal((await call('PUT', '/admin/settings', { dailySpendLimit: 0 })).statusCode, 200);
  assert.equal((await ask()).statusCode, 200, '0 turns the limit off');
});

test('one request can only send so much history (newest kept, newest message always)', () => {
  const big = 'x'.repeat(6000);
  const history = [];
  for (let i = 0; i < 78; i++) history.push({ role: i % 2 ? 'assistant' : 'user', text: `${i} ${big}` });
  history.push({ role: 'user', text: 'latest question' });
  const msgs = toConverseMessages(history);
  const chars = msgs.reduce((n, m) => n + m.content.reduce((k, b) => k + (b.text || '').length, 0), 0);
  assert.ok(chars <= 160_000, `sent ${chars} characters`);
  assert.equal(msgs.at(-1).content.at(-1).text, 'latest question');
  assert.ok(msgs.length < 80);
});

test('feedback notes are screened like chat messages', async () => {
  await kv.put({ pk: 'CONV#conv_fb_1', sk: 'TURN#1', question: 'q' });
  const r = await call('POST', '/feedback', { conversationId: 'conv_fb_1', turnId: 'TURN#1', rating: 'down', note: 'My SSN is 123-45-6789, answer was wrong' });
  assert.equal(r.statusCode, 200);
  const saved = await kv.get('CONV#conv_fb_1', 'TURN#1');
  assert.doesNotMatch(saved.ratingNote, /123-45-6789/);
});

test('Talk to OMAG: line breaks in the municipality can’t break the email, and the note is saved', async () => {
  const r = await call('POST', '/contact', { name: 'Pat Clerk', phone: '405-555-0100', city: 'Town of Hope\r\nBcc: someone@example.com', note: 'Please call me' });
  assert.equal(r.statusCode, 200, JSON.stringify(r.json));
  const { listContacts } = await import('../src/store.mjs');
  const c = (await listContacts()).find((x) => x.name === 'Pat Clerk');
  assert.ok(c, 'saved');
});

test('web page fetches refuse every spelling of a private address', async () => {
  for (const u of ['http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://[::127.0.0.1]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/', 'http://169.254.169.254/', 'http://0x7f000001/']) {
    await assert.rejects(fetchPublic(u, { method: 'HEAD' }), /isn’t a public website/, u);
  }
});

test('published pages get a Content-Security-Policy that allows only their own scripts', () => {
  const page = '<!doctype html><html><head>\n<meta charset="utf-8">\n<title>x</title><script src="config.js"></script><script>\nconsole.log(1)\n</script></head><body><script>var a=2</script></body></html>';
  const out = addCsp(page);
  const h = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
  const meta = out.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1];
  assert.ok(meta.includes(h('\nconsole.log(1)\n')) && meta.includes(h('var a=2')), 'both inline scripts allowed by hash');
  assert.doesNotMatch(meta, /unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe-inline/, 'no unsafe-inline for scripts');
  assert.match(meta, /object-src 'none'/);
  assert.match(meta, /connect-src 'self' https:\/\/\*\.lambda-url\.us-east-1\.on\.aws https:\/\/cognito-idp\.us-east-1\.amazonaws\.com/);
  assert.ok(out.indexOf('Content-Security-Policy') < out.indexOf('<script'), 'before any script');
  assert.equal(addCsp(out).match(/Content-Security-Policy/g).length, 1, 'running it twice keeps one policy');
});

test('Ranger’s policy narrows connections to its own API and upload bucket when publish knows them', () => {
  const page = '<!doctype html><html><head><meta charset="utf-8"></head><body><script>1</script></body></html>';
  const api = apiOrigin(null, { CSP_API_URL: 'https://abc123.lambda-url.us-east-1.on.aws/' });
  assert.equal(api, 'https://abc123.lambda-url.us-east-1.on.aws');
  const uploads = uploadOrigins({ CSP_UPLOAD_BUCKET: 'ranger-camp-safety-databucket-1a2b3c' });
  const meta = addCsp(page, { api, uploads }).match(/content="([^"]+)"/)[1];
  const connect = meta.split('; ').find((d) => d.startsWith('connect-src'));
  assert.equal(connect, "connect-src 'self' https://abc123.lambda-url.us-east-1.on.aws https://cognito-idp.us-east-1.amazonaws.com https://ranger-camp-safety-databucket-1a2b3c.s3.amazonaws.com https://ranger-camp-safety-databucket-1a2b3c.s3.us-east-1.amazonaws.com");
  assert.doesNotMatch(connect, /\*/, 'no wildcards: data can’t go to someone else’s Lambda or bucket');
  assert.equal(apiOrigin(null, { CSP_API_URL: 'http://insecure.example' }), '', 'only https');
  assert.deepEqual(uploadOrigins({ CSP_UPLOAD_BUCKET: 'None' }), []);
  // Ranger's real pages: the API comes from web/config.js when publish doesn't pass one.
  assert.match(apiOrigin(new URL('../../web/', import.meta.url).pathname, {}), /^https:\/\/[a-z0-9]+\.lambda-url\.us-east-1\.on\.aws$/);
});

test('Ranger’s pages have no inline event handlers, which the policy would block', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['../../web/index.html', '../../web/admin/index.html']) {
    const html = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<[a-z]+[^>]*\son[a-z]+=["']/i, f);
    assert.doesNotMatch(html, /href=["']javascript:/i, f);
  }
});

test('CORS: only Ranger’s production address, never github.io or localhost', async () => {
  const { readFileSync } = await import('node:fs');
  const t = readFileSync(new URL('../template.yaml', import.meta.url), 'utf8');
  const block = t.match(/  AllowedOrigins:\n    Type: CommaDelimitedList\n    Default: ([^\n]+)/)[1];
  assert.equal(block.trim(), 'https://campsafety.omag.org');
  assert.match(t, /PermissionsBoundary: !If \[HasBoundary, !Ref PermissionsBoundaryArn, !Ref AWS::NoValue\]/);
});

test('contact and feedback are rate limited before anything is saved or emailed', async () => {
  const { readFileSync } = await import('node:fs');
  const h = readFileSync(new URL('../src/handler.mjs', import.meta.url), 'utf8');
  assert.ok(h.indexOf('checkContactLimit(ip)') < h.indexOf('await saveContact('), 'contact limit first');
  assert.ok(h.indexOf('checkFeedbackLimit(ip)') < h.indexOf('await saveFeedback('), 'feedback limit first');
  const s = readFileSync(new URL('../src/store.mjs', import.meta.url), 'utf8');
  const save = s.slice(s.indexOf('export async function saveContact'));
  assert.ok(save.indexOf('storeContact(') < save.indexOf('notify('), 'the message is saved before the email');
});
