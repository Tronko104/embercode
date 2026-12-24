import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { toolBash } from "../lib/tool-run.mjs"

test("toolBash returns output and exit status", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-bash-test-"))
  try {
    const res = await toolBash(cwd, { command: "echo hi; echo err >&2; exit 3", timeout_sec: 5 })
    assert.equal(res.ok, false)
    assert.match(res.output, /hi/)
    assert.match(res.output, /\[stderr\]\nerr/)
    assert.match(res.output, /\[exit 3\]/)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("toolBash timeout kills the whole process group and closes promptly", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-bash-timeout-test-"))
  let guard = null
  try {
    const started = Date.now()
    const res = await Promise.race([
      toolBash(cwd, {
        command: "(sleep 2; echo alive > heartbeat) & echo $! > child.pid; wait",
        timeout_sec: 1
      }),
      new Promise((resolve) => {
        guard = setTimeout(() => resolve({ hung: true }), 5000)
      })
    ])
    if (guard) clearTimeout(guard)
    assert.equal(res.hung, undefined, "toolBash did not close after the timeout")
    assert.equal(res.ok, false)
    assert.match(res.output, /\[exit .*timeout\]/)
    assert.ok(Date.now() - started < 5000, "toolBash waited for a background child")
    assert.ok(fs.existsSync(path.join(cwd, "child.pid")), "background child should have started")

    // If only bash were killed, the background child would survive and write
    // this file two seconds after the command started.
    await new Promise((resolve) => setTimeout(resolve, 1600))
    assert.equal(fs.existsSync(path.join(cwd, "heartbeat")), false, "background child survived the timeout")
  } finally {
    if (guard) clearTimeout(guard)
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
