// Runs inside the guarded namespace with Bun (official TLS transport) to check
// whether the current exit IP still has OpenCode free quota.
import { probeGatewayQuota } from "./provider.mjs"

const [model, cwd, sessionID, projectID] = process.argv.slice(2)
const timeoutMs = Number(process.env.EMBERCODE_PROBE_TIMEOUT_MS) || 20000
let result
try {
  result = await probeGatewayQuota({
    model: (model || "big-pickle").replace(/^opencode\//, ""),
    cwd: cwd || process.cwd(),
    sessionID: sessionID || undefined,
    projectID: projectID || undefined,
    timeoutMs,
    fetchImpl: (url, init) => fetch(url, init)
  })
} catch (err) {
  result = { ok: false, kind: "error", error: err?.message || String(err) }
}
process.stdout.write(JSON.stringify(result) + "\n")
process.exit(result.ok ? 0 : 2)
