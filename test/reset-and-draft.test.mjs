import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readLimitMarker, buildContinueArgs } from "../lib/cli.mjs"

function readPatch(name) {
  return fs.readFileSync(`fork/patches/${name}`, "utf8")
}

test("readLimitMarker accepts a fresh marker and rejects stale, corrupt or missing ones", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-marker-"))
  const file = path.join(dir, "limit.json")
  assert.equal(readLimitMarker(file, 0), null)
  fs.writeFileSync(file, JSON.stringify({ sessionID: "ses_abc", at: 1000, pid: 42 }))
  assert.deepEqual(readLimitMarker(file, 0), { sessionID: "ses_abc", at: 1000 })
  assert.equal(readLimitMarker(file, 2000), null, "a marker older than the limit hit must be ignored")
  fs.writeFileSync(file, "{not json")
  assert.equal(readLimitMarker(file, 0), null)
  fs.writeFileSync(file, JSON.stringify({ sessionID: "", at: 1000 }))
  assert.equal(readLimitMarker(file, 0), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("buildContinueArgs reopens the session that hit the limit and falls back to --continue", () => {
  assert.deepEqual(buildContinueArgs("/proj", "ses_abc"), [
    "/proj",
    "--standalone",
    "--session",
    "ses_abc",
    "--prompt",
    "continue"
  ])
  assert.deepEqual(buildContinueArgs("/proj", null), ["/proj", "--standalone", "--continue", "--prompt", "continue"])
  assert.deepEqual(buildContinueArgs("/proj", ""), ["/proj", "--standalone", "--continue", "--prompt", "continue"])
})

test("the wrapper only restarts for a limit that its own TUI marked", () => {
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(cli, /EMBERCODE_LIMIT_MARKER: limitMarker/)
  assert.match(cli, /waitForLimitMarker\(limitMarker, childStartedAt - 1000, 3000\)/)
  assert.match(cli, /if \(!marker\) return/)
  assert.match(cli, /buildContinueArgs\(cwd, limitSession\)/)
  // The old unconditional reopen with the last session is gone.
  assert.doesNotMatch(cli, /nextArgs = \[cwd, "--standalone", "--continue", "--prompt", "continue"\]/)
})

test("the fork patch persists drafts on disk, keeps them across auto-continue and marks the limited session", () => {
  const patch = readPatch("0016-embercode-drafts-and-limit-marker.patch")
  assert.ok(patch.includes("packages/tui/src/component/prompt/draft-stash.ts"))
  assert.ok(patch.includes("packages/tui/src/component/prompt/index.tsx"))
  assert.ok(patch.includes("packages/tui/src/routes/session/index.tsx"))
  // Draft mirrored on disk per session.
  assert.match(patch, /EMBERCODE_DRAFT_DIR/)
  assert.match(patch, /embercode-drafts/)
  assert.match(patch, /writeDiskDraft/)
  assert.match(patch, /readDiskDraft/)
  assert.match(patch, /removeDiskDraft/)
  assert.match(patch, /dropDraft\(stashSessionID\)/)
  assert.match(patch, /setTimeout\(flushDraft, 150\)/)
  // Auto-continue never wipes the draft being written.
  assert.match(patch, /route\.prompt\.text\.trim\(\) === "continue"/)
  assert.match(patch, /autoContinueDraft/)
  assert.match(patch, /restoreAutoContinueDraft\(cur\)/)
  assert.match(patch, /suspendDraft\(/)
  // The session that hit the limit is written to the wrapper marker.
  assert.match(patch, /EMBERCODE_LIMIT_MARKER/)
  assert.match(patch, /provider\.free-limit/)
  assert.match(patch, /session\.step\.failed/)
})

test("build-fork applies the drafts and limit marker patch after the update notice", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0016-embercode-drafts-and-limit-marker\.patch/)
  assert.ok(
    build.indexOf("0015-embercode-update-notice.patch") <
      build.indexOf("0016-embercode-drafts-and-limit-marker.patch")
  )
})
