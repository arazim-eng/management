// Shared caller authorisation for the edge functions (pure: every side effect goes through the
// injected `fetch`/`env`, so the node tests in test/ run this exact file with a mocked network).
//
// Why: `verify_jwt` alone is not a guard — the public anon key embedded in index.html is a valid JWT.
// Two kinds of legitimate callers exist, and each is checked here:
//
//   1. Machines (pg_cron, GitHub Actions) — header `x-cron-key` must equal the function secret
//      FUNCTIONS_CRON_KEY (compared in constant time). pg_cron reads the same value from Vault
//      (`functions_cron_key`), GitHub Actions from the repo secret FUNCTIONS_CRON_KEY.
//      A request that SENDS the header is judged only by it (a wrong key never falls through
//      to the user check). Secret missing/too short on the server ⇒ 503 (fail closed).
//   2. People in the app — Authorization: Bearer <user access token> of a signed-in team member:
//      Supabase Auth must accept the token and rpc is_team_member() (the same function the RLS
//      policies use) must return true on the user's own token. Nothing new for the user to do:
//      the app already sends this token with every call (afetch in index.html).

export type Deps = {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  log?: (line: string) => void;
};

export type Caller = { id: string; email: string };
export type AuthResult = { ok: true; caller: Caller } | { ok: false; status: number; error: string };
export type ScheduledAuth =
  | { ok: true; kind: "machine" }
  | { ok: true; kind: "member"; caller: Caller }
  | { ok: false; status: number; error: string };

export const CRON_HEADER = "x-cron-key";
export const CRON_SECRET = "FUNCTIONS_CRON_KEY";
export const MIN_SECRET_LENGTH = 32;

const DEFAULT_ORIGINS = ["https://arazim-eng.github.io"];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

// ── CORS (browser callers only; machines send no Origin) ──

export function allowedOrigins(env: Deps["env"], varName = "APP_ALLOWED_ORIGINS"): string[] {
  const raw = (env(varName) || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return raw.length ? raw : DEFAULT_ORIGINS;
}

export function isAllowedOrigin(origin: string | null, env: Deps["env"], varName?: string): boolean {
  if (!origin) return false;
  return allowedOrigins(env, varName).includes(origin) || LOCAL_ORIGIN.test(origin);
}

export function corsHeaders(origin: string | null, env: Deps["env"], varName?: string): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin, env, varName)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

// ── signed-in team member ──

/** Decodes (does NOT verify) a JWT payload — only used to reject the anon/service keys early. */
export function jwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    const claims = JSON.parse(atob(b64));
    return claims && typeof claims === "object" ? claims : null;
  } catch {
    return null;
  }
}

export function bearerToken(req: Request): string {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") || "");
  return m ? m[1] : "";
}

/** Who is calling? Signed-in team member, or a 401/403/503 reason. Fails closed on any doubt. */
export async function authenticateCaller(req: Request, deps: Deps): Promise<AuthResult> {
  const token = bearerToken(req);
  if (!token) return { ok: false, status: 401, error: "unauthorized" };
  const claims = jwtClaims(token);
  if (!claims || claims.role !== "authenticated" || !claims.sub) return { ok: false, status: 401, error: "unauthorized" };

  const url = deps.env("SUPABASE_URL");
  const apikey = deps.env("SUPABASE_ANON_KEY") || deps.env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !apikey) return { ok: false, status: 503, error: "auth not configured" };

  let user: { id?: string; email?: string } | null = null;
  try {
    const res = await deps.fetch(`${url}/auth/v1/user`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    if (res.ok) user = await res.json();
  } catch { /* network error ⇒ treated as not authenticated */ }
  if (!user?.id || user.id !== claims.sub || !user.email) return { ok: false, status: 401, error: "unauthorized" };

  // Team membership — the same function the RLS policies use, evaluated on the user's own token.
  let member: unknown = null;
  try {
    const res = await deps.fetch(`${url}/rest/v1/rpc/is_team_member`, {
      method: "POST",
      headers: { apikey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!res.ok) return { ok: false, status: 503, error: "authorization check failed" };
    member = await res.json();
  } catch {
    return { ok: false, status: 503, error: "authorization check failed" };
  }
  if (member !== true) return { ok: false, status: 403, error: "forbidden" };
  return { ok: true, caller: { id: user.id, email: String(user.email).toLowerCase() } };
}

// ── machine callers ──

/** Constant-time string comparison (both sides hashed first, so length leaks nothing either). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Caller check for scheduled functions.
 *   x-cron-key present  ⇒ machine; must match FUNCTIONS_CRON_KEY (never falls through).
 *   otherwise           ⇒ signed-in team member, only when `allowMember`; else 401.
 */
export async function authorizeScheduledCaller(
  req: Request, deps: Deps, opts: { allowMember: boolean },
): Promise<ScheduledAuth> {
  const presented = req.headers.get(CRON_HEADER);
  if (presented !== null && presented.trim() !== "") {
    const secret = deps.env(CRON_SECRET) || "";
    if (secret.length < MIN_SECRET_LENGTH) return { ok: false, status: 503, error: "cron key not configured" };
    return (await safeEqual(presented.trim(), secret))
      ? { ok: true, kind: "machine" }
      : { ok: false, status: 401, error: "unauthorized" };
  }
  if (!opts.allowMember) return { ok: false, status: 401, error: "unauthorized" };
  const auth = await authenticateCaller(req, deps);
  return auth.ok ? { ok: true, kind: "member", caller: auth.caller } : auth;
}
