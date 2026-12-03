import fs from "node:fs"
import path from "node:path"
import os from "node:os"

// ---------------------------------------------------------------------------
// Finding armor1 v3, a single binary
// ---------------------------------------------------------------------------

export function launcherOf(home: string, platform: NodeJS.Platform): string {
  return path.join(home, "bin", platform === "win32" ? "armor1.exe" : "armor1")
}

// Where v3 can be installed, in the order v3 itself looks: the machine's home, then the
// user's. macOS and Windows only. Release builds of the plugin compile the test override out.
export function binaryHomes(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  userHome: string = os.homedir(),
): string[] {
  const override = process.env["ARMOR1_TEST_BINARY_HOME"]
  if (override !== undefined) return [override]
  if (platform === "darwin") {
    return ["/Library/Application Support/Armor1", path.posix.join(userHome, "Library", "Application Support", "Armor1")]
  }
  if (platform !== "win32") return []
  const p = path.win32
  const absolute = (value: string | undefined, fallback: string): string =>
    value !== undefined && p.isAbsolute(value) ? value : fallback
  return [
    p.join(absolute(env["ProgramData"], "C:\\ProgramData"), "Armor1"),
    p.join(absolute(env["LOCALAPPDATA"], p.join(userHome, "AppData", "Local")), "Armor1"),
  ]
}

// A device runs v2 or v3, never both. Any v3 marker means v3; only without one is v2 used.
// A marked home that cannot run leaves the hooks off.
export type V3 =
  | { readonly kind: "absent" }
  | { readonly kind: "off" }
  | { readonly kind: "on"; readonly home: string }

export function findV3(homes: readonly string[], platform: NodeJS.Platform = process.platform): V3 {
  const marked = homes.filter((home) => hasMarker(path.join(home, "config", "install")))
  if (marked.length === 0) return { kind: "absent" }
  const home = marked.find((home) => isFile(launcherOf(home, platform)))
  return home === undefined ? { kind: "off" } : { kind: "on", home }
}

// Only "no such file" means no marker. A marker that can't be reached, say behind a folder
// this user can't open, still means v3, so v2 is never used by mistake.
function hasMarker(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code !== "ENOENT" && code !== "ENOTDIR"
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
