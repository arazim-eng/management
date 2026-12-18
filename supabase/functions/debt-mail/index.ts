import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createHandler } from "./handler.ts";

// Manual debt-report mail. All logic — including the caller check — lives in handler.ts
// (tested by test/debt-mail.test.mjs). The gateway's verify_jwt is kept as an outer layer only:
// the public anon key passes it, so the handler itself requires a signed-in team member.
Deno.serve(createHandler({ env: (name) => Deno.env.get(name), fetch: (...args) => fetch(...args) }));
