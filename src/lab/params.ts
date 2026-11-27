// Every model parameter carries where its value comes from, so a report can never pass an estimate off as fact.
//   verified  - a quote from the official source was fetched and matched by the research engine
//   documented - taken from the official documentation at `source`; the engine has not re-verified the quote yet
//   estimated - a reasoned prior with a plausible range; reports test conclusions across that range
//   calibrated - fitted to real observations the owner supplied (see calibrate())
//   unknown   - not public (e.g. proprietary ranking algorithms); modelled only as a wide range
export type Provenance = 'verified' | 'documented' | 'calibrated' | 'estimated' | 'unknown';
export interface Param { value: number; range?: [number, number]; status: Provenance; source?: string; note?: string }
export const P = (value: number, status: Provenance, opts: { range?: [number, number]; source?: string; note?: string } = {}): Param => ({ value, status, ...opts });
export type ParamSet = Record<string, Param>;
export const values = (ps: ParamSet, overrides: Record<string, number> = {}) => Object.fromEntries(Object.entries(ps).map(([k, p]) => [k, overrides[k] ?? p.value])) as Record<string, number>;
