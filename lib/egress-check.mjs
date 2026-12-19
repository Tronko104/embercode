import { egressIp } from "./warp.mjs"

try {
  const ip = await egressIp()
  process.stdout.write(JSON.stringify({ ip }) + "\n")
  process.exit(0)
} catch (err) {
  process.stderr.write(String(err?.message || err) + "\n")
  process.exit(1)
}
