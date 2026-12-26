import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HELPER_FILES, HELPER_DIR, checkRootHelper } from "../lib/launcher-env.mjs"

function listFromInstaller() {
  const script = fs.readFileSync("scripts/install-root-helper.sh", "utf8")
  const match = /^FILES="([^"]+)"/m.exec(script)
  assert.ok(match, "FILES missing from scripts/install-root-helper.sh")
  return match[1].split(/\s+/).filter(Boolean)
}

function relativeImports(file) {
  const text = fs.readFileSync(path.join("lib", file), "utf8")
  const imports = new Set()
  const staticRe = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g
  const exportRe = /export\s+[^"']*?\s+from\s+["'](\.[^"']+)["']/g
  for (const re of [staticRe, exportRe]) {
    for (const match of text.matchAll(re)) {
      const target = path.normalize(match[1]).replace(/^\.\//, "")
      imports.add(target)
    }
  }
  return [...imports]
}

function closure(root, baseDir = "lib") {
  const seen = new Set()
  const visit = (name) => {
    if (seen.has(name)) return
    const file = path.join(baseDir, name)
    assert.ok(fs.existsSync(file), `missing module ${name} in ${baseDir}`)
    seen.add(name)
    const text = fs.readFileSync(file, "utf8")
    const staticRe = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g
    const exportRe = /export\s+[^"']*?\s+from\s+["'](\.[^"']+)["']/g
    for (const re of [staticRe, exportRe]) {
      for (const match of text.matchAll(re)) {
        visit(path.normalize(match[1]).replace(/^\.\//, ""))
      }
    }
  }
  visit(root)
  return seen
}

test("root helper FILES and HELPER_FILES list the same complete module set", () => {
  const files = listFromInstaller()
  assert.deepEqual([...files].sort(), [...HELPER_FILES].sort())
  assert.ok(files.includes("quota-search.mjs"))
  for (const name of files) {
    assert.ok(fs.existsSync(path.join("lib", name)), `${name} missing from lib/`)
  }
})

test("every relative import of root-helper, root-net and root-control is installed in the root helper", () => {
  const files = new Set(listFromInstaller())
  for (const entry of ["root-helper.mjs", "root-net.mjs", "root-control.mjs"]) {
    const needed = closure(entry)
    for (const name of needed) {
      assert.ok(files.has(name), `${entry} imports ${name}, but it is missing from the root helper FILES list`)
    }
  }
  // Direct regression check for the 0.5.38 crash on Arch.
  assert.ok(relativeImports("root-control.mjs").includes("quota-search.mjs"))
  assert.ok(files.has("quota-search.mjs"))
})

test("quota-probe imports are present in the installed app folder where the root helper runs it", () => {
  // root-helper.mjs runs quota-probe from ROOT/lib (the user install folder),
  // not from /usr/local/libexec/embercode, so its closure must exist in lib/.
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  assert.match(helper, /PROBE_SCRIPT = path\.join\(ROOT, "lib", "quota-probe\.mjs"\)/)
  const needed = closure("quota-probe.mjs")
  for (const name of needed) {
    assert.ok(fs.existsSync(path.join("lib", name)), `quota-probe import ${name} is missing from lib/`)
  }
})

test("doctor checks every required root helper module, not only the folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-helper-check-"))
  try {
    const empty = checkRootHelper(dir)
    assert.equal(empty.ok, false)
    assert.ok(empty.problems.some((p) => p.endsWith("quota-search.mjs is missing")))
    assert.match(HELPER_DIR, /embercode$/)
    const doctor = fs.readFileSync("lib/launcher-doctor.mjs", "utf8")
    assert.match(doctor, /const helper = checkRootHelper\(\)/)
    assert.match(doctor, /root helper modules/)
    assert.match(doctor, /for \(const problem of helper\.problems\)/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("install-root-helper writes a version marker and removes stale modules", () => {
  const script = fs.readFileSync("scripts/install-root-helper.sh", "utf8")
  assert.match(script, /quota-search\.mjs/)
  assert.match(script, /VERSION=.*VERSION/)
  assert.match(script, /mv -f "\$tmp" "\$DEST\/\.version"/)
  assert.match(script, /Remove stale helper modules/)
  assert.match(script, /rm -f "\$f"/)
  const online = fs.readFileSync("scripts/install-online.sh", "utf8")
  assert.match(online, /\$SUDO "\$DEST\/scripts\/install-root-helper\.sh"/)
})
