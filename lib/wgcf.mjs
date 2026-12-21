// Pinned wgcf release and checksums.
// The binary is downloaded from GitHub and executed during guard setup, so its
// SHA-256 is verified against these constants before it is ever run as root.
import crypto from "node:crypto"
import fs from "node:fs"

export const WGCF_VERSION = "2.3.1"

export const WGCF_SHA256 = {
  amd64: "4fb7a136aa470ece11d17949c7db07b040ec9c604742dc8680bcf1889f85d0c8",
  arm64: "710ab2d8ac145d81a4cf0c11bdb0e05914f77ae2a45f67b87e718d84b4cb7301"
}

export function wgcfArch(arch = process.arch) {
  if (arch === "arm64") return "arm64"
  if (arch === "x64") return "amd64"
  return null
}

export function wgcfAssetName(arch = process.arch) {
  const a = wgcfArch(arch)
  if (!a) throw new Error(`unsupported CPU architecture for wgcf: ${arch}`)
  return `wgcf_${WGCF_VERSION}_linux_${a}`
}

export function wgcfDownloadUrl(arch = process.arch) {
  return `https://github.com/ViRb3/wgcf/releases/download/v${WGCF_VERSION}/${wgcfAssetName(arch)}`
}

export function wgcfChecksumsUrl() {
  return `https://github.com/ViRb3/wgcf/releases/download/v${WGCF_VERSION}/checksums.txt`
}

export function wgcfExpectedSha256(arch = process.arch) {
  const a = wgcfArch(arch)
  return a ? WGCF_SHA256[a] || null : null
}

export function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex")
}

export function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file))
}

/** Verifies a wgcf binary against the pinned SHA-256. Throws on mismatch. */
export function verifyWgcfFile(file, arch = process.arch) {
  const expected = wgcfExpectedSha256(arch)
  if (!expected) throw new Error(`no pinned checksum for wgcf on ${arch}`)
  const actual = sha256File(file)
  if (actual !== expected) {
    throw new Error(`wgcf checksum mismatch (expected ${expected}, got ${actual})`)
  }
  return actual
}

/** Parses a checksums.txt file and returns the hash for an asset name. */
export function parseChecksums(text, assetName) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim())
    if (m && m[2].trim() === assetName) return m[1].toLowerCase()
  }
  return null
}
