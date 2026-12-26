import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { createOAuthForwarder } from "../lib/oauth-forward.mjs"
import { HELPER_FILES } from "../lib/launcher-env.mjs"

test("OAuth forwarding validates ports without starting anything", async () => {
  const forwarder = createOAuthForwarder({
    BIN: { ip: "/bin/false", setpriv: "/bin/false" },
    NS: "none",
    NODE_BIN: "/usr/bin/node",
    HELPER_DIR: "/nonexistent",
    UID: 1000,
    GID: 1000
  })
  for (const bad of [0, 80, 1023, 65536, 1.5, "abc", null]) {
    await assert.rejects(() => forwarder.open(bad), /invalid OAuth callback port/)
  }
  assert.equal(forwarder.size, 0)
  assert.equal(forwarder.close(41234), false)
})

test("OAuth forwarding is unavailable without the namespace context", async () => {
  const forwarder = createOAuthForwarder({ BIN: {}, NS: "", NODE_BIN: "", HELPER_DIR: "/nonexistent", UID: 1000, GID: 1000 })
  await assert.rejects(() => forwarder.open(41234), /not available/)
})

test("root helper installs and checks the OAuth forwarding modules", () => {
  for (const name of ["oauth-forward.mjs", "oauth-relay.mjs"]) {
    assert.ok(HELPER_FILES.includes(name), `${name} missing from HELPER_FILES`)
  }
  const install = fs.readFileSync("scripts/install-root-helper.sh", "utf8")
  const match = /^FILES="([^"]+)"/m.exec(install)
  assert.ok(match, "FILES missing from install-root-helper.sh")
  for (const name of ["oauth-forward.mjs", "oauth-relay.mjs"]) {
    assert.ok(match[1].split(/\s+/).includes(name), `${name} missing from install-root-helper.sh FILES`)
  }
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  assert.match(helper, /createOAuthForwarder\(\{ BIN, NS, NODE_BIN, HELPER_DIR, UID, GID \}\)/)
  assert.match(helper, /oauthForward\.closeAll\(\)/)
  assert.match(helper, /userHome,\s*oauthForward,\s*update: updateRunner\.update/)
})

test("the fork build applies the OAuth loopback host-forward patch", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0010-oauth-loopback-host-forward\.patch/)
  assert.match(build, /EmberCode: let the host browser reach a loopback callback listener through the guard/)
  const patch = fs.readFileSync("fork/patches/0010-oauth-loopback-host-forward.patch", "utf8")
  assert.match(patch, /cmd: close \? "oauth-close" : "oauth-forward"/)
  assert.match(patch, /EMBERCODE_CONTROL_SOCK/)
  assert.match(patch, /yield\* Effect\.addFinalizer\(\(\) => guardOAuthForward\(port, true\)\)/)
})
