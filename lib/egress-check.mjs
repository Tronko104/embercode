import { egressInfo } from "./warp.mjs"

try {
  const errors = []
  const info = await egressInfo(fetch, {
    // Printed on stderr so a timeout keeps the last URL that was tried and a
    // failed check reports the URL and the reason in the guard log.
    onAttempt: (url) => process.stderr.write(`egress check: GET ${url}\n`),
    onError: (url, err) => errors.push(`${url}: ${err?.message || err}`)
  })
  if (!info.ipv4 && !info.ipv6) {
    throw new Error(`no echo service answered (${errors.join("; ") || "no detail"})`)
  }
  process.stdout.write(JSON.stringify(info) + "\n")
  process.exit(0)
} catch (err) {
  process.stderr.write(String(err?.message || err) + "\n")
  process.exit(1)
}
