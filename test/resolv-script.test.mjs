import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { INNER_SCRIPT } from "../lib/guard-sec.mjs"

test("the inner script writes resolv.conf with real newlines", () => {
  const line = INNER_SCRIPT.split("\n").find((l) => l.startsWith("printf "))
  assert.ok(line, "printf line present")
  const res = spawnSync("bash", ["-c", line.replace("> \"$resolv\"", "")], { encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, "nameserver 1.1.1.1\nnameserver 1.0.0.1\n")
  assert.ok(INNER_SCRIPT.includes('chmod 644 "$resolv"'), "resolv.conf must be readable by the unprivileged CLI")
})
