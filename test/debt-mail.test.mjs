/**
 * debt-mail: מי רשאי לשלוח. בודק את supabase/functions/debt-mail/handler.ts עצמו (הקובץ שנפרס),
 * בלי רשת: Supabase Auth, ה-RPC is_team_member, טבלת handlers ו-Microsoft Graph מדומים.
 * כתובות סינתטיות בלבד.   הרצה:  node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const SRC = fileURLToPath(new URL('../supabase/functions/debt-mail/handler.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'debt-mail-'));
const out = join(dir, 'handler.mjs');
writeFileSync(out, stripTypeScriptTypes(readFileSync(SRC, 'utf8')));
const { createHandler, jwtClaims } = await import(pathToFileURL(out).href);

const SB = 'https://project.supabase.test';
const ORIGIN = 'https://arazim-eng.github.io';
const HANDLER = 'handler@example.org';
const env = {
  SUPABASE_URL: SB, SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's',
};

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
const ANON = jwt({ role: 'anon', iss: 'supabase' });
const MEMBER = jwt({ role: 'authenticated', sub: 'u-member', email: 'member@example.com' });
const OUTSIDER = jwt({ role: 'authenticated', sub: 'u-out', email: 'outsider@example.com' });
const USERS = { [MEMBER]: { id: 'u-member', email: 'member@example.com', team: true },
                [OUTSIDER]: { id: 'u-out', email: 'outsider@example.com', team: false } };

/** fake network; records every call */
function world({ rpcFails = false } = {}) {
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const u = String(url);
    const auth = (opts.headers?.Authorization || '').replace(/^Bearer /, '');
    calls.push({ url: u, opts });
    const res = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (u === `${SB}/auth/v1/user`) {
      const usr = USERS[auth];
      return usr ? res({ id: usr.id, email: usr.email }) : res({ msg: 'invalid JWT' }, 401);
    }
    if (u === `${SB}/rest/v1/rpc/is_team_member`) {
      if (rpcFails) return res({ message: 'boom' }, 500);
      return res(Boolean(USERS[auth]?.team));
    }
    if (u.startsWith(`${SB}/rest/v1/handlers`)) {
      assert.equal(auth, 'service-key');
      return res([{ email: `${HANDLER}, second@example.org` }, { email: null }]);
    }
    if (u.includes('login.microsoftonline.com')) return res({ access_token: 'graph-token' });
    if (u.includes('graph.microsoft.com')) return new Response(null, { status: 202 });
    throw new Error('unexpected fetch ' + u);
  };
  const logs = [];
  const handler = createHandler({ env: (k) => env[k], fetch, log: (l) => logs.push(JSON.parse(l)) });
  const sends = () => calls.filter((c) => c.url.includes('graph.microsoft.com'));
  return { handler, calls, sends, logs };
}

const msg = (to = [HANDLER], extra = {}) => ({ to, subject: 'דוח חובות', html: '<p>x</p>', ...extra });
function post(token, body = { messages: [msg()] }, headers = {}) {
  const h = { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  return new Request(`${SB}/functions/v1/debt-mail`, { method: 'POST', headers: h, body: JSON.stringify(body) });
}

test('no Authorization header → 401, nothing sent', async () => {
  const w = world();
  const r = await w.handler(post(null));
  assert.equal(r.status, 401);
  assert.equal(w.sends().length, 0);
  assert.equal(w.calls.length, 0);
});

test('public anon key → 401, never reaches Auth/Graph', async () => {
  const w = world();
  const r = await w.handler(post(ANON));
  assert.equal(r.status, 401);
  assert.equal(w.sends().length, 0);
  assert.equal(w.calls.length, 0);
});

test('forged "authenticated" JWT that Auth rejects → 401', async () => {
  const w = world();
  const r = await w.handler(post(jwt({ role: 'authenticated', sub: 'u-member' }) + 'x'));
  assert.equal(r.status, 401);
  assert.equal(w.sends().length, 0);
});

test('non-JWT bearer (e.g. a publishable key) → 401', async () => {
  const w = world();
  assert.equal((await w.handler(post('sb_publishable_abc'))).status, 401);
});

test('signed-in but not a team member → 403', async () => {
  const w = world();
  const r = await w.handler(post(OUTSIDER));
  assert.equal(r.status, 403);
  assert.equal(w.sends().length, 0);
});

test('team check unavailable → 503 (fails closed)', async () => {
  const w = world({ rpcFails: true });
  const r = await w.handler(post(MEMBER));
  assert.equal(r.status, 503);
  assert.equal(w.sends().length, 0);
});

test('team member → mail goes to Graph; caller is logged', async () => {
  const w = world();
  const r = await w.handler(post(MEMBER, { messages: [msg(), msg(['SECOND@example.org'])] }));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body, { ok: true, sent: 2, errors: [] });
  assert.equal(w.sends().length, 2);
  const sent = JSON.parse(w.sends()[0].opts.body).message;
  assert.deepEqual(sent.toRecipients, [{ emailAddress: { address: HANDLER } }]);
  const ev = w.logs.find((l) => l.event === 'send');
  assert.equal(ev.user_id, 'u-member');
  assert.equal(ev.user_email, 'member@example.com');
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
});

test('recipient not in handlers/office → 403, nothing sent', async () => {
  const w = world();
  const r = await w.handler(post(MEMBER, { messages: [msg(), msg(['stranger@example.net'])] }));
  assert.equal(r.status, 403);
  assert.equal(w.sends().length, 0);
});

test('bounds: >40 messages, long subject, huge html, too many recipients', async () => {
  const w = world();
  assert.equal((await w.handler(post(MEMBER, { messages: Array(41).fill(msg()) }))).status, 400);
  assert.equal((await w.handler(post(MEMBER, { messages: [msg([HANDLER], { subject: 'x'.repeat(301) })] }))).status, 400);
  assert.equal((await w.handler(post(MEMBER, { messages: [msg([HANDLER], { html: 'x'.repeat(2_000_001) })] }))).status, 413);
  assert.equal((await w.handler(post(MEMBER, { messages: [msg(Array(21).fill(HANDLER))] }))).status, 400);
  assert.equal((await w.handler(post(MEMBER, { messages: [msg([HANDLER], { subject: { a: 1 } })] }))).status, 400);
  assert.equal(w.sends().length, 0);
});

test('CORS: foreign origin refused, app origin and localhost allowed', async () => {
  const w = world();
  const evil = await w.handler(post(MEMBER, undefined, { Origin: 'https://evil.example' }));
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const pre = await w.handler(new Request(`${SB}/functions/v1/debt-mail`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:8080' } }));
  assert.equal(pre.status, 200);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:8080');
  const preEvil = await w.handler(new Request(`${SB}/functions/v1/debt-mail`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }));
  assert.equal(preEvil.headers.get('access-control-allow-origin'), null);
  assert.equal(w.sends().length, 0);
});

test('jwtClaims tolerates garbage', () => {
  assert.equal(jwtClaims('a.b'), null);
  assert.equal(jwtClaims('a.!!!.c'), null);
  assert.equal(jwtClaims(ANON).role, 'anon');
});
