// Start a mission from a JSON file: create (or reuse) its project, import the project's material, then create the
// mission. Runs as the narrow "ci" machine identity. Usage: node dist/scripts/start-mission.js missions/<file>.json [imports/<doc>.md ...]
import { readFileSync } from 'node:fs';

const base = process.env.ENGINE_URL, token = process.env.ENGINE_TOKEN;
if (!base || !token) { console.error('ENGINE_URL and ENGINE_TOKEN are required'); process.exit(1); }
const H: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) };
const api = async (p: string, body?: unknown) => {
  const r = await fetch(`${base}${p}`, body ? { method: 'POST', headers: H, body: JSON.stringify(body) } : { headers: H });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
};
const [file, ...docs] = process.argv.slice(2);
const seed = JSON.parse(readFileSync(file, 'utf8'));
let projectId: string | null = null;
if (seed.project) {
  const existing = (await api('/api/projects') as any[]).find(p => p.name === seed.project.name);
  projectId = existing?.id ?? (await api('/api/projects', seed.project)).id;
  console.log(`project ${seed.project.name}: ${projectId}${existing ? ' (existing)' : ' (created)'}`);
  for (const d of docs) {
    const r = await api(`/api/projects/${projectId}/documents`, { kind: 'repo', title: seed.project.repos?.[0]?.repo ?? d, content: readFileSync(d, 'utf8') });
    console.log(`imported ${d}${r.duplicate ? ' (already there)' : ''}`);
  }
}
const { project: _p, ...missionSeed } = seed;
const m = await api('/api/missions', { ...missionSeed, project_id: projectId });
console.log(`mission started: ${m.id} ${m.title}`);
