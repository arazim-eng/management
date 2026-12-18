// Gate for functions that ONLY machines call: payment-agent (pg_cron payment-agent-hourly + GitHub
// Actions), weekly-report (GitHub Actions only). No browser and no person calls them, so there is no CORS and no user login path:
// the request must carry x-cron-key = FUNCTIONS_CRON_KEY (constant-time compare), else 401/503
// and `run` is never invoked. Pure — tested by test/scheduled-functions.test.mjs.

import { authorizeScheduledCaller } from "./caller-auth.ts";
import type { Deps } from "./caller-auth.ts";

export type RunOutcome = { status?: number; body: unknown };
export type MachineDeps = Deps & { fn: string; run: () => Promise<RunOutcome> };

export function machineOnlyHandler(deps: MachineDeps): (req: Request) => Promise<Response> {
  const log = deps.log || ((line: string) => console.log(line));
  return async (req: Request) => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);

    const auth = await authorizeScheduledCaller(req, deps, { allowMember: false });
    if (!auth.ok) {
      log(JSON.stringify({ fn: deps.fn, event: "denied", status: auth.status, reason: auth.error }));
      return json({ ok: false, error: auth.error }, auth.status);
    }
    try {
      const out = await deps.run();
      return json(out.body, out.status ?? 200);
    } catch (err: any) {
      return json({ ok: false, error: String(err?.message || err) });
    }
  };
}
