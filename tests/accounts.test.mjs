import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  activeAccount,
  addAccount,
  authFileCandidates,
  loadStack,
  logout,
  markLimited,
  removeAccount,
  rotateAccount,
  summarize,
  switchAccount,
} from "../plugin/account-store.mjs"

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-accounts-"))
  process.env.EMBERCODE_CONFIG_DIR = path.join(root, "config")
  process.env.EMBERCODE_SHARE_DIR = path.join(root, "share")
  return root
}

test("FreePi stack: add, activate, switch, rotate, limit, remove, logout", () => {
  const root = setup()
  try {
    const a = addAccount("freepi", { label: "A", email: "a@example.com", token: "token-aaaaaaaa" })
    const b = addAccount("freepi", { label: "B", email: "b@example.com", token: "token-bbbbbbbb" })
    assert.equal(a.created, true)
    assert.equal(b.created, true)
    assert.equal(summarize("freepi").stackCount, 2)
    assert.equal(activeAccount("freepi").email, "b@example.com")

    const switched = switchAccount("freepi", a.id)
    assert.equal(switched.email, "a@example.com")
    assert.equal(activeAccount("freepi").id, a.id)

    // Duplicate identity updates the existing account, preserving its id.
    const updated = addAccount("freepi", { email: "A@example.com", token: "token-aaaaaaaa-new", label: "A2" })
    assert.equal(updated.created, false)
    assert.equal(updated.id, a.id)
    assert.equal(summarize("freepi").stackCount, 2)

    // Rotate to the next ready account.
    const rotated = rotateAccount("freepi", { reason: "test" })
    assert.equal(rotated.rotated, true)
    assert.equal(rotated.from.id, a.id)
    assert.equal(rotated.to.id, b.id)
    assert.equal(activeAccount("freepi").id, b.id)

    // Mark b limited, rotate back to a.
    markLimited("freepi", b.id, 60000)
    assert.equal(summarize("freepi").accounts.find((x) => x.id === b.id).limited, true)
    const back = rotateAccount("freepi", { excludeIds: [b.id] })
    assert.equal(back.rotated, true)
    assert.equal(back.to.id, a.id)

    // Removing the last account clears auth files.
    removeAccount("freepi", b.id)
    const res = removeAccount("freepi", a.id)
    assert.equal(res.removed, true)
    assert.equal(res.connected, false)
    assert.equal(activeAccount("freepi"), null)
    for (const file of authFileCandidates("freepi")) assert.equal(fs.existsSync(file), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("backup recovery restores accounts when primary file is corrupt", () => {
  const root = setup()
  try {
    addAccount("freepi", { label: "A", email: "a@example.com", token: "token-aaaaaaaa" })
    const primary = authFileCandidates("freepi").find((f) => fs.existsSync(f))
    const backup = primary.replace(/\.json$/, ".backup.json")
    assert.equal(fs.existsSync(backup), true)
    fs.writeFileSync(primary, "{not-json", "utf8")
    const stack = loadStack("freepi")
    assert.equal(stack.accounts.length, 1)
    assert.equal(stack.accounts[0].email, "a@example.com")
    assert.equal(fs.existsSync(primary), true)
    // Primary was repaired from backup.
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(primary, "utf8")))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("providers keep independent stacks and logout clears only its own", () => {
  const root = setup()
  try {
    addAccount("freepi", { email: "fp@example.com", token: "token-freepi-1234" })
    addAccount("freebuff", { email: "fb@example.com", authToken: "auth-token-freebuff-1234" })
    assert.equal(summarize("freepi").stackCount, 1)
    assert.equal(summarize("freebuff").stackCount, 1)
    logout("freepi")
    assert.equal(summarize("freepi").connected, false)
    assert.equal(summarize("freebuff").connected, true)
    assert.equal(activeAccount("freebuff").email, "fb@example.com")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
