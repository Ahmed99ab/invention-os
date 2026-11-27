export const now = () => new Date().toISOString();
let idCounter: number | null = null;
/** Deterministic ids for reproducible runs: same inputs give the same ids, so recorded replies replay exactly. */
export function deterministicIds(on: boolean) { idCounter = on ? 0 : null; }
export const uid = (prefix: string) => idCounter !== null
  ? `${prefix}_${(idCounter++).toString(36).padStart(6, '0')}`
  : `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const STOP = new Set('a an the of to and or in on for with by via from into is are be can that this using use users user their your'.split(' '));
export function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9_.\s]/g, ' ').split(/\s+/).filter(t => t.length > 2 && !STOP.has(t)));
}
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0; for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/** Normalise whitespace/case so a quote check survives HTML-to-text differences. */
export const normText = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
