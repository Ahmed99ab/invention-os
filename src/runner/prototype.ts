// Executes prototype code in a separate Node process with an empty environment and a hard timeout.
// Meant to run inside a disposable machine (GitHub Actions runner, or locally) — never in the Worker.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PrototypeResult { passed: boolean; metric_value: number | null; result: string; stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }

export async function runPrototype(code: string, timeoutMs = 60_000): Promise<PrototypeResult> {
  const dir = mkdtempSync(join(tmpdir(), 'proto-'));
  const file = join(dir, 'main.mjs');
  writeFileSync(file, code);
  return await new Promise(resolve => {
    const child = spawn(process.execPath, ['--max-old-space-size=256', file], { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => { out += d; if (out.length > 1e6) child.kill('SIGKILL'); });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => {
      clearTimeout(t); rmSync(dir, { recursive: true, force: true });
      const last = out.trim().split('\n').pop() ?? '';
      let parsed: any = null; try { parsed = JSON.parse(last); } catch {}
      const ok = parsed && typeof parsed.passed === 'boolean' && code === 0 && !timedOut;
      resolve({
        passed: ok ? parsed.passed : false,
        metric_value: ok && typeof parsed.metric_value === 'number' ? parsed.metric_value : null,
        result: ok ? String(parsed.result ?? '') : `prototype did not produce a valid result (exit ${code}${timedOut ? ', timed out' : ''}): ${err.slice(0, 400)}`,
        stdout: out.slice(-4000), stderr: err.slice(-4000), exitCode: code, timedOut,
      });
    });
  });
}
