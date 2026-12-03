import "./isolate.ts"
import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { aclTrusted, binaryHomes, findBinaryHome, ownedBy, type BinaryHome } from "../src/install.ts"
import { binarySpec, candidates, createConfigSource, loadConfig, parseDecision, runHook } from "../src/hook.ts"
import type { HookPayload } from "../src/types.ts"

const payload = { armor1: { section: "command_execution" } } as unknown as HookPayload
const root = fs.mkdtempSync(path.join(os.tmpdir(), "armor1-v3-"))
after(() => fs.rmSync(root, { recursive: true, force: true }))
const temp = (): string => fs.mkdtempSync(path.join(root, "home-"))
const document = (remediation: boolean, telemetry: boolean): string =>
  JSON.stringify({
    remediation_mode: true,
    telemetry_mode: true,
    policies: { "opencode-policy": { remediation_mode: remediation, telemetry_mode: telemetry } },
  })

function v3(marker: string | undefined, modes: [boolean, boolean] = [true, true]): string {
  const home = temp()
  for (const dir of ["config", "bin", "policies"]) fs.mkdirSync(path.join(home, dir))
  if (marker !== undefined) fs.writeFileSync(path.join(home, "config", "install"), `${marker}\n`)
  fs.writeFileSync(
    path.join(home, "bin", "armor1"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$(dirname "$0")/args"',
      'printf "%s|%s" "${ARMOR1_HOME:-unset}" "${ARMOR1_SETTINGS_FILE:-unset}" > "$(dirname "$0")/env"',
      'cat > "$(dirname "$0")/stdin"',
      `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"v3 says no"}}'`,
    ].join("\n"),
    { mode: 0o755 },
  )
  fs.writeFileSync(path.join(home, "policies", "policies.json"), document(...modes))
  return home
}

function v2(): string {
  const home = temp()
  fs.mkdirSync(path.join(home, "1.4.0+abc", "policies"), { recursive: true })
  fs.writeFileSync(path.join(home, "current"), "1.4.0+abc\n")
  fs.writeFileSync(path.join(home, "1.4.0+abc", "policies", "policies.json"), document(true, true))
  return home
}

async function withEnv<T>(vars: Record<string, string | undefined>, run: () => T | Promise<T>): Promise<T> {
  const set = (values: Record<string, string | undefined>): void => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]))
  set(vars)
  try {
    return await run()
  } finally {
    set(before)
  }
}

const withV3 = <T>(home: string | undefined, run: () => T | Promise<T>): Promise<T> =>
  withEnv({ ARMOR1_TEST_BINARY_HOME: home }, run)

const homes = (system: string, user: string): BinaryHome[] => [
  { home: system, mode: "protected" },
  { home: user, mode: "experimental" },
]

test("the homes are the ones v3 uses on each system", async () => {
  await withV3(undefined, () => {
    const at = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, user: string) =>
      binaryHomes(env, platform, user).map((h) => h.home)
    assert.deepEqual(at({}, "darwin", "/Users/n"), [
      "/Library/Application Support/Armor1",
      "/Users/n/Library/Application Support/Armor1",
    ])
    assert.deepEqual(at({}, "linux", "/home/n"), [], "Linux is not supported")
    assert.deepEqual(at({ ProgramData: "D:\\PD", LOCALAPPDATA: "D:\\LA" }, "win32", "C:\\Users\\n"), [
      "D:\\PD\\Armor1",
      "D:\\LA\\Armor1",
    ])
    assert.deepEqual(at({}, "win32", "C:\\Users\\n"), [
      "C:\\ProgramData\\Armor1",
      "C:\\Users\\n\\AppData\\Local\\Armor1",
    ])
  })
})

test("a protected home wins, and counts only when it is trusted", () => {
  const system = v3("protected")
  const user = v3("experimental")
  assert.equal(findBinaryHome(homes(system, user), "darwin", () => true)?.home, system)
  assert.equal(findBinaryHome(homes(system, user), "darwin", () => false)?.home, user)
})

test("a home without its own marker is not v3", () => {
  const none = v3(undefined)
  const wrong = v3("experimental")
  for (const system of [none, wrong, "/nonexistent"])
    assert.equal(findBinaryHome(homes(system, "/nonexistent"), "darwin", () => true), undefined)
})

test("a v3 home whose launcher is missing, a folder or a link is off, never v2", async () => {
  const make = {
    missing: (launcher: string) => fs.unlinkSync(launcher),
    folder: (launcher: string) => {
      fs.unlinkSync(launcher)
      fs.mkdirSync(launcher)
    },
    link: (launcher: string) => {
      fs.renameSync(launcher, `${launcher}.real`)
      fs.symlinkSync(`${launcher}.real`, launcher)
    },
  }
  for (const [name, broken] of Object.entries(make)) {
    const home = v3("experimental")
    broken(path.join(home, "bin", "armor1"))
    const load = await withV3(home, () => loadConfig({ ARMOR1_HOME: v2() }))
    assert.equal(load.kind, "missing", name)
  }
})

test("ownership: another user's, world-writable and linked files are refused", () => {
  const file = path.join(temp(), "f")
  fs.writeFileSync(file, "x", { mode: 0o644 })
  const uid = fs.statSync(file).uid
  assert.equal(ownedBy(file, uid), true)
  assert.equal(ownedBy(file, uid + 1), false)
  fs.chmodSync(file, 0o646)
  assert.equal(ownedBy(file, uid), false)
  fs.chmodSync(file, 0o644)
  fs.symlinkSync(file, `${file}.link`)
  assert.equal(ownedBy(`${file}.link`, uid), false)
})

test("Windows access lists: only administrators may own or write", () => {
  const owner = "P|16|S-1-5-18"
  const admin = "R|0|2032127|0|S-1-5-32-544"
  const read = "R|0|1179817|0|S-1-5-32-545"
  assert.equal(aclTrusted([owner, admin, read].join("\r\n"), 1), true)
  assert.equal(aclTrusted([owner, admin, "R|0|-1610612736|0|S-1-5-32-545"].join("\n"), 1), true)
  const refused: string[][] = [
    ["P|16|S-1-5-21-1-2-3-1001", admin],
    ["P|1040|S-1-5-18", admin],
    [owner, "R|0|2|0|S-1-5-32-545"],
    [owner, "R|0|1245631|0|S-1-5-21-1-2-3-1001"],
    [owner, "R|0|268435456|0|S-1-1-0"],
    [owner, "R|0|1073741824|0|S-1-1-0"],
    [owner, "garbage"],
    [owner, "R|0|x|0|S-1-1-0"],
    [],
  ]
  for (const lines of refused) assert.equal(aclTrusted(lines.join("\n"), 1), false, lines.join(" / "))
  assert.equal(aclTrusted([owner, "R|1|2|0|S-1-1-0"].join("\n"), 1), true, "a deny rule grants nothing")
  assert.equal(aclTrusted([owner, "R|0|2|2|S-1-3-0"].join("\n"), 1), true, "inherit-only is not this object's")
  assert.equal(aclTrusted([owner, admin].join("\n"), 2), false, "every path must be reported")
})

test("v3 without a policy document is off, never v2", async () => {
  const home = v3("experimental")
  fs.unlinkSync(path.join(home, "policies", "policies.json"))
  const old = v2()
  assert.equal((await withV3(home, () => loadConfig({ ARMOR1_HOME: old }))).kind, "missing")
})

test("on Windows the binary is run directly, not detached", () => {
  const spec = binarySpec("/a/armor1", ["--policy", "p"], "win32")
  assert.deepEqual(spec, { file: "/a/armor1", argv: ["hook", "--policy", "p"], detached: false })
})

test("a v3 call carries v3's command line, no v2 variables, and its denial comes back", async () => {
  const home = v3("experimental")
  const load = await withV3(home, () => loadConfig({}))
  assert.ok(load.kind === "ok")
  const v2Vars = { ARMOR1_HOME: undefined, ARMOR1_SETTINGS_FILE: undefined }
  const decision = await withEnv(v2Vars, () => runHook(load.config, "command_execution", payload))
  assert.deepEqual(decision, { kind: "deny", reason: "v3 says no" })
  const read = (name: string) => fs.readFileSync(path.join(home, "bin", name), "utf8")
  assert.deepEqual(read("args").trim().split("\n"), [
    "hook", "--policy", "opencode-policy", "--hook", "command_execution", "--policy-enabled", "--telemetry-enabled",
  ])
  assert.deepEqual(JSON.parse(read("stdin")), payload)
  assert.equal(read("env"), "unset|unset")
})

test("v3 is not run when neither mode applies, which it would read as both", async () => {
  for (const [modes, section] of [[[false, false], "command_execution"], [[true, false], "stop"]] as const) {
    const home = v3("experimental", [...modes])
    const load = await withV3(home, () => loadConfig({}))
    assert.ok(load.kind === "ok")
    assert.deepEqual(await runHook(load.config, section, payload), { kind: "allow" })
    assert.equal(fs.existsSync(path.join(home, "bin", "args")), false)
  }
})

test("an empty answer object is an allow", () => {
  assert.deepEqual(parseDecision("{}\n", 0), { kind: "allow" })
})

test("a running client follows v2 to v3 and back, and a changed policy", async () => {
  const old = v2()
  const home = v3("experimental")
  const env = { ARMOR1_HOME: old }
  let loads = 0
  const source = createConfigSource(
    () => {
      loads++
      return loadConfig(env)
    },
    () => candidates(env),
  )
  const runner = () => {
    const loaded = source()
    return loaded.kind === "ok" ? loaded.config.runner : loaded.kind
  }

  assert.equal(runner(), "script")
  assert.equal(runner(), "script")
  assert.equal(loads, 1, "an unchanged document is not read again")

  await withV3(home, () => {
    assert.equal(runner(), "binary")
    fs.writeFileSync(path.join(home, "policies", "policies.json"), document(false, true))
    const loaded = source()
    assert.equal(loaded.kind === "ok" && loaded.config.policyEnabled, false)
    fs.unlinkSync(path.join(home, "config", "install"))
    assert.equal(runner(), "script")
  })
})

test("v3 enforces or records only when the document and the policy both say so", async () => {
  const home = v3("experimental")
  const write = (doc: Record<string, unknown>) =>
    fs.writeFileSync(
      path.join(home, "policies", "policies.json"),
      JSON.stringify({ ...doc, policies: { "opencode-policy": { remediation_mode: true, telemetry_mode: true } } }),
    )
  write({ remediation_mode: false, telemetry_mode: true })
  let load = await withV3(home, () => loadConfig({}))
  assert.ok(load.kind === "ok")
  assert.equal(load.config.policyEnabled, false)
  assert.equal(load.config.telemetryEnabled, true)
  write({ remediation_mode: true })
  load = await withV3(home, () => loadConfig({}))
  assert.ok(load.kind === "ok")
  assert.equal(load.config.policyEnabled, true)
  assert.equal(load.config.telemetryEnabled, false)
})
