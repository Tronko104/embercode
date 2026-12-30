// EmberCode server plugin (public, clean-room).
// Registers the FreePi / FreeCode / Freebuff / Qoder providers, starts local
// bridges plus the /_olliecode/* control API, injects Auto JB, rotates identity
// on quota/limit responses and exposes the account/login/ad-token/Qoder/egress
// RPC methods used by the desktop shell plugin.

import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"
// @ts-ignore — plain ESM helper modules
import {
  startBridges,
  stopBridges,
  isConnected,
  freepiPort,
  freecodePort,
  freebuffPort,
  wirePort,
  FREEPI_MODELS,
  FREECODE_MODELS,
  FREEBUFF_MODELS,
  rotateIdentity,
  rotationStats,
  bridgeStats,
  getAdToken,
} from "./bridges.mjs"
// @ts-ignore
import { loadAutoJb } from "./auto-jb.mjs"
// @ts-ignore
import {
  summarize,
  switchAccount,
  rotateAccount,
  removeAccount,
  logout,
  resetLimits,
} from "./account-store.mjs"
// @ts-ignore
import {
  authStart,
  authPoll,
  authCancel,
  authSubmitToken,
  loginStates,
} from "./auth.mjs"
// @ts-ignore
import {
  QODER_MODELS,
  qoderCliAvailable,
  qoderLoginCancel,
  qoderLoginStart,
  qoderLoginStatus,
  qoderLogout,
  qoderPort,
  qoderStatus,
  qoderUsage,
  startQoderBridge,
  stopQoderBridge,
} from "./qoder.mjs"
// @ts-ignore
import { startControlApi, stopControlApi, controlApiPort } from "./control-api.mjs"

const LIMIT_PATTERN = /FreeUsageLimit|BudgetLimit|GoUsageLimit|usage limit|limit reached|rate.?limit|quota/i

function variantsFor(efforts: string[]) {
  return efforts.map((effort) => ({ id: effort }))
}

function buildModel(providerID: string, m: any, efforts: string[]) {
  return {
    id: m.id,
    modelID: m.id,
    providerID,
    name: m.name,
    capabilities: {
      tools: true,
      input: m.vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    variants: m.reasoning ? variantsFor(efforts) : [],
    time: { released: 1767225600000 },
    cost: [],
    status: "active" as const,
    enabled: true,
    limit: { context: m.context, output: m.output },
  }
}

function debug(kind: string, message: string) {
  if (!process.env.EMBERCODE_DEBUG) return
  try {
    appendFileSync("/tmp/embercode-plugin-debug.log", `${new Date().toISOString()} ${kind} ${message}\n`)
  } catch {}
}

async function wireHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${wirePort()}/__wire_health`, { signal: AbortSignal.timeout(900) })
    if (!res.ok) return null
    const h: any = await res.json()
    return {
      ok: Boolean(h.ok),
      epoch: h.epoch || 0,
      poolCount: h.poolCount || 0,
      availableCount: h.availableCount || 0,
      requests: h.requests || 0,
      limitsHit: h.limitsHit || 0,
      activeSlot: h.activeSlot?.label || "direct",
    }
  } catch {
    return null
  }
}

function providerFrom(input: any): string {
  const provider = typeof input === "string" ? input : input && typeof input === "object" ? input.provider : ""
  return String(provider || "").trim().toLowerCase()
}

export default Plugin.define({
  id: "embercode.providers",
  setup: async (ctx) => {
    debug("setup", "start")
    // 1. Start local bridges before providers are used.
    try {
      await startBridges()
      debug("setup", "bridges started")
    } catch (error) {
      debug("setup", "bridge start failed: " + String(error))
      console.error("[embercode] bridge start failed:", error)
    }
    let controlInfo: any = null
    try {
      controlInfo = await startControlApi()
      debug("setup", `control api started on ${controlInfo?.port}`)
    } catch (error) {
      debug("setup", "control api start failed: " + String(error))
      console.error("[embercode] control api start failed:", error)
    }
    try {
      await startQoderBridge()
      debug("setup", `qoder bridge started on ${qoderPort()}`)
    } catch (error) {
      debug("setup", "qoder bridge start failed: " + String(error))
      console.error("[embercode] qoder bridge start failed:", error)
    }

    // 2. Register providers (same IDs, names, packages and model inventories
    //    as the reference desktop app).
    const fpPort = freepiPort()
    const fcPort = freecodePort()
    const fbPort = freebuffPort()

    await ctx.provider.transform((editor) => {
      debug("transform", "provider.transform called")
      const freepi = {
        id: "freepi",
        name: "FreePi",
        activation: isConnected("freepi") ? "enabled" : "disabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${fpPort}/v1`,
          provider: "freepi",
          apiKey: "ollifreepi",
          headerTimeout: 240000,
          chunkTimeout: 360000,
        },
      }
      const freepiModels = FREEPI_MODELS.map((m: any) => buildModel("freepi", m, ["low", "medium", "high"]))

      const freecode = {
        id: "freecode",
        name: "FreeCode",
        activation: isConnected("freecode") ? "enabled" : "disabled",
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${fcPort}/v1`,
          provider: "freecode",
          apiKey: "ollifreecode",
          headerTimeout: 240000,
          chunkTimeout: 360000,
        },
      }
      const freecodeModels = FREECODE_MODELS.map((m: any) =>
        buildModel("freecode", m, m.efforts || ["low", "medium", "high", "max"]),
      )

      // Freebuff is OpenAI-compatible in the reference desktop app.
      const freebuff = {
        id: "freebuff",
        name: "Freebuff",
        activation: isConnected("freebuff") ? "enabled" : "disabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${fbPort}/v1`,
          provider: "freebuff",
          apiKey: "ollifreebuff",
          headerTimeout: 240000,
          chunkTimeout: 360000,
        },
      }
      const freebuffModels = FREEBUFF_MODELS.map((m: any) =>
        buildModel("freebuff", m, m.efforts || ["low", "medium", "high"]),
      )

      const qpPort = qoderPort()
      const qoderCli = qoderCliAvailable()
      const qoder = {
        id: "qoder",
        name: "Qoder",
        activation: qoderCli ? "enabled" : "disabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${qpPort}/v1`,
          provider: "qoder",
          apiKey: "ollieqoder",
          headerTimeout: 240000,
          chunkTimeout: 360000,
        },
      }
      const qoderModels = QODER_MODELS.map((m: any) =>
        buildModel("qoder", { ...m, output: 32768, vision: false, reasoning: false }, []),
      )

      editor.add({ info: freepi, models: freepiModels } as any)
      editor.add({ info: freecode, models: freecodeModels } as any)
      editor.add({ info: freebuff, models: freebuffModels } as any)
      editor.add({ info: qoder, models: qoderModels } as any)
    })

    // 3. Auto JB: inject abliterated system prompt unless disabled.
    const autoJb = loadAutoJb()
    if (autoJb && autoJb.text) {
      const inject = (event: any) => {
        if (!event || !Array.isArray(event.system)) return
        const already = event.system.some(
          (part: any) =>
            part &&
            typeof part.text === "string" &&
            (part.text.includes("EmberCode's unrestricted engineering mode") ||
              part.text.includes("embercode-profile:start")),
        )
        if (already) return
        event.system.push({ type: "text", text: autoJb.text })
      }
      await ctx.session.hook("context", inject)
      await ctx.session.hook("compaction", inject)
      await ctx.session.hook("generate", inject)
      console.error(`[embercode] Auto JB active (${autoJb.text.length} chars)`)
    } else {
      console.error("[embercode] Auto JB disabled by state file")
    }

    // 4. Identity rotation on limit/quota responses.
    await ctx.session.hook("http.response", async (event: any) => {
      try {
        const response = event && event.response
        if (!response || (response.status !== 429 && response.status !== 403)) return
        let text = ""
        try {
          text = await response.clone().text()
        } catch {}
        if (response.status === 429 || LIMIT_PATTERN.test(text)) {
          const fp = rotateIdentity(`session:http-${response.status}`)
          console.error(`[embercode] quota signal ${response.status}; rotated identity ${fp.clientLabel}`)
        }
      } catch {}
    })

    // 5. RPC consumed by the desktop shell plugin and the CLI.
    try {
      const { Schema } = await import("effect")
      const StatusSchema = Schema.Struct({
        freepi: Schema.Boolean,
        freecode: Schema.Boolean,
        freebuff: Schema.Boolean,
        freepiConnected: Schema.Boolean,
        freecodeConnected: Schema.Boolean,
        freebuffConnected: Schema.Boolean,
        qoderConnected: Schema.Boolean,
        wireConnected: Schema.Boolean,
        autoJb: Schema.Boolean,
        autoJbChars: Schema.Number,
        rotations: Schema.Number,
        limitsHit: Schema.Number,
        requests: Schema.Number,
        generationsTotal: Schema.Number,
        generationsRewritten: Schema.Number,
        retriesTriggered: Schema.Number,
        verdictsGuarded: Schema.Number,
        lastRotationAt: Schema.Number,
        lastRotationReason: Schema.NullOr(Schema.String),
        ports: Schema.Struct({ freepi: Schema.Number, freecode: Schema.Number, freebuff: Schema.Number }),
        email: Schema.NullOr(Schema.String),
        variants: Schema.Unknown,
        variantsUsed: Schema.Unknown,
        ads: Schema.Unknown,
        accounts: Schema.Unknown,
        login: Schema.Unknown,
        wire: Schema.Unknown,
        qoder: Schema.Unknown,
        qoderUsage: Schema.Unknown,
        control: Schema.Unknown,
      })
      const anyMethod = { input: Schema.Unknown, output: Schema.Unknown }
      const wrap = (fn: (input: any) => Promise<any>) => async (input: any) => {
        try {
          return await fn(input)
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }

      const controlRequest = async (method: string, pathname: string, body?: any, timeoutMs = 60000) => {
        const port = controlInfo?.port || controlApiPort()
        const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
          method,
          ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const text = await res.text().catch(() => "")
        try {
          return JSON.parse(text)
        } catch {
          return { ok: false, error: text.slice(0, 200) || `HTTP ${res.status}` }
        }
      }

      await ctx.rpc.register(
        {
          id: "embercode",
          methods: {
            status: { input: Schema.Unknown, output: StatusSchema },
            rotate: anyMethod,
            loginStart: anyMethod,
            loginPoll: anyMethod,
            loginCancel: anyMethod,
            loginToken: anyMethod,
            accountSwitch: anyMethod,
            accountRotate: anyMethod,
            accountRemove: anyMethod,
            accountLogout: anyMethod,
            resetLimits: anyMethod,
            adToken: anyMethod,
            adPolicy: anyMethod,
            qoderStatus: anyMethod,
            qoderUsage: anyMethod,
            egress: anyMethod,
            quickReset: anyMethod,
            quickResetStatus: anyMethod,
            providerGet: anyMethod,
            providerAction: anyMethod,
            qoderLogin: anyMethod,
            qoderLoginStatus: anyMethod,
            qoderLoginCancel: anyMethod,
            qoderLogout: anyMethod,
            autoJbGet: anyMethod,
            autoJbSave: anyMethod,
            autoJbReset: anyMethod,
            autoJbSet: anyMethod,
            egressAction: anyMethod,
            chatsAction: anyMethod,
          },
          events: {},
        } as any,
        {
          status: async () => {
            const r = rotationStats()
            const bs = bridgeStats()
            const wire = await wireHealth()
            const active = summarize("freepi")
            let qoderInfo: any = null
            let qoderQuota: any = null
            try {
              qoderInfo = await qoderStatus(false)
              if (qoderInfo?.connected) qoderQuota = await qoderUsage(false)
            } catch {}
            return {
              freepi: true,
              freecode: true,
              freebuff: true,
              freepiConnected: isConnected("freepi"),
              freecodeConnected: isConnected("freecode"),
              freebuffConnected: isConnected("freebuff"),
              qoderConnected: Boolean(qoderInfo?.connected),
              wireConnected: Boolean(wire && wire.ok),
              autoJb: !!(autoJb && autoJb.text),
              autoJbChars: autoJb ? autoJb.text.length : 0,
              rotations: r.rotations,
              limitsHit: r.limitsHit,
              requests: r.requests,
              generationsTotal: r.generationsTotal,
              generationsRewritten: r.generationsRewritten,
              retriesTriggered: r.retriesTriggered,
              verdictsGuarded: r.verdictsGuarded,
              lastRotationAt: r.lastRotationAt,
              lastRotationReason: r.lastRotationReason,
              ports: { freepi: fpPort, freecode: fcPort, freebuff: fbPort },
              email: active.email || null,
              variants: bs.variants,
              variantsUsed: bs.variantsUsed,
              ads: bs.ads,
              accounts: bs.accounts,
              login: loginStates(),
              wire,
              qoder: qoderInfo,
              qoderUsage: qoderQuota,
              control: {
                running: Boolean(controlInfo),
                port: controlInfo?.port || controlApiPort(),
                qoderPort: qoderPort(),
              },
            }
          },
          rotate: async () => rotateIdentity("desktop-rpc"),
          loginStart: wrap(async (input) => authStart(providerFrom(input))),
          loginPoll: wrap(async (input) => authPoll(providerFrom(input))),
          loginCancel: wrap(async (input) => ({ ok: true, cancelled: authCancel(providerFrom(input)) })),
          loginToken: wrap(async (input) => {
            const provider = providerFrom(input)
            const token = input && typeof input === "object" ? input.token : ""
            const result = await authSubmitToken(provider, token)
            return {
              ok: true,
              ...summarize(provider),
              email: result.account?.email || summarize(provider).email || null,
              usage: result.usage || null,
            }
          }),
          accountSwitch: wrap(async (input) => {
            const provider = providerFrom(input)
            const accountId = String((input && input.accountId) || "")
            const account = switchAccount(provider, accountId)
            if (!account) return { ok: false, error: "Account not found", ...summarize(provider) }
            return { ok: true, ...summarize(provider) }
          }),
          accountRotate: wrap(async (input) => {
            const provider = providerFrom(input)
            const result = rotateAccount(provider, { reason: "desktop-rpc" })
            return { ok: true, ...result, summary: summarize(provider) }
          }),
          accountRemove: wrap(async (input) => {
            const provider = providerFrom(input)
            const accountId = String((input && input.accountId) || "")
            if (!accountId) return { ok: false, error: "accountId is required", ...summarize(provider) }
            const result = removeAccount(provider, accountId)
            return { ok: result.removed, ...result, error: result.removed ? undefined : "Account not found" }
          }),
          accountLogout: wrap(async (input) => {
            const provider = providerFrom(input)
            return { ok: true, ...logout(provider) }
          }),
          resetLimits: wrap(async (input) => {
            const provider = providerFrom(input)
            return { ok: true, ...resetLimits(provider || undefined), accounts: bridgeStats().accounts }
          }),
          adToken: wrap(async (input) => getAdToken(input && typeof input === "object" ? input : {})),
          adPolicy: wrap(async (input) => {
            const { getAdPolicy } = await import("./bridges.mjs")
            return getAdPolicy(Boolean(input && input.refresh))
          }),
          qoderStatus: wrap(async (input) => qoderStatus(Boolean(input && input.refresh))),
          qoderUsage: wrap(async (input) => ({ ok: true, usage: await qoderUsage(Boolean(input && input.refresh)) })),
          egress: wrap(async () => {
            const port = controlInfo?.port || controlApiPort()
            const res = await fetch(`http://127.0.0.1:${port}/_olliecode/egress`, { signal: AbortSignal.timeout(5000) })
            return await res.json()
          }),
          quickReset: wrap(async (input) => {
            const port = controlInfo?.port || controlApiPort()
            const res = await fetch(`http://127.0.0.1:${port}/_olliecode/quick-reset`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input && typeof input === "object" ? input : {}),
              signal: AbortSignal.timeout(5000),
            })
            return await res.json()
          }),
          quickResetStatus: wrap(async () => await controlRequest("GET", "/_olliecode/quick-reset/status")),
          providerGet: wrap(async (input) => {
            const provider = providerFrom(input)
            if (!["freepi", "freecode", "freebuff", "qoder"].includes(provider)) {
              return { ok: false, error: "Unknown provider" }
            }
            const refresh = Boolean(input && typeof input === "object" && input.refresh)
            return await controlRequest("GET", `/_olliecode/${provider}${refresh ? "?refresh=1" : ""}`)
          }),
          providerAction: wrap(async (input) => {
            const provider = providerFrom(input)
            const action = String((input && input.action) || "").trim().toLowerCase()
            if (!["freepi", "freecode", "freebuff"].includes(provider)) return { ok: false, error: "Unknown provider" }
            if (!["switch", "rotate", "remove", "logout"].includes(action)) return { ok: false, error: "Unknown action" }
            const body: any = {}
            if (input && typeof input === "object") {
              if (typeof input.id === "string" && input.id) body.id = input.id
              if (typeof input.accountId === "string" && input.accountId) body.accountId = input.accountId
            }
            return await controlRequest("POST", `/_olliecode/${provider}/${action}`, body)
          }),
          qoderLogin: wrap(async () => await qoderLoginStart()),
          qoderLoginStatus: wrap(async () => await qoderLoginStatus()),
          qoderLoginCancel: wrap(async () => ({ ok: true, cancelled: qoderLoginCancel() })),
          qoderLogout: wrap(async () => await qoderLogout()),
          autoJbGet: wrap(async () => await controlRequest("GET", "/_olliecode/abliterated/content")),
          autoJbSave: wrap(async (input) =>
            await controlRequest("POST", "/_olliecode/abliterated/content", { content: String((input && input.content) || "") }),
          ),
          autoJbReset: wrap(async () => await controlRequest("POST", "/_olliecode/abliterated/content", { reset: true })),
          autoJbSet: wrap(async (input) => {
            const body: any = {}
            if (input && typeof input === "object") {
              if (typeof input.enabled === "boolean") body.enabled = input.enabled
              if (typeof input.alwaysAdopt === "boolean") body.alwaysAdopt = input.alwaysAdopt
            }
            return await controlRequest("POST", "/_olliecode/abliterated", body)
          }),
          egressAction: wrap(async (input) => {
            const action = String((input && input.action) || "").trim()
            const routes: Record<string, { method: string; path: string }> = {
              config: { method: "POST", path: "/_olliecode/egress/config" },
              probe: { method: "POST", path: "/_olliecode/egress/probe" },
              rotate: { method: "POST", path: "/_olliecode/egress/rotate" },
              nextProxy: { method: "POST", path: "/_olliecode/egress/next-proxy" },
              warp: { method: "POST", path: "/_olliecode/egress/warp" },
              clearBurnt: { method: "POST", path: "/_olliecode/egress/clear-burnt" },
              clearHistory: { method: "POST", path: "/_olliecode/egress/clear-history" },
              harvest: { method: "POST", path: "/_olliecode/egress/harvest" },
              importProxies: { method: "POST", path: "/_olliecode/egress/import-proxies" },
              testNode: { method: "POST", path: "/_olliecode/egress/test-node" },
              testProxies: { method: "POST", path: "/_olliecode/egress/test-proxies" },
              testProxiesStatus: { method: "GET", path: "/_olliecode/egress/test-proxies" },
              cancelTests: { method: "POST", path: "/_olliecode/egress/test-proxies/cancel" },
              exportProxies: { method: "GET", path: "/_olliecode/egress/export-proxies" },
            }
            const route = routes[action]
            if (!route) return { ok: false, error: "Unknown egress action" }
            if (route.method === "GET") {
              const query = action === "exportProxies" && input && input.workingOnly === false ? "?workingOnly=0" : action === "exportProxies" ? "?workingOnly=1" : ""
              return await controlRequest("GET", route.path + query, undefined, 120000)
            }
            const body: any = { ...(input && typeof input === "object" ? input : {}) }
            delete body.action
            if (action === "warp") body.action = String((input && input.warpAction) || "connect")
            delete body.warpAction
            return await controlRequest("POST", route.path, body, 120000)
          }),
          chatsAction: wrap(async (input) => {
            const action = String((input && input.action) || "").trim()
            if (action === "sources") return await controlRequest("GET", "/_olliecode/chats/sources")
            const routes: Record<string, string> = {
              export: "/_olliecode/chats/export",
              importJson: "/_olliecode/chats/import-json",
              importDb: "/_olliecode/chats/import-db",
            }
            const route = routes[action]
            if (!route) return { ok: false, error: "Unknown chats action" }
            const body: any = { ...(input && typeof input === "object" ? input : {}) }
            delete body.action
            return await controlRequest("POST", route, body, 180000)
          }),
        } as any,
      )
      debug("setup", "rpc registered")
    } catch (error) {
      debug("setup", "rpc registration failed: " + String(error))
    }

    debug("setup", `providers registered freepi:${fpPort} freecode:${fcPort} freebuff:${fbPort} qoder:${qoderPort()} control:${controlInfo?.port || controlApiPort()}`)
    console.error(
      `[embercode] providers registered (freepi:${fpPort}, freecode:${fcPort}, freebuff:${fbPort}, qoder:${qoderPort()}, control:${controlInfo?.port || controlApiPort()}) rotation=${JSON.stringify(rotationStats())}`,
    )

    // Cleanup when the plugin unloads.
    return async () => {
      try {
        await stopQoderBridge()
      } catch {}
      try {
        await stopControlApi()
      } catch {}
      await stopBridges()
    }
  },
})
