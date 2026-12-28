import assert from 'node:assert/strict'
import { evaluateQuotaHandoff } from './handoff.mjs'
const now = 1800000000000
const valid = { updatedAt: now, status: 'ok', weekly: { usedPercent: 99, resetsAt: now + 3600000 } }
const check = (codex, claude) => evaluateQuotaHandoff({ rateLimits: { codex, claude } }, {}, now)
assert.equal(check(valid).alertKeys.length, 1)
for (const changes of [{ updatedAt: now - 86400000 }, { status: 'error' }, { updatedAt: now + 1 },
  { usageMetadata: { retryAtMs: now + 500 } }, { updatedAt: null }]) {
  const bad = { ...valid, ...changes }
  assert.equal(check(bad).alertKeys.length, 0)
  assert.equal(check(valid, { ...bad, weekly: { usedPercent: 10 } }).recommended, null)
}
assert.equal(check(valid, { ...valid, weekly: { usedPercent: 10 } }).recommended.id, 'claude')
