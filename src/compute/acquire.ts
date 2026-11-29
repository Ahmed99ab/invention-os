// Capability acquisition: the lab finds, vets, installs and tests a missing tool by itself, within fixed rules.
//
//   detect     a method crashed on a missing module, or the Engineer named an established package it needs
//   discover   the engine reads the package's public record on PyPI (pypi.org JSON API, read-only)
//   vet        rules in code, not a model: an open-source licence, a CPU wheel for Linux (so installing runs no
//              code), a size the free runner can hold, an established release history (typosquat guard), not yanked
//   integrate  the runner installs the exact version, wheels only, in an environment with no secrets, then imports
//              it inside the sandbox (no network); it reports what installed, with versions and file hashes
//   register   a working tool joins the tool registry as "acquired" and is installed on every later run, so the
//              next method can use it; it counts as useful only when a method that imports it passes a held-out
//              test above every baseline (src/compute/tools.ts noteToolUse), never for being installed
//
// Every attempt, accepted or refused, is kept with its reasons. A tool that fails is not retried until a new
// version exists. Promotion into lab/compute/requirements.txt stays an owner merge.
import type { Engine } from '../engine/engine.js';
import { now } from '../util.js';
import { tools, type Tool } from './tools.js';

export type PypiFetch = (pkg: string) => Promise<any | null>;
export interface Acquisition {
  id: string; package: string; module: string; reason: string; requested_by: { experiment?: string; benchmark?: string; mission?: string };
  status: 'requested' | 'eligible' | 'rejected' | 'installed' | 'failed';
  version?: string; licence?: string; wheel_mb?: number; checks?: Record<string, string>; decision?: string;
  trial?: { ok: boolean; installed?: string[]; import_ok?: boolean; error?: string; run_url?: string; at: string };
  created_at: string; updated_at: string;
}
const KEY = 'compute:acquisitions';
const MAX_WHEEL_MB = 400, MIN_RELEASES = 5, MIN_AGE_DAYS = 365, MAX_OPEN = 20;
/** Import name -> PyPI name, where they differ. */
export const ALIASES: Record<string, string> = {
  sklearn: 'scikit-learn', skimage: 'scikit-image', cv2: 'opencv-python-headless', Bio: 'biopython', yaml: 'pyyaml', PIL: 'pillow',
  umap: 'umap-learn', igraph: 'python-igraph', leidenalg: 'leidenalg', scvi: 'scvi-tools', gseapy: 'gseapy', pydeseq2: 'pydeseq2',
  networkx: 'networkx', statsmodels: 'statsmodels', lifelines: 'lifelines', ortools: 'ortools', pulp: 'pulp', sympy: 'sympy', numba: 'numba',
};
/** Open-source licences accepted for use inside the lab (copyleft is fine: nothing is redistributed). */
const OPEN = /\b(MIT|BSD|Apache|ISC|MPL|Mozilla|LGPL|GPL|PSF|Python Software Foundation|Zlib|Unlicense|CC0|Artistic)\b/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

export async function acquisitions(engine: Engine): Promise<Acquisition[]> {
  try { return JSON.parse((await engine.store.getSystem(KEY)) ?? '[]'); } catch { return []; }
}
async function save(engine: Engine, list: Acquisition[]) { await engine.store.setSystem(KEY, JSON.stringify(list.slice(-200))); }

/** The module a crash says is missing, if any. */
export function missingModule(errorTail: string): string | null {
  const m = /ModuleNotFoundError: No module named '([A-Za-z_][\w]*)/.exec(errorTail ?? '') ?? /ImportError: No module named ([A-Za-z_]\w*)/.exec(errorTail ?? '');
  return m ? m[1] : null;
}

/** Records a need (deduplicated by package). Returns the acquisition, or null when it is already handled. */
export async function requestCapability(engine: Engine, need: { module?: string; package?: string; reason: string; experiment?: string; benchmark?: string; mission?: string }) {
  const module = String(need.module ?? need.package ?? '').split('.')[0];
  const pkg = String(need.package ?? ALIASES[module] ?? module).toLowerCase().replace(/_/g, '-');
  if (!ID.test(pkg) || !ID.test(module)) return null;
  const list = await acquisitions(engine);
  if (list.some(a => a.package === pkg)) return null;
  if ((await tools(engine.store)).some(t => t.python_import === module && t.available_in_sandbox)) return null;
  if (list.filter(a => a.status === 'requested' || a.status === 'eligible').length >= MAX_OPEN) return null;
  const a: Acquisition = { id: `acq_${pkg}`, package: pkg, module, reason: String(need.reason).slice(0, 400), requested_by: { experiment: need.experiment, benchmark: need.benchmark, mission: need.mission }, status: 'requested', created_at: now(), updated_at: now() };
  list.push(a); await save(engine, list);
  return a;
}

/** The vetting rules, applied to a package's PyPI record. Pure: returns the decision and each check's outcome. */
export function vet(record: any, at = Date.now()): { ok: boolean; version?: string; licence?: string; wheel_mb?: number; checks: Record<string, string> } {
  const checks: Record<string, string> = {};
  if (!record?.info) return { ok: false, checks: { exists: 'fail: not on PyPI' } };
  const info = record.info, version = String(info.version ?? '');
  const files: any[] = record.urls ?? record.releases?.[version] ?? [];
  const licence = [info.license_expression, info.license, ...(info.classifiers ?? []).filter((c: string) => c.startsWith('License ::'))].filter(Boolean).join('; ').slice(0, 300);
  checks.licence = OPEN.test(licence) && !/proprietary|non-commercial|noncommercial/i.test(licence) ? `ok: ${licence.slice(0, 80)}` : `fail: not an accepted open-source licence (${licence.slice(0, 80) || 'none stated'})`;
  const wheels = files.filter(f => f.packagetype === 'bdist_wheel' && !f.yanked && (/-none-any\.whl$/.test(f.filename) || /(manylinux|musllinux)[^-]*x86_64\.whl$/.test(f.filename)));
  checks.wheel = wheels.length ? `ok: ${wheels.length} Linux CPU wheel(s), so installing runs no package code` : 'fail: no wheel for Linux x86-64 (a source build would run package code at install)';
  const mb = wheels.length ? Math.max(...wheels.map(f => Number(f.size) || 0)) / 1e6 : 0;
  checks.size = mb <= MAX_WHEEL_MB ? `ok: ${mb.toFixed(1)} MB` : `fail: ${mb.toFixed(0)} MB is above ${MAX_WHEEL_MB} MB`;
  const rel = Object.entries(record.releases ?? {}).filter(([, fs]) => Array.isArray(fs) && (fs as any[]).length);
  const first = Math.min(...rel.flatMap(([, fs]) => (fs as any[]).map(f => Date.parse(f.upload_time_iso_8601 ?? f.upload_time ?? '')).filter(Number.isFinite)));
  const ageDays = Number.isFinite(first) ? (at - first) / 86_400_000 : 0;
  checks.history = rel.length >= MIN_RELEASES && ageDays >= MIN_AGE_DAYS ? `ok: ${rel.length} releases since ${new Date(first).toISOString().slice(0, 10)}` : `fail: ${rel.length} releases over ${Math.round(ageDays)} days (at least ${MIN_RELEASES} over ${MIN_AGE_DAYS} needed, a guard against new look-alike packages)`;
  checks.yanked = info.yanked ? 'fail: the current version is yanked' : 'ok';
  const ok = Object.values(checks).every(c => c.startsWith('ok'));
  return { ok, version, licence, wheel_mb: +mb.toFixed(1), checks };
}

/** Vets every requested package. Returns how many became eligible or were rejected. */
export async function vetRequests(engine: Engine, pypi: PypiFetch) {
  const list = await acquisitions(engine); let eligible = 0, rejected = 0;
  for (const a of list.filter(x => x.status === 'requested').slice(0, 5)) {
    let rec: any = null;
    try { rec = await pypi(a.package); } catch (e) { a.decision = `PyPI unreachable: ${(e as Error).message.slice(0, 120)}`; continue; }
    const v = vet(rec);
    Object.assign(a, { version: v.version, licence: v.licence, wheel_mb: v.wheel_mb, checks: v.checks, status: v.ok ? 'eligible' : 'rejected', updated_at: now(),
      decision: v.ok ? `eligible: ${a.package}==${v.version} passes every rule` : `rejected: ${Object.values(v.checks).filter(c => c.startsWith('fail')).join('; ')}` });
    v.ok ? eligible++ : rejected++;
    const mis = a.requested_by.mission ? await engine.store.mission(a.requested_by.mission) : null;
    if (mis) await engine.store.decide(mis.id, mis.cycle, 'compute_lab', `capability ${a.status}`, `${a.package} (needed: ${a.reason}): ${a.decision}`);
  }
  await save(engine, list);
  return { eligible, rejected };
}

/** What the runner installs: tools already acquired (every run) and eligible ones to trial now. Exact versions. */
export async function installPlan(engine: Engine) {
  const list = await acquisitions(engine);
  return list.filter(a => (a.status === 'installed' || a.status === 'eligible') && a.version).map(a => ({ id: a.id, package: a.package, version: a.version!, module: a.module, trial: a.status === 'eligible' }));
}

/** The runner's report of one install and sandbox import. A working tool joins the registry as acquired. */
export async function reportTrial(engine: Engine, id: string, body: { ok?: boolean; installed?: string[]; import_ok?: boolean; error?: string; run_url?: string }) {
  const list = await acquisitions(engine), a = list.find(x => x.id === id);
  if (!a) return { status: 404, error: 'unknown acquisition' };
  const ok = !!body.ok && !!body.import_ok;
  a.trial = { ok, installed: (Array.isArray(body.installed) ? body.installed : []).map(x => String(x).slice(0, 120)).slice(0, 60), import_ok: !!body.import_ok, error: body.error ? String(body.error).slice(0, 600) : undefined, run_url: body.run_url ? String(body.run_url).slice(0, 300) : undefined, at: now() };
  if (a.status === 'eligible' || a.status === 'installed') {
    a.status = ok ? 'installed' : 'failed'; a.updated_at = now();
    a.decision = ok ? `installed ${a.package}==${a.version}; imports inside the sandbox` : `trial failed: ${a.trial.error ?? 'did not import in the sandbox'}`;
  }
  await save(engine, list);
  if (ok) {
    const reg = await tools(engine.store);
    if (!reg.some(t => t.id === a.package)) {
      reg.push({ id: a.package, field: 'acquired', kind: 'python package', purpose: a.reason, source: `https://pypi.org/project/${a.package}/${a.version}/`, licence: a.licence ?? '', python_import: a.module, status: 'installed',
        feasibility: `acquired by the lab: ${Object.values(a.checks ?? {}).join('; ')}`.slice(0, 600), hardware: 'CPU', available_in_sandbox: true, checked_at: now(), uses: [] } as Tool);
      await engine.store.setSystem('compute:tools', JSON.stringify(reg));
    }
  }
  const mis = a.requested_by.mission ? await engine.store.mission(a.requested_by.mission) : null;
  if (mis) await engine.store.decide(mis.id, mis.cycle, 'compute_lab', ok ? 'capability acquired' : 'capability trial failed', a.decision ?? '');
  return { ok: true, status: a.status };
}

/** Packages a method may import beyond the base environment (for the Engineer's prompt). */
export async function acquiredModules(engine: Engine) {
  return (await acquisitions(engine)).filter(a => a.status === 'installed').map(a => ({ module: a.module, package: `${a.package}==${a.version}`, why: a.reason }));
}
