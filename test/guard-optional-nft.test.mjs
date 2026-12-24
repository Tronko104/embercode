import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const read = (name) => fs.readFileSync(name, "utf8")

test("nft is optional for the root helper and only Tor needs it", () => {
  const helper = read("lib/root-helper.mjs")
  const match = /for \(const name of \[([^\]]+)\]\)/.exec(helper)
  assert.ok(match, "mandatory binary list not found")
  const names = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(names, ["ip", "wg", "mount", "setpriv", "unshare", "bash"])
  assert.equal(names.includes("nft"), false)
  assert.match(helper, /const TOR = resolveTrustedBin\("tor"\)/)
  assert.match(helper, /const NFT = resolveTrustedBin\("nft"\)/)
  assert.match(helper, /if \(NFT\) BIN\.nft = NFT/)
  assert.match(helper, /torAvailable: Boolean\(TOR && NFT\)/)
  const net = read("lib/root-net.mjs")
  assert.match(net, /if \(!TOR \|\| !NFT\) throw new Error\("Tor needs tor and nft, which are not installed"\)/)
})

test("install-online adds nftables and doctor warns about missing nft without failing", () => {
  const online = read("scripts/install-online.sh")
  const packageLines = (online.match(/^\s*\$SUDO (?:pacman|apt-get|dnf|yum|zypper|apk)\b.*$/gm) || []).filter(
    (line) => !line.includes("apt-get update")
  )
  assert.ok(packageLines.length >= 6, "expected package manager lines")
  for (const line of packageLines) {
    assert.match(line, /\bnftables\b/, `missing nftables in: ${line.trim()}`)
  }
  const doctor = read("lib/launcher-doctor.mjs")
  assert.match(doctor, /warn\("nft \(Tor, optional\)"/)
  assert.doesNotMatch(doctor, /bad\("nft/)
})
