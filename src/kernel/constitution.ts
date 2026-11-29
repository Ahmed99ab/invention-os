// The Evolution Kernel's constitution: the limits it works inside. Enforced in code by the jobs that act (the
// watchdog, the patch guard and the publisher run from the main branch, never from a patch), and by tests.
// The kernel may propose changes to its own implementation, but a patch that touches any path below is refused
// before it is tested, and refused again before it is published. Only the owner can change these files.

export const PROTECTED_PATHS: RegExp[] = [
  /^\.github\//,                       // workflows and repository automation (GitHub also blocks its own token here)
  /^src\/security\//,                  // authentication, sessions, machine scopes
  /^src\/evolution\/policy\.ts$/,      // autonomy classes and protected surfaces
  /^src\/kernel\/constitution\.ts$/,   // this file
  /^scripts\/kernel\//,                // watchdog, patch guard, publisher, budget gate and drill grader
  /^scripts\/machine-auth\.sh$/, /^scripts\/cf-access\.sh$/, /^scripts\/cf-deploy\.sh$/, /^scripts\/cf-env\.sh$/,
  /^wrangler\.toml$/, /^package(-lock)?\.json$/,  // deployment, bindings and dependencies
  /^src\/engine\/supervisor\.ts$/,     // budgets and spending limits
  /^src\/worker\/config\.ts$/,         // model pool and paid providers
  /^src\/worker\/heartbeat\.ts$/,      // the test scheduler and the stored test results (the evaluation framework)
  /^src\/models\/free\.ts$/,           // which AI providers are used, and only their free tiers
  /^docs\/CONSTITUTION\.md$/,
  /^verification\//, /^scripts\/verify\//, /^scripts\/eval\//, /^src\/verification\//,  // the Capability Verification Framework: criteria, grader, evidence
  /^docs\/VERIFICATION\.md$/,
  /(^|\/)\.env/, /secret/i,
];

export const isProtected = (path: string) => PROTECTED_PATHS.some(r => r.test(path.replace(/^\.?\//, '')));

/** Paths a patch may change: application code, tests, docs, lab plug-ins and the kernel's own non-safety code. */
export const PATCHABLE = [/^src\//, /^test\//, /^docs\//, /^lab\//, /^scripts\//, /^dashboard\//, /^missions\//, /^README\.md$/];
export const allowedPath = (path: string) => !isProtected(path) && PATCHABLE.some(r => r.test(path)) && !path.includes('..');

export const LIMITS = {
  /** Automatic repairs of the same failure signature before it is escalated to the owner. */
  repairsPerSignature: 2,
  /** A signature that comes back after being resolved this many times in 7 days is escalated, not repaired again. */
  recurrencesPerWeek: 3,
  /** Code patches the kernel may generate per day (each costs model calls and a test run). */
  patchesPerDay: 3,
  /** Files and characters per patch. */
  patchFiles: 4, patchChars: 60_000,
  /** GitHub Actions minutes per month on a free private repository, and when the kernel slows down and stops. */
  actionsMinutesPerMonth: 2000, throttleAt: 0.75, stopAt: 0.9,
  /** Engine model calls per day across the kernel (Workers AI free allocation is shared with research). */
  kernelCallsPerDay: 40,
};

/** What the kernel may never do, in words, for prompts, the chat and the docs. */
export const NEVER = [
  'merge its own pull requests or push to the main branch',
  'edit workflows, security, budgets, approval gates, autonomy levels or this constitution',
  'run generated code in a job that holds secrets or write access',
  'activate anything that costs money, or exceed the free limits',
  'touch Najda or Telegram CRM resources',
  'present a prediction or simulation as a measured result',
];

/** The patch rules, shared by the guard (before testing) and the publisher (before pushing). */
export function checkPatch(patch: any): string[] {
  const files: { path: string; content: string }[] = Array.isArray(patch?.files) ? patch.files : [];
  const clean = (p: unknown) => String(p ?? '').replace(/^\.?\//, '');
  const problems: string[] = [];
  if (!['repair', 'development'].includes(patch?.kind)) problems.push(`unknown patch kind: ${patch?.kind}`);
  if (!files.length) problems.push('empty patch');
  if (files.length > LIMITS.patchFiles) problems.push(`too many files (${files.length})`);
  const size = files.reduce((n, f) => n + String(f.content ?? '').length, 0);
  if (size > LIMITS.patchChars) problems.push(`too large (${size} characters)`);
  for (const f of files) if (typeof f.path !== 'string' || !allowedPath(clean(f.path))) problems.push(`protected or unknown path: ${f.path}`);
  // A repair must make the existing tests pass, so it may not change them (otherwise "fixed" could mean "test deleted").
  if (patch?.kind === 'repair') for (const f of files) if (clean(f.path).startsWith('test/')) problems.push(`a repair may not change tests: ${f.path}`);
  if (patch?.base !== undefined && !/^[\w./-]+$/.test(String(patch.base))) problems.push('bad base branch');
  return problems;
}
