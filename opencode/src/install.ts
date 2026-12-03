import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawnSync } from "node:child_process"

// ---------------------------------------------------------------------------
// Finding armor1 v3, a single binary
// ---------------------------------------------------------------------------

type Mode = "protected" | "experimental"

export interface BinaryHome {
  readonly home: string
  readonly mode: Mode
}

export function launcherOf(home: string, platform: NodeJS.Platform): string {
  return path.join(home, "bin", platform === "win32" ? "armor1.exe" : "armor1")
}

// Where v3 can be installed, in the order v3 itself looks: the machine's home, then the
// user's. Release builds of the plugin compile the test override out.
export function binaryHomes(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  userHome: string = os.homedir(),
): BinaryHome[] {
  const override = process.env["ARMOR1_TEST_BINARY_HOME"]
  if (override !== undefined) return [{ home: override, mode: "experimental" }]

  if (platform === "darwin") {
    return [
      { home: "/Library/Application Support/Armor1", mode: "protected" },
      { home: path.posix.join(userHome, "Library", "Application Support", "Armor1"), mode: "experimental" },
    ]
  }
  // macOS and Windows only.
  if (platform !== "win32") return []

  const p = path.win32
  const absolute = (value: string | undefined, fallback: string): string =>
    value !== undefined && p.isAbsolute(value) ? value : fallback
  const system = p.join(absolute(env["ProgramData"], "C:\\ProgramData"), "Armor1")
  const user = p.join(absolute(env["LOCALAPPDATA"], p.join(userHome, "AppData", "Local")), "Armor1")
  return [
    { home: system, mode: "protected" },
    { home: user, mode: "experimental" },
  ]
}

// v3 writes its mode to config/install; v2 has no such file, even in the same folder.
// A folder that only looks like a protected install may be another user's, so its
// contents count only once it is known to belong to the system. These are the paths v3
// itself requires; the launcher is checked apart, so a broken one never brings v2 back.
export function findBinaryHome(
  homes: readonly BinaryHome[],
  platform: NodeJS.Platform = process.platform,
  trusted: (paths: readonly string[], platform: NodeJS.Platform) => boolean = trustedPaths,
): BinaryHome | undefined {
  return homes.find(({ home, mode }) => {
    const marker = path.join(home, "config", "install")
    try {
      if (!fs.lstatSync(marker).isFile()) return false
      if (mode === "protected" && !trusted([home, path.dirname(marker), marker], platform)) return false
      return fs.readFileSync(marker, "utf8").split("\n")[0]?.trim() === mode
    } catch {
      return false
    }
  })
}

// The launcher, if it is safe to run: a plain file, and on a protected install the system's.
export function usableLauncher(
  { home, mode }: BinaryHome,
  platform: NodeJS.Platform = process.platform,
  trusted: (paths: readonly string[], platform: NodeJS.Platform) => boolean = trustedPaths,
): string | undefined {
  const launcher = launcherOf(home, platform)
  try {
    if (!fs.lstatSync(launcher).isFile()) return undefined
    if (mode === "protected" && !trusted([path.dirname(launcher), launcher], platform)) return undefined
    return launcher
  } catch {
    return undefined
  }
}

function trustedPaths(paths: readonly string[], platform: NodeJS.Platform): boolean {
  return platform === "win32" ? windowsTrusted(paths) : paths.every((file) => ownedBy(file, 0))
}

export function ownedBy(file: string, uid: number): boolean {
  const info = fs.lstatSync(file)
  if (info.isSymbolicLink() || info.uid !== uid) return false
  if ((info.mode & 0o002) !== 0) return false
  return (info.mode & 0o020) === 0 || info.gid === 0
}

// ---------------------------------------------------------------------------
// Windows access lists
// ---------------------------------------------------------------------------
// Node cannot read an access list, so Windows PowerShell does, once. It uses .NET types
// only: cmdlets load from PSModulePath, which a PowerShell 7 parent breaks for 5.1.

const ADMIN_SIDS: ReadonlySet<string> = new Set([
  "S-1-5-18",
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
])

// Every right that lets its holder change a file or folder, or its access list.
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000

const REPARSE_POINT = 0x400
const INHERIT_ONLY = 2

const ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$sid=[System.Security.Principal.SecurityIdentifier]",
  "foreach($p in $env:ARMOR1_ACL_PATHS.Split('|')){",
  "$attr=[int][IO.File]::GetAttributes($p)",
  "if([IO.Directory]::Exists($p)){$a=[IO.Directory]::GetAccessControl($p)}else{$a=[IO.File]::GetAccessControl($p)}",
  "[Console]::Out.WriteLine('P|'+$attr+'|'+$a.GetOwner($sid).Value)",
  "foreach($r in $a.GetAccessRules($true,$true,$sid)){",
  "[Console]::Out.WriteLine('R|'+[int]$r.AccessControlType+'|'+[int]$r.FileSystemRights+'|'+[int]$r.PropagationFlags+'|'+$r.IdentityReference.Value)",
  "}}",
].join("\n")

// Each path is a `P|attributes|owner` line followed by its `R|type|rights|propagation|sid`
// rules. Anything unexpected is untrusted.
export function aclTrusted(output: string, count: number): boolean {
  let seen = 0
  for (const line of output.trim().split(/\r?\n/)) {
    const p = /^P\|(\d+)\|(\S+)$/.exec(line)
    const r = /^R\|([01])\|(-?\d+)\|(\d+)\|(\S+)$/.exec(line)
    if (p) {
      seen++
      if ((Number(p[1]) & REPARSE_POINT) !== 0 || !ADMIN_SIDS.has(p[2]!)) return false
    } else if (!r) {
      return false
    } else if (r[1] === "0" && (Number(r[3]) & INHERIT_ONLY) === 0) {
      if ((Number(r[2]) & WRITE_RIGHTS) !== 0 && !ADMIN_SIDS.has(r[4]!)) return false
    }
  }
  return seen === count
}

const ACL_TIMEOUT_MS = 10_000
const RETRY_MS = 60_000
const verdicts = new Map<string, { readonly trusted: boolean; readonly at: number }>()

// A trusted folder stays trusted, since only an administrator can change it. A refusal is
// looked at again later, so an install repaired under a running client is picked up.
function windowsTrusted(paths: readonly string[]): boolean {
  const key = paths.join("|")
  const known = verdicts.get(key)
  if (known !== undefined && (known.trusted || Date.now() - known.at < RETRY_MS)) return known.trusted

  const root = process.env["SystemRoot"] ?? "C:\\Windows"
  const host = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const run = spawnSync(
    host,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ACL_SCRIPT, "utf16le").toString("base64")],
    {
      env: { ...process.env, ARMOR1_ACL_PATHS: key },
      encoding: "utf8",
      timeout: ACL_TIMEOUT_MS,
      windowsHide: true,
    },
  )
  const trusted = run.status === 0 && aclTrusted(run.stdout, paths.length)
  verdicts.set(key, { trusted, at: Date.now() })
  return trusted
}
