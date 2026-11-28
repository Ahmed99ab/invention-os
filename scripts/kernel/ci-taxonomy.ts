// Classifies a failed GitHub Actions job from its log, by fixed rules (the Failure Taxonomy applied to CI).
// repair: 'rerun' (transient), 'code' (a code fault the patch pipeline may fix), 'escalate' (needs the owner).
export interface CiClass { category: string; repair: 'rerun' | 'code' | 'escalate'; signature: string; excerpt: string; files: string[]; reason?: string }

const strip = (s: string) => s.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, '').replace(/\x1b\[[0-9;]*m/g, '');

export function classifyCi(rawLog: string, conclusion = 'failure'): CiClass {
  const log = strip(rawLog ?? '');
  const lines = log.split('\n');
  const errIdx = lines.findIndex(l => /##\[error\]/.test(l));
  const tail = lines.slice(Math.max(0, (errIdx > 0 ? errIdx : lines.length) - 60), errIdx > 0 ? errIdx + 3 : lines.length).join('\n');
  const excerpt = tail.slice(-5000);
  const files = [...new Set([...log.matchAll(/((?:src|test|scripts|lab)\/[\w./-]+\.(?:ts|py|mjs|js))/g)].map(m => m[1].replace(/^dist\//, '').replace(/\.js$/, '.ts')))].slice(0, 6);
  const firstError = (tail.match(/^.*(Error|error|failed|not ok|FAIL|✘).*$/m)?.[0] ?? lines.filter(Boolean).at(-1) ?? '').trim();
  const signature = firstError.replace(/\d+/g, 'N').replace(/(['"`]).*?\1/g, "'…'").replace(/https?:\/\/\S+/g, 'URL').slice(0, 140);
  const has = (re: RegExp) => re.test(tail);
  if (conclusion === 'timed_out') return { category: 'resource.timeout', repair: 'rerun', signature: 'timed out', excerpt, files };
  if (has(/spending limit|billing|exceeded.*minutes|recent account payments have failed/i)) return { category: 'resource.quota', repair: 'escalate', signature, excerpt, files, reason: 'GitHub Actions quota or billing: the kernel never works around spending limits' };
  if (has(/Authentication error|code: 10000|401 Unauthorized|403 Forbidden|Bad credentials|token.*(expired|invalid)/i)) return { category: 'security.credentials', repair: 'escalate', signature, excerpt, files, reason: 'credentials: only the owner may change them' };
  // Code faults are searched in the whole log: a test runner reports the failing test long before the job ends.
  const codeRe = /not ok \d+|AssertionError|error TS\d+|TypeError|ReferenceError|SyntaxError|Traceback/;
  const at = lines.findIndex(l => codeRe.test(l));
  if (at >= 0) {
    const block = lines.slice(Math.max(0, at - 5), at + 40).join('\n');
    const first = lines[at].trim().replace(/^not ok \d+/, 'not ok N');
    return { category: 'implementation.crash', repair: 'code', signature: first.replace(/\d+/g, 'N').replace(/https?:\/\/\S+/g, 'URL').slice(0, 140), excerpt: `${block}\n...\n${excerpt.slice(-1500)}`.slice(-6000), files };
  }
  if (has(/ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|Could not resolve host|getaddrinfo|\b50[234] (Service|Bad|Gateway)|Service Unavailable|Bad Gateway|\b429 Too Many|rate limit exceeded|temporar(y|ily)|network is unreachable|connection reset|TLS handshake/i)) return { category: 'resource.transient', repair: 'rerun', signature, excerpt, files };
  return { category: 'unknown', repair: 'escalate', signature, excerpt, files, reason: 'no rule matched: a person should look' };
}
