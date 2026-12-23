import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readLogChunk, isRegionRefusal } from "../lib/cli.mjs"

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
