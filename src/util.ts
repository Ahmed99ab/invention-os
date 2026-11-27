export const now = () => new Date().toISOString();
let idCounter: number | null = null;
/** Deterministic ids for reproducible runs: same inputs give the same ids, so recorded replies replay exactly. */
export function deterministicIds(on: boolean) { idCounter = on ? 0 : null; }
export const uid = (prefix: string) => idCounter !== null
  ? `${prefix}_${(idCounter++).toString(36).padStart(6, '0')}`
  : `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const STOP = new Set(('a an the of to and or in on for with by via from into is are be can that this using use users user their your '
  + 'في من على الي عن مع هذا هذه ذلك تلك التي الذي الذين ان او ثم كل بعض عند لكن قد لا ما هو هي هم كما بين حتي ايضا غير عبر').split(' '));
/** Arabic orthographic normalisation: drop diacritics and tatweel, unify alef/ya/ta marbuta forms. */
export const normArabic = (s: string) => s.replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
/** Strip the Arabic definite article and attached conjunction/prepositions (و، ب، ل، ك + ال) so "والشبكات" matches "شبكات". */
const arStem = (t: string) => /^[\u0600-\u06FF]/.test(t) && t.length > 4 ? t.replace(/^(?:[وفبلك]?ال|لل)/, '') : t;
export function tokens(s: string): Set<string> {
  return new Set(normArabic(s.toLowerCase()).replace(/[^\p{L}\p{N}_.\s]/gu, ' ').split(/\s+/)
    .map(t => t.replace(/^\.+|\.+$/g, '')).map(arStem).filter(t => t.length > 2 && !STOP.has(t)));
}
export const hasArabic = (s: string) => /[\u0600-\u06FF]/.test(s);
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
export const normText = (s: string) => normArabic(s.toLowerCase()).replace(/\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
