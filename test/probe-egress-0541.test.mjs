import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { probeGatewayQuota } from "../lib/provider.mjs"
import { newIdentity } from "../lib/identity.mjs"
import { egressIpv4 } from "../lib/warp.mjs"
import { createNetOps } from "../lib/root-net.mjs"
import { createControlServer } from "../lib/root-control.mjs"

function sseResponse(chunks) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  )
}

function script(file, body) {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return file
}

function gateCsv(host, ip) {
  const cols = new Array(15).fill("")
  cols[0] = host
  cols[1] = ip
  cols[2] = "1000"
  cols[5] = "Germany"
  cols[6] = "DE"
  cols[14] = Buffer.from(`client\nremote ${host} 1194\n<ca>\nAAAA\n</ca>\n`).toString("base64")
  return cols.join(",")
}

function baseCtx(root, { sh, ip, openvpn, fetchVpnGateList }) {
  const workBase = path.join(root, "work")
  const tmpBase = path.join(root, "tmp")
  fs.mkdirSync(workBase, { recursive: true })
  fs.mkdirSync(tmpBase, { recursive: true })
  fs.writeFileSync(path.join(root, "quota-probe.mjs"), "// probe\n")
  return {
    sh,
    BIN: { ip, setpriv: "/bin/true", mount: "/bin/true", unshare: "/bin/true", bash: "/bin/true", nft: "/usr/sbin/nft" },
    NS: "embcode-test",
    IFACE: "embtest0",
    UID: 1000,
    GID: 1000,
    NODE_BIN: "/usr/bin/node",
    EGRESS_CHECK: "/x/egress-check.mjs",
    WGCF: "/x/wgcf",
    WORK_BASE: workBase,
    TMP_BASE: tmpBase,
    OPENVPN: openvpn,
    ROOT: root,
    USER_HOME: root,
    BUN: "/bin/true",
    TOR: null,
    NFT: null,
    PROBE_SCRIPT: path.join(root, "quota-probe.mjs"),
    BURNED_FILE: path.join(root, "burned.json"),
    fetchVpnGateList,
    log: null
  }
}

function routeSh(calls, orderLog) {
  const routeDev = new Map()
  return (cmd, args) => {
    calls.push({ cmd, args: [...args] })
    const joined = args.join(" ")
    fs.appendFileSync(orderLog, `SH:${cmd} ${joined}\n`)
    const ns = args[0] === "netns" && args[1] === "exec" ? args[2] : "host"
    if (joined.includes("link show dev")) {
      const dev = args[args.indexOf("dev") + 1] || "embtest0"
      if (!routeDev.has(ns)) routeDev.set(ns, dev)
      return { status: 0, stdout: `5: ${dev}: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n`, stderr: "" }
    }
    if (joined.includes("route get")) {
      const dev = routeDev.get(ns) || "embtest0"
      return { status: 0, stdout: `1.1.1.1 via 10.0.0.1 dev ${dev} src 10.0.0.2 uid 0\n`, stderr: "" }
    }
    return { status: 0, stdout: "", stderr: "" }
  }
}

function fakeOpenvpn(root) {
  return script(
    path.join(root, "fake-openvpn"),
    `log=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log" ]; then log="$2"; shift 2; else shift; fi
done
if [ -n "$log" ]; then
  printf 'Initialization Sequence Completed\\n' > "$log"
  printf 'ifconfig 10.8.0.6 10.8.0.5\\n' >> "$log"
fi
exec sleep 30`
  )
}

test("quota probe reads the stream to finish, logs identity headers and detects a limit after content", async () => {
  const identity = newIdentity()
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) }
    return sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n',
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
      "data: [DONE]\n\n"
    ])
  }
  const result = await probeGatewayQuota({
    model: "opencode/deepseek-v4.1-flash-free",
    sessionID: "ses_real_1",
    projectID: "prj_real_1",
    cwd: "/tmp",
    identity,
    timeoutMs: 3000,
    fetchImpl
  })
  assert.equal(result.ok, true)
  assert.equal(seen.body.model, "deepseek-v4.1-flash-free")
  assert.equal(seen.body.max_tokens, 64)
  assert.equal(seen.headers.authorization, "Bearer public")
  assert.equal(seen.headers["x-opencode-session-id"], result.trace.headers["x-opencode-session-id"])
  assert.equal(result.trace.model, "deepseek-v4.1-flash-free")
  assert.equal(result.trace.sessionID, "ses_real_1")
  assert.equal(result.trace.projectID, "prj_real_1")
  assert.equal(result.trace.identity.nonce, identity.nonce.slice(0, 8))
  assert.equal(result.trace.identity.ua, identity.ua)
  assert.deepEqual(result.trace.eventTypes, ["reasoning", "text", "finish"])
  assert.equal(result.trace.finishReason, "stop")
  assert.equal(result.trace.textLength, 2)
  assert.equal(result.trace.reasoningLength, 5)
  assert.equal(result.trace.headers.authorization, "Bearer public")
})

test("quota probe returns limit when FreeUsageLimitError arrives after the first content chunk", async () => {
  const fetchImpl = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
      'data: {"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached"}}\n',
      "data: [DONE]\n\n"
    ])
  const result = await probeGatewayQuota({ model: "big-pickle", sessionID: "ses_2", projectID: "prj_2", timeoutMs: 3000, fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "limit")
  assert.ok(result.trace.eventTypes.includes("text"))
  assert.match(result.trace.errorBody, /FreeUsageLimitError/)
})

test("quota probe reports HTTP 429 headers, retry-after and the request identity", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "4388" }
    })
  const result = await probeGatewayQuota({
    model: "deepseek-v4.1-flash-free",
    sessionID: "ses_limit",
    projectID: "prj_limit",
    identity: newIdentity(),
    timeoutMs: 3000,
    fetchImpl
  })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "limit")
  assert.equal(result.trace.retryAfter, 4388)
  assert.equal(result.trace.model, "deepseek-v4.1-flash-free")
  assert.equal(result.trace.sessionID, "ses_limit")
  assert.equal(result.trace.headers.authorization, "Bearer public")
  assert.match(result.trace.headers["user-agent"], /^opencode\/latest\//)
  assert.match(result.trace.errorBody, /FreeUsageLimitError/)
})

test("egress check reports every attempted URL and its error", async () => {
  const attempts = []
  const errors = []
  const ip = await egressIpv4(
    async (url) => {
      throw new Error(`connect failed for ${url}`)
    },
    {
      onAttempt: (url) => attempts.push(url),
      onError: (url, err) => errors.push(`${url}: ${err.message}`)
    }
  )
  assert.equal(ip, null)
  assert.deepEqual(attempts, [
    "https://api.ipify.org?format=json",
    "https://ipv4.icanhazip.com",
    "https://api4.ipify.org?format=json"
  ])
  assert.equal(errors.length, 3)
  assert.match(errors[0], /api\.ipify\.org.*connect failed/)
})

test("VPN Gate winner with probe ok is accepted after egress check retries fail on timeout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-egress-0541-"))
  const logs = []
  const log = (phase, message) => logs.push(`${phase}: ${message}`)
  const orderLog = path.join(root, "order.log")
  fs.writeFileSync(orderLog, "")
  const counter = path.join(root, "egress-count")
  const timeoutOnce = path.join(root, "timeout-once")
  const ip = script(
    path.join(root, "fake-ip"),
    `case "$*" in
  *quota-probe.mjs*)
    printf '%s\\n' '{"ok":true,"trace":{"model":"big-pickle","sessionID":"ses_test","projectID":"prj_test","identity":{"nonce":"abcd1234","clientLabel":"oc-test"},"eventTypes":["text","finish"],"textLength":2,"finishReason":"stop","elapsedMs":12,"headers":{"x-opencode-session-id":"ses_x","user-agent":"opencode/latest/2.6.4/cli","authorization":"Bearer public"}}}'
    exit 0;;
  *egress-check.mjs*)
    if [ ! -f ${JSON.stringify(counter)} ]; then
      touch ${JSON.stringify(counter)}
      printf '%s\\n' '{"ipv4":"198.51.100.55"}'
      exit 0
    fi
    if [ ! -f ${JSON.stringify(timeoutOnce)} ]; then
      touch ${JSON.stringify(timeoutOnce)}
      echo 'egress check: GET https://api.ipify.org?format=json' >&2
      exec sleep 10
    fi
    echo 'egress check: GET https://ipv4.icanhazip.com' >&2
    echo 'https://api.ipify.org?format=json: connect ETIMEDOUT' >&2
    exit 1;;
esac
exit 0`
  )
  const openvpn = fakeOpenvpn(root)
  const sh = routeSh([], orderLog)
  const ctx = baseCtx(root, { sh, ip, openvpn, fetchVpnGateList: async () => gateCsv("gate.test", "1.2.3.4") })
  ctx.log = log
  const ops = createNetOps(ctx)
  try {
    const res = await ops.freshGateTunnel([], {
      batches: 1,
      parallel: 1,
      probe: { model: "big-pickle", sessionID: "ses_test", projectID: "prj_test", cwd: "/tmp", timeoutMs: 4000 },
      preferredServerIps: ["1.2.3.4"],
      onlyPreferred: true,
      collectExtras: false
    })
    assert.equal(res.ip, "198.51.100.55")
    assert.equal(res.probe.ok, true)
    assert.equal(res.server.ip, "1.2.3.4")
    const text = logs.join("\n")
    assert.match(text, /final egress check after moving embtest0 failed \(1\/3\): .*timed out after 5000ms.*GET https:\/\/api\.ipify\.org\?format=json/)
    assert.match(text, /final egress check after moving embtest0 failed \(2\/3\): .*GET https:\/\/ipv4\.icanhazip\.com/)
    assert.match(text, /final egress check after moving embtest0 failed \(3\/3\)/)
    assert.match(text, /accepted DE 198\.51\.100\.55 \(embtest0\) with quota probe ok although the final egress check failed/)
    assert.match(text, /probe: trace ns=.* model=big-pickle session=ses_test project=prj_test .*events=text,finish/)
    assert.match(text, /x-opencode-session-id/)
  } finally {
    await ops.cleanupNamespace().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("pool fill still finds VPN Gate servers after main rotation already used the list", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-poolgate-0541-"))
  const logs = []
  const orderLog = path.join(root, "order.log")
  fs.writeFileSync(orderLog, "")
  const ip = script(
    path.join(root, "fake-ip"),
    `case "$*" in
  *quota-probe.mjs*)
    printf '%s\\n' '{"ok":true,"trace":{"model":"big-pickle","sessionID":"ses_pool","projectID":"prj_pool","eventTypes":["text","finish"],"textLength":2,"finishReason":"stop","headers":{"x-opencode-session-id":"ses_x"}}}'
    exit 0;;
  *egress-check.mjs*)
    printf '%s\\n' '{"ipv4":"198.51.100.77"}'
    exit 0;;
esac
exit 0`
  )
  const openvpn = fakeOpenvpn(root)
  const sh = routeSh([], orderLog)
  const ctx = baseCtx(root, { sh, ip, openvpn, fetchVpnGateList: async () => gateCsv("gate.test", "1.2.3.4") })
  ctx.log = (phase, message) => logs.push(`${phase}: ${message}`)
  const ops = createNetOps(ctx)
  try {
    const main = await ops.freshGateTunnel([], {
      batches: 1,
      parallel: 1,
      preferredServerIps: ["1.2.3.4"],
      onlyPreferred: true,
      collectExtras: false
    })
    assert.equal(main.server.ip, "1.2.3.4")
    const entries = await ops.fillPool([], { probe: { model: "big-pickle", sessionID: "ses_pool", projectID: "prj_pool", cwd: "/tmp" }, maxGate: 2, maxTor: 0 })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].ip, "198.51.100.77")
    assert.equal(entries[0].via, "VPN Gate")
    const text = logs.join("\n")
    assert.match(text, /VPN Gate isolated probe start: requesting 2 servers/)
    assert.match(text, /VPN Gate isolated probe: opening 1 tunnels \(list 1, selected 1\/2\)/)
    assert.doesNotMatch(text, /no VPN Gate server left to try/)
  } finally {
    await ops.cleanupNamespace().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("rotation logs pooled exits and uses them before a fresh search; probe uses the limit session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pool-log-0541-"))
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const now = Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  fs.writeFileSync(
    path.join(dir, "exit-pool.json"),
    JSON.stringify({
      day,
      entries: [{ ip: "203.0.113.50", via: "VPN Gate", addedAt: now, day, server: { ip: "5.5.5.5", countryCode: "DE" } }]
    })
  )
  const logs = []
  const calls = []
  const control = await createControlServer({
    socketPath: path.join(dir, "guard.sock"),
    token: "t",
    uid: me,
    gid: myGid,
    user: "tester",
    userHome: dir,
    home: dir,
    root: dir,
    term: "xterm",
    lang: "C.UTF-8",
    xdg: "",
    baselineHostIps: [],
    state: { ip: "198.51.100.1", via: "WARP" },
    gateAvailable: true,
    torAvailable: true,
    riseupAvailable: true,
    socketOwnerUid: me,
    log: (phase, message) => logs.push(`${phase}: ${message}`),
    freshGateTunnel: async (baseline, opts) => {
      calls.push(opts)
      return { ip: "203.0.113.50", server: { ip: "5.5.5.5", countryCode: "DE" }, probe: { ok: true } }
    },
    checkTunnel: async () => "203.0.113.50"
  })
  try {
    const res = await new Promise((resolve) => {
      const conn = net.createConnection(path.join(dir, "guard.sock"))
      conn.on("connect", () =>
        conn.write(
          JSON.stringify({
            cmd: "rotate",
            mode: "auto",
            attempt: 1,
            burnCurrent: true,
            probe: { model: "deepseek-v4.1-flash-free", sessionID: "ses_limit_real", projectID: "prj_x", cwd: "/tmp", timeoutMs: 20000 },
            token: "t"
          }) + "\n"
        )
      )
      let buf = ""
      conn.on("data", (chunk) => {
        buf += chunk.toString()
        if (buf.includes("\n")) {
          conn.end()
          resolve(JSON.parse(buf.split("\n")[0]))
        }
      })
    })
    assert.equal(res.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].onlyPreferred, true)
    assert.deepEqual(calls[0].preferredServerIps, ["5.5.5.5"])
    const text = logs.join("\n")
    assert.match(text, /rotate: request: mode=auto attempt=1 model=deepseek-v4\.1-flash-free session=ses_limit_real/)
    assert.match(text, /rotate: pooled exits to try first: 1 of 1/)
    assert.match(text, /rotate: trying pooled exit via=VPN Gate ip=203\.0\.113\.50 server=5\.5\.5\.5/)
    assert.match(text, /rotate: using pooled exit via=VPN Gate ip=203\.0\.113\.50/)
    assert.doesNotMatch(text, /starting fresh exit search/)
    const cli = fs.readFileSync("lib/cli.mjs", "utf8")
    assert.match(cli, /const probeSession = limitSession \|\| newSessionId\(\)/)
    assert.match(cli, /const probe = \{[\s\S]*sessionID: probeSession/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
