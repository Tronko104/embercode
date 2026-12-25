import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

function readPatch(name) {
  return fs.readFileSync(`fork/patches/${name}`, "utf8")
}

test("fork updater uses an Effect 4 API and never calls catchAll", () => {
  const patch = readPatch("0006-update-ready.patch")
  assert.match(patch, /function releaseReady\(version: string\)/)
  assert.match(patch, /embercode-linux-x64/)
  assert.match(patch, /embercode-linux-x64\.sha256/)
  assert.match(patch, /archive\/refs\/tags\/v\$\{version\}\.tar\.gz/)
  assert.match(patch, /Effect\.orElseSucceed\(\(\) => false\)/)
  const files = fs.readdirSync("fork/patches").filter((name) => name.endsWith(".patch"))
  for (const name of files) {
    assert.doesNotMatch(readPatch(name), /Effect\.catchAll\b/, `${name} must not use catchAll`)
  }
})

test("the startup check and manual /update both gate on a ready release", () => {
  const ready = readPatch("0006-update-ready.patch")
  const polish = readPatch("0011-embercode-polish.patch")
  assert.match(ready, /releaseReady\(version\)/)
  assert.match(polish, /releaseReady\(version\)/)
  assert.match(ready, /action: "release-not-ready"/)
  const fork = readPatch("0001-embercode-fork.patch")
  assert.match(fork, /Tronko104\/embercode\/main\/VERSION/)
  assert.match(fork, /per installare EmberCode v\$\{state\.version\}/)
  assert.match(fork, /archive\/refs\/tags\/v\$\{version\}\.tar\.gz/)
})

test("the update banner gets enough width and the build applies the patch", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0013-update-banner-width\.patch/)
  assert.match(build, /Math\.min\(56, dimensions\(\)\.width - 2\)/)
  const banner = readPatch("0013-update-banner-width.patch")
  assert.match(banner, /UpdateNotification width=\{Math\.max\(logoWidth\(\), Math\.min\(56, dimensions\(\)\.width - 2\)\)\}/)
})

test("the main menu update notice says a new EmberCode version is available and points to /update", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0015-embercode-update-notice\.patch/)
  assert.match(build, /Nuova versione di EmberCode v/)
  const notice = readPatch("0015-embercode-update-notice.patch")
  assert.match(notice, /Nuova versione di EmberCode v\$\{state\.version\} disponibile,/)
  assert.ok(notice.includes('"/update"'))
  assert.ok(notice.includes('" per installare"'))
  assert.match(notice, /flexDirection="column"/)
})

test("the fork updater uses the host guard update path and never blocks on sudo askpass", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0020-embercode-update-host\.patch/)
  assert.ok(build.indexOf("0020-embercode-update-host.patch") < build.indexOf('ARCH="$(uname -m)"'))
  const patch = readPatch("0020-embercode-update-host.patch")
  assert.match(patch, /update-host\.mjs/)
  assert.match(patch, /"latest"/)
  assert.match(patch, /"ready"/)
  assert.match(patch, /client" apply/)
  assert.match(patch, /const hasHostUpdateClient = Effect\.fnUntraced\(function\* \(\)/)
  assert.match(patch, /codeload\.github\.com/)
  assert.match(patch, /could not download EmberCode v/)
  assert.match(patch, /EmberCode was not changed/)
  assert.match(patch, /DNS lookup failed \(cannot resolve GitHub\)/)
  assert.match(patch, /sudo -n true/)
  assert.match(patch, /wrapMode="word"/)
  const added = patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n")
  assert.doesNotMatch(added, /SUDO_ASKPASS|sudo -A|EMBERCODE_ASKPASS/)
})
