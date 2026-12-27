import {
  buildHandoffPrompt,
  DEFAULT_SETTINGS,
  evaluateQuotaHandoff,
  normalizeSettings,
} from './handoff.mjs'
import { rpcCall } from './orca-rpc.mjs'

const POLL_INTERVAL_MS = 60 * 1000
const RPC_TIMEOUT_MS = 10 * 1000

let timer = null
let disposables = []
let runId = 0
let lastSnapshot = null
let lastShownBar = ''
const notifiedKeys = new Set()

function formatRuntimeError(error) {
  const code = error?.code || ''
  if (code === 'orca_runtime_client_not_found') {
    return 'Orca local runtime client was not found on this machine.'
  }
  if (code === 'orca_runtime_client_invalid') {
    return 'Orca local runtime client could not be loaded.'
  }
  return error?.message ? String(error.message) : 'Could not reach Orca runtime RPC.'
}

export default async function activate(orca) {
  deactivate()
  const currentRun = ++runId
  const isAlive = () => currentRun === runId

  function log(message) {
    if (typeof orca.log === 'function') orca.log(message)
  }

  async function readSettings() {
    if (!orca.settings?.get) return normalizeSettings(DEFAULT_SETTINGS)
    try {
      const raw = await orca.settings.get()
      return normalizeSettings(raw)
    } catch {
      return normalizeSettings(DEFAULT_SETTINGS)
    }
  }

  async function updateStatusBar(bar) {
    if (!isAlive() || !orca.host?.has?.('statusBar.update')) return
    const next = `${bar.text}|${bar.tone}|${bar.tooltip}`
    if (next === lastShownBar) return
    lastShownBar = next
    await orca.host
      .call('statusBar.update', {
        id: 'status',
        text: bar.text,
        icon: 'gauge',
        tone: bar.tone,
        tooltip: bar.tooltip,
        visible: true,
      })
      .catch((error) => log(`statusBar: ${error?.code ?? error?.message ?? error}`))
  }

  async function notifyAtRisk(evaluation) {
    if (!isAlive() || !orca.host?.has?.('notifications.show')) return
    for (const alert of evaluation.alertKeys) {
      if (notifiedKeys.has(alert.key)) continue
      notifiedKeys.add(alert.key)
      const fallbackText = alert.nextProviderName
        ? ` Suggested fallback: ${alert.nextProviderName}.`
        : ' No fallback provider is currently below your threshold.'
      const title = `Quota warning: ${alert.providerName} at ${alert.usage}%`
      const body = `${alert.windowLabel} reached ${evaluation.settings.warningThreshold}% threshold.${fallbackText} Open Quota Handoff to copy a transition prompt.`
      await orca.host
        .call('notifications.show', { title, body })
        .catch((error) => log(`notify: ${error?.code ?? error?.message ?? error}`))
    }
  }

  async function checkQuotas({ force = false, notify = true } = {}) {
    const settings = await readSettings()
    try {
      const data = await rpcCall('accounts.list', { refreshUsage: Boolean(force) }, RPC_TIMEOUT_MS)
      if (!data || typeof data !== 'object') {
        throw new Error('Orca returned an empty accounts payload.')
      }
      const evaluation = evaluateQuotaHandoff(data, settings, Date.now())
      const snapshot = {
        ok: true,
        error: null,
        errorCode: null,
        lastCheckedAt: evaluation.evaluatedAt,
        ...evaluation,
      }
      lastSnapshot = snapshot
      if (isAlive()) {
        await updateStatusBar(evaluation.statusBar)
        if (notify) await notifyAtRisk(evaluation)
        orca.panels?.post?.('state', snapshot)
      }
      return snapshot
    } catch (error) {
      const message = formatRuntimeError(error)
      log(`checkQuotas: ${message}`)
      const unavailableBar = {
        text: 'Quota N/A',
        tone: 'neutral',
        tooltip: message.slice(0, 256),
      }
      const snapshot = {
        ok: false,
        error: message,
        errorCode: error?.code ?? 'rpc_unavailable',
        lastCheckedAt: Date.now(),
        settings,
        providers: lastSnapshot?.providers ?? [],
        atRisk: lastSnapshot?.atRisk ?? [],
        worst: lastSnapshot?.worst ?? null,
        recommended: lastSnapshot?.recommended ?? null,
        nextAvailable: lastSnapshot?.nextAvailable ?? null,
        primaryProviderId: lastSnapshot?.primaryProviderId ?? null,
        handoffPrompt: lastSnapshot?.handoffPrompt ?? '',
        alertKeys: [],
        statusBar: unavailableBar,
      }
      if (!lastSnapshot) lastSnapshot = snapshot
      if (isAlive()) {
        await updateStatusBar(unavailableBar)
        orca.panels?.post?.('state', snapshot)
      }
      return snapshot
    }
  }

  disposables.push(
    orca.panels.handle('getState', async (input) => {
      const force = Boolean(input?.force)
      if (!force && lastSnapshot && Date.now() - lastSnapshot.lastCheckedAt < 10000) {
        return lastSnapshot
      }
      return await checkQuotas({ force, notify: true })
    }),
  )

  disposables.push(
    orca.panels.handle('generatePrompt', async (input) => {
      const settings = await readSettings()
      const snapshot = lastSnapshot ?? (await checkQuotas({ force: false, notify: false }))
      const providerId = input?.providerId || snapshot.primaryProviderId || 'claude'
      const provider = snapshot.providers?.find((p) => p.id === providerId)
      const nextProviderId =
        input?.nextProviderId ||
        snapshot.recommended?.id ||
        snapshot.nextAvailable?.id ||
        null
      const prompt = buildHandoffPrompt({
        provider: providerId,
        nextProvider: nextProviderId,
        usage: provider?.peakPercent ?? null,
        template: settings.handoffTemplate,
      })
      return { ok: true, prompt, providerId, nextProviderId }
    }),
  )

  disposables.push(
    orca.commands.register('check', async () => {
      const snapshot = await checkQuotas({ force: true, notify: true })
      if (!snapshot.ok) return `Quota Handoff: ${snapshot.error}`
      if (!snapshot.worst) return 'Quota Handoff: No active quota readings available yet.'
      if (snapshot.atRisk.length > 0) {
        const next = snapshot.recommended ? ` Switch recommendation: ${snapshot.recommended.name}.` : ''
        return `Quota warning: ${snapshot.worst.name} is at ${snapshot.worst.peakPercent}%.${next}`
      }
      return `Quotas healthy. Highest usage: ${snapshot.worst.name} at ${snapshot.worst.peakPercent}%.`
    }),
  )

  disposables.push(
    orca.commands.register('copyHandoff', async () => {
      const snapshot = await checkQuotas({ force: false, notify: false })
      if (!snapshot.ok && !snapshot.handoffPrompt) {
        return `Quota Handoff: ${snapshot.error}`
      }
      return snapshot.handoffPrompt || 'No handoff prompt available yet.'
    }),
  )

  if (orca.settings?.onDidChange) {
    const sub = orca.settings.onDidChange(async () => {
      if (!isAlive()) return
      await checkQuotas({ force: false, notify: true })
    })
    if (sub && typeof sub.dispose === 'function') disposables.push(sub)
  }

  void checkQuotas({ force: false, notify: true })
  timer = setInterval(() => {
    if (isAlive()) void checkQuotas({ force: false, notify: true })
  }, POLL_INTERVAL_MS)
}

export function deactivate() {
  runId += 1
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  for (const d of disposables) {
    try {
      d?.dispose?.()
    } catch {
      // Ignore disposal errors during shutdown.
    }
  }
  disposables = []
  lastShownBar = ''
}
