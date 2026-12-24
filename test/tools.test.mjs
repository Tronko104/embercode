import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { resolvePath, toolReadFile, toolWriteFile, toolEditFile, toolListDir, toolGrep, MAX_OUTPUT_CHARS, MAX_READ_BYTES } from "../lib/tools.mjs"

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-tools-"))
  const proj = path.join(root, "proj")
  fs.mkdirSync(path.join(proj, "src"), { recursive: true })
  fs.writeFileSync(path.join(proj, "src", "a.txt"), "hello\nworld\n")
  fs.writeFileSync(path.join(root, "secret.txt"), "top secret\n")
  return { root, proj }
}

test("resolvePath keeps relative and inside-absolute paths inside the folder", () => {
  const { proj } = setup()
  const real = fs.realpathSync(proj)
  assert.equal(resolvePath(proj, "src/a.txt"), path.join(real, "src", "a.txt"))
  assert.equal(resolvePath(proj, path.join(proj, "src", "a.txt")), path.join(real, "src", "a.txt"))
  assert.equal(resolvePath(proj, "new/deep/file.txt"), path.join(real, "new", "deep", "file.txt"))
})

test("resolvePath rejects .. and absolute paths outside the folder", () => {
  const { root, proj } = setup()
  assert.throws(() => resolvePath(proj, "../secret.txt"), /outside the working folder/)
  assert.throws(() => resolvePath(proj, path.join(root, "secret.txt")), /outside the working folder/)
  assert.throws(() => resolvePath(proj, "/etc/passwd"), /outside the working folder/)
  assert.throws(() => resolvePath(proj, "~/"), /outside the working folder/)
})

test("file tools refuse to read or write outside the folder", () => {
  const { root, proj } = setup()
  const read = toolReadFile(proj, { path: path.join(root, "secret.txt") })
  assert.equal(read.ok, false)
  assert.match(read.output, /outside the working folder/)

  const write = toolWriteFile(proj, { path: "../evil.txt", content: "x" })
  assert.equal(write.ok, false)
  assert.equal(fs.existsSync(path.join(root, "evil.txt")), false)

  const edit = toolEditFile(proj, { path: "../secret.txt", old_string: "top", new_string: "no" })
  assert.equal(edit.ok, false)
})

test("symlinks pointing outside the folder are rejected", () => {
  const { root, proj } = setup()
  fs.symlinkSync(path.join(root, "secret.txt"), path.join(proj, "link.txt"))
  fs.symlinkSync(root, path.join(proj, "escape-dir"))
  const read = toolReadFile(proj, { path: "link.txt" })
  assert.equal(read.ok, false)
  assert.match(read.output, /symlink|outside/)
  const write = toolWriteFile(proj, { path: "escape-dir/new.txt", content: "x" })
  assert.equal(write.ok, false)
  assert.equal(fs.existsSync(path.join(root, "new.txt")), false)
  const list = toolListDir(proj, { path: "escape-dir" })
  assert.equal(list.ok, false)
})

test("dangling symlinks pointing outside the folder are rejected", () => {
  const { root, proj } = setup()
  fs.symlinkSync(path.join(root, "created-outside.txt"), path.join(proj, "dangling.txt"))
  fs.symlinkSync(path.join(root, "missing-dir"), path.join(proj, "dangling-dir"))
  const write = toolWriteFile(proj, { path: "dangling.txt", content: "x" })
  assert.equal(write.ok, false)
  assert.equal(fs.existsSync(path.join(root, "created-outside.txt")), false)
  const writeDir = toolWriteFile(proj, { path: "dangling-dir/file.txt", content: "x" })
  assert.equal(writeDir.ok, false)
  assert.equal(fs.existsSync(path.join(root, "missing-dir")), false)
  const read = toolReadFile(proj, { path: "dangling.txt" })
  assert.equal(read.ok, false)
  // A chain of symlinks that ends outside the folder is rejected too.
  fs.symlinkSync("dangling.txt", path.join(proj, "chain.txt"))
  assert.throws(() => resolvePath(proj, "chain.txt"), /symlink|outside/)
  // A dangling symlink that stays inside the folder is allowed.
  fs.symlinkSync("future.txt", path.join(proj, "inside-link.txt"))
  assert.equal(resolvePath(proj, "inside-link.txt"), path.join(fs.realpathSync(proj), "future.txt"))
})

test("resolvePath accepts names starting with .. inside the folder", () => {
  const { proj } = setup()
  fs.writeFileSync(path.join(proj, "..cache"), "x")
  fs.writeFileSync(path.join(proj, "..hidden"), "y")
  const real = fs.realpathSync(proj)
  assert.equal(resolvePath(proj, "..cache"), path.join(real, "..cache"))
  assert.equal(resolvePath(proj, "..hidden"), path.join(real, "..hidden"))
})

test("toolEditFile rejects an ambiguous old_string unless replace_all is set", () => {
  const { proj } = setup()
  fs.writeFileSync(path.join(proj, "dup.txt"), "foo foo\n")
  const res = toolEditFile(proj, { path: "dup.txt", old_string: "foo", new_string: "bar" })
  assert.equal(res.ok, false)
  assert.match(res.output, /matches 2 times|more than once|ambiguous/i)
  assert.equal(fs.readFileSync(path.join(proj, "dup.txt"), "utf8"), "foo foo\n")
  const all = toolEditFile(proj, { path: "dup.txt", old_string: "foo", new_string: "bar", replace_all: true })
  assert.equal(all.ok, true)
  assert.equal(fs.readFileSync(path.join(proj, "dup.txt"), "utf8"), "bar bar\n")
})

test("file tools reject non-regular files such as a FIFO", () => {
  const { proj } = setup()
  const fifo = path.join(proj, "pipe")
  const made = spawnSync("mkfifo", [fifo])
  if (made.status !== 0) return
  const read = toolReadFile(proj, { path: "pipe" })
  assert.equal(read.ok, false)
  assert.match(read.output, /not a regular file/)
  const edit = toolEditFile(proj, { path: "pipe", old_string: "a", new_string: "b" })
  assert.equal(edit.ok, false)
  assert.match(edit.output, /not a regular file/)
  const write = toolWriteFile(proj, { path: "pipe", content: "x" })
  assert.equal(write.ok, false)
  assert.match(write.output, /not a regular file/)
  assert.equal(fs.lstatSync(fifo).isFIFO(), true)
})

test("toolReadFile streams the requested lines and rejects binary or oversized files", () => {
  const { proj } = setup()
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
  fs.writeFileSync(path.join(proj, "many.txt"), lines)
  const slice = toolReadFile(proj, { path: "many.txt", offset: 2500, limit: 3 })
  assert.equal(slice.ok, true)
  assert.match(slice.output, /^ 2500\tline 2500/m)
  assert.match(slice.output, / 2502\tline 2502/)
  assert.doesNotMatch(slice.output, /\tline 1\n/)
  assert.match(slice.output, /more lines/)

  fs.writeFileSync(path.join(proj, "bin.dat"), "abc\u0000def\n")
  const bin = toolReadFile(proj, { path: "bin.dat" })
  assert.equal(bin.ok, false)
  assert.match(bin.output, /binary/)

  fs.writeFileSync(path.join(proj, "huge.txt"), "x".repeat(MAX_READ_BYTES + 1))
  const huge = toolReadFile(proj, { path: "huge.txt" })
  assert.equal(huge.ok, false)
  assert.match(huge.output, /too large/)

  fs.writeFileSync(path.join(proj, "long.txt"), "x".repeat(MAX_OUTPUT_CHARS + 5000) + "\n")
  const long = toolReadFile(proj, { path: "long.txt", limit: 1 })
  assert.equal(long.ok, true)
  assert.ok(long.output.length <= MAX_OUTPUT_CHARS)
  assert.match(long.output, /output truncated/)
})

test("toolWriteFile writes atomically and preserves the file mode", () => {
  const { proj } = setup()
  const file = path.join(proj, "mode.txt")
  fs.writeFileSync(file, "old\n")
  fs.chmodSync(file, 0o600)
  const res = toolWriteFile(proj, { path: "mode.txt", content: "new\n" })
  assert.equal(res.ok, true)
  assert.equal(fs.readFileSync(file, "utf8"), "new\n")
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const leftovers = fs.readdirSync(proj).filter((name) => name.includes(".embercode-") && name.endsWith(".tmp"))
  assert.deepEqual(leftovers, [])
})

test("read, write, edit, list and grep work inside the folder", async () => {
  const { proj } = setup()
  const read = toolReadFile(proj, { path: "src/a.txt" })
  assert.equal(read.ok, true)
  assert.match(read.output, /hello/)

  const write = toolWriteFile(proj, { path: "src/b.txt", content: "needle here\n" })
  assert.equal(write.ok, true)

  const edit = toolEditFile(proj, { path: "src/b.txt", old_string: "needle", new_string: "haystack" })
  assert.equal(edit.ok, true)
  assert.equal(fs.readFileSync(path.join(proj, "src", "b.txt"), "utf8"), "haystack here\n")

  const list = toolListDir(proj, {})
  assert.equal(list.ok, true)
  assert.match(list.output, /src\//)

  const grep = await toolGrep(proj, { pattern: "haystack" })
  assert.equal(grep.ok, true)
  assert.match(grep.output, /b\.txt:1: haystack here/)
})

test("toolGrep skips binary and oversized single files", async () => {
  const { proj } = setup()
  fs.writeFileSync(path.join(proj, "bin.dat"), "needle\u0000needle\n")
  const big = path.join(proj, "big.txt")
  fs.writeFileSync(big, "needle\n" + "x".repeat(1_100_000))
  const bin = await toolGrep(proj, { pattern: "needle", path: "bin.dat" })
  assert.equal(bin.ok, true)
  assert.equal(bin.output, "no results")
  const large = await toolGrep(proj, { pattern: "needle", path: "big.txt" })
  assert.equal(large.ok, true)
  assert.equal(large.output, "no results")
  const ok = await toolGrep(proj, { pattern: "needle", path: "src/a.txt" })
  assert.equal(ok.ok, true)
  assert.equal(ok.output, "no results")
})

test("toolGrep stops a catastrophic regex with a clear timeout error", async () => {
  const { proj } = setup()
  fs.writeFileSync(path.join(proj, "slow.txt"), "a".repeat(40) + "b\n")
  const started = Date.now()
  const res = await toolGrep(proj, { pattern: "(a+)+$", path: "slow.txt" })
  assert.equal(res.ok, false)
  assert.match(res.output, /regex too slow/)
  assert.ok(Date.now() - started < 4000)
})
