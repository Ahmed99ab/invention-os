// Scientific tool registry (lab/tools/registry.json). The compute runner reports the registry and which tools are
// actually importable inside the sandbox at the start of every run; the engine records, from the code of every
// measured held-out result, which tools that method used, with the value and the best baseline. So a tool's
// status says what has been SHOWN about it: listed, runs, or used in a measured result (and how it compared).
import type { Store } from '../store/store.js';
import { now } from '../util.js';

export interface ToolUse { experiment: string; benchmark: string; metric: string; value: number; best_baseline: number | null; better: 'higher' | 'lower'; passed: boolean; run_url: string | null; at: string }
export interface Tool {
  id: string; field: string; kind: string; purpose: string; source: string; licence: string; python_import?: string; status: string;
  feasibility?: string; hardware?: string; available_in_sandbox?: boolean | null; checked_at?: string; uses?: ToolUse[];
}
const KEY = 'compute:tools';
const s = (v: unknown, n: number) => String(v ?? '').slice(0, n);

export async function tools(store: Store): Promise<Tool[]> { try { return JSON.parse((await store.getSystem(KEY)) ?? '[]'); } catch { return []; } }

/** Replaces the listed facts from the repository's registry, keeps the recorded uses (they are evidence). */
export async function registerTools(store: Store, list: unknown, available: Record<string, boolean> = {}) {
  if (!Array.isArray(list)) return { registered: 0 };
  const old = new Map((await tools(store)).map(t => [t.id, t]));
  const out: Tool[] = list.slice(0, 200).filter((t: any) => /^[a-z0-9][a-z0-9.-]{0,60}$/.test(String(t?.id ?? ''))).map((t: any) => {
    const imp = t.python_import ? s(t.python_import, 60) : undefined;
    return {
      id: t.id, field: s(t.field, 40), kind: s(t.kind, 40), purpose: s(t.purpose, 400), source: s(t.source, 300), licence: s(t.licence, 200), status: s(t.status, 40),
      ...(imp ? { python_import: imp } : {}), feasibility: s(t.feasibility, 600), hardware: s(t.hardware, 200),
      available_in_sandbox: imp && t.id in available ? !!available[t.id] : old.get(t.id)?.available_in_sandbox ?? null,
      checked_at: imp && t.id in available ? now() : old.get(t.id)?.checked_at, uses: old.get(t.id)?.uses ?? [],
    };
  });
  // Tools the lab acquired by itself (src/compute/acquire.ts) are not in the repository's list; they stay.
  for (const t of old.values()) if (t.field === 'acquired' && !out.some(o => o.id === t.id)) out.push(t);
  await store.setSystem(KEY, JSON.stringify(out));
  return { registered: out.length, available: Object.values(available).filter(Boolean).length };
}

/** Top-level modules a Python method imports. */
export function pythonImports(code: string): string[] {
  const mods = new Set<string>();
  for (const raw of code.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const from = /^from\s+([A-Za-z_]\w*)/.exec(line);
    if (from) { mods.add(from[1]); continue; }
    const imp = /^import\s+(.+)$/.exec(line);
    if (imp) for (const part of imp[1].split(',')) { const m = /^([A-Za-z_]\w*)/.exec(part.trim()); if (m) mods.add(m[1]); }
  }
  return [...mods];
}

/** After a measured held-out result: append a use to every registered tool the method imported. */
export async function noteToolUse(store: Store, code: string, use: Omit<ToolUse, 'at'>) {
  const list = await tools(store); if (!list.length) return [];
  const mods = new Set(pythonImports(code)); const used: string[] = [];
  for (const t of list) if (t.python_import && mods.has(t.python_import)) {
    t.uses = [...(t.uses ?? []), { ...use, at: now() }].slice(-50); used.push(t.id);
    if (t.status === 'installed' || t.status === 'feasible') t.status = 'measured';
  }
  if (used.length) await store.setSystem(KEY, JSON.stringify(list));
  return used;
}
