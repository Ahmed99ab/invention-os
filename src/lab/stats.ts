// Statistics used to judge experiments. Plain, well-known methods; no model is asked for a number.
export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
export const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
export const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); const i = (s.length - 1) * q; const lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };

export const normCdf = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2));
function erf(x: number) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }

/** Mean with a 95% confidence interval (t approximated by normal for n >= 30; widened for small n). */
export function ci95(xs: number[]) {
  const n = xs.length, m = mean(xs), se = sd(xs) / Math.sqrt(Math.max(1, n));
  const t = n >= 30 ? 1.96 : [12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.20, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.10, 2.09, 2.09, 2.08, 2.07, 2.07, 2.06, 2.06, 2.06, 2.05, 2.05, 2.05][Math.max(0, n - 2)] ?? 1.96;
  return { mean: m, lo: m - t * se, hi: m + t * se, se, n };
}
/** Wilson interval for a proportion. */
export function wilson(k: number, n: number) {
  if (!n) return { p: 0, lo: 0, hi: 1 };
  const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return { p, lo: (c - w) / d, hi: (c + w) / d };
}
/** Welch's two-sample test (normal approximation to the p-value) and Cohen's d. */
export function welch(a: number[], b: number[]) {
  const ma = mean(a), mb = mean(b), va = sd(a) ** 2, vb = sd(b) ** 2;
  const se = Math.sqrt(va / a.length + vb / b.length) || 1e-12;
  const z = (mb - ma) / se;
  const pooled = Math.sqrt((va + vb) / 2) || 1e-12;
  return { diff: mb - ma, z, p: 2 * (1 - normCdf(Math.abs(z))), d: (mb - ma) / pooled, ciDiff: [mb - ma - 1.96 * se, mb - ma + 1.96 * se] as [number, number] };
}
