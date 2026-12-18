/**
 * handler-weekly / payment-agent / weekly-report: מי רשאי להפעיל. בודק את הקבצים שנפרסים עצמם
 * (handler-weekly/handler.ts, _shared/machine-gate.ts, _shared/caller-auth.ts) בלי רשת:
 * Supabase Auth וה-RPC is_team_member מדומים, והריצה עצמה (run) מוזרקת ונספרת.
 * הרצה:  node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadFunctionModule } from './_load-ts.mjs';

const { createHandler } = await loadFunctionModule('handler-weekly/handler.ts');
const { machineOnlyHandler } = await loadFunctionModule('_shared/machine-gate.ts');
const { safeEqual, CRON_HEADER } = await loadFunctionModule('_shared/caller-auth.ts');

const SB = 'https://project.supabase.test';
const ORIGIN = 'https://arazim-eng.github.io';
const KEY = 'k'.repeat(48);
const baseEnv = { SUPABASE_URL: SB, SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key', FUNCTIONS_CRON_KEY: KEY };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
const ANON = jwt({ role: 'anon', iss: 'supabase' });
const SERVICE = jwt({ role: 'service_role', iss: 'supabase' });
const MEMBER = jwt({ role: 'authenticated', sub: 'u-member', email: 'member@example.com' });
const OUTSIDER = jwt({ role: 'authenticated', sub: 'u-out', email: 'outsider@example.com' });
const USERS = { [MEMBER]: { id: 'u-member', email: 'member@example.com', team: true },
                [OUTSIDER]: { id: 'u-out', email: 'outsider@example.com', team: false } };

function net({ rpcFails = false } = {}) {
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const u = String(url);
    const auth = (opts.headers?.Authorization || '').replace(/^Bearer /, '');
    calls.push(u);
    const res = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (u === `${SB}/auth/v1/user`) {
      const usr = USERS[auth];
      return usr ? res({ id: usr.id, email: usr.email }) : res({ msg: 'invalid JWT' }, 401);
    }
    if (u === `${SB}/rest/v1/rpc/is_team_member`) return rpcFails ? res({}, 500) : res(Boolean(USERS[auth]?.team));
    throw new Error('unexpected fetch ' + u);
  };
  return { fetch, calls };
}

function weekly({ env = baseEnv, rpcFails } = {}) {
  const n = net({ rpcFails });
  const runs = [];
  const logs = [];
  const handler = createHandler({
    env: (k) => env[k], fetch: n.fetch, log: (l) => logs.push(JSON.parse(l)),
    run: async (isTest) => { runs.push(isTest); return { ok: true, test: isTest, sent: 1 }; },
  });
  return { handler, runs, logs, calls: n.calls };
}

function req(path, { method = 'POST', bearer, key, origin } = {}) {
  const h = {};
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  if (key !== undefined) h[CRON_HEADER] = key;
  if (origin) h.Origin = origin;
  return new Request(`${SB}/functions/v1/${path}`, { method, headers: h });
}

// ───────────── handler-weekly ─────────────

test('handler-weekly: public anon key (real or ?test=1) → 401, nothing runs', async () => {
  const w = weekly();
  assert.equal((await w.handler(req('handler-weekly', { bearer: ANON }))).status, 401);
  assert.equal((await w.handler(req('handler-weekly?test=1', { bearer: ANON, origin: ORIGIN }))).status, 401);
  assert.equal((await w.handler(req('handler-weekly'))).status, 401);
  assert.deepEqual(w.runs, []);
  assert.equal(w.calls.length, 0);
});

test('handler-weekly: pg_cron with the right key → real run (and test run)', async () => {
  const w = weekly();
  const r = await w.handler(req('handler-weekly', { bearer: ANON, key: KEY }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, test: false, sent: 1 });
  assert.equal((await w.handler(req('handler-weekly?test=1', { bearer: ANON, key: KEY }))).status, 200);
  assert.deepEqual(w.runs, [false, true]);
  assert.equal(w.calls.length, 0, 'machine path never calls Auth');
  assert.equal(w.logs.find((l) => l.event === 'run').caller, 'machine');
});

test('handler-weekly: wrong key → 401 and never falls through to a user token', async () => {
  const w = weekly();
  assert.equal((await w.handler(req('handler-weekly', { bearer: ANON, key: KEY + 'x' }))).status, 401);
  assert.equal((await w.handler(req('handler-weekly?test=1', { bearer: MEMBER, key: 'nope' }))).status, 401);
  assert.equal((await w.handler(req('handler-weekly', { bearer: SERVICE, key: KEY.slice(1) }))).status, 401);
  assert.deepEqual(w.runs, []);
});

test('handler-weekly: server secret missing / too short → 503 for machines (fail closed)', async () => {
  for (const FUNCTIONS_CRON_KEY of [undefined, '', 'short']) {
    const w = weekly({ env: { ...baseEnv, FUNCTIONS_CRON_KEY } });
    const r = await w.handler(req('handler-weekly', { bearer: ANON, key: FUNCTIONS_CRON_KEY || 'short' }));
    assert.equal(r.status, 503);
    assert.deepEqual(w.runs, []);
  }
});

test('handler-weekly: the app button (team member, ?test=1) works exactly as before', async () => {
  const w = weekly();
  const r = await w.handler(req('handler-weekly?test=1', { bearer: MEMBER, origin: ORIGIN }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, test: true, sent: 1 });
  assert.deepEqual(w.runs, [true]);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  const ev = w.logs.find((l) => l.event === 'run');
  assert.equal(ev.caller, 'member');
  assert.equal(ev.user_email, 'member@example.com');
});

test('handler-weekly: a team member can NOT trigger the real send from the browser → 403', async () => {
  const w = weekly();
  const r = await w.handler(req('handler-weekly', { bearer: MEMBER, origin: ORIGIN }));
  assert.equal(r.status, 403);
  assert.equal((await w.handler(req('handler-weekly?test=0', { bearer: MEMBER }))).status, 403);
  assert.deepEqual(w.runs, []);
});

test('handler-weekly: signed-in non-member → 403; team check down → 503', async () => {
  const w = weekly();
  assert.equal((await w.handler(req('handler-weekly?test=1', { bearer: OUTSIDER }))).status, 403);
  const down = weekly({ rpcFails: true });
  assert.equal((await down.handler(req('handler-weekly?test=1', { bearer: MEMBER }))).status, 503);
  assert.deepEqual([...w.runs, ...down.runs], []);
});

test('handler-weekly: preflight answered without running; foreign origin refused; GET refused', async () => {
  const w = weekly();
  const pre = await w.handler(req('handler-weekly?test=1', { method: 'OPTIONS', origin: ORIGIN }));
  assert.equal(pre.status, 200);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
  const preEvil = await w.handler(req('handler-weekly?test=1', { method: 'OPTIONS', origin: 'https://evil.example' }));
  assert.equal(preEvil.headers.get('access-control-allow-origin'), null);
  assert.equal((await w.handler(req('handler-weekly?test=1', { bearer: MEMBER, origin: 'https://evil.example' }))).status, 403);
  assert.equal((await w.handler(req('handler-weekly', { method: 'GET', key: KEY }))).status, 405);
  assert.deepEqual(w.runs, []);
});

test('handler-weekly: run error → { ok:false } like before', async () => {
  const handler = createHandler({ env: (k) => baseEnv[k], fetch: net().fetch, log: () => {},
    run: async () => { throw new Error('graph down'); } });
  const r = await handler(req('handler-weekly', { key: KEY }));
  assert.deepEqual(await r.json(), { ok: false, error: 'graph down' });
});

// ───────────── payment-agent / weekly-report (machines only) ─────────────

function machine(fn, { env = baseEnv, status = 202 } = {}) {
  const n = net();
  let runs = 0;
  const handler = machineOnlyHandler({ fn, env: (k) => env[k], fetch: n.fetch, log: () => {},
    run: async () => { runs++; return { status, body: { ok: true } }; } });
  return { handler, runs: () => runs, calls: n.calls };
}

for (const fn of ['payment-agent', 'weekly-report']) {
  test(`${fn}: anon key / no key / even a team member → 401, nothing runs`, async () => {
    const m = machine(fn);
    assert.equal((await m.handler(req(fn, { bearer: ANON }))).status, 401);
    assert.equal((await m.handler(req(fn))).status, 401);
    assert.equal((await m.handler(req(fn, { bearer: MEMBER }))).status, 401);
    assert.equal((await m.handler(req(fn, { bearer: SERVICE }))).status, 401);
    assert.equal((await m.handler(req(fn, { bearer: ANON, key: '' }))).status, 401);
    assert.equal(m.runs(), 0);
    assert.equal(m.calls.length, 0);
  });

  test(`${fn}: GitHub Action with the right key → runs`, async () => {
    const m = machine(fn);
    const r = await m.handler(req(fn, { bearer: ANON, key: KEY }));
    assert.equal(r.status, 202);
    assert.equal(m.runs(), 1);
  });

  test(`${fn}: wrong key → 401; secret unset → 503; GET → 405`, async () => {
    const m = machine(fn);
    assert.equal((await m.handler(req(fn, { key: KEY.toUpperCase() }))).status, 401);
    assert.equal((await m.handler(req(fn, { method: 'GET', key: KEY }))).status, 405);
    const unset = machine(fn, { env: { ...baseEnv, FUNCTIONS_CRON_KEY: undefined } });
    assert.equal((await unset.handler(req(fn, { key: KEY }))).status, 503);
    assert.equal(m.runs() + unset.runs(), 0);
  });

  test(`${fn}: index.ts serves only through the gate`, () => {
    const src = readFileSync(fileURLToPath(new URL(`../supabase/functions/${fn}/index.ts`, import.meta.url)), 'utf8');
    assert.equal(src.match(/Deno\.serve\(/g).length, 1);
    assert.match(src, /Deno\.serve\(machineOnlyHandler\(\{\s*fn: "/);
  });
}

test('handler-weekly/index.ts serves only through handler.ts', () => {
  const src = readFileSync(fileURLToPath(new URL('../supabase/functions/handler-weekly/index.ts', import.meta.url)), 'utf8');
  assert.equal(src.match(/Deno\.serve\(/g).length, 1);
  assert.match(src, /Deno\.serve\(createHandler\(\{/);
});

test('safeEqual', async () => {
  assert.equal(await safeEqual(KEY, KEY), true);
  assert.equal(await safeEqual(KEY, KEY + 'a'), false);
  assert.equal(await safeEqual('', KEY), false);
});

// ───────────── callers in the repo send the key ─────────────

test('GitHub workflows send x-cron-key from the repo secret', () => {
  for (const wf of ['payment-agent', 'weekly-report']) {
    const y = readFileSync(fileURLToPath(new URL(`../.github/workflows/${wf}.yml`, import.meta.url)), 'utf8');
    assert.match(y, /FUNCTIONS_CRON_KEY: \$\{\{ secrets\.FUNCTIONS_CRON_KEY \}\}/);
    assert.match(y, /x-cron-key: \$FUNCTIONS_CRON_KEY/);
  }
});

test('cron migration re-points BOTH pg_cron jobs to the Vault key, keeps schedules, leaves invoices-sync alone', () => {
  const sql = readFileSync(fileURLToPath(new URL('../supabase/migrations/20261218_functions_cron_key.sql', import.meta.url)), 'utf8');
  const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const [job, fn] of [['payment-agent-hourly', 'payment-agent'], ['handler-weekly-sunday', 'handler-weekly']]) {
    const block = code.slice(code.indexOf(`jobname = '${job}'),`));
    assert.ok(block.length < code.length, `alter_job for ${job}`);
    assert.match(block.slice(0, 900), new RegExp(`functions/v1/${fn}'`));
    assert.match(block.slice(0, 900), /'x-cron-key', \(select decrypted_secret from vault\.decrypted_secrets where name = 'functions_cron_key'\)/);
  }
  assert.doesNotMatch(code, /schedule\s*:=/);
  assert.doesNotMatch(code, /invoices-sync/);
  assert.match(code, /expected exactly one cron job named/);
});
