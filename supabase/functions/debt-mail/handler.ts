// debt-mail — request handler (pure: every side effect goes through the injected `fetch`/`env`/`log`,
// so test/debt-mail.test.mjs runs this exact file under node with a mocked network).
//
// Manual debt-report mail — triggered by Moshe from the app (מסך "דוח חובות"), NOT by the weekly agent.
// The browser builds the HTML (same document it prints to PDF) and posts it here; this function
// authorises the CALLER, then the recipients, and hands the message to Microsoft Graph.
//
// Caller (18.12.26): `verify_jwt` alone is not enough — the public anon key in index.html is a valid
// JWT. So the handler itself requires a signed-in end user:
//   1. Authorization: Bearer <access token> — missing / not role=authenticated ⇒ 401
//   2. GET /auth/v1/user with that token (Supabase Auth validates it) — rejected ⇒ 401
//   3. the user must be a team member — same rule the RLS policies use: rpc is_team_member(),
//      evaluated by PostgREST on the user's own token — false ⇒ 403, check failed ⇒ 503 (fail closed)
// Recipients: one of the OFFICE addresses or an email that already exists in the `handlers` table.

export const SENDER = "moshe@arazim-eng.co.il";
export const OFFICE = ["moshe@arazim-eng.co.il", "office@arazim-eng.co.il"];

export const MAX_MESSAGES = 40;
export const MAX_RECIPIENTS = 20;          // per message
export const MAX_SUBJECT = 300;            // chars
export const MAX_HTML = 2_000_000;         // chars per message (Graph's sendMail request limit is ~4MB)
export const MAX_BODY = 10_000_000;        // chars for the whole request

const DEFAULT_ORIGINS = ["https://arazim-eng.github.io"];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

export type Deps = {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  log?: (line: string) => void;
};

export type Caller = { id: string; email: string };
type AuthResult = { ok: true; caller: Caller } | { ok: false; status: number; error: string };

export function allowedOrigins(env: Deps["env"]): string[] {
  const raw = (env("DEBT_MAIL_ALLOWED_ORIGINS") || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return raw.length ? raw : DEFAULT_ORIGINS;
}

export function isAllowedOrigin(origin: string | null, env: Deps["env"]): boolean {
  if (!origin) return false;
  return allowedOrigins(env).includes(origin) || LOCAL_ORIGIN.test(origin);
}

function corsHeaders(origin: string | null, env: Deps["env"]): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin, env)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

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

async function allowedRecipients(deps: Deps): Promise<Set<string>> {
  const url = deps.env("SUPABASE_URL")!;
  const key = deps.env("SUPABASE_SERVICE_ROLE_KEY")!;
  const res = await deps.fetch(`${url}/rest/v1/handlers?select=email`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`handlers ${res.status}`);
  const rows = await res.json();
  const set = new Set(OFFICE.map((e) => e.toLowerCase()));
  // a handler row may hold several comma-separated addresses (e.g. "תהילה + קובי" = both of them)
  (Array.isArray(rows) ? rows : []).forEach((h: any) => {
    String(h?.email || "").split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean)
      .forEach((e) => set.add(e));
  });
  return set;
}

async function getAzureToken(deps: Deps): Promise<string> {
  const res = await deps.fetch(`https://login.microsoftonline.com/${deps.env("AZURE_TENANT_ID")}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: deps.env("AZURE_CLIENT_ID") || "",
      client_secret: deps.env("AZURE_CLIENT_SECRET") || "",
      scope: "https://graph.microsoft.com/.default",
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("azure token failed");
  return data.access_token;
}

async function sendEmail(deps: Deps, token: string, to: string[], subject: string, htmlBody: string) {
  const message = {
    subject,
    body: { contentType: "HTML", content: htmlBody },
    toRecipients: to.map((address) => ({ emailAddress: { address } })),
  };
  const res = await deps.fetch(`https://graph.microsoft.com/v1.0/users/${SENDER}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (!res.ok) throw new Error(`sendMail ${res.status}`);
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log || ((line: string) => console.log(line));
  return async (req: Request) => {
    const origin = req.headers.get("origin");
    const cors = corsHeaders(origin, deps.env);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (req.method === "OPTIONS") return new Response("ok", { status: cors["Access-Control-Allow-Origin"] ? 200 : 403, headers: cors });
    if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
    // A browser on a foreign site is refused outright (non-browser callers send no Origin).
    if (origin && !isAllowedOrigin(origin, deps.env)) return json({ ok: false, error: "origin not allowed" }, 403);

    const auth = await authenticateCaller(req, deps);
    if (!auth.ok) {
      log(JSON.stringify({ fn: "debt-mail", event: "denied", status: auth.status, reason: auth.error }));
      return json({ ok: false, error: auth.error }, auth.status);
    }
    const caller = auth.caller;

    try {
      const raw = await req.text();
      if (raw.length > MAX_BODY) return json({ ok: false, error: "request too large" }, 413);
      let payload: any;
      try { payload = JSON.parse(raw); } catch { return json({ ok: false, error: "bad json" }, 400); }
      const messages = Array.isArray(payload?.messages) ? payload.messages : [];
      if (!messages.length) return json({ ok: false, error: "no messages" }, 400);
      if (messages.length > MAX_MESSAGES) return json({ ok: false, error: "too many messages" }, 400);

      const allowed = await allowedRecipients(deps);
      const cleaned: { to: string[]; subject: string; html: string }[] = [];
      for (const m of messages) {
        const to = (Array.isArray(m?.to) ? m.to : []).map((e: unknown) => String(e).trim()).filter(Boolean);
        if (!to.length || typeof m?.subject !== "string" || typeof m?.html !== "string" || !m.subject.trim() || !m.html.trim()) {
          return json({ ok: false, error: "bad message" }, 400);
        }
        if (to.length > MAX_RECIPIENTS) return json({ ok: false, error: "too many recipients" }, 400);
        if (m.subject.length > MAX_SUBJECT) return json({ ok: false, error: "subject too long" }, 400);
        if (m.html.length > MAX_HTML) return json({ ok: false, error: "message too large" }, 413);
        const bad = to.filter((e: string) => !EMAIL.test(e) || !allowed.has(e.toLowerCase()));
        if (bad.length) return json({ ok: false, error: `נמען לא מורשה: ${bad.join(", ")}` }, 403);
        cleaned.push({ to, subject: m.subject.replace(/[\r\n]+/g, " ").trim(), html: m.html });
      }

      log(JSON.stringify({
        fn: "debt-mail", event: "send", user_id: caller.id, user_email: caller.email,
        messages: cleaned.length, recipients: cleaned.map((m) => m.to.join(",")),
      }));

      const token = await getAzureToken(deps);
      let sent = 0;
      const errors: string[] = [];
      for (const m of cleaned) {
        try {
          await sendEmail(deps, token, m.to, m.subject, m.html);
          sent++;
        } catch (e: any) {
          errors.push(`${m.to.join(",")}: ${e.message}`);
        }
      }
      log(JSON.stringify({ fn: "debt-mail", event: "done", user_id: caller.id, sent, failed: errors.length }));
      return json({ ok: true, sent, errors });
    } catch (err: any) {
      log(JSON.stringify({ fn: "debt-mail", event: "error", user_id: caller.id, error: String(err?.message || err) }));
      return json({ ok: false, error: "internal error" }, 500);
    }
  };
}
