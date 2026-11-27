// Seeded randomness: every experiment is reproducible from its seed.
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = (seed >>> 0) || 1; }
  /** mulberry32 */
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number) { return Math.floor(this.next() * n); }
  bernoulli(p: number) { return this.next() < p; }
  normal(mu = 0, sd = 1) {
    let u = 0; while (u === 0) u = this.next();
    return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }
  lognormal(mu: number, sigma: number) { return Math.exp(this.normal(mu, sigma)); }
  exponential(rate: number) { return -Math.log(1 - this.next()) / rate; }
  gamma(k: number, theta = 1): number {
    if (k < 1) return this.gamma(k + 1, theta) * Math.pow(this.next(), 1 / k);
    const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x, v; do { x = this.normal(); v = 1 + c * x; } while (v <= 0);
      v = v * v * v; const u = this.next();
      if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * theta;
    }
  }
  /** Beta from mean and concentration (mean in (0,1), kappa > 0). */
  beta(mean: number, kappa = 10) { const a = this.gamma(mean * kappa), b = this.gamma((1 - mean) * kappa); return a / (a + b); }
  poisson(lambda: number) { if (lambda > 50) return Math.max(0, Math.round(this.normal(lambda, Math.sqrt(lambda)))); let L = Math.exp(-lambda), k = 0, p = 1; do { k++; p *= this.next(); } while (p > L); return k - 1; }
  pick<T>(xs: T[]) { return xs[this.int(xs.length)]; }
  weighted<T>(xs: [T, number][]) { const tot = xs.reduce((a, x) => a + x[1], 0); let r = this.next() * tot; for (const [x, w] of xs) { r -= w; if (r <= 0) return x; } return xs[xs.length - 1][0]; }
}
export const logistic = (z: number) => 1 / (1 + Math.exp(-z));
export function hashSeed(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
