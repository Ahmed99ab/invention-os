// Capability gateway: the lab finds, vets, integrates, tests and retires capabilities by itself, within fixed rules.
//
//   need       a method crashed on a missing module, or the Engineer asked for a package, model or dataset
//   discover   adapters search public sources: PyPI, Hugging Face (models and datasets), GitHub (repositories)
//   vet        rules in code, per source, never a model: open licence, safe formats, pinned versions and hashes,
//              size, release history; candidates are compared and the best one that passes every rule is chosen
//   integrate  the runner fetches the exact version with no secrets in its environment: Python wheels only (no
//              package code runs at install), model and data files only in safe formats with their hashes checked;
//              then it is loaded inside the sandbox (no network) and the result is reported
//   register   a working capability joins the tool registry as "acquired" and is offered to later methods; it is
//              useful only when a method using it passes a held-out test above every baseline (tools.ts)
//   monitor    a capability that keeps failing is disabled and the previous working version is used again; newer
//              versions are found and trialled; a GitHub project without a vetted package is never run, it waits
//              for the owner (running repository code is a permission the lab does not have)
//
// Every attempt, accepted or refused, is kept with its reasons and evidence.
import type { Engine } from '../engine/engine.js';
import { now } from '../util.js';
import { tools, type Tool } from './tools.js';

/** GET a JSON document from one of the gateway's public sources; null on 404. The worker restricts the hosts. */
export type HttpJson = (url: string) => Promise<any | null>;
export type Source = 'pypi' | 'huggingface' | 'github';
export type Kind = 'package' | 'model' | 'dataset' | 'software';
export interface FileSpec { path: string; size: number; sha256?: string }
export interface Candidate {
  source: Source; kind: Kind; ref: string; version?: string; module?: string; licence?: string; size_mb?: number;
  popularity?: number; checks: Record<string, string>; ok: boolean; files?: FileSpec[]; url?: string;
}
export interface Acquisition {
  id: string; need: string; kind: Kind; source?: Source; package: string; module: string; reason: string;
  requested_by: { experiment?: string; benchmark?: string; mission?: string };
  status: 'requested' | 'eligible' | 'rejected' | 'installed' | 'failed' | 'disabled' | 'needs_approval';
  version?: string; licence?: string; wheel_mb?: number; checks?: Record<string, string>; decision?: string; files?: FileSpec[];
  candidates?: Omit<Candidate, 'files'>[]; failures?: number; supersedes?: string; checked_at?: string;
  trial?: { ok: boolean; installed?: string[]; import_ok?: boolean; error?: string; run_url?: string; at: string };
  created_at: string; updated_at: string;
}
const KEY = 'compute:acquisitions';
const MAX_WHEEL_MB = 400, MAX_MODEL_MB = 2000, MIN_RELEASES = 5, MIN_AGE_DAYS = 365, MAX_OPEN = 20, DISABLE_AFTER = 3;
const UPGRADE_CHECK_DAYS = 7;
/** Import name -> PyPI name, where they differ. */
export const ALIASES: Record<string, string> = {
  sklearn: 'scikit-learn', skimage: 'scikit-image', cv2: 'opencv-python-headless', Bio: 'biopython', yaml: 'pyyaml', PIL: 'pillow',
  umap: 'umap-learn', igraph: 'python-igraph', scvi: 'scvi-tools', ortools: 'ortools',
};
/** Open licences accepted inside the lab; non-commercial terms are refused because the owner's work is commercial. */
const OPEN = /\b(MIT|BSD|Apache|ISC|MPL|Mozilla|LGPL|GPL|PSF|Python Software Foundation|Zlib|Unlicense|CC0|Artistic|CC-BY|cc-by|openrail|ODC|PDDL|ODbL)\b/i;
const NON_COMMERCIAL = /proprietary|non-?commercial|\bnc\b|-nc-|cc-by-nc/i;
/** Model and data files that cannot run code when loaded. Pickle-based formats (.bin, .pt, .pkl, .ckpt) are refused. */
const SAFE_FILE = /(\.safetensors|\.onnx|\.json|\.txt|\.md|\.model|\.tiktoken|\.csv|\.tsv|\.parquet|\.arrow|\.jsonl|\.gz)$/i;
const PICKLE = /\.(bin|pt|pth|pkl|pickle|ckpt|h5|joblib|npy|npz)$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const HF_ID = /^[A-Za-z0-9][\w.-]{0,40}\/[A-Za-z0-9][\w.-]{0,80}$/;
const GH_ID = HF_ID;

export async function acquisitions(engine: Engine): Promise<Acquisition[]> {
  try { return JSON.parse((await engine.store.getSystem(KEY)) ?? '[]'); } catch { return []; }
}
async function save(engine: Engine, list: Acquisition[]) { await engine.store.setSystem(KEY, JSON.stringify(list.slice(-300))); }
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').slice(0, 80);

/** The module a crash says is missing, if any. */
export function missingModule(errorTail: string): string | null {
  const m = /ModuleNotFoundError: No module named '([A-Za-z_][\w]*)/.exec(errorTail ?? '') ?? /ImportError: No module named ([A-Za-z_]\w*)/.exec(errorTail ?? '');
  return m ? m[1] : null;
}

/** Records a need (deduplicated). kind 'package' with a module comes from a crash; the Engineer may ask for any kind. */
export async function requestCapability(engine: Engine, need: { kind?: Kind; module?: string; package?: string; query?: string; reason: string; experiment?: string; benchmark?: string; mission?: string }) {
  const kind: Kind = (['package', 'model', 'dataset', 'software'] as const).includes(need.kind as Kind) ? need.kind as Kind : 'package';
  const module = String(need.module ?? need.package ?? '').split('.')[0];
  const query = String(need.query ?? need.package ?? (ALIASES[module] ?? module)).trim().slice(0, 120);
  if (!query || (kind === 'package' && (!ID.test(query.replace(/_/g, '-')) || (module && !/^[A-Za-z_]\w{0,60}$/.test(module))))) return null;
  const key = kind === 'package' ? query.toLowerCase().replace(/_/g, '-') : slug(query);
  const list = await acquisitions(engine);
  if (list.some(a => a.need === `${kind}:${key}`)) return null;
  if (kind === 'package' && module && (await tools(engine.store)).some(t => t.python_import === module && t.available_in_sandbox)) return null;
  if (list.filter(a => a.status === 'requested' || a.status === 'eligible').length >= MAX_OPEN) return null;
  const a: Acquisition = { id: `acq_${kind}_${slug(key)}`.slice(0, 90), need: `${kind}:${key}`, kind, package: key, module: kind === 'package' ? (module || key.replace(/-/g, '_')) : '',
    reason: String(need.reason).slice(0, 400), requested_by: { experiment: need.experiment, benchmark: need.benchmark, mission: need.mission }, status: 'requested', created_at: now(), updated_at: now() };
  list.push(a); await save(engine, list);
  return a;
}

// ---- PyPI adapter --------------------------------------------------------------------------------------------
/** Vetting rules for a PyPI record. Pure: the decision and each check's outcome. */
export function vet(record: any, at = Date.now()): { ok: boolean; version?: string; licence?: string; wheel_mb?: number; checks: Record<string, string>; popularity?: number } {
  const checks: Record<string, string> = {};
  if (!record?.info) return { ok: false, checks: { exists: 'fail: not on PyPI' } };
  const info = record.info, version = String(info.version ?? '');
  const files: any[] = record.urls ?? record.releases?.[version] ?? [];
  const licence = [info.license_expression, info.license, ...(info.classifiers ?? []).filter((c: string) => c.startsWith('License ::'))].filter(Boolean).join('; ').slice(0, 300);
  checks.licence = OPEN.test(licence) && !NON_COMMERCIAL.test(licence) ? `ok: ${licence.slice(0, 80)}` : `fail: not an accepted open licence (${licence.slice(0, 80) || 'none stated'})`;
  const wheels = files.filter(f => f.packagetype === 'bdist_wheel' && !f.yanked && (/-none-any\.whl$/.test(f.filename) || /(manylinux|musllinux)[^-]*x86_64\.whl$/.test(f.filename)));
  checks.wheel = wheels.length ? `ok: ${wheels.length} Linux CPU wheel(s), so installing runs no package code` : 'fail: no wheel for Linux x86-64 (a source build would run package code at install)';
  const mb = wheels.length ? Math.max(...wheels.map(f => Number(f.size) || 0)) / 1e6 : 0;
  checks.size = mb <= MAX_WHEEL_MB ? `ok: ${mb.toFixed(1)} MB` : `fail: ${mb.toFixed(0)} MB is above ${MAX_WHEEL_MB} MB`;
  const rel = Object.entries(record.releases ?? {}).filter(([, fs]) => Array.isArray(fs) && (fs as any[]).length);
  const first = Math.min(...rel.flatMap(([, fs]) => (fs as any[]).map(f => Date.parse(f.upload_time_iso_8601 ?? f.upload_time ?? '')).filter(Number.isFinite)));
  const ageDays = Number.isFinite(first) ? (at - first) / 86_400_000 : 0;
  checks.history = rel.length >= MIN_RELEASES && ageDays >= MIN_AGE_DAYS ? `ok: ${rel.length} releases since ${new Date(first).toISOString().slice(0, 10)}` : `fail: ${rel.length} releases over ${Math.round(ageDays)} days (at least ${MIN_RELEASES} over ${MIN_AGE_DAYS} needed, a guard against new look-alike packages)`;
  checks.yanked = info.yanked ? 'fail: the current version is yanked' : 'ok';
  checks.dependencies = 'ok: installed wheels-only and constrained to the versions already present (checked again at install)';
  const ok = Object.values(checks).every(c => c.startsWith('ok'));
  return { ok, version, licence, wheel_mb: +mb.toFixed(1), checks, popularity: rel.length };
}
async function pypiCandidate(http: HttpJson, name: string, module?: string): Promise<Candidate> {
  const rec = await http(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
  const v = vet(rec);
  return { source: 'pypi', kind: 'package', ref: name.toLowerCase(), module: module || name.replace(/-/g, '_'), version: v.version, licence: v.licence, size_mb: v.wheel_mb, popularity: v.popularity, checks: v.checks, ok: v.ok, url: `https://pypi.org/project/${name}/` };
}

// ---- Hugging Face adapter (models and datasets) ----------------------------------------------------------------
/** Vetting rules for a Hugging Face repository record (api/models/<id>?blobs=true or api/datasets/<id>?blobs=true). */
export function vetHf(rec: any, kind: 'model' | 'dataset'): Candidate {
  const checks: Record<string, string> = {}; const id = String(rec?.id ?? '');
  if (!rec || !HF_ID.test(id)) return { source: 'huggingface', kind, ref: id, checks: { exists: 'fail: not found' }, ok: false };
  const tags: string[] = rec.tags ?? [];
  const licence = String(rec.cardData?.license ?? tags.find(t => t.startsWith('license:'))?.slice(8) ?? '');
  checks.licence = licence && OPEN.test(licence) && !NON_COMMERCIAL.test(licence) ? `ok: ${licence}` : `fail: not an accepted open licence (${licence || 'none stated'})`;
  checks.access = rec.gated || rec.private || rec.disabled ? 'fail: gated, private or disabled (needs an account or terms the lab may not accept)' : 'ok: public';
  const custom = tags.includes('custom_code') || !!rec.config?.auto_map;
  checks.remote_code = custom ? 'fail: needs the repository\'s own Python code to load (trust_remote_code)' : 'ok: no repository code';
  const sib: any[] = rec.siblings ?? [];
  const unsafe = sib.filter(f => PICKLE.test(f.rfilename));
  const files: FileSpec[] = sib.filter(f => SAFE_FILE.test(f.rfilename) && !/(^|\/)\./.test(f.rfilename)).map(f => ({ path: String(f.rfilename), size: Number(f.size ?? f.lfs?.size ?? 0), ...(f.lfs?.sha256 ? { sha256: String(f.lfs.sha256) } : {}) }));
  const weights = files.filter(f => /\.(safetensors|onnx)$/i.test(f.path));
  if (kind === 'model') checks.format = weights.length ? `ok: ${weights.length} safetensors/ONNX file(s)${unsafe.length ? `; ${unsafe.length} pickle file(s) are left out` : ''}` : 'fail: no safetensors or ONNX weights (pickle formats can run code when loaded)';
  else checks.format = files.some(f => /\.(parquet|csv|tsv|jsonl|arrow|json|gz)$/i.test(f.path)) ? `ok: ${files.length} data file(s) in plain formats` : 'fail: no data files in a plain format';
  const big = files.filter(f => f.size > 50e6);
  checks.integrity = big.every(f => f.sha256) ? `ok: every large file has a SHA-256 to check (commit ${String(rec.sha ?? '').slice(0, 12)})` : 'fail: a large file has no published hash';
  const mb = files.reduce((s, f) => s + f.size, 0) / 1e6;
  checks.size = mb <= MAX_MODEL_MB ? `ok: ${mb.toFixed(0)} MB` : `fail: ${mb.toFixed(0)} MB is above ${MAX_MODEL_MB} MB (the free runner has about 14 GB of disk and 7 GB of memory)`;
  checks.pinned = /^[0-9a-f]{40}$/.test(String(rec.sha ?? '')) ? 'ok: pinned to a commit' : 'fail: no commit to pin';
  const ok = Object.values(checks).every(c => c.startsWith('ok'));
  return { source: 'huggingface', kind, ref: id, version: rec.sha, licence, size_mb: +mb.toFixed(1), popularity: Number(rec.downloads ?? 0), checks, ok, files, url: `https://huggingface.co/${kind === 'dataset' ? 'datasets/' : ''}${id}` };
}
async function hfSearch(http: HttpJson, kind: 'model' | 'dataset', q: string): Promise<string[]> {
  const r = await http(`https://huggingface.co/api/${kind}s?search=${encodeURIComponent(q)}&sort=downloads&direction=-1&limit=8`);
  return (Array.isArray(r) ? r : []).map((x: any) => String(x.id ?? x.modelId ?? '')).filter(x => HF_ID.test(x)).slice(0, 5);
}
async function hfCandidate(http: HttpJson, kind: 'model' | 'dataset', id: string) {
  return vetHf(await http(`https://huggingface.co/api/${kind}s/${id}?blobs=true`), kind);
}

// ---- GitHub adapter -------------------------------------------------------------------------------------------
/** A GitHub project is used only through a vetted package it publishes; its own code is never run by the lab. */
export async function githubCandidates(http: HttpJson, q: string): Promise<Candidate[]> {
  const r = await http(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=5`);
  const out: Candidate[] = [];
  for (const repo of (r?.items ?? []).slice(0, 5)) {
    const full = String(repo.full_name ?? ''); if (!GH_ID.test(full)) continue;
    const spdx = String(repo.license?.spdx_id ?? '');
    const base = { kind: 'software' as Kind, ref: full, licence: spdx, popularity: Number(repo.stargazers_count ?? 0), url: String(repo.html_url ?? '') };
    const checks: Record<string, string> = {
      licence: spdx && spdx !== 'NOASSERTION' && OPEN.test(spdx) ? `ok: ${spdx}` : `fail: no accepted open licence (${spdx || 'none'})`,
      maintained: repo.archived ? 'fail: archived' : 'ok',
    };
    // Bridge: the same project on PyPI, published as a wheel, linking back to this repository.
    const name = String(repo.name ?? '');
    let pkg: Candidate | null = null;
    try {
      const rec = await http(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
      const links = JSON.stringify([rec?.info?.project_urls ?? {}, rec?.info?.home_page ?? '']).toLowerCase();
      if (rec?.info && links.includes(full.toLowerCase())) pkg = await pypiCandidate(http, name);
    } catch { /* no package */ }
    if (pkg) out.push({ ...pkg, checks: { ...checks, ...pkg.checks, source: `ok: PyPI package of ${full}` }, ok: pkg.ok && Object.values(checks).every(c => c.startsWith('ok')) });
    else out.push({ source: 'github', ...base, checks: { ...checks, runnable: 'fail: no vetted package; running repository code needs the owner\'s approval' }, ok: false });
  }
  return out;
}

/** Searches the adapters that fit a need and returns every candidate, vetted. */
export async function discover(http: HttpJson, a: Pick<Acquisition, 'kind' | 'package' | 'module'>): Promise<Candidate[]> {
  const out: Candidate[] = []; const q = a.package.replace(/-/g, ' ');
  const safe = async (f: () => Promise<Candidate | Candidate[]>) => { try { const r = await f(); out.push(...(Array.isArray(r) ? r : [r])); } catch { /* one source down is not fatal */ } };
  if (a.kind === 'package') { await safe(() => pypiCandidate(http, a.package, a.module)); if (!out.some(c => c.ok)) await safe(() => githubCandidates(http, q)); }
  if (a.kind === 'software') { await safe(() => githubCandidates(http, q)); }
  if (a.kind === 'model' || a.kind === 'dataset') {
    let ids: string[] = []; try { ids = await hfSearch(http, a.kind, q); } catch { /* none */ }
    for (const id of ids) await safe(() => hfCandidate(http, a.kind as 'model' | 'dataset', id));
  }
  return out;
}

/** Most suitable passing candidate: Python packages before repositories; then the most used. */
export function choose(cands: Candidate[]): Candidate | null {
  return cands.filter(c => c.ok).sort((x, y) => (x.kind === 'package' ? 0 : 1) - (y.kind === 'package' ? 0 : 1) || (y.popularity ?? 0) - (x.popularity ?? 0))[0] ?? null;
}

/** Vets requested needs and checks installed packages for newer versions (trialled before they replace anything). */
export async function vetRequests(engine: Engine, http: HttpJson) {
  const list = await acquisitions(engine); let eligible = 0, rejected = 0;
  for (const a of list.filter(x => x.status === 'requested').slice(0, 4)) {
    const cands = await discover(http, a);
    const best = choose(cands);
    a.candidates = cands.map(({ files: _f, ...c }) => c).slice(0, 10); a.updated_at = now();
    if (best) {
      Object.assign(a, { source: best.source, kind: best.kind, package: best.ref, module: best.module ?? '', version: best.version, licence: best.licence, wheel_mb: best.size_mb, checks: best.checks, files: best.files, status: 'eligible',
        decision: `eligible: ${best.source} ${best.ref}${best.version ? `@${String(best.version).slice(0, 12)}` : ''} passes every rule (best of ${cands.length} candidate(s))` });
      eligible++;
    } else {
      const needsOwner = cands.find(c => c.source === 'github' && Object.entries(c.checks).every(([k, v]) => k === 'runnable' || v.startsWith('ok')));
      a.status = needsOwner ? 'needs_approval' : 'rejected';
      a.decision = needsOwner ? `needs the owner: ${needsOwner.ref} (${needsOwner.licence}) has no vetted package; running its code is not allowed without approval`
        : cands.length ? `rejected: ${cands.slice(0, 3).map(c => `${c.ref}: ${Object.values(c.checks).filter(v => v.startsWith('fail')).join(', ')}`).join(' | ')}` : 'rejected: nothing found in the sources searched';
      rejected++;
    }
    const mis = a.requested_by.mission ? await engine.store.mission(a.requested_by.mission) : null;
    if (mis) await engine.store.decide(mis.id, mis.cycle, 'compute_lab', `capability ${a.status}`, `${a.need} (needed: ${a.reason}): ${a.decision}`);
  }
  // Newer versions of installed packages: a trial first; the working version stays until the newer one works.
  for (const a of list.filter(x => x.status === 'installed' && x.source === 'pypi' && !list.some(y => y.supersedes === x.id && ['eligible', 'installed', 'failed', 'disabled', 'rejected'].includes(y.status)))) {
    if (a.checked_at && Date.now() - Date.parse(a.checked_at) < UPGRADE_CHECK_DAYS * 86_400_000) continue;
    a.checked_at = now();
    try {
      const c = await pypiCandidate(http, a.package, a.module);
      if (c.ok && c.version && c.version !== a.version) {
        list.push({ ...a, id: `${a.id}@${c.version}`.slice(0, 100), need: `${a.need}@${c.version}`, version: c.version, checks: c.checks, wheel_mb: c.size_mb, status: 'eligible', supersedes: a.id, trial: undefined, failures: 0,
          decision: `newer version ${c.version} found; trialled before it replaces ${a.version}`, created_at: now(), updated_at: now() });
        eligible++;
      }
    } catch { /* try next time */ }
  }
  await save(engine, list);
  return { eligible, rejected };
}

/** Newest working (or to-be-trialled) entry per need family; a disabled newer version falls back to the older one. */
function current(list: Acquisition[]) {
  const fam = (a: Acquisition) => a.supersedes ? familyRoot(list, a) : a.id;
  const by = new Map<string, Acquisition[]>();
  for (const a of list) if (a.status === 'installed' || a.status === 'eligible') by.set(fam(a), [...(by.get(fam(a)) ?? []), a]);
  return [...by.values()].map(xs => xs.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at)));
}
function familyRoot(list: Acquisition[], a: Acquisition): string { let x = a; for (let i = 0; i < 20 && x.supersedes; i++) x = list.find(y => y.id === x.supersedes) ?? x; return x.id; }

/** What the runner fetches: the working version of every acquired capability, plus trials. Exact versions and hashes. */
export async function installPlan(engine: Engine) {
  const out: any[] = [];
  for (const xs of current(await acquisitions(engine))) {
    const installed = xs.find(a => a.status === 'installed'), trial = xs.find(a => a.status === 'eligible');
    for (const a of [installed, trial].filter(Boolean) as Acquisition[]) {
      if (!a.version) continue;
      out.push({ id: a.id, kind: a.kind ?? 'package', source: a.source ?? 'pypi', package: a.package, version: a.version, module: a.module, trial: a.status === 'eligible', ...(a.files ? { files: a.files } : {}) });
    }
  }
  return out;
}

/** The runner's report of one fetch and sandbox load. A working capability joins the registry as acquired. */
export async function reportTrial(engine: Engine, id: string, body: { ok?: boolean; installed?: string[]; import_ok?: boolean; error?: string; run_url?: string }) {
  const list = await acquisitions(engine), a = list.find(x => x.id === id);
  if (!a) return { status: 404, error: 'unknown acquisition' };
  const ok = !!body.ok && !!body.import_ok;
  a.trial = { ok, installed: (Array.isArray(body.installed) ? body.installed : []).map(x => String(x).slice(0, 160)).slice(0, 60), import_ok: !!body.import_ok, error: body.error ? String(body.error).slice(0, 600) : undefined, run_url: body.run_url ? String(body.run_url).slice(0, 300) : undefined, at: now() };
  if (a.status === 'eligible') {
    a.status = ok ? 'installed' : 'failed'; a.updated_at = now();
    a.decision = ok ? `installed ${a.package}@${String(a.version).slice(0, 12)}; loads inside the sandbox` : `trial failed: ${a.trial.error ?? 'did not load in the sandbox'}`;
  } else if (a.status === 'installed' && !ok) await failure(list, a, `reinstall failed: ${a.trial.error ?? ''}`);
  await save(engine, list);
  if (ok) await register(engine, a);
  const mis = a.requested_by.mission ? await engine.store.mission(a.requested_by.mission) : null;
  if (mis) await engine.store.decide(mis.id, mis.cycle, 'compute_lab', ok ? 'capability acquired' : 'capability trial failed', a.decision ?? '');
  return { ok: true, status: a.status };
}

async function register(engine: Engine, a: Acquisition) {
  const reg = (await tools(engine.store)).filter(t => t.id !== a.package || t.field !== 'acquired');
  const where = a.kind === 'model' || a.kind === 'dataset' ? `/models/hf/${a.package.replace('/', '__')}` : undefined;
  reg.push({ id: a.package.replace('/', '--').toLowerCase().slice(0, 60), field: 'acquired', kind: a.kind === 'package' ? 'python package' : a.kind, purpose: a.reason,
    source: a.source === 'huggingface' ? `https://huggingface.co/${a.kind === 'dataset' ? 'datasets/' : ''}${a.package}` : `https://pypi.org/project/${a.package}/${a.version}/`,
    licence: a.licence ?? '', ...(a.module ? { python_import: a.module } : {}), status: 'installed', feasibility: `acquired by the lab${where ? `; files at ${where}` : ''}: ${Object.values(a.checks ?? {}).join('; ')}`.slice(0, 600),
    hardware: 'CPU', available_in_sandbox: true, checked_at: now(), uses: [] } as Tool);
  await engine.store.setSystem('compute:tools', JSON.stringify(reg));
}

async function failure(list: Acquisition[], a: Acquisition, why: string) {
  a.failures = (a.failures ?? 0) + 1; a.updated_at = now();
  if (a.failures >= DISABLE_AFTER) { a.status = 'disabled'; a.decision = `disabled after ${a.failures} failures (last: ${why.slice(0, 200)}); the previous working version, if any, is used again`; }
}

/** After a crashed method version: a crash inside an acquired capability counts against it. Returns disabled ids. */
export async function noteCrash(engine: Engine, errorTail: string) {
  const list = await acquisitions(engine), hit: string[] = [];
  // Only the version actually in use in each family (the newest working one) is charged.
  const inUse = current(list).map(xs => xs.find(x => x.status === 'installed')).filter(Boolean) as Acquisition[];
  for (const a of inUse.filter(x => x.kind === 'package' && x.module)) {
    if (new RegExp(`site-packages/${a.module}/`).test(errorTail ?? '')) { await failure(list, a, errorTail.slice(-200)); if (a.status === 'disabled') hit.push(a.id); }
  }
  if (hit.length) {
    await save(engine, list);
    const reg = await tools(engine.store);
    for (const t of reg) if (t.field === 'acquired' && hit.some(h => list.find(a => a.id === h)?.package.replace('/', '--').toLowerCase() === t.id)) { t.status = 'disabled'; t.available_in_sandbox = false; }
    await engine.store.setSystem('compute:tools', JSON.stringify(reg));
  } else if (list.some(a => a.failures)) await save(engine, list);
  return hit;
}

/** Capabilities a method may use beyond the base environment (for the Engineer's prompt). */
export async function acquiredModules(engine: Engine) {
  return current(await acquisitions(engine)).map(xs => xs.find(a => a.status === 'installed')).filter(Boolean).map(a => a!.kind === 'package'
    ? { kind: 'package', module: a!.module, package: `${a!.package}==${a!.version}`, why: a!.reason }
    : { kind: a!.kind, files: `/models/hf/${a!.package.replace('/', '__')}/`, source: a!.package, why: a!.reason, formats: 'safetensors / ONNX / plain data, read offline' });
}
