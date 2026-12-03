import "./isolate.ts"
import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { binaryHomes, findV3 } from "../src/install.ts"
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

test("the homes are the ones v3 uses on each system", async () => {
  await withV3(undefined, () => {
    const at = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, user: string) =>
      binaryHomes(env, platform, user)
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

test("the machine's home wins over the user's, and one that cannot run gives way", () => {
  const system = v3("protected")
  const user = v3("experimental")
  assert.deepEqual(findV3([system, user], "darwin"), { kind: "on", home: system })
  fs.unlinkSync(path.join(system, "bin", "armor1"))
  assert.deepEqual(findV3([system, user], "darwin"), { kind: "on", home: user })
})

test("without any v3 marker the device is v2", async () => {
  const home = v3(undefined)
  assert.deepEqual(findV3([home, "/nonexistent"], "darwin"), { kind: "absent" })
  const load = await withV3(home, () => loadConfig({ ARMOR1_HOME: v2() }))
  assert.equal(load.kind === "ok" && load.config.runner, "script")
})

test("a marked v3 home that cannot run leaves the hooks off, never v2", async () => {
  const broken = {
    "launcher missing": (launcher: string) => fs.unlinkSync(launcher),
    "launcher is a folder": (launcher: string) => {
      fs.unlinkSync(launcher)
      fs.mkdirSync(launcher)
    },
    "launcher is a broken link": (launcher: string) => {
      fs.unlinkSync(launcher)
      fs.symlinkSync(`${launcher}.gone`, launcher)
    },
  }
  for (const [name, breakIt] of Object.entries(broken)) {
    const home = v3("protected")
    breakIt(path.join(home, "bin", "armor1"))
    assert.deepEqual(findV3([home], "darwin"), { kind: "off" }, name)
    const load = await withV3(home, () => loadConfig({ ARMOR1_HOME: v2() }))
    assert.equal(load.kind, "missing", name)
  }
})

test("a v3 marker this user can't reach still means v3, so hooks stay off", async () => {
  const home = v3("protected")
  const config = path.join(home, "config")
  fs.chmodSync(config, 0o000)
  try {
    assert.equal(findV3([home], "darwin").kind, "on", "the launcher is still there to run")
    fs.unlinkSync(path.join(home, "bin", "armor1"))
    assert.deepEqual(findV3([home], "darwin"), { kind: "off" })
    const load = await withV3(home, () => loadConfig({ ARMOR1_HOME: v2() }))
    assert.equal(load.kind, "missing")
  } finally {
    fs.chmodSync(config, 0o755)
  }
})

test("a launcher reached through a link still runs", () => {
  const home = v3("experimental")
  const launcher = path.join(home, "bin", "armor1")
  fs.renameSync(launcher, `${launcher}.real`)
  fs.symlinkSync(`${launcher}.real`, launcher)
  assert.deepEqual(findV3([home], "darwin"), { kind: "on", home })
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
