// Security helpers shared by the root helper and the tests.
// Everything the root helper touches on behalf of the user goes through these
// checks: trusted binaries, trusted root file paths, the user's private data
// folder, and a staged copy of wgcf that the user cannot swap.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

/**
 * Fixed system PATH used for every process that runs as root.
 * The user's PATH is never used to resolve a command that runs as root.
 */
export const SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

/** True when `file` is a regular file owned by `expectedUid` and not writable by group or others. */
export function isTrustedRegularFile(file, expectedUid = 0) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) return false
    if (stat.uid !== expectedUid) return false
    if ((stat.mode & 0o022) !== 0) return false
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a command name to an absolute path inside trusted system folders.
 * The environment PATH is never consulted. Returns null when the command is
 * missing, not root-owned, or writable by group or others.
 */
export function resolveTrustedBin(name, { dirs = SAFE_PATH.split(":"), expectedUid = 0 } = {}) {
  if (!name || name.includes("/") || name.includes("\0")) return null
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    let real = candidate
    try {
      real = fs.realpathSync(candidate)
    } catch {
      continue
    }
    if (!isTrustedRegularFile(real, expectedUid)) continue
    try {
      fs.accessSync(real, fs.constants.X_OK)
      return real
    } catch {
      // not executable
    }
  }
  return null
}

/** Home directory of `uid` from /etc/passwd, or null. */
export function passwdHome(uid, passwdFile = "/etc/passwd") {
  let text
  try {
    text = fs.readFileSync(passwdFile, "utf8")
  } catch {
    return null
  }
  for (const line of text.split("\n")) {
    const parts = line.split(":")
    if (parts.length < 7) continue
    if (Number(parts[2]) !== Number(uid)) continue
    const home = parts[5]
    if (!home || !path.isAbsolute(home)) return null
    return home
  }
  return null
}

/**
 * Validates a private folder that already exists and belongs to the user
 * (for example ~/.embercode). Never creates or chowns anything: the helper
 * must refuse an untrusted path instead of changing its owner or mode.
 */
export function validatePrivateUserDir(dir, expectedUid) {
  if (!dir || !path.isAbsolute(dir)) return { ok: false, reason: "path is not absolute" }
  let stat
  try {
    stat = fs.lstatSync(dir)
  } catch {
    return { ok: false, reason: "folder does not exist" }
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "folder is a symlink" }
  if (!stat.isDirectory()) return { ok: false, reason: "not a directory" }
  if (stat.uid !== expectedUid) return { ok: false, reason: `owned by uid ${stat.uid}, expected ${expectedUid}` }
  if ((stat.mode & 0o077) !== 0) return { ok: false, reason: `mode ${(stat.mode & 0o777).toString(8)} is too open, expected 700` }
  try {
    const real = fs.realpathSync(dir)
    if (real !== dir) return { ok: false, reason: "path resolves elsewhere" }
  } catch {
    return { ok: false, reason: "cannot resolve path" }
  }
  return { ok: true }
}

/**
 * Static script run inside the new mount namespace. All values come from
 * positional arguments, never from string interpolation, so user-controlled
 * text cannot reach the shell as code.
 *
 * $1 mount, $2 home, $3 resolv, $4 uid, $5 gid, $6 setpriv, $7 node, $8 cli, rest cli args
 */
export const INNER_SCRIPT = `set -e
mount_bin="$1"; home="$2"; resolv="$3"; uid="$4"; gid="$5"; setpriv_bin="$6"; node_bin="$7"; cli="$8"
shift 8
"$mount_bin" --make-rprivate / 2>/dev/null || true
printf 'nameserver 1.1.1.1\\nnameserver 1.0.0.1\\n' > "$resolv"
chown "$uid:$gid" "$resolv"
chmod 600 "$resolv"
"$mount_bin" --bind "$resolv" /etc/resolv.conf
exec "$setpriv_bin" --reuid "$uid" --regid "$gid" --init-groups "$node_bin" "$cli" "$@"
`

export function innerScriptArgs({ mount, home, resolv, uid, gid, setpriv, node, cli, cliArgs = [] }) {
  return [INNER_SCRIPT, "embercode-child", mount, home, resolv, String(uid), String(gid), setpriv, node, cli, ...cliArgs]
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

/**
 * Copies a binary into a fresh root-owned private temp folder, verifies the
 * copy with `verify(file)`, and returns the staged path. The caller runs the
 * staged copy, so replacing the original file afterwards has no effect.
 */
export function stageVerifiedExecutable(src, { verify, prefix = "embercode-wgcf-" } = {}) {
  let fd
  let buffer
  try {
    fd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (err) {
    throw new Error(`cannot open ${src}: ${err.message}`)
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error(`${src} is not a regular file`)
    if (stat.size > 200 * 1024 * 1024) throw new Error(`${src} is too large`)
    buffer = fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, 0o700)
  const dst = path.join(dir, "bin")
  fs.writeFileSync(dst, buffer, { mode: 0o700, flag: "wx" })
  fs.chmodSync(dst, 0o700)
  try {
    if (verify) verify(dst)
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw err
  }
  return { dir, path: dst, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}
