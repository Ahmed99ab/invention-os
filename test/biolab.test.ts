import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { registerBenchmarks, benchmarkFor } from '../src/compute/benchmarks.js';
import { noteToolUse, pythonImports, registerTools, tools } from '../src/compute/tools.js';
import { EVIDENCE_CLASSES } from '../src/compute/outputs.js';
import { plugins } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const registry = () => JSON.parse(readFileSync(new URL('lab/tools/registry.json', root), 'utf8')).tools;

test('biology lab: the skin fibrosis plug-in serves a skin-regeneration mission and no unrelated one', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const seed = JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')).mission;
  assert.equal((await benchmarkFor(store, seed))?.id, 'skin-fibrosis-fib-v1');
  assert.equal((await benchmarkFor(store, { title: 'Shortest delivery round trip', problem: 'visit every stop once' }))?.id, 'tsp-euc2d-v1');
  assert.equal((await benchmarkFor(store, { title: 'Lost cat photo matching', problem: 'match lost and found cat photos' }))?.id, 'cat-reid-v1');
  const b = (await benchmarkFor(store, seed))!;
  assert.ok(b.baselines.includes('library_size'), 'a technical negative control is among the baselines');
  assert.ok(b.limitations.some(l => /no clinical validation/i.test(l)), 'the plug-in says it is computational only');
});

test('tool registry: availability comes from the sandbox check, use comes only from measured results', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const r = await registerTools(store, [...registry(), { id: 'Bad Id!' }], { scanpy: true, decoupler: true, celloracle: false });
  assert.equal(r.registered, registry().length, 'malformed entries are dropped');
  let t = await tools(store);
  assert.equal(t.find(x => x.id === 'scanpy')!.available_in_sandbox, true);
  assert.equal(t.find(x => x.id === 'celloracle')!.available_in_sandbox, false);
  assert.equal(t.find(x => x.id === 'physicell')!.available_in_sandbox, null, 'not a Python import: not claimed either way');
  assert.equal(t.find(x => x.id === 'esmfold')!.status, 'candidate');

  assert.deepEqual(pythonImports('import numpy as np\nimport scanpy as sc, anndata\nfrom decoupler.mt import ulm\n  # import torch\nx = "import os"').sort(), ['anndata', 'decoupler', 'numpy', 'scanpy']);
  const used = await noteToolUse(store, 'import numpy as np\nimport decoupler as dc\ndef score(a):\n    return np.zeros(a.n_obs)\n',
    { experiment: 'cex_1', benchmark: 'skin-fibrosis-fib-v1', metric: 'auroc', value: 0.81, best_baseline: 0.73, better: 'higher', passed: true, run_url: 'u' });
  assert.deepEqual(used, ['decoupler']);
  t = await tools(store);
  const d = t.find(x => x.id === 'decoupler')!;
  assert.equal(d.status, 'measured'); assert.equal(d.uses!.length, 1); assert.equal(d.uses![0].best_baseline, 0.73);
  assert.equal(t.find(x => x.id === 'scanpy')!.uses!.length, 0, 'a tool the method did not import gets no credit');
  // Re-registering from the repository keeps the recorded evidence.
  await registerTools(store, registry(), {});
  assert.equal((await tools(store)).find(x => x.id === 'decoupler')!.uses!.length, 1);
  assert.equal((await tools(store)).find(x => x.id === 'scanpy')!.available_in_sandbox, true, 'the last sandbox check is kept until the next one');
});

test('evidence classes: published, computational, simulated and unverified are separate, and computation is not clinical validation', () => {
  assert.deepEqual(Object.keys(EVIDENCE_CLASSES).sort(), ['computational_result', 'published_evidence', 'simulated_result', 'unverified_hypothesis']);
  assert.match(EVIDENCE_CLASSES.computational_result, /not an experimental or clinical validation/);
  assert.match(EVIDENCE_CLASSES.simulated_result, /not by measuring the real world/);
});
