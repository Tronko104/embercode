import { egressInfo } from "./warp.mjs"

try {
  const info = await egressInfo()
  if (!info.ipv4 && !info.ipv6) throw new Error("no echo service answered")
  process.stdout.write(JSON.stringify(info) + "\n")
  process.exit(0)
} catch (err) {
  process.stderr.write(String(err?.message || err) + "\n")
  process.exit(1)
}
