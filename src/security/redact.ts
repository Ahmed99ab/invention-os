// Data minimisation for anything that leaves the owner's Cloudflare account.
// Workers AI runs inside the owner's own account; other model providers are external. Confidential missions
// (the default) never use external providers. When the owner turns confidentiality off for a mission, prompts
// to external providers are stripped of personal data and credentials first.
export const INTERNAL_PROVIDERS = new Set(['workers-ai', 'scripted', 'replay']);
export const isExternal = (providerName: string) => !INTERNAL_PROVIDERS.has(providerName);

const RULES: [RegExp, string][] = [
  [/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abp]|AKIA)[-_A-Za-z0-9]{12,}\b/g, '[credential]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [credential]'],
  [/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[bot-token]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/(?<![\w.])\+?\d[\d\s().-]{8,}\d(?![\w.])/g, '[number]'],
  [/(?<=[?&](?:token|key|secret|sig|signature|password|auth)=)[^&\s"]+/gi, '[credential]'],
];
export function redact(text: string): string {
  let t = text;
  for (const [re, rep] of RULES) t = t.replace(re, rep);
  return t;
}
