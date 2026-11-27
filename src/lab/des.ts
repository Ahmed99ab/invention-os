// Discrete-event simulation core: a binary-heap event queue on simulated time (milliseconds).
export class EventQueue<E> {
  private h: { t: number; seq: number; e: E }[] = []; private seq = 0;
  get size() { return this.h.length; }
  push(t: number, e: E) { const n = { t, seq: this.seq++, e }; const h = this.h; h.push(n); let i = h.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (this.lt(h[p], h[i])) break; [h[p], h[i]] = [h[i], h[p]]; i = p; } }
  pop(): { t: number; e: E } | undefined {
    const h = this.h; if (!h.length) return; const top = h[0]; const last = h.pop()!;
    if (h.length) { h[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < h.length && this.lt(h[l], h[m])) m = l; if (r < h.length && this.lt(h[r], h[m])) m = r; if (m === i) break; [h[m], h[i]] = [h[i], h[m]]; i = m; } }
    return { t: top.t, e: top.e };
  }
  private lt(a: { t: number; seq: number }, b: { t: number; seq: number }) { return a.t < b.t || (a.t === b.t && a.seq < b.seq); }
}
