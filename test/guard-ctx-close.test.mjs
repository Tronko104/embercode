import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { guardFromEnv } from "../lib/guard-ctx.mjs"

test("requestControl resolves at once when the guard closes without a newline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctx-"))
  const sock = path.join(dir, "guard.sock")
  const server = net.createServer((conn) => {
    conn.once("data", () => conn.destroy())
  })
  await new Promise((resolve) => server.listen(sock, resolve))
  const saved = { ...process.env }
  process.env.EMBERCODE_IN_GUARD = "1"
  process.env.EMBERCODE_CONTROL_SOCK = sock
  process.env.EMBERCODE_CONTROL_TOKEN = "token"
  process.env.EMBERCODE_GATE_AVAILABLE = "0"
  process.env.EMBERCODE_HOST_IPS = "203.0.113.9"
  try {
    const guard = guardFromEnv()
    const started = Date.now()
    const res = await guard.rotate({ attempt: 1, mode: "warp" })
    assert.equal(res.ok, false)
    assert.match(res.error, /guard closed connection/)
    assert.ok(Date.now() - started < 3000, "must not wait for the 150s timeout")
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
