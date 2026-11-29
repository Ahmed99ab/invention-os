// Publisher (protected by the constitution). Runs from the main branch in a job that never executes patch code.
// It re-checks the patch with the guard rules, commits it to a new kernel/* branch, pushes, and opens a pull
// request against the patch's base with the evidence. It cannot merge, and it never pushes to main.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkPatch } from '../../src/kernel/constitution.js';

const GH = process.env.GITHUB_API_URL ?? 'https://api.github.com', REPO = process.env.GITHUB_REPOSITORY!, GHT = process.env.GITHUB_TOKEN!;
const patch = JSON.parse(readFileSync('patch.json', 'utf8'));
const evidence = readFileSync(process.argv[2] ?? 'test-evidence.md', 'utf8');
const problems = checkPatch(patch);
if (problems.length) throw new Error(`publisher refused: ${problems.join('; ')}`);
const base = String(patch.base ?? 'main');
const branch = `kernel/${patch.kind}-${process.env.GITHUB_RUN_ID ?? Date.now()}`;
if (branch === 'main' || !branch.startsWith('kernel/')) throw new Error('refusing to publish outside kernel/*');
const git = (...a: string[]) => execFileSync('git', a, { stdio: 'inherit' });
git('fetch', 'origin', base); git('checkout', '-B', branch, `origin/${base}`);
for (const f of patch.files) { const p = String(f.path).replace(/^\.?\//, ''); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, f.content); }
git('add', '--', ...patch.files.map((f: any) => String(f.path).replace(/^\.?\//, '')));   // only the patched paths, never the job's own files
// The commit was on the comment line above until 2026-11-29, so the pushed branch had no change and GitHub refused the
// pull request (422 "No commits between"); the guard below makes an empty branch impossible to publish.
git('-c', 'user.name=invention-os-kernel', '-c', 'user.email=kernel@invention-os.invalid', 'commit', '-m', `kernel: ${String(patch.summary || patch.goal).slice(0, 72)}\n\n${patch.root_cause ?? ''}`);
if (execFileSync('git', ['rev-parse', 'HEAD']).toString().trim() === execFileSync('git', ['rev-parse', `origin/${base}`]).toString().trim()) throw new Error('the patch produced no commit: nothing to publish');
git('push', 'origin', `HEAD:refs/heads/${branch}`);
const body = `**Written, tested and proposed by the Evolution Kernel.** Nobody defined this task: ${patch.kind === 'repair' ? 'the watchdog found a failing run and diagnosed it' : "the kernel's self-assessment found the weakness"}.\n\n**Goal:** ${patch.goal}\n\n**Root cause / rationale:** ${patch.root_cause ?? ''}\n\n**Change:** ${patch.summary ?? ''}\n\n**Proof:** ${patch.test ?? ''}\n\n${evidence}\n\n**Guard:** every path was checked against the constitution before testing and again before publishing. The tests ran in a job with no secrets and no write access. Merging is the owner's decision.\n\nKernel run: ${process.env.RUN_URL ?? ''}`;
const r = await fetch(`${GH}/repos/${REPO}/pulls`, { method: 'POST', headers: { authorization: `Bearer ${GHT}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-kernel' }, body: JSON.stringify({ title: `Kernel: ${String(patch.summary || patch.goal).slice(0, 90)}`, head: branch, base, body }) });
const j: any = await r.json();
if (!r.ok) { console.log(`Branch ${branch} pushed; pull request not opened (${r.status} ${j.message}${j.errors ? `: ${JSON.stringify(j.errors).slice(0, 300)}` : ''}). Enable "Allow GitHub Actions to create and approve pull requests" in Settings > Actions.`); process.exit(r.status === 403 ? 0 : 1); }
console.log(`pull request: ${j.html_url}`);
// A development patch to the kernel's own patch writer is measured before the owner sees it as a candidate: the
// measured-gain gate runs it against main on the same fresh hidden tasks and posts the verdict on the pull request.
if (patch.kind === 'development' && patch.files.some((f: any) => /^src\/(kernel|agents)\//.test(String(f.path)))) {
  const g = await fetch(`${GH}/repos/${REPO}/actions/workflows/gate.yml/dispatches`, { method: 'POST', headers: { authorization: `Bearer ${GHT}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-kernel' }, body: JSON.stringify({ ref: 'main', inputs: { ref: branch, pr: String(j.number) } }) });
  console.log(g.ok ? 'measured-gain gate dispatched' : `measured-gain gate not dispatched (${g.status})`);
}
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `Pull request opened: ${j.html_url}\n`, { flag: 'a' });
