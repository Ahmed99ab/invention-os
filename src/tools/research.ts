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

export function webTools(opts: { allowlist: string[]; githubToken?: string; userAgent?: string }): ResearchTools {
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
    async searchPapers(query, max = 5) {
      const u = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:${query}`)}&max_results=${max}`;
      const xml = await (await fetch(u, { headers: { 'user-agent': ua } })).text();
      return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
        const e = m[1];
        const pick = (tag: string) => (e.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? '').replace(/\s+/g, ' ').trim();
        return { title: pick('title'), url: pick('id'), summary: pick('summary').slice(0, 800), meta: { published: pick('published') } };
      });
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
