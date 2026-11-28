import { test } from 'node:test';
import assert from 'node:assert/strict';

// The autopilot's retry policy (scripts/kernel/test-select.mjs): no blind repeats of identical failures.
test('autopilot retry policy: backoff for free limits, one retry then a corrective change for reasoning failures, escalation', async () => {
  const path = '../../scripts/kernel/test-select.mjs';
  const { select } = await import(path);
  const h = 'b'.repeat(40), old = new Date(Date.now() - 3 * 3600e3).toISOString(), fresh = new Date().toISOString();
  const f = (o: any) => ({ sha: h, url: 'u', ...o });
  const R = {
    1: f({ pass: true, at: old }),
    2: f({ pass: false, class: 'resource', fails: 1, at: fresh }),
    3: f({ pass: false, class: 'resource', fails: 1, at: old }),
    4: f({ pass: false, class: 'capability', fails: 1, at: old }),
    5: f({ pass: false, class: 'capability', fails: 2, at: old }),
    6: f({ pass: false, class: 'capability', fails: 3, at: old }),
    7: f({ pass: true, assisted: true, at: old }),
  };
  const s = Object.fromEntries(select('o/r', R, h).map((x: any) => [x.n, x.state]));
  assert.deepEqual(s, { 1: 'reuse', 2: 'backoff', 3: 'run', 4: 'run', 5: 'needs_change', 6: 'escalated', 7: 'run' });
  // a test never graded always runs
  assert.equal(select('o/r', {}, h)[0].state, 'run');
});
