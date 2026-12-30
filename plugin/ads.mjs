// EmberCode — Freebuff ad policy / sponsored-offer token client.
// Mirrors the observed Freebuff ads endpoints: /api/v1/ads/policy,
// /api/v1/ads/agentic/offer and /api/v1/ads/impression.

const TOKEN_TTL_MS = 5 * 60 * 1000
const POLICY_TTL_MS = 60 * 1000

const cache = {
  policy: new Map(),
  tokens: new Map(),
  lastToken: null,
  lastFetchAt: 0,
  offers: 0,
  impressions: 0,
  errors: 0,
  lastError: null,
}

function adsBase() {
  return (process.env.FREEBUFF_API_URL || "https://www.codebuff.com").replace(/\/+$/, "")
}

function tokenOf(account) {
  return account?.authToken || account?.token || ""
}

function extractToken(value) {
  if (!value) return null
  if (typeof value === "string") {
    if (/^scg_1_[A-Za-z0-9_-]{20,}$/.test(value)) return value
    return value.length >= 24 && /^[A-Za-z0-9._~-]+$/.test(value) ? value : null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractToken(item)
      if (found) return found
    }
    return null
  }
  if (typeof value === "object") {
    for (const key of ["runToken", "offerToken", "adToken", "token", "sessionToken", "impUrl"]) {
      if (key in value) {
        const found = extractToken(value[key])
        if (found) return found
      }
    }
    for (const item of Object.values(value)) {
      const found = extractToken(item)
      if (found) return found
    }
  }
  return null
}

export function adsStats() {
  return {
    offers: cache.offers,
    impressions: cache.impressions,
    errors: cache.errors,
    lastFetchAt: cache.lastFetchAt,
    lastError: cache.lastError,
    tokenPreview: cache.lastToken ? `${cache.lastToken.slice(0, 8)}…` : null,
    cachedTokens: cache.tokens.size,
  }
}

export function clearAdsCache() {
  cache.policy.clear()
  cache.tokens.clear()
}

export async function fetchAdPolicy(account, { refresh = false } = {}) {
  const token = tokenOf(account)
  if (!token) throw new Error("Freebuff account is not connected")
  const key = account.id || token.slice(-8)
  const hit = cache.policy.get(key)
  if (!refresh && hit && Date.now() - hit.at < POLICY_TTL_MS) return hit.value
  try {
    const res = await fetch(`${adsBase()}/api/v1/ads/policy`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`ads policy HTTP ${res.status}`)
    const raw = await res.json().catch(() => null)
    const value = {
      inlineAdStyle: raw?.inlineAdStyle === "link" ? "link" : "card",
      partnerPlacementIds: Array.isArray(raw?.partnerPlacementIds) ? raw.partnerPlacementIds : [],
      displayPlacementIds: Array.isArray(raw?.displayPlacementIds) ? raw.displayPlacementIds : [],
      dockArm: raw?.dockArm === "expandable" ? "expandable" : "control",
      raw,
    }
    cache.policy.set(key, { at: Date.now(), value })
    return value
  } catch (error) {
    cache.errors += 1
    cache.lastError = error instanceof Error ? error.message : String(error)
    throw error
  }
}

export async function fetchAdToken(account, options = {}) {
  const { refresh = false, context = {} } = options
  const token = tokenOf(account)
  if (!token) return { ok: false, error: "Freebuff account is not connected" }
  const key = `${account.id || token.slice(-8)}:${context.repoFullName || "local"}`
  const hit = cache.tokens.get(key)
  if (!refresh && hit && Date.now() - hit.at < TOKEN_TTL_MS) return { ok: true, cached: true, ...hit.value }

  const policy = await fetchAdPolicy(account, { refresh }).catch(() => null)
  const body = {
    schemaVersion: 1,
    repoFullName: String(context.repoFullName || "local/workspace").slice(0, 199),
    framework: ["nextjs", "unsupported", "unknown"].includes(context.framework) ? context.framework : "unknown",
    packageManager: ["bun", "npm", "pnpm", "yarn", "unknown"].includes(context.packageManager) ? context.packageManager : "unknown",
    hasSupabaseBoundary: Boolean(context.hasSupabaseBoundary),
    hasCommittedDatabaseBoundary: Boolean(context.hasCommittedDatabaseBoundary),
    hasGitRepository: Boolean(context.hasGitRepository),
    ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
    environment: {
      os: "linux",
      ...(context.timezone ? { timezone: String(context.timezone).slice(0, 100) } : {}),
      ...(context.locale ? { locale: String(context.locale).slice(0, 100) } : {}),
    },
  }
  try {
    const res = await fetch(`${adsBase()}/api/v1/ads/agentic/offer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "Codebuff-CLI/1.0.0",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`ads offer HTTP ${res.status}`)
    const raw = await res.json().catch(() => null)
    cache.offers += 1
    const adToken = extractToken(raw)
    if (!adToken) {
      cache.lastError = "no sponsored offer available"
      return { ok: false, error: "No sponsored offer available", policy }
    }
    const value = {
      token: adToken,
      tokenPreview: `${adToken.slice(0, 8)}…`,
      impUrl: typeof raw?.impUrl === "string" ? raw.impUrl : null,
      placementId: raw?.placementId || policy?.displayPlacementIds?.[0] || null,
      runToken: raw?.runToken || raw?.offer?.runToken || adToken,
      policy,
    }
    cache.tokens.set(key, { at: Date.now(), value })
    cache.lastToken = adToken
    cache.lastFetchAt = Date.now()
    cache.lastError = null
    return { ok: true, cached: false, ...value }
  } catch (error) {
    cache.errors += 1
    cache.lastError = error instanceof Error ? error.message : String(error)
    return { ok: false, error: cache.lastError, policy }
  }
}

export async function recordAdImpression(account, adToken, extra = {}) {
  const token = tokenOf(account)
  if (!token) return { ok: false, error: "Freebuff account is not connected" }
  const impUrl = extra.impUrl || (adToken && typeof adToken === "object" ? adToken.impUrl : null)
  if (!impUrl) return { ok: false, error: "impUrl is required" }
  const clientEventId = extra.clientEventId || cryptoRandomId()
  const res = await fetch(`${adsBase()}/api/v1/ads/impression`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "Codebuff-CLI/1.0.0",
    },
    body: JSON.stringify({
      impUrl,
      mode: extra.mode || "agent",
      userAgent: "Codebuff-CLI/1.0.0",
      os: "linux",
      clientEventId,
      ...(extra.renderDelayMs !== undefined ? { renderDelayMs: extra.renderDelayMs } : {}),
    }),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) {
    cache.errors += 1
    cache.lastError = `ads impression HTTP ${res.status}`
    return { ok: false, error: cache.lastError }
  }
  cache.impressions += 1
  return { ok: true, clientEventId }
}

function cryptoRandomId() {
  try {
    return globalThis.crypto.randomUUID()
  } catch {
    return `evt-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }
}
