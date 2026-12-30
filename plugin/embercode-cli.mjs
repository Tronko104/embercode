#!/usr/bin/env node
// EmberCode CLI — provider sign-in, account stacks, rotation and ad tokens.
// Run through the `embercode` launcher or directly with node.

import { spawn } from "node:child_process"
import {
  PROVIDERS,
  activeAccount,
  logout,
  removeAccount,
  resetLimits,
  rotateAccount,
  summarize,
  switchAccount,
} from "./account-store.mjs"
import { authCancel, authPoll, authStart, authSubmitToken } from "./auth.mjs"
import { bridgeStats, getAdToken, rotateIdentity } from "./bridges.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parse(args) {
  const options = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--json") options.json = true
    else if (arg === "--no-open") options.noOpen = true
    else if (arg === "--refresh") options.refresh = true
    else if (arg === "--token") options.token = args[++i] || ""
    else if (arg.startsWith("--token=")) options.token = arg.slice("--token=".length)
    else if (arg === "--help" || arg === "-h") options.help = true
    else positional.push(arg)
  }
  return { options, positional, command: positional[0] || "help", rest: positional.slice(1) }
}

function checkProvider(provider) {
  if (!PROVIDERS.includes(provider)) {
    console.error(`Unknown provider "${provider || ""}". Use one of: ${PROVIDERS.join(", ")}`)
    process.exit(2)
  }
  return provider
}

function openUrl(url) {
  if (!url || process.env.EMBERCODE_NO_BROWSER === "1") return
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return
  try {
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" })
    child.unref()
  } catch {}
}

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n")
}

function statusObject() {
  const stats = bridgeStats()
  return {
    providers: {
      freepi: summarize("freepi"),
      freecode: summarize("freecode"),
      freebuff: summarize("freebuff"),
    },
    rotation: {
      rotations: stats.rotations,
      limitsHit: stats.limitsHit,
      requests: stats.requests,
      generationsRewritten: stats.generationsRewritten,
      retriesTriggered: stats.retriesTriggered,
      lastRotationAt: stats.lastRotationAt,
      lastRotationReason: stats.lastRotationReason,
    },
    promptVariants: stats.variants,
    variantsUsed: stats.variantsUsed,
    ads: stats.ads,
  }
}

async function cmdStatus(options) {
  const data = statusObject()
  if (options.json) return printJson(data)
  console.log("EmberCode status")
  for (const provider of PROVIDERS) {
    const s = data.providers[provider]
    const active = s.accounts.find((a) => a.active)
    console.log(
      `  ${provider.padEnd(8)} ${s.connected ? "connected" : "not signed in"}  accounts=${s.stackCount}` +
        (active ? `  active=${active.email || active.handle || active.label}` : ""),
    )
  }
  console.log(`  prompts  ${data.rotation.generationsRewritten} rewritten · ${data.rotation.retriesTriggered} retries · variants ${data.promptVariants.join(", ")}`)
  console.log(`  rotation ${data.rotation.rotations} rotations · ${data.rotation.limitsHit} limits seen`)
}

async function cmdAccounts(options, rest) {
  const provider = rest[0] ? checkProvider(rest[0]) : null
  const list = provider ? [provider] : PROVIDERS
  const data = Object.fromEntries(list.map((p) => [p, summarize(p)]))
  if (options.json) return printJson(data)
  for (const p of list) {
    const s = data[p]
    console.log(`${p}: ${s.connected ? `connected (${s.stackCount})` : "not signed in"}`)
    for (const a of s.accounts) {
      console.log(
        `  ${a.active ? "*" : " "} ${a.id}  ${a.email || a.handle || a.label || ""}` +
          `${a.limited ? "  [limited]" : ""}${a.authType ? `  [${a.authType}]` : ""}`,
      )
    }
  }
}

async function cmdLogin(options, rest) {
  const provider = checkProvider(rest[0])
  if (options.token) {
    const result = await authSubmitToken(provider, options.token)
    if (options.json) return printJson({ ok: true, provider, ...summarize(provider), usage: result.usage || null })
    console.log(`Signed in to ${provider}: ${result.account?.email || result.account?.label || result.account?.id}`)
    return
  }
  const started = await authStart(provider)
  if (!started.ok || started.status !== "waiting") {
    if (options.json) return printJson(started)
    console.log(`Login status: ${started.status || "unknown"}`)
    return
  }
  if (options.json) {
    printJson(started)
  } else {
    console.log(`Sign in to ${provider}:`)
    console.log(`  URL:  ${started.loginUrl}`)
    if (started.userCode) console.log(`  Code: ${started.userCode}`)
    console.log("Waiting for authorization... (Ctrl+C to cancel)")
  }
  if (!options.noOpen) openUrl(started.loginUrl)
  const interval = Math.max(1, Math.min(10, Number(started.intervalSeconds) || 4))
  const deadline = started.expiresAt ? Date.parse(started.expiresAt) : Date.now() + 900000
  let delay = interval
  try {
    for (;;) {
      await sleep(delay * 1000)
      const result = await authPoll(provider)
      if (result.status === "waiting") {
        delay = result.slowDown ? Math.min(15, delay + 2) : interval
        if (options.json && !options.quiet) console.error("waiting")
        continue
      }
      if (options.json) {
        printJson(result)
      } else if (result.status === "connected") {
        console.log(`Signed in to ${provider}: ${result.email || "(connected)"}`)
      } else if (result.status === "denied") {
        console.error(`Sign-in denied: ${result.error || "access denied"}`)
      } else {
        console.error(`Sign-in ${result.status}`)
      }
      if (result.status !== "connected") process.exitCode = 1
      return
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    authCancel(provider)
  }
}

function cmdUse(options, rest) {
  const provider = checkProvider(rest[0])
  const accountId = rest[1]
  if (!accountId) {
    console.error(`Usage: embercode use <provider> <accountId>`)
    process.exit(2)
  }
  const account = switchAccount(provider, accountId)
  if (!account) {
    console.error(`Account not found: ${accountId}`)
    process.exit(1)
  }
  if (options.json) return printJson({ ok: true, ...summarize(provider) })
  console.log(`Active ${provider} account: ${account.email || account.handle || account.label || account.id}`)
}

function cmdRotateAccount(options, rest) {
  const provider = checkProvider(rest[0])
  const result = rotateAccount(provider, { reason: "cli" })
  if (options.json) return printJson(result)
  if (!result.rotated) {
    console.error("No other ready account in the stack")
    process.exitCode = 1
    return
  }
  console.log(`Rotated ${provider}: ${result.from?.email || result.from?.label || result.from?.id || "?"} -> ${result.to?.email || result.to?.label || result.to?.id || "?"}`)
}

function cmdRotate(options) {
  const fp = rotateIdentity("cli")
  if (options.json) return printJson({ ok: true, ...fp })
  console.log(`Identity rotated: ${fp.clientLabel} (${fp.profile})`)
}

function cmdLogout(options, rest) {
  const provider = checkProvider(rest[0])
  const result = logout(provider)
  if (options.json) return printJson({ ok: true, ...result })
  console.log(`Logged out of ${provider}`)
}

function cmdResetLimits(options, rest) {
  const provider = rest[0] ? checkProvider(rest[0]) : undefined
  const result = resetLimits(provider)
  if (options.json) return printJson(result)
  console.log(`Cleared ${result.cleared} limited account flag(s)`)
}

function cmdRemove(options, rest) {
  const provider = checkProvider(rest[0])
  const accountId = rest[1]
  if (!accountId) {
    console.error("Usage: embercode remove <provider> <accountId>")
    process.exit(2)
  }
  const result = removeAccount(provider, accountId)
  if (options.json) return printJson({ ok: result.removed, ...result })
  console.log(result.removed ? `Removed ${accountId}` : `Account not found: ${accountId}`)
  if (!result.removed) process.exitCode = 1
}

async function cmdAdToken(options) {
  const result = await getAdToken({ refresh: Boolean(options.refresh) })
  if (options.json) return printJson(result)
  if (!result.ok) {
    console.error(`Ad token unavailable: ${result.error}`)
    process.exitCode = 1
    return
  }
  console.log(`Ad token: ${result.tokenPreview} (cached=${Boolean(result.cached)})`)
  if (result.impUrl) console.log(`Impression URL: ${result.impUrl}`)
}

function help() {
  console.log(`EmberCode — Linux port of the oobliterated limit-avoidance layer

Usage:
  embercode                      Launch the desktop app (starts OpenCodeWire)
  embercode login <provider>     Sign in (freepi | freecode | freebuff)
      [--token <token>]          Submit a FreePi API key/JWT or Freebuff token
  embercode status [--json]      Show bridges, account stacks and rotation state
  embercode accounts [provider]  List saved accounts
  embercode use <provider> <id>  Switch the active account
  embercode rotate-account <p>   Move to the next ready account
  embercode remove <p> <id>      Remove an account
  embercode logout <provider>    Remove all saved accounts for a provider
  embercode reset-limits [p]     Clear limited flags on saved accounts
  embercode rotate               Rotate fingerprint + OpenCodeWire epoch
  embercode ad-token [--refresh] Fetch the Freebuff ad policy / offer token
  embercode help                 Show this message
`)
}

async function main() {
  const { options, command, rest } = parse(process.argv.slice(2))
  if (options.help || command === "help") return help()
  if (command === "status") return cmdStatus(options)
  if (command === "accounts") return cmdAccounts(options, rest)
  if (command === "login") return cmdLogin(options, rest)
  if (command === "use" || command === "switch") return cmdUse(options, rest)
  if (command === "rotate-account" || command === "account-rotate") return cmdRotateAccount(options, rest)
  if (command === "rotate") return cmdRotate(options)
  if (command === "logout") return cmdLogout(options, rest)
  if (command === "reset-limits") return cmdResetLimits(options, rest)
  if (command === "remove") return cmdRemove(options, rest)
  if (command === "ad-token") return cmdAdToken(options)
  console.error(`Unknown command: ${command}`)
  help()
  process.exitCode = 2
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
