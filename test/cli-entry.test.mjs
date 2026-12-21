import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { spawnSync } from "node:child_process"

test("cli.mjs runs cliMain only when executed directly", () => {
  const src = fs.readFileSync(new URL("../lib/cli.mjs", import.meta.url), "utf8")
  assert.match(src, /fileURLToPath\(import\.meta\.url\)/)
  assert.match(src, /await cliMain\(process\.argv\.slice\(2\)\)/)
  // Importing cli.mjs must not run the CLI or start network calls.
  const code = 'import("./lib/cli.mjs").then(() => console.log("imported-ok"))'
  const res = spawnSync(process.execPath, ["-e", code], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 15000 })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.trim(), "imported-ok")
})
