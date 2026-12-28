import {
  buildHandoffPrompt,
  DEFAULT_SETTINGS,
  evaluateQuotaHandoff,
  normalizeSettings,
} from './handoff.mjs'
import { getMessages, resolveLocale, t } from './i18n.mjs'
import { rpcCall } from './orca-rpc.mjs'

const POLL_INTERVAL_MS = 60 * 1000
const RPC_TIMEOUT_MS = 10 * 1000

let timer = null
let disposables = []
let runId = 0
let lastSnapshot = null
let lastShownBar = ''
let lastClientLocales = []
const notifiedKeys = new Set()

function captureClientLocales(input) {
  const raw = input?.clientLocales
  if (Array.isArray(raw)) {
    lastClientLocales = raw.filter((item) => typeof item === 'string' && item.trim())
  } else if (typeof raw === 'string' && raw.trim()) {
    lastClientLocales = [raw.trim()]
  }
}

function currentLocale(settings) {
  return resolveLocale(settings?.language, { candidates: lastClientLocales })
}

function formatRuntimeError(error, dict) {
  const code = error?.code || ''
  if (code === 'orca_runtime_client_not_found') {
    return t(dict, 'errorClientNotFound')
  }
  if (code === 'orca_runtime_client_invalid') {
    return t(dict, 'errorClientInvalid')
  }
  return error?.message ? String(error.message) : t(dict, 'errorRpcUnreachable')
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
    await orca.host
      .call('statusBar.update', {
        id: 'status',
        text: bar.text,
        icon: 'gauge',
        tone: bar.tone,
        tooltip: bar.tooltip,
        visible: true,
      })
      .then(() => { if (isAlive()) lastShownBar = next })
      .catch((error) => log(`statusBar: ${error?.code ?? error?.message ?? error}`))
  }

  async function notifyAtRisk(evaluation, dict) {
    if (!isAlive() || !orca.host?.has?.('notifications.show')) return
    for (const alert of evaluation.alertKeys) {
      if (notifiedKeys.has(alert.key)) continue
      if (notifiedKeys.size >= 256) notifiedKeys.delete(notifiedKeys.values().next().value)
      notifiedKeys.add(alert.key)
      const title = t(dict, 'notifyTitle', {
        provider: alert.providerName,
        usage: alert.usage,
      })
      const bodyKey = alert.nextProviderName ? 'notifyBodyWithFallback' : 'notifyBodyNoFallback'
      const body = t(dict, bodyKey, {
        window: alert.windowLabel,
        threshold: evaluation.settings.warningThreshold,
        nextProvider: alert.nextProviderName ?? '',
      })
      await orca.host
        .call('notifications.show', { title, body })
        .catch((error) => { notifiedKeys.delete(alert.key); log(`notify: ${error?.code ?? error?.message ?? error}`) })
    }
  }

  let queue = Promise.resolve()
  function checkQuotas(options) {
    const next = queue.then(() => readQuotas(options))
    queue = next.catch(() => {})
    return next
  }

  async function readQuotas({ force = false, notify = true } = {}) {
    const settings = await readSettings()
    const locale = currentLocale(settings)
    const dict = getMessages(locale)
    try {
      const data = await rpcCall('accounts.list', { refreshUsage: Boolean(force) }, RPC_TIMEOUT_MS)
      if (!data || typeof data !== 'object') {
        throw new Error(t(dict, 'errorEmptyPayload'))
      }
      const evaluation = evaluateQuotaHandoff(data, settings, Date.now(), locale)
      const snapshot = {
        ok: true,
        error: null,
        errorCode: null,
        lastCheckedAt: evaluation.evaluatedAt,
        strings: dict,
        ...evaluation,
      }
      lastSnapshot = snapshot
      if (isAlive()) {
        await updateStatusBar(evaluation.statusBar)
        if (notify) await notifyAtRisk(evaluation, dict)
        orca.panels?.post?.('state', snapshot)
      }
      return snapshot
    } catch (error) {
      const message = formatRuntimeError(error, dict)
      log(`checkQuotas: ${message}`)
      const unavailableBar = {
        text: t(dict, 'statusBarUnavailable'),
        tone: 'neutral',
        tooltip: message.slice(0, 256),
      }
      const snapshot = {
        ok: false,
        error: message,
        errorCode: error?.code ?? 'rpc_unavailable',
        lastCheckedAt: Date.now(),
        locale,
        strings: dict,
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
      captureClientLocales(input)
      const settings = await readSettings()
      const desiredLocale = currentLocale(settings)
      const force = Boolean(input?.force)
      if (
        !force &&
        lastSnapshot &&
        lastSnapshot.locale === desiredLocale &&
        Date.now() - lastSnapshot.lastCheckedAt < 10000
      ) {
        return lastSnapshot
      }
      return await checkQuotas({ force, notify: true })
    }),
  )

  disposables.push(
    orca.panels.handle('generatePrompt', async (input) => {
      captureClientLocales(input)
      const settings = await readSettings()
      const locale = currentLocale(settings)
      const snapshot = await checkQuotas({ force: false, notify: false })
      const providerId = input?.providerId || snapshot.primaryProviderId || 'claude'
      const provider = snapshot.providers?.find((p) => p.id === providerId)
      if (!provider?.ok) return { ok: false, error: t(locale, 'statusBarNoData') }
      const preferred = input?.nextProviderId || provider.recommendedNext || snapshot.nextAvailable?.id
      const nextProviderId = snapshot.providers.find(p => p.ok && p.id === preferred &&
        p.id !== providerId && !p.isAtRisk)?.id ?? null
      const prompt = buildHandoffPrompt({
        provider: providerId,
        nextProvider: nextProviderId,
        usage: provider?.peakPercent ?? null,
        template: settings.handoffTemplate,
        locale,
      })
      return { ok: true, prompt, providerId, nextProviderId, locale }
    }),
  )

  disposables.push(
    orca.commands.register('check', async () => {
      const snapshot = await checkQuotas({ force: true, notify: true })
      const dict = snapshot.strings ?? getMessages(snapshot.locale)
      if (!snapshot.ok) return t(dict, 'cmdError', { error: snapshot.error })
      if (!snapshot.worst) return t(dict, 'cmdNoReadings')
      if (snapshot.atRisk.length > 0) {
        const key = snapshot.recommended ? 'cmdWarningWithFallback' : 'cmdWarningNoFallback'
        return t(dict, key, {
          provider: snapshot.worst.name,
          usage: snapshot.worst.peakPercent,
          nextProvider: snapshot.recommended?.name ?? '',
        })
      }
      return t(dict, 'cmdHealthy', {
        provider: snapshot.worst.name,
        usage: snapshot.worst.peakPercent,
      })
    }),
  )

  disposables.push(
    orca.commands.register('copyHandoff', async () => {
      const snapshot = await checkQuotas({ force: false, notify: false })
      const dict = snapshot.strings ?? getMessages(snapshot.locale)
      if (!snapshot.ok && !snapshot.handoffPrompt) {
        return t(dict, 'cmdError', { error: snapshot.error })
      }
      return snapshot.handoffPrompt || t(dict, 'cmdNoPrompt')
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
  lastClientLocales = []
}
