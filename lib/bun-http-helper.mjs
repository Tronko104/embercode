// Runs under Bun: reads one request (JSON) from stdin, performs it with Bun's fetch
// (whose TLS fingerprint the OpenCode gateway accepts) and streams the raw response:
// first a JSON line with status and headers, then the body bytes.
let input = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) input += chunk

let req
try {
  req = JSON.parse(input)
} catch (err) {
  process.stderr.write(`invalid request json: ${err?.message || err}\n`)
  process.exit(2)
}

try {
  const init = { method: req.method || "GET", headers: req.headers || {} }
  if (req.proxy) init.proxy = req.proxy
  if (req.body !== undefined && req.body !== null) init.body = req.body
  const res = await fetch(req.url, init)
  const headers = []
  for (const [k, v] of res.headers) headers.push([k, v])
  process.stdout.write(JSON.stringify({ status: res.status, headers }) + "\n")
  if (res.body) {
    for await (const chunk of res.body) {
      const ok = process.stdout.write(chunk)
      if (!ok) await new Promise((resolve) => process.stdout.once("drain", resolve))
    }
  }
} catch (err) {
  process.stderr.write(`${err?.stack || err}\n`)
  process.exit(1)
}
