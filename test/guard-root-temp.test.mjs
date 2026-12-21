import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { safeTempBase, makeRootDir } from "../lib/guard-sec.mjs"

const me = typeof process.getuid === "function" ? process.getuid() : 0

test("root temp folders come from a fixed trusted base, not TMPDIR", () => {
  const base = safeTempBase()
  assert.ok(base && path.isAbsolute(base))
  assert.ok(["/run", "/var/tmp", "/tmp"].includes(base))
  const saved = process.env.TMPDIR
  process.env.TMPDIR = "/home/tronko/evil"
  try {
    assert.equal(safeTempBase(), base)
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
  }
  // Root can write in /run; a normal user (like CI) uses its own temp folder.
  const writable = me === 0 ? base : os.tmpdir()
  const dir = makeRootDir("embercode-test-", 0o711, writable, me)
  const stat = fs.lstatSync(dir)
  assert.equal(stat.isDirectory(), true)
  assert.equal(stat.mode & 0o777, 0o711)
  assert.equal(stat.uid, me)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("resolv.conf and control socket are created in root-owned folders", () => {
  const read = (name) => fs.readFileSync(new URL(`../lib/${name}`, import.meta.url), "utf8")
  const helper = read("root-helper.mjs")
  const control = read("root-control.mjs")
  assert.match(helper, /makeRootDir\("embercode-guard-"/)
  assert.match(helper, /makeRootDir\("embercode-ctl-", 0o711/)
  assert.match(helper, /resolv: path\.join\(WORK_BASE, "guard-resolv\.conf"\)/)
  assert.equal(helper.includes('path.join(HOME, "guard-resolv.conf")'), false)
  assert.equal(helper.includes("socketDir = HOME"), false)
  assert.equal(control.includes("mkdirSync(socketDir"), false)
  assert.equal(control.includes("chownSync(socketDir"), false)
})
