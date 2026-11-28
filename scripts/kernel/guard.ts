// Patch guard (protected by the constitution). Runs from the main branch, BEFORE a patch is applied and again
// before it is published. Refuses any patch that touches a protected or unknown path, is too large or empty,
// or (for a repair) changes a test.
// Usage: node dist/scripts/kernel/guard.js patch.json [--apply]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkPatch } from '../../src/kernel/constitution.js';

const patch = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const problems = checkPatch(patch);
if (problems.length) { console.error(`GUARD REFUSED: ${problems.join('; ')}`); process.exit(1); }
const files: { path: string; content: string }[] = patch.files;
console.log(`guard: ${patch.kind} patch, ${files.length} file(s), ${files.reduce((n, f) => n + f.content.length, 0)} characters, all paths allowed: ${files.map(f => f.path).join(', ')}`);
if (process.argv.includes('--apply')) {
  for (const f of files) { const p = f.path.replace(/^\.?\//, ''); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, f.content); }
  console.log('applied');
}
