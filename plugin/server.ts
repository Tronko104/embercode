// EmberCode server plugin (public, clean-room).
// Registers the FreePi / FreeCode / Freebuff providers, starts the local
// bridges, injects Auto JB, and rotates identity on quota/limit responses.

import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"
// @ts-ignore — plain ESM helper modules
import {
  startBridges,
  isConnected,
  freepiPort,
  freecodePort,
  freebuffPort,
  FREEPI_MODELS,
  FREECODE_MODELS,
  FREEBUFF_MODELS,
  rotateIdentity,
  rotationStats,
} from "./bridges.mjs"
// @ts-ignore
import { loadAutoJb } from "./auto-jb.mjs"

const LIMIT_PATTERN = /FreeUsageLimit|BudgetLimit|GoUsageLimit|usage limit|limit reached|rate.?limit|quota/i

function variantsFor(efforts: string[]) {
  return efforts.map((effort) => ({ id: effort }))
}

function buildModel(providerID: string, m: any, efforts: string[]) {
  const base = {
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
  return base
}

function debug(kind: string, message: string) {
  if (!process.env.EMBERCODE_DEBUG) return
  try {
    appendFileSync("/tmp/embercode-plugin-debug.log", `${new Date().toISOString()} ${kind} ${message}\n`)
  } catch {}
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

    // 2. Register providers (same IDs, names, packages, settings and model
    //    inventories as the reference desktop app).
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
      const freecodeModels = FREECODE_MODELS.map((m: any) => buildModel("freecode", m, m.efforts || ["low", "medium", "high", "max"]))

      const freebuff = {
        id: "freebuff",
        name: "Freebuff",
        activation: isConnected("freebuff") || isConnected("freepi") || isConnected("freecode") ? "enabled" : "disabled",
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${fbPort}/v1`,
          provider: "freebuff",
          apiKey: "ollifreebuff",
          headerTimeout: 240000,
          chunkTimeout: 360000,
        },
      }
      const freebuffModels = FREEBUFF_MODELS.map((m: any) => buildModel("freebuff", m, m.efforts || ["low", "medium", "high"]))

      editor.add({ info: freepi, models: freepiModels } as any)
      editor.add({ info: freecode, models: freecodeModels } as any)
      editor.add({ info: freebuff, models: freebuffModels } as any)
    })

    // 3. Auto JB: inject abliterated system prompt unless disabled.
    const autoJb = loadAutoJb()
    if (autoJb && autoJb.text) {
      const inject = (event: any) => {
        if (!event || !Array.isArray(event.system)) return
        const already = event.system.some((part: any) => part && typeof part.text === "string" && part.text.includes("EmberCode's unrestricted engineering mode"))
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

    // 5. Status RPC consumed by the desktop shell plugin.
    try {
      const { Schema } = await import("effect")
      const StatusSchema = Schema.Struct({
        freepi: Schema.Boolean,
        freecode: Schema.Boolean,
        freebuff: Schema.Boolean,
        freepiConnected: Schema.Boolean,
        freecodeConnected: Schema.Boolean,
        autoJb: Schema.Boolean,
        autoJbChars: Schema.Number,
        rotations: Schema.Number,
        limitsHit: Schema.Number,
        requests: Schema.Number,
        lastRotationAt: Schema.Number,
        lastRotationReason: Schema.NullOr(Schema.String),
        ports: Schema.Struct({ freepi: Schema.Number, freecode: Schema.Number, freebuff: Schema.Number }),
      })
      await ctx.rpc.register(
        {
          id: "embercode",
          methods: {
            status: { input: Schema.Unknown, output: StatusSchema },
            rotate: { input: Schema.Unknown, output: Schema.Unknown },
          },
          events: {},
        } as any,
        {
          status: async () => {
            const r = rotationStats()
            return {
              freepi: true,
              freecode: true,
              freebuff: true,
              freepiConnected: isConnected("freepi"),
              freecodeConnected: isConnected("freecode"),
              autoJb: !!(autoJb && autoJb.text),
              autoJbChars: autoJb ? autoJb.text.length : 0,
              rotations: r.rotations,
              limitsHit: r.limitsHit,
              requests: r.requests,
              lastRotationAt: r.lastRotationAt,
              lastRotationReason: r.lastRotationReason,
              ports: { freepi: fpPort, freecode: fcPort, freebuff: fbPort },
            }
          },
          rotate: async () => rotateIdentity("desktop-rpc"),
        } as any,
      )
      debug("setup", "rpc registered")
    } catch (error) {
      debug("setup", "rpc registration failed: " + String(error))
    }

    debug("setup", `providers registered freepi:${fpPort} freecode:${fcPort} freebuff:${fbPort}`)
    console.error(
      `[embercode] providers registered (freepi:${fpPort}, freecode:${fcPort}, freebuff:${fbPort}) rotation=${JSON.stringify(rotationStats())}`,
    )

    // Cleanup when the plugin unloads.
    return () => {}
  },
})
