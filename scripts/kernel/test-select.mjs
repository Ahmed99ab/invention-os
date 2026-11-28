// Dependency-aware selection of the graded autonomy tests. A stored pass (a checkpoint written by the grader) is
// reused only while none of the files that test depends on (test-deps.json) changed since the commit it was graded
// on; failed, never-graded, assisted and invalidated tests are selected to run again.
// CLI: node scripts/kernel/test-select.mjs <head-sha>  -> prints the selection as "1,2,5" and writes the reasons
// to $GITHUB_STEP_SUMMARY. Env: R, ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET.
import { execFileSync } from 'node:child_process';
import { readFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEPS = JSON.parse(readFileSync(new URL('./test-deps.json', import.meta.url), 'utf8'));
const gh = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64e6 }));

/** Files changed between two commits (null when GitHub cannot compare them: treated as changed). */
export function changedFiles(R, from, to) {
  try { const c = gh(`repos/${R}/compare/${from}...${to}`); return c.files?.length >= 300 ? null : (c.files ?? []).map((f) => f.filename); } catch { return null; }
}
export const depsOf = (n) => [...DEPS.all, ...(DEPS[String(n)] ?? [])];
const hits = (files, n) => files.filter((f) => depsOf(n).some((d) => f === d || f.startsWith(d)));

/** For each test: { n, run, reason, prior }. */
export function select(R, results, head) {
  return [1, 2, 3, 4, 5, 6, 7].map((n) => {
    const prior = results?.[n] ?? null;
    if (!prior) return { n, run: true, reason: 'never graded', prior };
    if (prior.assisted) return { n, run: true, reason: `last graded in an assisted run (${prior.url})`, prior };
    if (!prior.pass) return { n, run: true, reason: `failed at ${prior.sha.slice(0, 7)} (${prior.url})`, prior };
    if (prior.sha === head) return { n, run: false, reason: `passed on this exact commit (${prior.url})`, prior };
    const files = changedFiles(R, prior.sha, head);
    if (!files) return { n, run: true, reason: `cannot compare ${prior.sha.slice(0, 7)} with ${head.slice(0, 7)}: rerun`, prior };
    const h = hits(files, n);
    return h.length ? { n, run: true, reason: `pass at ${prior.sha.slice(0, 7)} invalidated: ${h.slice(0, 6).join(', ')}${h.length > 6 ? ` and ${h.length - 6} more` : ''} changed`, prior }
      : { n, run: false, reason: `passed at ${prior.sha.slice(0, 7)}, no dependency changed since (${prior.url})`, prior };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { R } = process.env, head = process.argv[2];
  const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {}) };
  const state = await (await fetch(`${process.env.ENGINE_URL}/api/kernel/autonomy-test`, { headers: H })).json();
  const sel = select(R, state.results ?? {}, head);
  const md = `### Test selection at ${head.slice(0, 7)}\n\n| # | Run | Why |\n|---|---|---|\n${sel.map((s) => `| ${s.n} | ${s.run ? 'yes' : 'reused'} | ${s.reason} |`).join('\n')}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.error(md);
  console.log(sel.filter((s) => s.run).map((s) => s.n).join(','));
}
