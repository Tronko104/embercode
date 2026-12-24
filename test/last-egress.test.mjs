import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseLastEgress, preferredExit, readLastEgress } from "../lib/last-egress.mjs"

const NOON = Date.parse("2026-12-24T12:00:00Z")
const LATE = Date.parse("2026-12-24T23:50:00Z")
const AFTER_RESET = Date.parse("2026-12-25T00:05:00Z")

test("preferred exit is reused only before the UTC reset and when not exhausted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-last-"))
  const file = path.join(dir, "last-egress.json")
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        ip: "198.51.100.20",
        via: "VPN Gate",
        at: LATE,
        exhausted: false,
        server: { ip: "203.0.113.9", countryCode: "IT" }
      })
    )
    const before = preferredExit(file, LATE + 60_000)
    assert.equal(before.ip, "198.51.100.20")
    assert.equal(before.via, "VPN Gate")
    assert.equal(before.server.ip, "203.0.113.9")
    assert.equal(preferredExit(file, AFTER_RESET), null)

    fs.writeFileSync(file, JSON.stringify({ ip: "198.51.100.20", via: "WARP", at: LATE, exhausted: true }))
    assert.equal(preferredExit(file, NOON), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("last egress validation rejects bad addresses, providers and symlinks", () => {
  assert.equal(parseLastEgress({ ip: "999.1.1.1", via: "WARP", at: NOON }, NOON), null)
  assert.equal(parseLastEgress({ ip: "198.51.100.20", via: "Unknown", at: NOON }, NOON), null)
  assert.equal(parseLastEgress({ ip: "198.51.100.20", via: "WARP", at: "bad" }, NOON), null)
  const ok = parseLastEgress(
    { ip: "198.51.100.20", via: "Riseup", at: NOON, server: { host: "vpn01-par.riseup.net", ip: "not-an-ip" } },
    NOON
  )
  assert.ok(ok)
  assert.deepEqual(ok.server, { host: "vpn01-par.riseup.net" })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-last-link-"))
  try {
    const real = path.join(dir, "real.json")
    const link = path.join(dir, "link.json")
    fs.writeFileSync(real, JSON.stringify({ ip: "198.51.100.20", via: "WARP", at: NOON }))
    fs.symlinkSync(real, link)
    assert.equal(readLastEgress(link, NOON), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
