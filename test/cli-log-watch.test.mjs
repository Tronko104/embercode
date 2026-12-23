import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readLogChunk } from "../lib/cli.mjs"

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
