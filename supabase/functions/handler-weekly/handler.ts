// handler-weekly — request gate (pure: the weekly run itself is injected as `run`, so
// test/scheduled-functions.test.mjs runs this exact file under node with a mocked network).
//
// The weekly run mails REAL municipality handlers, so the public anon key must not be enough:
//   • pg_cron (Sunday)                 ⇒ x-cron-key = FUNCTIONS_CRON_KEY   ⇒ real run or ?test=1
//   • the app button "שלח דוח בדיקה אליי" ⇒ signed-in team member (afetch) ⇒ ?test=1 ONLY
//     (test mode mails Moshe alone; a person can never trigger the real send from the browser)
//   • anything else                     ⇒ 401/403/503, nothing runs (fail closed)
// CORS: answers the browser preflight itself (before, OPTIONS fell through to the full run).

import { authorizeScheduledCaller, corsHeaders, isAllowedOrigin } from "../_shared/caller-auth.ts";
import type { Deps } from "../_shared/caller-auth.ts";

export type RunResult = Record<string, unknown>;
export type HandlerDeps = Deps & { run: (isTest: boolean) => Promise<RunResult> };

export function createHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  const log = deps.log || ((line: string) => console.log(line));
  return async (req: Request) => {
    const origin = req.headers.get("origin");
    const cors = corsHeaders(origin, deps.env);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (req.method === "OPTIONS") return new Response("ok", { status: cors["Access-Control-Allow-Origin"] ? 200 : 403, headers: cors });
    if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
    if (origin && !isAllowedOrigin(origin, deps.env)) return json({ ok: false, error: "origin not allowed" }, 403);

    const isTest = new URL(req.url).searchParams.get("test") === "1";
    const auth = await authorizeScheduledCaller(req, deps, { allowMember: true });
    if (!auth.ok) {
      log(JSON.stringify({ fn: "handler-weekly", event: "denied", status: auth.status, reason: auth.error }));
      return json({ ok: false, error: auth.error }, auth.status);
    }
    if (auth.kind === "member" && !isTest) {
      log(JSON.stringify({ fn: "handler-weekly", event: "denied", status: 403, reason: "real send from app", user_id: auth.caller.id }));
      return json({ ok: false, error: "only test mode is allowed from the app" }, 403);
    }
    log(JSON.stringify({
      fn: "handler-weekly", event: "run", caller: auth.kind, test: isTest,
      ...(auth.kind === "member" ? { user_id: auth.caller.id, user_email: auth.caller.email } : {}),
    }));
    try {
      return json(await deps.run(isTest));
    } catch (err: any) {
      return json({ ok: false, error: String(err?.message || err) });
    }
  };
}
