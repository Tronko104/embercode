import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolvePath, toolReadFile, toolWriteFile, toolEditFile, toolListDir, toolGrep } from "../lib/tools.mjs"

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

test("read, write, edit, list and grep work inside the folder", () => {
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

  const grep = toolGrep(proj, { pattern: "haystack" })
  assert.equal(grep.ok, true)
  assert.match(grep.output, /b\.txt:1: haystack here/)
})
