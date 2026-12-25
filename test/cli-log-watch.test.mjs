import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readLogChunk, isRegionRefusal, quotaRecoveryMessage } from "../lib/cli.mjs"

test("the watchdog restarts from offset 0 when the log is truncated", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-log-"))
  const log = path.join(dir, "opencode.log")
  fs.writeFileSync(log, "old line that is long enough to make the file big\n")
  const first = readLogChunk(log, 0)
  assert.match(first.text, /old line/)
  const offset = first.offset
  assert.ok(offset > 20)
  // Rotate/truncate: the new file is shorter than the old offset.
  fs.writeFileSync(log, "Free usage limit reached\n")
  const second = readLogChunk(log, offset)
  assert.equal(second.offset, fs.statSync(log).size)
  assert.match(second.text, /Free usage limit reached/)
  // No new bytes: empty chunk at the same offset.
  const third = readLogChunk(log, second.offset)
  assert.equal(third.text, "")
  assert.equal(third.offset, second.offset)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("isRegionRefusal catches a country/region refusal but not a usage limit", () => {
  assert.equal(isRegionRefusal('ERROR {"message":"This model is not available in your country."}'), true)
  assert.equal(isRegionRefusal("model unavailable in your region"), true)
  assert.equal(isRegionRefusal('{"error":{"message":"Free usage limit reached"}}'), false)
  assert.equal(isRegionRefusal("the session region layout changed"), false)
})

test("quotaRecoveryMessage claims all-exhausted only with the allLimited flag", () => {
  const proven = quotaRecoveryMessage({ allLimited: true, detail: "every exit tried (25) answered the free limit" })
  assert.match(proven.status, /all available exit IPs have reached the free limit/)
  assert.match(proven.notify, /all exit IPs already answered the free limit/)

  const mixed = quotaRecoveryMessage({ allLimited: false, detail: "2 exits answered the free limit, 3 exits failed with network errors" })
  assert.match(mixed.status, /Some exits failed with network errors; cannot conclude that the free limit covers every IP/)
  assert.match(mixed.notify, /the free limit is not proven for every IP/)
  assert.doesNotMatch(mixed.status, /all available exit IPs have reached/)
})

test("the auto-recovery loop forwards burnCurrent and refuses a probe that answered limit", () => {
  const src = fs.readFileSync("lib/guard-ctx.mjs", "utf8")
  assert.match(src, /rotate: async \(\{ attempt, mode: requestedMode, excludeCountries, probe, burnCurrent \} = \{\}\)/)
  assert.match(src, /burnCurrent: Boolean\(burnCurrent \?\? options\.burnCurrent\)/)
  assert.match(src, /if \(res\.probe && res\.probe\.ok === false\)/)
  assert.match(src, /exhausted: Boolean\(res\?\.exhausted\)/)
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(cli, /if \(rotated\?\.exhausted === true\)/)
  assert.match(cli, /if \(rotated\.probe\?\.ok\) \{\s*found = rotated/)
})

test("createVpnGate skips servers in blocked countries", async () => {
  const { createVpnGate, parseVpnGateCsv } = await import("../lib/vpngate.mjs")
  const make = (host, ip, code) => {
    const cols = new Array(15).fill("")
    cols[0] = host
    cols[1] = ip
    cols[2] = "1000"
    cols[5] = code === "IT" ? "Italy" : "Japan"
    cols[6] = code
    cols[14] = Buffer.from(`client\nremote ${host} 1194\n<ca>\nAAAA\n</ca>\n`).toString("base64")
    return cols.join(",")
  }
  const csv = [make("a", "1.1.1.1", "IT"), make("b", "2.2.2.2", "JP"), make("c", "3.3.3.3", "IT")].join("\n")
  const gate = createVpnGate({ fetchList: async () => csv })
  const batch = await gate.nextBatch(5, ["it"])
  assert.deepEqual(
    batch.map((s) => s.host),
    ["b"],
  )
  // The blocked servers stay available if the blocklist is cleared.
  const rest = await gate.nextBatch(5, [])
  assert.equal(rest.length, 2)
})
