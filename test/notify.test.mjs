import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

function readPatch(name) {
  return fs.readFileSync(`fork/patches/${name}`, "utf8")
}

test("the native notification patch covers all events, channels, focus, debounce, mute and project title", () => {
  const patch = readPatch("0014-embercode-notify.patch")
  for (const event of [
    "permission",
    "complete",
    "error",
    "question",
    "subagent_complete",
    "user_cancelled",
    "plan_exit",
    "session_started",
    "user_message"
  ]) {
    assert.ok(patch.includes(`"${event}"`), `missing event ${event}`)
  }
  for (const channel of ["sound", "notification", "bell", "command"]) {
    assert.ok(patch.includes(channel), `missing channel ${channel}`)
  }
  assert.match(patch, /minDuration/)
  assert.match(patch, /suppressWhenFocused/)
  assert.match(patch, /debounceMs/)
  assert.match(patch, /toggleNotifyMuted/)
  assert.match(patch, /EMBERCODE_NOTIFY_CONFIG/)
  assert.match(patch, /EMBERCODE_NOTIFY_STATE/)
  assert.match(patch, /EMBERCODE_ICON/)
  assert.match(patch, /slash: \{ name: "notify" \}/)
  assert.match(patch, /notify-send/)
  assert.match(patch, /"-a", "EmberCode", "-i"/)
  assert.match(patch, /process\.stdout\.write\("\\x07"\)/)
  assert.match(patch, /detached: true/)
  assert.match(patch, /project\} · EmberCode/)
  assert.match(patch, /EmberCode —/)
  assert.ok(patch.includes("packages/tui/src/embercode-notify.ts"))
})

test("build-fork applies the native notification patch after the earlier EmberCode patches", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.match(build, /0014-embercode-notify\.patch/)
  assert.ok(build.indexOf("0011-embercode-polish.patch") < build.indexOf("0014-embercode-notify.patch"))
  assert.ok(build.indexOf("0013-update-banner-width.patch") < build.indexOf("0014-embercode-notify.patch"))
})

test("the wrapper passes notification config, state and icon paths to the TUI and starts addons", () => {
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(cli, /prepareEmberCodeAddons/)
  assert.match(cli, /EMBERCODE_NOTIFY_CONFIG/)
  assert.match(cli, /EMBERCODE_NOTIFY_STATE/)
  assert.match(cli, /EMBERCODE_ICON/)
  assert.match(cli, /instructions:\s*addons\.instructions/)
})
