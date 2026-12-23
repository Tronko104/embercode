import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  SAFE_PATH,
  INNER_SCRIPT,
  innerScriptArgs,
  isTrustedRegularFile,
  passwdHome,
  resolveTrustedBin,
  sha256File,
  stageVerifiedExecutable,
  validatePrivateUserDir
} from "../lib/guard-sec.mjs"

const me = typeof process.getuid === "function" ? process.getuid() : 0

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "embercode-sec-"))
}

test("isTrustedRegularFile checks owner, type and write bits", () => {
  const dir = tmp()
  const file = path.join(dir, "bin")
  fs.writeFileSync(file, "x")
  fs.chmodSync(file, 0o755)
  assert.equal(isTrustedRegularFile(file, me), true)
  assert.equal(isTrustedRegularFile(file, me + 1), false)
  fs.chmodSync(file, 0o775)
  assert.equal(isTrustedRegularFile(file, me), false)
  fs.chmodSync(file, 0o757)
  assert.equal(isTrustedRegularFile(file, me), false)
  assert.equal(isTrustedRegularFile(dir, me), false)
  assert.equal(isTrustedRegularFile(path.join(dir, "missing"), me), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("resolveTrustedBin ignores writable copies and only accepts trusted system folders", () => {
  const dir = tmp()
  const evil = path.join(dir, "evil")
  const good = path.join(dir, "good")
  fs.mkdirSync(evil)
  fs.mkdirSync(good)
  fs.writeFileSync(path.join(evil, "ip"), "#!/bin/sh\necho evil\n")
  fs.chmodSync(path.join(evil, "ip"), 0o775)
  fs.writeFileSync(path.join(good, "ip"), "#!/bin/sh\necho good\n")
  fs.chmodSync(path.join(good, "ip"), 0o755)
  const found = resolveTrustedBin("ip", { dirs: [evil, good], expectedUid: me })
  assert.equal(found, path.join(good, "ip"))
  assert.equal(resolveTrustedBin("ip", { dirs: [evil], expectedUid: me }), null)
  assert.equal(resolveTrustedBin("../ip", { dirs: [good], expectedUid: me }), null)
  assert.equal(resolveTrustedBin("ip", { dirs: [good], expectedUid: me + 1 }), null)
  assert.ok(SAFE_PATH.split(":").every((d) => path.isAbsolute(d) && !d.includes("$")))
  fs.rmSync(dir, { recursive: true, force: true })
})

test("passwdHome reads the home from the passwd file", () => {
  const dir = tmp()
  const passwd = path.join(dir, "passwd")
  fs.writeFileSync(
    passwd,
    "root:x:0:0:root:/root:/bin/bash\ntronko:x:1000:1000::/home/tronko:/bin/bash\nbad:x:1001:1001\n"
  )
  assert.equal(passwdHome(0, passwd), "/root")
  assert.equal(passwdHome(1000, passwd), "/home/tronko")
  assert.equal(passwdHome(1001, passwd), null)
  assert.equal(passwdHome(4242, passwd), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("validatePrivateUserDir rejects open, wrong-owner, symlink and missing folders", () => {
  const root = tmp()
  const dir = path.join(root, "data")
  fs.mkdirSync(dir, { mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  assert.equal(validatePrivateUserDir(dir, me).ok, true)
  assert.equal(validatePrivateUserDir(dir, me + 1).ok, false)
  fs.chmodSync(dir, 0o755)
  assert.equal(validatePrivateUserDir(dir, me).ok, false)
  fs.chmodSync(dir, 0o700)
  const link = path.join(root, "link")
  fs.symlinkSync(dir, link)
  assert.equal(validatePrivateUserDir(link, me).ok, false)
  assert.equal(validatePrivateUserDir(path.join(root, "missing"), me).ok, false)
  assert.equal(validatePrivateUserDir("relative/dir", me).ok, false)
  const file = path.join(root, "file")
  fs.writeFileSync(file, "x")
  fs.chmodSync(file, 0o700)
  assert.equal(validatePrivateUserDir(file, me).ok, false)
  fs.rmSync(root, { recursive: true, force: true })
})

test("inner script is static and receives paths as arguments", () => {
  const payload = '$(touch /tmp/pwned) `id` " ; rm -rf /'
  const args = innerScriptArgs({
    mount: "/usr/bin/mount",
    resolv: `/run/embercode-guard-x/guard-resolv.conf${payload}`,
    uid: 1000,
    gid: 1000,
    setpriv: "/usr/bin/setpriv",
    node: "/usr/bin/node",
    cli: "/home/tronko/embercode/lib/cli.mjs",
    cliArgs: ["run", "hi"]
  })
  assert.equal(args[0], INNER_SCRIPT)
  assert.equal(args[1], "embercode-child")
  assert.equal(INNER_SCRIPT.includes(payload), false)
  assert.equal(INNER_SCRIPT.includes("$("), false)
  assert.equal(INNER_SCRIPT.includes("`"), false)
  assert.ok(args.includes(`/run/embercode-guard-x/guard-resolv.conf${payload}`))
  assert.equal(INNER_SCRIPT.includes("chown"), false)
  // make-rprivate must fail closed, before resolv.conf is touched.
  assert.ok(INNER_SCRIPT.includes('"$mount_bin" --make-rprivate /\n'))
  assert.equal(INNER_SCRIPT.includes("make-rprivate / 2>/dev/null"), false)
  assert.equal(INNER_SCRIPT.includes("make-rprivate / ||"), false)
  assert.ok(INNER_SCRIPT.indexOf("make-rprivate") < INNER_SCRIPT.indexOf("rm -f -- \"$resolv\""))
  assert.ok(args.indexOf("run") > args.indexOf("/home/tronko/embercode/lib/cli.mjs"))
  if (spawnSync("bash", ["-n", "-c", INNER_SCRIPT]).error === undefined) {
    const check = spawnSync("bash", ["-n", "-c", INNER_SCRIPT], { encoding: "utf8" })
    assert.equal(check.status, 0, check.stderr)
  }
})

test("stageVerifiedExecutable runs the verified copy even if the source is swapped", () => {
  const dir = tmp()
  const src = path.join(dir, "wgcf")
  fs.writeFileSync(src, "ORIGINAL")
  const expected = sha256File(src)
  const staged = stageVerifiedExecutable(src, {
    verify: (file) => {
      assert.equal(sha256File(file), expected)
    }
  })
  // Swap the user-writable source after staging.
  fs.writeFileSync(src, "TAMPERED")
  assert.equal(fs.readFileSync(staged.path, "utf8"), "ORIGINAL")
  const stat = fs.lstatSync(path.dirname(staged.path))
  assert.equal(stat.mode & 0o777, 0o700)
  assert.equal(isTrustedRegularFile(staged.path, me), true)
  staged.cleanup()
  assert.equal(fs.existsSync(staged.path), false)

  // A bad binary is rejected and leaves nothing behind.
  assert.throws(
    () =>
      stageVerifiedExecutable(src, {
        verify: () => {
          throw new Error("checksum mismatch")
        }
      }),
    /checksum mismatch/
  )

  // Symlinks are never followed when staging.
  const link = path.join(dir, "link")
  fs.symlinkSync(src, link)
  assert.throws(() => stageVerifiedExecutable(link), /cannot open/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("root helper never builds root commands from user values", () => {
  const read = (name) => fs.readFileSync(new URL(`../lib/${name}`, import.meta.url), "utf8")
  const helper = read("root-helper.mjs")
  const netOps = read("root-net.mjs")
  const control = read("root-control.mjs")
  for (const source of [helper, netOps, control]) {
    assert.equal(source.includes("EMBERCODE_USER_PATH"), false)
    assert.equal(source.includes("${JSON.stringify"), false)
  }
  assert.equal(helper.includes("chownSync(socketDir"), false)
  assert.equal(helper.includes("mkdirSync(socketDir"), false)
  assert.equal(control.includes("chownSync(socketDir"), false)
  assert.equal(control.includes("mkdirSync(socketDir"), false)
  assert.equal(netOps.includes('path.join(ROOT, "lib", "egress-check.mjs")'), false)
  assert.match(helper, /isTrustedRegularFile\(process\.execPath\)/)
  assert.match(helper, /from "\.\/guard-sec\.mjs"/)
  assert.match(netOps, /stageVerifiedExecutable\(WGCF/)
  assert.match(netOps, /EGRESS_CHECK/)
})
