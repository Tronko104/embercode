import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import { createNetOps } from "../lib/root-net.mjs"
import { startGatewayProxy, forkConfig } from "../lib/gateway-proxy.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"

test("ensureLoopback brings lo up inside the network namespace", () => {
  const calls = []
  const ctx = {
    sh: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { status: 0, stdout: "", stderr: "" }
    },
    BIN: {},
    NS: "emb-test",
    IFACE: "embiface",
    UID: 1000,
    GID: 1000,
    NODE_BIN: "/usr/bin/node",
    EGRESS_CHECK: "/x/egress-check.mjs",
    WGCF: "/x/wgcf",
    WORK_BASE: "/tmp/embercode-test",
    TMP_BASE: "/tmp",
    OPENVPN: null
  }
  const ops = createNetOps(ctx)
  assert.equal(typeof ops.ensureLoopback, "function")
  ops.ensureLoopback()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, "ip")
  assert.deepEqual(calls[0].args, ["netns", "exec", "emb-test", "ip", "link", "set", "lo", "up"])
})

test("root helper brings lo up after creating the namespace and before starting the CLI", () => {
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  const add = helper.indexOf('sh("ip", ["netns", "add", NS])')
  const loopback = helper.indexOf("ensureLoopback()", add)
  const spawnChild = helper.indexOf('["netns", "exec", NS, BIN.unshare', loopback)
  assert.ok(add > 0, "netns add missing")
  assert.ok(loopback > add, "ensureLoopback() must be called after ip netns add")
  assert.ok(spawnChild > loopback, "ensureLoopback() must be called before the CLI starts")
  assert.match(helper, /const \{ cleanupNamespace, ensureLoopback, freshTunnel, freshGateTunnel, freshTorTunnel, freshRiseupTunnel, checkTunnel \} = netOps/)
  assert.match(helper, /const \{ isBurned, markBurned \} = netOps/)
})

test("gateway proxy reports a clear error when loopback is unavailable (EADDRNOTAVAIL)", async () => {
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false }
  await assert.rejects(
    () => startGatewayProxy({ config, cwd: "/tmp", models: [], host: "192.0.2.1", port: 0 }),
    (err) => {
      assert.equal(err.code, "EADDRNOTAVAIL")
      assert.match(err.message, /gateway proxy cannot listen/)
      assert.match(err.message, /loopback interface 'lo' is down/)
      assert.equal(err.stack?.includes("UVException"), false)
      return true
    }
  )
  const source = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(source, /cannot start the local gateway proxy/)
  assert.match(source, /OPENCODE_CONFIG_CONTENT: JSON\.stringify\(configContent\)/)
  assert.match(source, /forkConfig\(\{ port: proxy\.port, model: config\.model, models, instructions: addons\.instructions \}\)/)
})

test("fork provider URL uses the proxy loopback address and actual port", async () => {
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, rotateOnLimit: false }
  const proxy = await startGatewayProxy({ config, cwd: "/tmp", models: [{ id: "m", name: "M" }] })
  try {
    const content = forkConfig({ port: proxy.port, model: "m", models: [{ id: "m", name: "M" }] })
    assert.equal(content.providers.embercode.settings.baseURL, `http://127.0.0.1:${proxy.port}/v1`)
    assert.equal(content.model, "embercode/m")
    const res = await fetch(`${content.providers.embercode.settings.baseURL}/models`)
    assert.equal(res.status, 200)
  } finally {
    await proxy.close()
  }
})

test("real network namespace: lo down fails with clear error, lo up lets the proxy listen", (t) => {
  const probe = spawnSync("unshare", ["-rn", "true"], { encoding: "utf8" })
  if (probe.error || probe.status !== 0) {
    t.skip("unshare -rn is not available here")
    return
  }
  const mod = pathToFileURL(path.resolve("lib/gateway-proxy.mjs")).href
  const configMod = pathToFileURL(path.resolve("lib/config.mjs")).href
  const script = `
    import { startGatewayProxy } from ${JSON.stringify(mod)}
    import { DEFAULT_CONFIG } from ${JSON.stringify(configMod)}
    import { spawnSync } from "node:child_process"
    const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, rotateOnLimit: false }
    let down = "NO_ERROR"
    try {
      const p = await startGatewayProxy({ config, cwd: "/tmp", models: [{ id: "m", name: "M" }] })
      await p.close()
    } catch (err) {
      down = err.code + "|" + err.message
    }
    console.log("DOWN=" + down)
    const up = spawnSync("ip", ["link", "set", "lo", "up"], { encoding: "utf8" })
    if (up.status !== 0) { console.log("IP_FAIL=" + (up.stderr || up.stdout)); process.exit(0) }
    const proxy = await startGatewayProxy({ config, cwd: "/tmp", models: [{ id: "m", name: "M" }] })
    const res = await fetch("http://127.0.0.1:" + proxy.port + "/v1/models")
    const body = await res.json()
    console.log("UP=" + res.status + ":" + body.data[0].id)
    await proxy.close()
  `
  const res = spawnSync("unshare", ["-rn", process.execPath, "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30000
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /DOWN=EADDRNOTAVAIL\|gateway proxy cannot listen on 127\.0\.0\.1:0: the loopback interface 'lo' is down in the network namespace/)
  assert.match(res.stdout, /UP=200:m/)
})

test("the launcher uses sudo non-interactively for the guard helper", () => {
  const launcher = fs.readFileSync("lib/launcher.mjs", "utf8")
  assert.ok(launcher.includes('spawnSync("sudo", ["-n", "true"]'))
  assert.ok(launcher.includes('spawn("sudo", ["-n", "env"'))
  assert.match(launcher, /sudo credentials are not cached for non-interactive use/)
})

test("Ctrl+C semantics: helper and CLI do not duplicate or abort the running TUI", () => {
  const launcher = fs.readFileSync("lib/launcher.mjs", "utf8")
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  // Launcher waits for the helper; exit 130 after a normal TUI quit is not a guard failure.
  assert.match(launcher, /process\.on\("SIGINT", ignoreSigint\)/)
  assert.match(launcher, /if \(res\.signal === "SIGINT" \|\| res\.status === 130\) process\.exit\(130\)/)
  assert.match(launcher, /if \(res\.status === 10\) \{/)
  assert.ok(!launcher.includes('res.status !== 0) {\n    process.stderr.write(`embercode: network guard did not start'))
  // Helper: Ctrl+C before the UI is ready aborts startup with exit 130; after that the TUI owns it.
  assert.match(helper, /function fail\(message, code = 10\)/)
  assert.match(helper, /process\.on\("SIGINT", async \(\) => \{/)
  assert.match(helper, /if \(!child\) \{\n    await stop\(`SIGINT during guard startup/)
  assert.match(helper, /if \(uiReady\) \{/)
  assert.match(helper, /CLI started but the TUI has not reported ready yet/)
  assert.match(helper, /process\.on\("SIGHUP", async \(\) => \{/)
  assert.match(helper, /network guard startup interrupted/)
  assert.match(helper, /network guard interrupted, closing the tunnel/)
  assert.match(helper, /network guard failed, not starting anything/)
  // CLI must not exit on Ctrl+C or forward a second SIGINT to the TUI.
  assert.match(cli, /process\.on\("SIGINT", \(\) => \{\}\)/)
  assert.ok(!cli.includes('forward("SIGINT")'))
})
