import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { safeTempBase, makeRootDir, mountHasNoexec, isNoexecPath, stageVerifiedExecutable } from "../lib/guard-sec.mjs"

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

test("mountHasNoexec detects noexec mounts and uses the longest match", () => {
  const info = [
    "22 1 0:20 / / rw,relatime - ext4 /dev/sda1 rw",
    "23 22 0:21 / /run rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
    "24 22 0:22 / /tmp rw,nosuid,nodev,relatime - tmpfs tmpfs rw",
    "25 22 0:23 / /tmp/exec rw,relatime - tmpfs tmpfs rw"
  ].join("\n")
  assert.equal(mountHasNoexec(info, "/run"), true)
  assert.equal(mountHasNoexec(info, "/run/embercode-guard-x"), true)
  assert.equal(mountHasNoexec(info, "/tmp"), false)
  assert.equal(mountHasNoexec(info, "/tmp/embercode"), false)
  assert.equal(mountHasNoexec(info, "/tmp/exec/sub"), false)
  assert.equal(mountHasNoexec(info, "/var/tmp"), false)
  assert.equal(mountHasNoexec(""), false)
})

test("unreadable mountinfo is treated as unsafe, not as exec", () => {
  assert.equal(isNoexecPath("/run", "/nonexistent/mountinfo"), true)
})

test("stageVerifiedExecutable fails closed for root without a trusted base", () => {
  if (me !== 0) return
  const dir = fs.mkdtempSync(path.join(me === 0 ? "/tmp" : os.tmpdir(), "embercode-src-"))
  const src = path.join(dir, "wgcf")
  fs.writeFileSync(src, "X")
  assert.throws(() => stageVerifiedExecutable(src, { baseDir: null }), /no trusted temp folder/)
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
