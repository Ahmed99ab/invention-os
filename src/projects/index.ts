// Project Hub: how the engine reads the owner's existing projects.
// Live inspection through the GitHub API when a token with read access is configured; otherwise the
// bundled dossier written from the repository (projects/*.md). Either way the engine only reads.
import type { ResearchTools } from '../tools/research.js';
import { DOSSIERS } from './dossiers.js';

export function withProjectDossiers(tools: ResearchTools): ResearchTools {
  return {
    ...tools,
    async inspectRepo(fullName) {
      try { return await tools.inspectRepo(fullName); } catch (e) {
        const d = DOSSIERS[fullName.toLowerCase()];
        if (!d) throw e;
        return { url: `https://github.com/${fullName}`, title: fullName, text: d };
      }
    },
  };
}
