/**
 * Loads an edge-function .ts file under node: strips the types (node's stripTypeScriptTypes) from the
 * file AND every relative .ts file it imports (e.g. ../_shared/caller-auth.ts), mirrors them into a
 * temp dir with .ts → .mjs, and imports the result. The code under test is the deployed file itself.
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const FUNCTIONS = fileURLToPath(new URL('../supabase/functions/', import.meta.url));
const REL_TS = /(from\s+|import\s*\(\s*)(["'])(\.{1,2}\/[^"']+)\.ts\2/g;

export async function loadFunctionModule(relPath) {
  const out = mkdtempSync(join(tmpdir(), 'fn-'));
  const seen = new Set();
  const emit = (abs) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    const src = readFileSync(abs, 'utf8');
    for (const m of src.matchAll(REL_TS)) emit(resolve(dirname(abs), m[3] + '.ts'));
    const js = stripTypeScriptTypes(src).replace(REL_TS, (_, kw, q, p) => `${kw}${q}${p}.mjs${q}`);
    const dest = join(out, relative(FUNCTIONS, abs)).replace(/\.ts$/, '.mjs');
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, js);
  };
  const entry = join(FUNCTIONS, relPath);
  emit(entry);
  return import(pathToFileURL(join(out, relative(FUNCTIONS, entry)).replace(/\.ts$/, '.mjs')).href);
}
