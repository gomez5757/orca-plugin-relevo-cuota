// Pure quota evaluation and handoff prompt helpers (no Orca runtime or I/O).

export const DEFAULT_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity'])

export const PROVIDER_LABELS = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
})

export const DEFAULT_SETTINGS = Object.freeze({
  warningThreshold: 85,
  preferredOrder: 'claude,codex,antigravity',
  handoffTemplate:
    'We are close to the rate limit on {provider} ({usage}% used). Please summarize the current task state, decisions made, files touched, and exact next step so I can continue cleanly in {nextProvider}.',
})

const STALE_AFTER_MS = 20 * 60 * 1000

const finiteNum = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const clampPercent = (value) => {
  const n = finiteNum(value)
  return n === null ? null : Math.max(0, Math.min(100, Math.round(n)))
}

export function providerLabel(id) {
  return PROVIDER_LABELS[id] ?? String(id || 'provider')
}

export function parsePreferredOrder(raw) {
  const input = Array.isArray(raw) ? raw.join(',') : String(raw ?? '')
  const seen = new Set()
  const parsed = []
  for (const token of input.split(',')) {
    const id = token.trim().toLowerCase()
    if (!id || seen.has(id)) continue
    seen.add(id)
    parsed.push(id)
  }
  return parsed.length > 0 ? parsed : [...DEFAULT_PROVIDERS]
}

export function normalizeSettings(raw = {}) {
  const rawThreshold = finiteNum(Number(raw?.warningThreshold))
  const warningThreshold =
    rawThreshold !== null
      ? Math.min(99, Math.max(50, Math.round(rawThreshold)))
      : DEFAULT_SETTINGS.warningThreshold

  const order = parsePreferredOrder(raw?.preferredOrder ?? DEFAULT_SETTINGS.preferredOrder)
  const preferredOrder = order.join(',')

  const rawTemplate = typeof raw?.handoffTemplate === 'string' ? raw.handoffTemplate.trim() : ''
  const handoffTemplate = rawTemplate || DEFAULT_SETTINGS.handoffTemplate

  return {
    warningThreshold,
    preferredOrder,
    order,
    handoffTemplate,
  }
}

function formatWindowLabel(id, windowMinutes, group) {
  let base
  if (id === 'fableWeekly') base = 'Fable weekly'
  else if (id === 'monthly') base = 'Monthly'
  else if (windowMinutes === 10080) base = 'Weekly'
  else if (windowMinutes === 300) base = '5h'
  else if (windowMinutes && windowMinutes > 0) {
    if (windowMinutes >= 1440) base = `${Math.round(windowMinutes / 1440)}d`
    else if (windowMinutes >= 60) base = `${Math.round(windowMinutes / 60)}h`
    else base = `${windowMinutes}m`
  } else {
    base = id || 'Quota'
  }
  const cleanGroup = group
    ? String(group)
        .replace('Gemini Models', 'Gemini')
        .replace('Claude and GPT models', 'Claude & GPT')
    : ''
  return cleanGroup ? `${cleanGroup} · ${base}` : base
}

function toWindow(id, raw, now) {
  const usedPercent = clampPercent(raw?.usedPercent)
  const resetsAt = finiteNum(raw?.resetsAt)
  const windowMinutes = finiteNum(raw?.windowMinutes)
  const expired = Boolean(resetsAt && resetsAt <= now)
  const label = formatWindowLabel(id, windowMinutes, raw?.group)
  return {
    id,
    label,
    group: raw?.group ? String(raw.group) : null,
    windowMinutes,
    usedPercent,
    resetsAt,
    expired,
  }
}

export function extractProviders(accountsData, now = Date.now()) {
  const limits = accountsData?.rateLimits ?? {}
  return DEFAULT_PROVIDERS.map((id) => {
    const entry = limits[id] ?? null
    const updatedAt = finiteNum(entry?.updatedAt)
    const retryAtMs = finiteNum(entry?.usageMetadata?.retryAtMs)
    const paused = Boolean(retryAtMs && retryAtMs > now)
    const stale = Boolean(updatedAt && now - updatedAt > STALE_AFTER_MS)

    const rawWindows = entry?.buckets?.length
      ? entry.buckets.map((bucket) => toWindow(bucket.id, bucket, now))
      : [
          entry?.session && toWindow('session', entry.session, now),
          entry?.weekly && toWindow('weekly', entry.weekly, now),
        ].filter(Boolean)

    if (entry?.fableWeekly) rawWindows.push(toWindow('fableWeekly', entry.fableWeekly, now))
    if (entry?.monthly) rawWindows.push(toWindow('monthly', entry.monthly, now))

    const activeWindows = rawWindows.filter((w) => !w.expired && w.usedPercent !== null)
    let peakWindow = null
    for (const w of activeWindows) {
      if (!peakWindow || w.usedPercent > peakWindow.usedPercent) {
        peakWindow = w
      }
    }

    const hasNumeric = rawWindows.some((w) => w.usedPercent !== null)
    const rpcOk = Boolean(entry && entry.status === 'ok' && !entry.error && updatedAt > 0 && hasNumeric)

    let status = 'unavailable'
    if (paused) status = 'paused'
    else if (entry?.error || (entry?.status && entry.status !== 'ok')) status = 'error'
    else if (!hasNumeric) status = 'unavailable'
    else if (stale) status = 'stale'
    else status = 'ok'

    return {
      id,
      name: providerLabel(id),
      status,
      ok: rpcOk && !paused,
      stale,
      paused,
      updatedAt,
      retryAtMs,
      error: entry?.error ? String(entry.error) : null,
      windows: rawWindows,
      peakPercent: peakWindow ? peakWindow.usedPercent : null,
      peakWindow,
    }
  })
}

export function buildHandoffPrompt({
  provider,
  nextProvider,
  usage,
  template = DEFAULT_SETTINGS.handoffTemplate,
}) {
  const safeProvider = providerLabel(provider)
  const safeNext = nextProvider ? providerLabel(nextProvider) : 'an available fallback provider'
  const safeUsage = usage === null || usage === undefined ? 'unknown' : String(Math.round(usage))
  const replacements = {
    provider: safeProvider,
    nextProvider: safeNext,
    usage: safeUsage,
  }
  const source = typeof template === 'string' && template.trim()
    ? template
    : DEFAULT_SETTINGS.handoffTemplate

  return source.replace(/\{(provider|nextProvider|usage)\}/g, (_, key) => replacements[key])
}

function selectFallback(providers, order, excludeId, threshold) {
  const byId = new Map(providers.map((p) => [p.id, p]))
  const ordered = order.map((id) => byId.get(id)).filter(Boolean)

  // First pass: healthy provider with active usage strictly below warning threshold.
  const healthy = ordered.find(
    (p) =>
      p.id !== excludeId &&
      p.ok &&
      !p.stale &&
      p.peakPercent !== null &&
      p.peakPercent < threshold,
  )
  if (healthy) return healthy

  // Second pass: stale-but-readable provider below threshold (better than nothing).
  const readable = ordered.find(
    (p) =>
      p.id !== excludeId &&
      !p.paused &&
      p.status !== 'error' &&
      p.peakPercent !== null &&
      p.peakPercent < threshold,
  )
  return readable ?? null
}

function buildStatusBar(worst, atRiskCount, threshold) {
  if (!worst || worst.peakPercent === null) {
    return {
      text: 'Quota --',
      tone: 'neutral',
      tooltip: 'No active quota readings yet. Click to check quotas now.',
    }
  }

  const pct = worst.peakPercent
  const shortName = worst.name.slice(0, 12)
  const text = `${shortName} ${pct}%`.slice(0, 64)

  let tone = 'neutral'
  if (pct >= 95) tone = 'danger'
  else if (pct >= threshold) tone = 'warning'

  const windowNote = worst.peakWindow ? ` (${worst.peakWindow.label})` : ''
  const riskNote = atRiskCount > 0 ? ` · ${atRiskCount} at/over ${threshold}%` : ''
  const tooltip = `Highest quota: ${worst.name} ${pct}%${windowNote}${riskNote}`.slice(0, 256)

  return { text, tone, tooltip }
}

export function evaluateQuotaHandoff(accountsData, rawSettings = {}, now = Date.now()) {
  const settings = normalizeSettings(rawSettings)
  const providers = extractProviders(accountsData, now)
  const orderRank = new Map(settings.order.map((id, index) => [id, index]))

  const withUsage = providers.filter((p) => p.peakPercent !== null)
  const worst = withUsage
    .slice()
    .sort((a, b) => {
      if (b.peakPercent !== a.peakPercent) return b.peakPercent - a.peakPercent
      return (orderRank.get(a.id) ?? 99) - (orderRank.get(b.id) ?? 99)
    })[0] ?? null

  const atRisk = withUsage
    .filter((p) => p.peakPercent >= settings.warningThreshold)
    .sort((a, b) => {
      if (b.peakPercent !== a.peakPercent) return b.peakPercent - a.peakPercent
      return (orderRank.get(a.id) ?? 99) - (orderRank.get(b.id) ?? 99)
    })

  const enriched = providers.map((p) => {
    const isAtRisk = p.peakPercent !== null && p.peakPercent >= settings.warningThreshold
    const fallback = selectFallback(providers, settings.order, p.id, settings.warningThreshold)
    return {
      ...p,
      isAtRisk,
      recommendedNext: isAtRisk && fallback ? fallback.id : null,
      recommendedNextName: isAtRisk && fallback ? fallback.name : null,
    }
  })

  const primaryRisk = atRisk[0] ?? null
  const primaryProvider = primaryRisk ?? worst ?? enriched[0] ?? null
  const recommended = primaryRisk
    ? selectFallback(providers, settings.order, primaryRisk.id, settings.warningThreshold)
    : null
  const nextAvailable = primaryProvider
    ? selectFallback(providers, settings.order, primaryProvider.id, settings.warningThreshold)
    : null

  const targetFallback = recommended ?? nextAvailable
  const handoffPrompt = primaryProvider
    ? buildHandoffPrompt({
        provider: primaryProvider.id,
        nextProvider: targetFallback?.id ?? null,
        usage: primaryProvider.peakPercent,
        template: settings.handoffTemplate,
      })
    : ''

  const alertKeys = atRisk.map((p) => {
    const winId = p.peakWindow?.id ?? 'peak'
    const resetStamp = p.peakWindow?.resetsAt ? Math.round(p.peakWindow.resetsAt) : 'no-reset'
    const fallback = selectFallback(providers, settings.order, p.id, settings.warningThreshold)
    return {
      key: `${p.id}:${winId}:${resetStamp}`,
      providerId: p.id,
      providerName: p.name,
      windowLabel: p.peakWindow?.label ?? 'Quota',
      usage: p.peakPercent,
      nextProviderName: fallback?.name ?? null,
    }
  })

  const statusBar = buildStatusBar(worst, atRisk.length, settings.warningThreshold)

  return {
    settings,
    providers: enriched,
    atRisk: atRisk.map((p) => p.id),
    worst: worst ? { id: worst.id, name: worst.name, peakPercent: worst.peakPercent } : null,
    recommended: recommended
      ? { id: recommended.id, name: recommended.name, peakPercent: recommended.peakPercent }
      : null,
    nextAvailable: nextAvailable
      ? { id: nextAvailable.id, name: nextAvailable.name, peakPercent: nextAvailable.peakPercent }
      : null,
    primaryProviderId: primaryProvider?.id ?? null,
    handoffPrompt,
    alertKeys,
    statusBar,
    evaluatedAt: now,
  }
}
