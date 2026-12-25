// Classification of exit outcomes during a free-quota search and the rule for
// saying that every IP has reached the free limit. A conclusive "all exhausted"
// answer is allowed only when every exit actually probed answered the limit and
// no exit failed with a transient network or list-loading error.

export const OUTCOME = {
  LIMIT: "limit",
  TRANSIENT: "transient",
  REGION: "region",
  UNAVAILABLE: "unavailable"
}

const LIMIT_RE = /FreeUsageLimitError|FreeLimitGoActiveError|Free usage limit reached|usage limit reached|answered the free limit|exits? limited|limit reached|already answered the free limit/i
const REGION_RE = /not available in (?:your|this) country|model unavailable in this country|country not supported|country\/region/i
const UNAVAILABLE_RE = /not installed|needs openvpn|needs tor|Tor is not available|VPN Gate is not available|Riseup is not available|guard helper has no/i

/** Maps an exit failure to limit, region, unavailable or transient. */
export function classifyOutcome(err) {
  if (!err) return OUTCOME.TRANSIENT
  if (err.probe && typeof err.probe === "object" && err.probe.kind) {
    if (err.probe.kind === "limit") return OUTCOME.LIMIT
    if (err.probe.kind === "region") return OUTCOME.REGION
    if (err.probe.kind === "error") return OUTCOME.TRANSIENT
  }
  if (err.outcome && Object.values(OUTCOME).includes(err.outcome)) return err.outcome
  const message = typeof err === "string" ? err : `${err.message || ""} ${err.body || ""}`
  if (err.kind === "limit" || LIMIT_RE.test(message)) return OUTCOME.LIMIT
  if (REGION_RE.test(message)) return OUTCOME.REGION
  if (UNAVAILABLE_RE.test(message)) return OUTCOME.UNAVAILABLE
  return OUTCOME.TRANSIENT
}

function emptyCounts() {
  return { limited: 0, transient: 0, region: 0, unavailable: 0 }
}

export function createSearchTracker() {
  const counts = emptyCounts()
  const sourceResults = []

  function bump(outcome) {
    if (outcome === OUTCOME.LIMIT) counts.limited += 1
    else if (outcome === OUTCOME.REGION) counts.region += 1
    else if (outcome === OUTCOME.UNAVAILABLE) counts.unavailable += 1
    else counts.transient += 1
  }

  function add(source, outcome, detail = "") {
    bump(outcome)
    sourceResults.push({ source, outcome, detail })
  }

  function addUnavailable(source, detail = "") {
    add(source, OUTCOME.UNAVAILABLE, detail)
  }

  // Adds the structured outcome summary attached to an exit error. Errors from
  // old helpers without a summary are classified from their message.
  function absorb(source, err) {
    const summary = err && typeof err === "object" ? err.search : null
    const detail = (err && (err.message || String(err))) || ""
    if (summary && typeof summary === "object") {
      const limited = Number(summary.limited) || 0
      const transient = Number(summary.transient) || 0
      const region = Number(summary.region) || 0
      const unavailable = Number(summary.unavailable) || 0
      if (limited + transient + region + unavailable > 0) {
        counts.limited += limited
        counts.transient += transient
        counts.region += region
        counts.unavailable += unavailable
        const outcome =
          transient > 0 ? OUTCOME.TRANSIENT : region > 0 ? OUTCOME.REGION : limited > 0 ? OUTCOME.LIMIT : OUTCOME.UNAVAILABLE
        sourceResults.push({ source, outcome, detail })
        return
      }
    }
    add(source, classifyOutcome(err), detail)
  }

  const tracker = {
    counts,
    sources: sourceResults,
    add,
    addUnavailable,
    absorb,
    summary() {
      return { ...counts }
    },
    /**
     * True only when at least one exit was actually probed, every probed exit
     * answered the free limit, and nothing failed for another reason (network
     * timeout, tunnel error, list loading, region refusal or missing provider).
     */
    get exhausted() {
      return (
        counts.limited > 0 &&
        counts.transient === 0 &&
        counts.region === 0 &&
        counts.unavailable === 0
      )
    },
    /** Final user-facing error. Never claims all IPs are exhausted on mixed results. */
    formatFailure(lastDetail = "") {
      const detail = lastDetail ? `; last error: ${lastDetail}` : ""
      if (tracker.exhausted) {
        return `every exit tried (${counts.limited}) answered the free limit; all available exit IPs have reached the daily free limit${detail}`
      }
      const parts = []
      if (counts.limited > 0) parts.push(`${counts.limited} exits answered the free limit`)
      if (counts.transient > 0) parts.push(`${counts.transient} exits failed with network errors (timeouts, tunnel or list loading)`)
      if (counts.region > 0) parts.push(`${counts.region} exits refused the model in their country`)
      if (counts.unavailable > 0) parts.push(`${counts.unavailable} exit providers were not available`)
      const summary = parts.length > 0 ? parts.join(", ") : "no exit could be probed"
      return `no working free IP found: ${summary}${detail}. Cannot conclude that the free limit covers every IP`
    }
  }
  return tracker
}
