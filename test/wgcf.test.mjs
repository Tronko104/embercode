import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  parseChecksums,
  sha256Buffer,
  verifyWgcfFile,
  wgcfArch,
  wgcfAssetName,
  wgcfDownloadUrl,
  wgcfExpectedSha256,
  WGCF_SHA256,
  WGCF_VERSION
} from "../lib/wgcf.mjs"

test("wgcf is pinned to a version with a SHA-256 per supported architecture", () => {
  assert.match(WGCF_VERSION, /^\d+\.\d+\.\d+$/)
  for (const arch of ["amd64", "arm64"]) {
    assert.match(WGCF_SHA256[arch], /^[0-9a-f]{64}$/)
  }
  assert.equal(wgcfArch("x64"), "amd64")
  assert.equal(wgcfArch("arm64"), "arm64")
  assert.equal(wgcfArch("riscv64"), null)
})

test("download URL and asset name match the pinned release", () => {
  assert.equal(wgcfAssetName("x64"), `wgcf_${WGCF_VERSION}_linux_amd64`)
  assert.equal(wgcfAssetName("arm64"), `wgcf_${WGCF_VERSION}_linux_arm64`)
  const url = wgcfDownloadUrl("x64")
  assert.match(url, new RegExp(`releases/download/v${WGCF_VERSION.replace(/\./g, "\\.")}/wgcf_`))
  assert.equal(wgcfExpectedSha256("x64"), WGCF_SHA256.amd64)
})

test("sha256Buffer and parseChecksums follow the release format", () => {
  assert.equal(sha256Buffer(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  const text = `${"a".repeat(64)}  wgcf_2.3.1_linux_amd64\n${"b".repeat(64)}  wgcf_2.3.1_linux_arm64\n`
  assert.equal(parseChecksums(text, "wgcf_2.3.1_linux_arm64"), "b".repeat(64))
  assert.equal(parseChecksums(text, "missing"), null)
})

test("verifyWgcfFile rejects a binary with the wrong checksum", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-wgcf-"))
  const file = path.join(dir, "wgcf")
  fs.writeFileSync(file, "not the real binary")
  assert.throws(() => verifyWgcfFile(file, "x64"), /checksum mismatch/)
  fs.rmSync(dir, { recursive: true, force: true })
})
