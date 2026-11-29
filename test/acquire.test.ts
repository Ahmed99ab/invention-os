import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import { acquiredModules, acquisitions, installPlan, missingModule, noteCrash, reportTrial, requestCapability, vet, vetHf, vetRequests } from '../src/compute/acquire.js';
import { registerTools, tools } from '../src/compute/tools.js';
import { fakeTools } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const day = 86_400_000, T = Date.parse('2026-11-29T00:00:00Z');
const rec = (o: any = {}) => ({
  info: { version: '0.11.0', license_expression: 'BSD-3-Clause', classifiers: [], yanked: false, ...o.info },
  urls: o.urls ?? [{ packagetype: 'bdist_wheel', filename: 'gseapy-0.11.0-cp311-cp311-manylinux_2_17_x86_64.whl', size: 3_000_000, yanked: false }],
  releases: o.releases ?? Object.fromEntries([0, 1, 2, 3, 4, 5].map(i => [`0.${i}`, [{ upload_time_iso_8601: new Date(T - (900 - i * 100) * day).toISOString() }]])),
});

test('capability acquisition: vetting rules (licence, CPU wheel so no install-time code, size, history, yanked)', () => {
  assert.equal(vet(rec(), T).ok, true);
  assert.match(vet(rec({ info: { license_expression: 'Proprietary', classifiers: [] } }), T).checks.licence, /^fail/);
  assert.match(vet(rec({ urls: [{ packagetype: 'sdist', filename: 'x-1.tar.gz', size: 10 }] }), T).checks.wheel, /^fail/);
  assert.match(vet(rec({ urls: [{ packagetype: 'bdist_wheel', filename: 'x-1-cp311-cp311-win_amd64.whl', size: 10 }] }), T).checks.wheel, /^fail/);
  assert.match(vet(rec({ urls: [{ packagetype: 'bdist_wheel', filename: 'x-1-py3-none-any.whl', size: 900e6 }] }), T).checks.size, /^fail/);
  assert.match(vet(rec({ releases: { '0.1': [{ upload_time_iso_8601: new Date(T - 20 * day).toISOString() }] } }), T).checks.history, /look-alike/);
  assert.equal(vet(null, T).ok, false);
  assert.equal(missingModule("Traceback ...\nModuleNotFoundError: No module named 'gseapy.parser'"), 'gseapy');
  assert.equal(missingModule('ValueError: x'), null);
});

test('capability acquisition: request, vet, install plan, sandbox trial, registry, failed attempts kept', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: scripted(() => '{}') }), fakeTools(), { cycleIntervalMs: 0 });
  await registerTools(store, [{ id: 'scanpy', python_import: 'scanpy', status: 'installed' }], { scanpy: true });
  assert.equal(await requestCapability(engine, { module: 'scanpy', reason: 'x' }), null, 'an installed tool is not requested');
  const a = (await requestCapability(engine, { module: 'sklearn', reason: 'needs a classifier', experiment: 'cex_1' }))!;
  assert.equal(a.package, 'scikit-learn', 'import names map to PyPI names');
  assert.equal(await requestCapability(engine, { module: 'sklearn', reason: 'again' }), null, 'deduplicated');
  await requestCapability(engine, { package: 'evil-pkg', module: 'evil', reason: 'typosquat' });
  await requestCapability(engine, { package: 'bad name!', reason: 'x' });
  assert.equal((await acquisitions(engine)).length, 2, 'malformed names are refused');

  const http = async (u: string) => u.includes('pypi.org/pypi/scikit-learn/') ? rec() : u.includes('pypi.org') ? rec({ releases: { '1': [{ upload_time_iso_8601: new Date(Date.now() - 3 * day).toISOString() }] } }) : u.includes('api.github.com') ? { items: [] } : null;
  assert.deepEqual(await vetRequests(engine, http), { eligible: 1, rejected: 1 });
  let plan = await installPlan(engine);
  assert.deepEqual(plan.map(x => [x.package, x.version, x.trial]), [['scikit-learn', '0.11.0', true]], 'only eligible packages, at exact versions');

  await reportTrial(engine, 'acq_package_scikit-learn', { ok: true, import_ok: true, installed: ['scikit-learn==0.11.0', 'joblib==1.4'], run_url: 'u' });
  const t = (await tools(store)).find(x => x.id === 'scikit-learn')!;
  assert.equal(t.status, 'installed'); assert.equal(t.available_in_sandbox, true); assert.equal(t.field, 'acquired');
  assert.deepEqual((await acquiredModules(engine)).map(x => x.module), ['sklearn']);
  plan = await installPlan(engine);
  assert.equal(plan[0].trial, false, 'an acquired tool is installed on every later run');
  // The repository's registry is re-registered each run: acquired tools stay.
  await registerTools(store, [{ id: 'scanpy', python_import: 'scanpy', status: 'installed' }], {});
  assert.ok((await tools(store)).some(x => x.id === 'scikit-learn'));

  const list = await acquisitions(engine);
  const evil = list.find(x => x.package === 'evil-pkg')!;
  assert.equal(evil.status, 'rejected'); assert.match(evil.decision!, /look-alike/, 'the refusal and its reason are kept');
  assert.equal(await requestCapability(engine, { package: 'evil-pkg', reason: 'retry' }), null, 'a refused package is not retried');
});

const SHA = 'a'.repeat(40);
const hfModel = (o: any = {}) => ({ id: 'org/bio-model', sha: SHA, downloads: 5000, tags: ['license:apache-2.0'], cardData: { license: 'apache-2.0' }, gated: false, private: false,
  siblings: [{ rfilename: 'model.safetensors', size: 400e6, lfs: { sha256: 'b'.repeat(64), size: 400e6 } }, { rfilename: 'config.json', size: 900 }, { rfilename: 'pytorch_model.bin', size: 400e6, lfs: { sha256: 'c'.repeat(64) } }], ...o });

test('capability gateway: Hugging Face models are taken only as safetensors/ONNX, pinned, hashed, open-licensed, without remote code', () => {
  const ok = vetHf(hfModel(), 'model');
  assert.equal(ok.ok, true, JSON.stringify(ok.checks));
  assert.deepEqual(ok.files!.map(f => f.path).sort(), ['config.json', 'model.safetensors'], 'the pickle file is left out');
  assert.equal(vetHf(hfModel({ siblings: [{ rfilename: 'pytorch_model.bin', size: 10, lfs: { sha256: 'c'.repeat(64) } }] }), 'model').checks.format.startsWith('fail'), true);
  assert.match(vetHf(hfModel({ tags: ['custom_code'], cardData: { license: 'mit' } }), 'model').checks.remote_code, /^fail/);
  assert.match(vetHf(hfModel({ cardData: { license: 'cc-by-nc-4.0' }, tags: [] }), 'model').checks.licence, /^fail/);
  assert.match(vetHf(hfModel({ gated: 'manual' }), 'model').checks.access, /^fail/);
  assert.match(vetHf(hfModel({ siblings: [{ rfilename: 'model.safetensors', size: 400e6 }] }), 'model').checks.integrity, /^fail/, 'a large file needs a published hash');
  assert.match(vetHf(hfModel({ siblings: [{ rfilename: 'model.safetensors', size: 5e9, lfs: { sha256: 'b'.repeat(64) } }] }), 'model').checks.size, /^fail/);
  const ds = vetHf({ id: 'org/skin-atlas', sha: SHA, tags: ['license:cc-by-4.0'], siblings: [{ rfilename: 'data/train.parquet', size: 30e6 }] }, 'dataset');
  assert.equal(ds.ok, true, JSON.stringify(ds.checks));
});

test('capability gateway: discovery across sources, GitHub code waits for the owner, crashes disable, a newer version is trialled and rolls back', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: scripted(() => '{}') }), fakeTools(), { cycleIntervalMs: 0 });
  await requestCapability(engine, { kind: 'model', query: 'protein language model', reason: 'embed sequences' });
  await requestCapability(engine, { kind: 'software', query: 'cell simulator', reason: 'agent-based tissue model' });
  await requestCapability(engine, { kind: 'package', package: 'gseapy', module: 'gseapy', reason: 'enrichment' });
  let pypiVersion = '0.11.0';
  const http = async (u: string) => {
    if (u.includes('huggingface.co/api/models?')) return [{ id: 'org/bio-model' }, { id: 'org/pickle-only' }];
    if (u.includes('huggingface.co/api/models/org/bio-model')) return hfModel();
    if (u.includes('huggingface.co/api/models/org/pickle-only')) return hfModel({ id: 'org/pickle-only', downloads: 99999, siblings: [{ rfilename: 'w.bin', size: 1, lfs: { sha256: 'c'.repeat(64) } }] });
    if (u.includes('api.github.com/search')) return { items: [{ full_name: 'lab/cellsim', name: 'cellsim', license: { spdx_id: 'BSD-3-Clause' }, stargazers_count: 900, html_url: 'https://github.com/lab/cellsim' }] };
    if (u.includes('pypi.org/pypi/cellsim/')) return null;
    if (u.includes('pypi.org/pypi/gseapy/')) return rec({ info: { version: pypiVersion, license_expression: 'BSD-3-Clause', classifiers: [], yanked: false } });
    return null;
  };
  await vetRequests(engine, http);
  let list = await acquisitions(engine);
  const model = list.find(a => a.kind === 'model')!;
  assert.equal(model.status, 'eligible'); assert.equal(model.package, 'org/bio-model', 'the most downloaded candidate that passes, not the most downloaded one');
  assert.equal(model.candidates!.length, 2);
  assert.equal(list.find(a => a.kind === 'software')!.status, 'needs_approval', 'repository code is never run without the owner');
  const plan = await installPlan(engine);
  assert.ok(plan.some(p => p.kind === 'model' && p.version === SHA && p.files.every((f: any) => !/\.bin$/.test(f.path))));

  await reportTrial(engine, model.id, { ok: true, import_ok: true, installed: ['model.safetensors sha256:bbbb'] });
  assert.ok((await acquiredModules(engine)).some((x: any) => x.kind === 'model' && x.files === '/models/hf/org__bio-model/'));

  const g = list.find(a => a.package === 'gseapy')!;
  await reportTrial(engine, g.id, { ok: true, import_ok: true, installed: ['gseapy==0.11.0'] });
  // A newer version is found and trialled; the working one keeps being installed meanwhile.
  pypiVersion = '0.12.0';
  await vetRequests(engine, http);
  let p2 = (await installPlan(engine)).filter(p => p.package === 'gseapy');
  assert.deepEqual(p2.map(p => [p.version, p.trial]), [['0.11.0', false], ['0.12.0', true]]);
  list = await acquisitions(engine);
  const newer = list.find(a => a.supersedes === g.id)!;
  await reportTrial(engine, newer.id, { ok: true, import_ok: true });
  p2 = (await installPlan(engine)).filter(p => p.package === 'gseapy');
  assert.deepEqual(p2.map(p => p.version), ['0.12.0'], 'the newer working version replaces the older');
  // It then crashes inside its own code three times: disabled, and the older version comes back.
  for (let i = 0; i < 3; i++) await noteCrash(engine, 'File "/opt/venv/lib/python3.11/site-packages/gseapy/enrichr.py", line 3\nValueError: boom');
  list = await acquisitions(engine);
  assert.equal(list.find(a => a.id === newer.id)!.status, 'disabled');
  assert.deepEqual((await installPlan(engine)).filter(p => p.package === 'gseapy').map(p => p.version), ['0.11.0'], 'rolled back to the previous working version');
});
