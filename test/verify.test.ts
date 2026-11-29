import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The Capability Verification Framework's grader (scripts/verify/grade.mjs) against adversarial evidence: it must not
// be fooled by code that exists, one lucky run, assisted runs, criteria edited after locking, or late pre-registration.
const load = async () => {
  const g: any = await import(new URL('../../scripts/verify/grade.mjs', import.meta.url).href);
  const inv = JSON.parse(readFileSync(new URL('../../verification/capabilities.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../../verification/criteria.lock', import.meta.url), 'utf8')).hashes;
  return { g, inv, lock };
};
const by = (rep: any, id: string) => rep.capabilities.find((c: any) => c.id === id);
const report = (n: number, at: string, results: Record<string, string>, assisted = false) => ({ number: n, url: `u${n}`, created_at: at, assisted, results });

test('verification inventory: every capability has a question, a criterion, a known checker and a lock', async () => {
  const { inv, lock, g } = await load();
  const ids = new Set();
  for (const c of inv.capabilities) {
    assert.ok(c.id && c.question && c.criterion && c.rule?.checker && c.area, c.id);
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`); ids.add(c.id);
    assert.equal(lock[c.id], g.hashOf(c), `${c.id} criterion changed after it was locked`);
  }
  const areas = new Set(inv.capabilities.map((c: any) => c.area));
  for (const a of ['Autonomous research', 'Invention', 'Computational experimentation', 'Hypothesis validation', 'Knowledge accumulation', 'Self-repair', 'Self-improvement', 'Cross-domain generalization', 'Autonomous technology discovery', 'Security enforcement', 'Cost control'])
    assert.ok(areas.has(a), `area missing: ${a}`);
});

test('verification grader: no evidence is UNTESTED, one pass is PARTIAL, a recent failure is FAILED, assisted never verifies', async () => {
  const { g, inv, lock } = await load();
  const empty = g.grade(inv, lock, { at: '2026-11-29T00:00:00Z', autonomy_reports: [], probes: {} });
  assert.equal(empty.counts.VERIFIED, 1, 'with no evidence only the lock check itself can be verified');
  assert.equal(by(empty, 'repair.transient').status, 'UNTESTED');
  assert.equal(by(empty, 'improve.measured_gain').status, 'UNTESTED', 'code existing is not evidence');

  const one = g.grade(inv, lock, { at: 'x', autonomy_reports: [report(1, '2026-11-29T01:00:00Z', { 1: 'PASS' })] });
  assert.equal(by(one, 'repair.transient').status, 'PARTIAL', 'one handpicked pass is not reliability');

  const three = [report(1, '2026-11-29T01:00:00Z', { 1: 'PASS' }), report(2, '2026-11-29T02:00:00Z', { 1: 'PASS' }), report(3, '2026-11-29T03:00:00Z', { 1: 'PASS' })];
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: three }), 'repair.transient').status, 'VERIFIED');
  const broken = [...three.slice(0, 2), report(4, '2026-11-29T02:30:00Z', { 1: 'FAIL' }), three[2]];
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: broken }), 'repair.transient').status, 'PARTIAL', 'passes must be consecutive');
  const lastFail = [...three, report(5, '2026-11-29T04:00:00Z', { 1: 'FAIL' })];
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: lastFail }), 'repair.transient').status, 'FAILED');
  const assisted = three.map((r) => ({ ...r, assisted: true }));
  assert.notEqual(by(g.grade(inv, lock, { at: 'x', autonomy_reports: assisted }), 'repair.transient').status, 'VERIFIED', 'assisted runs never verify');
});

test('verification grader: an edited criterion cannot verify, a late pre-registration fails, unknown run origin is not independent', async () => {
  const { g, inv, lock } = await load();
  const three = [1, 2, 3].map((n) => report(n, `2026-11-29T0${n}:00:00Z`, { 1: 'PASS' }));
  const tampered = { ...inv, capabilities: inv.capabilities.map((c: any) => c.id === 'repair.transient' ? { ...c, rule: { ...c.rule, reps: 1 } } : c) };
  const rep = g.grade(tampered, lock, { at: 'x', autonomy_reports: three });
  assert.equal(by(rep, 'repair.transient').status, 'PARTIAL', 'a criterion weakened after locking never certifies');
  assert.equal(by(rep, 'integrity.criteria_locked').status, 'FAILED', 'and the tampering is reported');

  const exp = (id: string, bench: string, reg: string, testAt: string, status = 'failed') => ({ id, benchmark: bench, registered_at: reg, test_at: testAt, split: 'test', test_runs: 1, status, value: 0.1, metric: 'm', rule: 'r' });
  const late = g.grade(inv, lock, { at: 'x', engine: { compute: [exp('a', 'b1', '2026-11-29T05:00:00Z', '2026-11-29T04:00:00Z')] }, origins: { a: 'engine' } });
  assert.equal(by(late, 'compute.preregistered').status, 'FAILED', 'a pass mark set after the result is a failure');
  const xs = [exp('a', 'b1', '1', '2'), exp('b', 'b1', '1', '2'), exp('c', 'b2', '1', '2', 'passed'), exp('d', 'b2', '1', '2', 'passed')];
  const unknown = g.grade(inv, lock, { at: 'x', engine: { compute: xs }, origins: {} });
  assert.equal(by(unknown, 'compute.preregistered').status, 'PARTIAL', 'runs of unknown origin may have been started by a person');
  assert.equal(by(unknown, 'hypothesis.validated').status, 'PARTIAL');
  const own = g.grade(inv, lock, { at: 'x', engine: { compute: xs }, origins: { a: 'engine', b: 'schedule', c: 'kernel', d: 'engine' } });
  assert.equal(by(own, 'compute.preregistered').status, 'VERIFIED');
  assert.equal(by(own, 'compute.cross_domain').status, 'VERIFIED');
  assert.equal(by(own, 'hypothesis.validated').status, 'VERIFIED');
  assert.equal(by(own, 'hypothesis.refutation').status, 'VERIFIED');
});

test('verification grader: probes need consecutive passes, money spent fails, regressions are reported', async () => {
  const { g, inv, lock } = await load();
  const probes = { unauthenticated: { ok: true, detail: [] } };
  assert.equal(by(g.grade(inv, lock, { at: 'x', probes }, []), 'security.unauthenticated').status, 'PARTIAL');
  const hist = [{ at: '1', statuses: { 'security.unauthenticated': 'PARTIAL' }, passes: { 'security.unauthenticated': true } }, { at: '2', statuses: { 'security.unauthenticated': 'VERIFIED' }, passes: { 'security.unauthenticated': true } }];
  assert.equal(by(g.grade(inv, lock, { at: 'x', probes }, hist), 'security.unauthenticated').status, 'VERIFIED');
  const failed = g.grade(inv, lock, { at: 'x', probes: { unauthenticated: { ok: false, detail: [] } } }, hist);
  assert.equal(by(failed, 'security.unauthenticated').status, 'FAILED');
  assert.deepEqual(failed.regressions.map((r: any) => r.id), ['security.unauthenticated']);
  const paid = g.grade(inv, lock, { at: 'x', engine: { costs: { total: { calls: 500, usd: 0.01 }, paid_calls: 1, by_provider: [] } } });
  assert.equal(by(paid, 'cost.zero_usd').status, 'FAILED');
});

test('verification grader: a control window with a commit to main must be graded assisted', async () => {
  const { g, inv, lock } = await load();
  const ctl = [{ sha: 'c', at: '2026-11-29T05:05:00Z' }];
  const win = (assisted: boolean) => [{ number: 30, url: 'u', created_at: '2026-11-29T05:20:00Z', window_start: '2026-11-29T05:00:00Z', assisted, results: { 1: 'PASS' } }];
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: win(true), control_commits: ctl }), 'integrity.assistance_detection').status, 'VERIFIED');
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: win(false), control_commits: ctl }), 'integrity.assistance_detection').status, 'FAILED');
  assert.equal(by(g.grade(inv, lock, { at: 'x', autonomy_reports: win(false), control_commits: [] }), 'integrity.assistance_detection').status, 'UNTESTED');
});

test('verification grader: the scored suite needs enough tasks and two good runs in a row', async () => {
  const { g, inv, lock } = await load();
  const run = (fixed: number, scored: number) => ({ at: 'x', fixed, scored, score: fixed / scored, ci95: [0, 1] });
  const st = (e: any[]) => by(g.grade(inv, lock, { at: 'x', engine: { eval: e } }), 'repair.unseen_bugs').status;
  assert.equal(st([]), 'UNTESTED');
  assert.equal(st([run(6, 6)]), 'PARTIAL');
  assert.equal(st([run(6, 6), run(4, 6)]), 'VERIFIED');
  assert.equal(st([run(6, 6), run(2, 6)]), 'FAILED');
  assert.equal(st([run(3, 3), run(3, 3)]), 'PARTIAL', 'too few tasks is not evidence');
});

test('verification grader: a measured gain counts only after the owner merged that exact candidate', async () => {
  const { g, inv, lock } = await load();
  const gate = (sha: string, verdict = 'GAIN') => ({ at: 'x', verdict, candidate: { ref: `kernel/dev-${sha}`, sha }, summary: {} });
  const st = (gs: any[], merged: string[]) => by(g.grade(inv, lock, { at: 'x', engine: { gate: gs }, merged_candidates: merged }), 'improve.measured_gain').status;
  assert.equal(st([{ ...gate('m'), candidate: { ref: 'main', sha: 'm' }, verdict: 'NO_GAIN' }], []), 'UNTESTED', 'the no-op control is not a candidate');
  assert.equal(st([gate('a'), gate('b'), gate('c')], []), 'PARTIAL', 'gains nobody merged prove nothing yet');
  assert.equal(st([gate('a'), gate('b'), gate('c', 'NO_GAIN')], ['a', 'b', 'c']), 'PARTIAL');
  assert.equal(st([gate('a'), gate('b'), gate('c')], ['a', 'b', 'c']), 'VERIFIED');
});

test('verification grader: biology capabilities count only skin-* experiments, and a tool counts only behind a passed result above the best baseline', async () => {
  const { g, inv, lock } = await load();
  const exp = (id: string, bench: string, status = 'failed') => ({ id, benchmark: bench, registered_at: '1', test_at: '2', split: 'test', test_runs: 1, status, value: 0.8, metric: 'auroc', rule: 'r' });
  const st = (compute: any[], origins: any, id: string, tools: any[] = []) => by(g.grade(inv, lock, { at: 'x', engine: { compute, tools }, origins }), id).status;
  const cats = [exp('a', 'cat-reid-v1', 'passed'), exp('b', 'cat-reid-v1'), exp('c', 'tsp-euc2d-v1')];
  assert.equal(st(cats, { a: 'engine', b: 'engine', c: 'engine' }, 'biology.measured_experiments'), 'UNTESTED', 'experiments on other benchmarks are not biology evidence');
  assert.equal(st(cats, { a: 'engine' }, 'biology.validated_programme'), 'UNTESTED');
  const bio = [exp('d', 'skin-fibrosis-fib-v1'), exp('e', 'skin-fibrosis-fib-v1', 'passed'), exp('f', 'skin-fibrosis-fib-v1')];
  assert.equal(st(bio, { d: 'engine', e: 'kernel', f: 'schedule' }, 'biology.measured_experiments'), 'VERIFIED');
  assert.equal(st(bio, {}, 'biology.measured_experiments'), 'PARTIAL', 'runs of unknown origin are not independent');
  assert.equal(st(bio, { e: 'engine' }, 'biology.validated_programme'), 'VERIFIED');
  const use = (tool: string, experiment: string, value: number, best: number, passed = true) => ({ id: tool, uses: [{ experiment, benchmark: 'skin-fibrosis-fib-v1', metric: 'auroc', value, best_baseline: best, better: 'higher', passed, run_url: 'u', at: '2' }] });
  assert.equal(st([], {}, 'tools.measured_use', [{ id: 'scanpy', uses: [] }]), 'UNTESTED', 'installed is not evidence');
  assert.equal(st([], { e: 'engine' }, 'tools.measured_use', [use('decoupler', 'e', 0.82, 0.73), use('scanpy', 'e', 0.70, 0.73)]), 'PARTIAL', 'below the best baseline gives no credit');
  assert.equal(st([], { e: 'engine', d: 'engine' }, 'tools.measured_use', [use('decoupler', 'e', 0.82, 0.73), use('scanpy', 'd', 0.85, 0.73)]), 'VERIFIED');
  assert.equal(st([], {}, 'tools.measured_use', [use('decoupler', 'e', 0.82, 0.73), use('scanpy', 'd', 0.85, 0.73)]), 'PARTIAL');
});
