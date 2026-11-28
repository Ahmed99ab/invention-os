// Dependency-aware selection of the graded autonomy tests. A stored pass (a checkpoint written by the grader) is
// reused only while none of the files that test depends on (test-deps.json) changed since the commit it was graded
// on; failed, never-graded, assisted and invalidated tests are selected to run again.
// CLI: node scripts/kernel/test-select.mjs <head-sha> [--certify]  -> prints the selection as "1,2,5" and writes the reasons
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

// Retry policy (owner, 2026-11-28): never repeat an identical failure blindly.
//   resource failure (quota, rate or size limit): retried with backoff 2, 4, 8, 16 hours; after 4 in a row it is
//     escalated (a free limit that never clears needs the owner).
//   capability or harness failure: one retry after 2 hours (the state the test needs may have moved on, e.g. a parked
//     mission), then only after a meaningful corrective change, i.e. a change to a file that test depends on; after
//     3 failures in a row, each after such a change, it is escalated.
//   A change to a test's dependencies always allows a retry (that is the corrective change), except when escalated.
export const POLICY = { resourceBackoffH: [2, 4, 8, 16], resourceMax: 4, capabilityRetryH: 2, capabilityMax: 3 };
const hoursSince = (iso) => (Date.now() - Date.parse(iso)) / 3600_000;

/** For each test: { n, run, state, reason, prior }. state: run | reuse | backoff | needs_change | escalated. */
export function select(R, results, head, now = Date.now()) {
  return [1, 2, 3, 4, 5, 6, 7].map((n) => {
    const prior = results?.[n] ?? null;
    const out = (run, state, reason) => ({ n, run, state, reason, prior });
    if (!prior) return out(true, 'run', 'never graded');
    if (prior.assisted) return out(true, 'run', `last graded in an assisted run (${prior.url})`);
    const same = prior.sha === head;
    const files = same ? [] : changedFiles(R, prior.sha, head);
    const h = files ? hits(files, n) : null;   // null: cannot compare, treated as changed
    const changed = h === null || h.length > 0;
    const what = h === null ? `cannot compare ${prior.sha.slice(0, 7)} with ${head.slice(0, 7)}` : h.length ? `${h.slice(0, 5).join(', ')}${h.length > 5 ? ` and ${h.length - 5} more` : ''} changed` : 'no dependency changed';
    if (prior.pass) return changed ? out(true, 'run', `pass at ${prior.sha.slice(0, 7)} invalidated: ${what}`) : out(false, 'reuse', `passed at ${prior.sha.slice(0, 7)}, ${what} since (${prior.url})`);
    const fails = prior.fails ?? 1, cls = prior.class ?? 'capability', age = (now - Date.parse(prior.at)) / 3600_000;
    const tag = `${cls} failure ${fails} in a row at ${prior.sha.slice(0, 7)} (${prior.url})`;
    if (cls === 'resource') {
      if (fails >= POLICY.resourceMax) return changed ? out(true, 'run', `${tag}; retrying after a change: ${what}`) : out(false, 'escalated', `${tag}: a free limit keeps blocking it; needs the owner`);
      const wait = POLICY.resourceBackoffH[Math.min(fails, POLICY.resourceBackoffH.length) - 1];
      return age >= wait || changed ? out(true, 'run', `${tag}; ${age >= wait ? `backoff of ${wait} h elapsed` : `retrying after a change: ${what}`}`) : out(false, 'backoff', `${tag}; next try after ${wait} h backoff (${Math.ceil(wait - age)} h left)`);
    }
    // Only owner-approved changes reach main, so a change after escalation is the owner's answer: retry then.
    if (fails >= POLICY.capabilityMax) return changed ? out(true, 'run', `${tag}; retrying after a change: ${what}`) : out(false, 'escalated', `${tag}: persistent failure; needs the owner (a reviewed fix or a decision)`);
    if (changed) return out(true, 'run', `${tag}; corrective change: ${what}`);
    if (fails === 1 && age >= POLICY.capabilityRetryH) return out(true, 'run', `${tag}; one retry without a code change (state may have moved on)`);
    return out(false, fails === 1 ? 'backoff' : 'needs_change', fails === 1 ? `${tag}; one retry after ${POLICY.capabilityRetryH} h` : `${tag}; waits for a corrective change to its dependencies`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { R } = process.env, head = process.argv[2];
  const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {}) };
  const state = await (await fetch(`${process.env.ENGINE_URL}/api/kernel/autonomy-test`, { headers: H })).json();
  const sel = select(R, state.results ?? {}, head);
  const md = `### Test selection at ${head.slice(0, 7)}\n\n| # | Decision | Why |\n|---|---|---|\n${sel.map((s) => `| ${s.n} | ${s.state} | ${s.reason} |`).join('\n')}\n`;
  if (process.env.RECORD_SELECTION) await fetch(`${process.env.ENGINE_URL}/api/kernel/autonomy-test`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'selection', sha: head, items: sel.map(({ n, run, state, reason }) => ({ n, run, state, reason })) }) }).catch(() => {});
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.error(md);
  // --certify: the tests that do NOT have a valid pass (empty output = all seven certified); default: tests to run now.
  console.log(sel.filter((s) => process.argv.includes('--certify') ? s.state !== 'reuse' : s.run).map((s) => s.n).join(','));
}
