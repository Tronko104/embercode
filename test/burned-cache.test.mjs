import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createBurnedCache, isIpAddress, isHostName } from "../lib/burned-cache.mjs"

test("burned cache stores IPs and hosts and survives a restart on the same UTC day", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-burned-"))
  const file = path.join(dir, "burned-ips.json")
  const noon = Date.parse("2026-12-24T12:00:00Z")
  try {
    const cache = createBurnedCache({ file, now: () => noon })
    assert.equal(cache.isBurned("51.15.9.205"), false)
    cache.markBurned("51.15.9.205", "vpn02-par.riseup.net", "not a value", "1.2.3.999")
    assert.equal(cache.isBurned("51.15.9.205"), true)
    assert.equal(cache.isBurned("VPN02-PAR.riseup.net"), true)
    assert.equal(cache.size, 2)

    const reread = createBurnedCache({ file, now: () => noon + 60_000 })
    assert.equal(reread.isBurned("51.15.9.205"), true)
    assert.equal(reread.isBurned("vpn02-par.riseup.net"), true)
    assert.equal(reread.isBurned("203.0.113.7"), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("burned cache empties after the daily UTC reset", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-burned-reset-"))
  const file = path.join(dir, "burned-ips.json")
  let now = Date.parse("2026-12-24T23:50:00Z")
  try {
    const cache = createBurnedCache({ file, now: () => now })
    cache.markBurned("203.0.113.7", "vpn04-ams.riseup.net")
    assert.equal(cache.isBurned("203.0.113.7"), true)
    now = Date.parse("2026-12-25T00:01:00Z")
    assert.equal(cache.isBurned("203.0.113.7"), false)
    assert.equal(cache.isBurned("vpn04-ams.riseup.net"), false)
    const reread = createBurnedCache({ file, now: () => now })
    assert.equal(reread.isBurned("203.0.113.7"), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("burned cache validates address and host formats", () => {
  assert.equal(isIpAddress("203.0.113.7"), true)
  assert.equal(isIpAddress("2001:db8::1"), true)
  assert.equal(isIpAddress("999.1.1.1"), false)
  assert.equal(isHostName("vpn02-par.riseup.net"), true)
  assert.equal(isHostName("../escape"), false)
})
