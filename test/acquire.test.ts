import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import { acquiredModules, acquisitions, installPlan, missingModule, reportTrial, requestCapability, vet, vetRequests } from '../src/compute/acquire.js';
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

  const pypi = async (p: string) => p === 'scikit-learn' ? rec() : rec({ releases: { '1': [{ upload_time_iso_8601: new Date(Date.now() - 3 * day).toISOString() }] } });
  assert.deepEqual(await vetRequests(engine, pypi), { eligible: 1, rejected: 1 });
  let plan = await installPlan(engine);
  assert.deepEqual(plan.map(x => [x.package, x.version, x.trial]), [['scikit-learn', '0.11.0', true]], 'only eligible packages, at exact versions');

  await reportTrial(engine, 'acq_scikit-learn', { ok: true, import_ok: true, installed: ['scikit-learn==0.11.0', 'joblib==1.4'], run_url: 'u' });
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
