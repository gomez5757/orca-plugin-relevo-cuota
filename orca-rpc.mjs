import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

/**
 * Returns candidate paths to Orca's RuntimeClient across Windows, macOS, and Linux.
 * Checks process.resourcesPath first, then paths relative to process.execPath,
 * followed by standard per-platform installation locations.
 * @returns {string[]}
 */
export function runtimeClientCandidates() {
  const rel = join('app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  const candidates = []

  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, rel))
  }

  const execDir = dirname(process.execPath)
  candidates.push(
    join(execDir, 'resources', rel),
    join(execDir, '..', 'resources', rel),
    join(execDir, '..', 'Resources', rel),
  )

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    candidates.push(join(localAppData, 'Programs', 'orca', 'resources', rel))
    if (process.env.ProgramFiles) {
      candidates.push(join(process.env.ProgramFiles, 'Orca', 'resources', rel))
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      join('/Applications', 'Orca.app', 'Contents', 'Resources', rel),
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', rel),
    )
  } else {
    candidates.push(
      join('/opt', 'Orca', 'resources', rel),
      join('/opt', 'orca', 'resources', rel),
      join('/usr', 'lib', 'orca', 'resources', rel),
      join('/usr', 'share', 'orca', 'resources', rel),
    )
  }

  return [...new Set(candidates)]
}

/**
 * Finds the first existing RuntimeClient module path, or null when unavailable.
 * @returns {string | null}
 */
export function findRuntimeClient() {
  return runtimeClientCandidates().find((candidate) => existsSync(candidate)) ?? null
}

let client = null

/**
 * Calls a method on Orca's local runtime RPC client.
 * Resets the cached client on failure so daemon restarts recover cleanly.
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export async function rpcCall(method, params = {}, timeoutMs = 20000) {
  if (!client) {
    const file = findRuntimeClient()
    if (!file) {
      const error = new Error('Orca RuntimeClient not found in standard installation paths.')
      error.code = 'orca_runtime_client_not_found'
      throw error
    }
    const mod = require(file)
    if (typeof mod?.RuntimeClient !== 'function') {
      const error = new Error('Orca RuntimeClient could not be loaded from this installation.')
      error.code = 'orca_runtime_client_invalid'
      throw error
    }
    client = new mod.RuntimeClient(undefined, timeoutMs)
  }

  try {
    return (await client.call(method, params, { timeoutMs })).result
  } catch (error) {
    client = null
    throw error
  }
}

/**
 * Produces canonical JSON matching the digest Orca verifies on chat mutations.
 * @param {unknown} value
 * @returns {string}
 */
function canonical(value) {
  if (typeof value !== 'object' || !value) return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
    .map(([k, entry]) => `${JSON.stringify(k)}:${canonical(entry)}`)
    .join(',')}}`
}

/**
 * Generates a unique idempotency operation ID for an explicit user-triggered mutation.
 * @returns {string}
 */
export function newOperationId() {
  return `${Date.now()}-${randomBytes(16).toString('hex')}`
}

/**
 * Builds the signed mutation payload for `agentSession.send`.
 * This helper is provided solely for explicit, user-confirmed handoff actions;
 * the plugin never sends chat messages automatically.
 *
 * @param {object} input
 * @param {string} input.sessionId - Target Orca agent session ID.
 * @param {number | null} input.fence - Expected runtime fence from `agentSession.history`.
 * @param {string} input.text - User-reviewed handoff prompt text.
 * @param {Record<string, unknown>} [input.targetSelection] - Optional target override.
 * @param {string} [input.operationId] - Idempotency key from `newOperationId()`.
 * @returns {Record<string, unknown>}
 */
export function sendMutation({
  sessionId,
  fence,
  text,
  targetSelection,
  operationId = newOperationId(),
}) {
  const body = { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
  const control = targetSelection ? { targetSelection } : {}
  return {
    envelope: {
      sessionId,
      clientOperationId: operationId,
      expectedRuntimeFence: fence,
      payloadFingerprint: createHash('sha256')
        .update(canonical({ method: 'agentSession.send', sessionId, fields: { body, ...control } }))
        .digest('hex'),
    },
    body,
    ...control,
  }
}
