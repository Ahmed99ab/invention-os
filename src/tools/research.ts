// Research tools: documentation fetch, arXiv search, GitHub repository search. All free, no keys required
// (a GitHub token raises rate limits). Injected into the engine so tests can replace them.
export interface Doc { url: string; title: string; text: string }
export interface Hit { title: string; url: string; summary: string; meta?: Record<string, unknown> }

export interface ResearchTools {
  fetchDoc(url: string): Promise<Doc>;
  searchPapers(query: string, max?: number): Promise<Hit[]>;
  searchRepos(query: string, max?: number): Promise<Hit[]>;
  /** Read-only look at an existing project repo: README, top-level tree, manifest files. */
  inspectRepo(fullName: string): Promise<Doc>;
  /** Patent prior-art search. Optional: absent when no patent API key is configured. */
  searchPatents?(query: string, max?: number): Promise<Hit[]>;
}

/** Rough source quality prior (0..1) used to rank and to break contradictions; never used to mark anything verified. */
export function sourceQuality(url: string, kind: string, meta?: Record<string, unknown>): number {
  let host = ''; try { host = new URL(url).hostname; } catch { /* non-URL sources like experiments */ }
  if (kind === 'experiment') return 0.95;
  if (/(^|\.)(core\.telegram\.org|developers\.cloudflare\.com|docs\.github\.com)$/.test(host)) return 0.9;
  if (kind === 'repo' && host === 'github.com' && /\/Ahmed99ab\//i.test(url)) return 0.85;   // the owner's own code
  if (kind === 'paper') return Math.min(0.85, 0.6 + Math.log10(1 + Number(meta?.cited_by ?? 0)) / 10);
  if (kind === 'repo') return Math.min(0.8, 0.4 + Math.log10(1 + Number(meta?.stars ?? 0)) / 10);
  if (kind === 'doc') return 0.6;
  return 0.4;
}

/** Caches tool results in the database so repeated research does not refetch (and respects source rate limits). */
export function cachedTools(inner: ResearchTools, cache: { getSystem(k: string): Promise<string | null>; setSystem(k: string, v: string): Promise<void> }, ttlHours = 72): ResearchTools {
  const wrap = <A extends unknown[], R>(op: string, f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    const key = `cache:${op}:${JSON.stringify(a)}`.slice(0, 500);
    const hit = await cache.getSystem(key);
    if (hit) { const { at, v } = JSON.parse(hit); if (Date.now() - at < ttlHours * 3600_000) return v as R; }
    const v = await f(...a);
    await cache.setSystem(key, JSON.stringify({ at: Date.now(), v })).catch(() => {});
    return v;
  };
  return {
    fetchDoc: wrap('fetchDoc', inner.fetchDoc.bind(inner)), searchPapers: wrap('searchPapers', inner.searchPapers.bind(inner)),
    searchRepos: wrap('searchRepos', inner.searchRepos.bind(inner)), inspectRepo: wrap('inspectRepo', inner.inspectRepo.bind(inner)),
    ...(inner.searchPatents ? { searchPatents: wrap('searchPatents', inner.searchPatents.bind(inner)) } : {}),
  };
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim();
  const text = html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return { title, text };
}

export function webTools(opts: { allowlist: string[]; githubToken?: string; userAgent?: string; patentsViewKey?: string }): ResearchTools {
  const ua = opts.userAgent ?? 'invention-engine/0.1 (research bot)';
  const allowed = (url: string) => {
    const host = new URL(url).hostname;
    return opts.allowlist.some(d => host === d || host.endsWith(`.${d}`));
  };
  return {
    async fetchDoc(url) {
      if (!allowed(url)) throw new Error(`fetch blocked by allowlist: ${url}`);
      const res = await fetch(url, { headers: { 'user-agent': ua, accept: 'text/html,text/plain,application/json' } });
      if (!res.ok) throw new Error(`fetch ${url} -> ${res.status}`);
      const body = await res.text();
      const { title, text } = /html/i.test(res.headers.get('content-type') ?? '') ? htmlToText(body) : { title: url, text: body };
      return { url, title, text: text.slice(0, 200_000) };
    },
    /** Scholarly search fanned out in parallel to arXiv, OpenAlex and Semantic Scholar (all free, no key), merged and de-duplicated. */
    async searchPapers(query, max = 5) {
      const arxiv = async (): Promise<Hit[]> => {
        const u = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:${query}`)}&max_results=${max}`;
        const xml = await (await fetch(u, { headers: { 'user-agent': ua } })).text();
        return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
          const e = m[1];
          const pick = (tag: string) => (e.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? '').replace(/\s+/g, ' ').trim();
          return { title: pick('title'), url: pick('id'), summary: pick('summary').slice(0, 800), meta: { source: 'arxiv', published: pick('published') } };
        });
      };
      const openalex = async (): Promise<Hit[]> => {
        const j: any = await (await fetch(`https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${max}`, { headers: { 'user-agent': ua } })).json();
        return (j.results ?? []).map((w: any) => {
          // OpenAlex ships abstracts as an inverted index; rebuild the text.
          const inv = w.abstract_inverted_index ?? {}; const words: string[] = [];
          for (const [word, pos] of Object.entries(inv)) for (const p of pos as number[]) words[p] = word;
          return { title: w.title ?? '', url: w.doi ?? w.id, summary: words.join(' ').slice(0, 800), meta: { source: 'openalex', year: w.publication_year, cited_by: w.cited_by_count } };
        });
      };
      const s2 = async (): Promise<Hit[]> => {
        const j: any = await (await fetch(`https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${max}&fields=title,abstract,url,year,citationCount`, { headers: { 'user-agent': ua } })).json();
        return (j.data ?? []).map((p: any) => ({ title: p.title ?? '', url: p.url, summary: (p.abstract ?? '').slice(0, 800), meta: { source: 'semantic_scholar', year: p.year, cited_by: p.citationCount } }));
      };
      const settled = await Promise.allSettled([arxiv(), openalex(), s2()]);
      const seen = new Set<string>(), out: Hit[] = [];
      for (const s of settled) if (s.status === 'fulfilled') for (const h of s.value) {
        const key = h.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!key || seen.has(key)) continue; seen.add(key); out.push(h);
      }
      if (!out.length && settled.every(s => s.status === 'rejected')) throw new Error('all scholarly sources failed');
      return out;
    },
    async searchRepos(query, max = 5) {
      const headers: Record<string, string> = { 'user-agent': ua, accept: 'application/vnd.github+json' };
      if (opts.githubToken) headers.authorization = `Bearer ${opts.githubToken}`;
      const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${max}&sort=stars`, { headers });
      if (!r.ok) throw new Error(`github search ${r.status}`);
      const j: any = await r.json();
      return (j.items ?? []).map((x: any) => ({
        title: x.full_name, url: x.html_url, summary: x.description ?? '',
        meta: { stars: x.stargazers_count, pushed_at: x.pushed_at, license: x.license?.spdx_id ?? null, archived: x.archived },
      }));
    },
    ...(opts.patentsViewKey ? {
      /** USPTO PatentsView PatentSearch API (free key). Full-text match on titles and abstracts of granted US patents. */
      async searchPatents(query: string, max = 5): Promise<Hit[]> {
        const q = JSON.stringify({ _or: [{ _text_any: { patent_title: query } }, { _text_any: { patent_abstract: query } }] });
        const f = JSON.stringify(['patent_id', 'patent_title', 'patent_abstract', 'patent_date']);
        const o = JSON.stringify({ size: max });
        const r = await fetch(`https://search.patentsview.org/api/v1/patent/?q=${encodeURIComponent(q)}&f=${encodeURIComponent(f)}&o=${encodeURIComponent(o)}`, { headers: { 'X-Api-Key': opts.patentsViewKey!, accept: 'application/json', 'user-agent': ua } });
        if (!r.ok) throw new Error(`patentsview ${r.status}: ${(await r.text()).slice(0, 200)}`);
        const j: any = await r.json();
        return (j.patents ?? []).map((p: any) => ({ title: p.patent_title ?? '', url: `https://patents.google.com/patent/US${p.patent_id}`, summary: (p.patent_abstract ?? '').slice(0, 800), meta: { source: 'patentsview', id: `US${p.patent_id}`, date: p.patent_date } }));
      },
    } : {}),
    async inspectRepo(fullName) {
      const headers: Record<string, string> = { 'user-agent': ua, accept: 'application/vnd.github+json' };
      if (opts.githubToken) headers.authorization = `Bearer ${opts.githubToken}`;
      const get = async (p: string) => { const r = await fetch(`https://api.github.com/repos/${fullName}${p}`, { headers }); if (!r.ok) throw new Error(`github ${fullName}${p} ${r.status}`); return r.json() as any; };
      const repo = await get('');
      const tree = await get(`/git/trees/${repo.default_branch}?recursive=1`);
      const paths: string[] = (tree.tree ?? []).filter((t: any) => t.type === 'blob').map((t: any) => t.path);
      const raw = async (p: string) => {
        const r = await fetch(`https://api.github.com/repos/${fullName}/contents/${p}`, { headers: { ...headers, accept: 'application/vnd.github.raw' } });
        return r.ok ? (await r.text()).slice(0, 8000) : '';
      };
      const manifests = paths.filter(p => /(^|\/)(README\.md|package\.json|requirements\.txt|pyproject\.toml|docker-compose\.ya?ml|wrangler\.toml|\.env\.example)$/i.test(p)).slice(0, 8);
      const parts = [`REPO ${fullName} (${repo.language ?? 'unknown language'}, default ${repo.default_branch}, pushed ${repo.pushed_at})`,
        `FILES (${paths.length}):\n${paths.slice(0, 400).join('\n')}`];
      for (const p of manifests) parts.push(`--- ${p}\n${await raw(p)}`);
      return { url: repo.html_url, title: fullName, text: parts.join('\n\n') };
    },
  };
}
