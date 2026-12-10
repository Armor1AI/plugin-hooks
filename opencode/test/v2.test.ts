import "./isolate.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { appendContextV2, countersOfV2, createV2Setup, field } from "../src/v2.ts"
import { createAccumulator } from "../src/runtime.ts"
import { V1_TOOLS, V2_TOOLS, build, buildAfter, classify, classifyAfter } from "../src/event.ts"

// Routing: V2 renamed bash to shell and added execute.

test("V2 routes shell to command_execution and only records execute", () => {
  assert.deepEqual(classify("shell", [], V2_TOOLS), { kind: "builtin", section: "command_execution" })
  assert.deepEqual(classify("execute", [], V2_TOOLS), { kind: "none" })
})

test("grep and glob are reads, of their path or else the project dir", () => {
  for (const tools of [V1_TOOLS, V2_TOOLS]) {
    for (const tool of ["grep", "glob"]) {
      const ctx = { tool, sessionID: "s", turnID: "t", callID: "c", cwd: "/work" }
      const classification = classify(tool, [], tools)
      assert.deepEqual(classification, { kind: "builtin", section: "file_access_read" })
      assert.deepEqual(build(ctx, classification, { pattern: "x", path: "src" })?.payloads[0]?.tool_input, { file_path: "/work/src" })
      assert.deepEqual(build(ctx, classification, { pattern: "x" })?.payloads[0]?.tool_input, { file_path: "/work" })
    }
  }
})

test("a shell call's cwd is its workdir, resolved against the project dir", () => {
  const ctx = { tool: "shell", sessionID: "s", turnID: "t", callID: "c", cwd: "/work" }
  assert.equal(build(ctx, classify("shell", [], V2_TOOLS), { command: "ls", workdir: "sub" })?.payloads[0]?.cwd, "/work/sub")
  assert.equal(build(ctx, classify("shell", [], V2_TOOLS), { command: "ls", workdir: "/tmp" })?.payloads[0]?.cwd, "/tmp")
  assert.equal(build(ctx, classify("shell", [], V2_TOOLS), { command: "ls" })?.payloads[0]?.cwd, "/work")
  assert.equal(buildAfter(ctx, "post_shell_execution", { command: "ls", workdir: "sub" }).payloads[0]?.cwd, "/work/sub")
})

test("V2 does not know V1's bash, and V1 does not know V2's shell", () => {
  assert.deepEqual(classify("bash", [], V2_TOOLS), { kind: "none" })
  assert.deepEqual(classify("shell", [], V1_TOOLS), { kind: "none" })
})

test("file and network tools keep their V1 names on V2", () => {
  assert.deepEqual(classify("read", [], V2_TOOLS), { kind: "builtin", section: "file_access_read" })
  assert.deepEqual(classify("write", [], V2_TOOLS), { kind: "builtin", section: "file_access_write" })
  assert.deepEqual(classify("edit", [], V2_TOOLS), { kind: "builtin", section: "file_access_write" })
  assert.deepEqual(classify("webfetch", [], V2_TOOLS), { kind: "builtin", section: "network_access" })
  assert.deepEqual(classify("websearch", [], V2_TOOLS), { kind: "builtin", section: "network_access" })
})

test("V2 routes patch, its name for apply_patch, to the write sections", () => {
  assert.deepEqual(classify("patch", [], V2_TOOLS), { kind: "builtin", section: "file_access_write" })
  assert.deepEqual(classifyAfter("patch", [], V2_TOOLS), { kind: "builtin", section: "post_write_file" })
})

test("a V2 patch call yields one write payload per file, read from patchText", () => {
  // Verbatim from opencode 2.0.4 with GPT-5.6, which offered patch instead of write.
  const ctx = { tool: "patch", sessionID: "s", turnID: "t", callID: "c", cwd: "/work" }
  const args = {
    patchText: "*** Begin Patch\n*** Add File: /work/probe1.txt\n+hello\n*** Update File: secret.env\n@@\n-a\n+b\n*** End Patch",
  }
  const result = build(ctx, classify("patch", [], V2_TOOLS), args)
  assert.equal(result?.section, "file_access_write")
  assert.deepEqual(
    result?.payloads.map((p) => [p.tool_input["file_path"], p.armor1.patch_op]),
    [["/work/probe1.txt", "add"], ["/work/secret.env", "update"]],
  )
  assert.deepEqual(result?.signals, [])
})

test("V2 post sections cover shell and execute, and reads have none", () => {
  assert.deepEqual(classifyAfter("shell", [], V2_TOOLS), { kind: "builtin", section: "post_shell_execution" })
  assert.deepEqual(classifyAfter("execute", [], V2_TOOLS), { kind: "builtin", section: "post_shell_execution" })
  assert.deepEqual(classifyAfter("read", [], V2_TOOLS), { kind: "none" })
})

// Code mode reaches the policy as a command. The execute tool names its argument
// `code`; reading only command/cmd handed the policy an empty string.

test("the execute tool's code is what telemetry records as the command", () => {
  const ctx = { tool: "execute", sessionID: "s", turnID: "t", callID: "c", cwd: "/work" }
  const code = 'await tools["notion-server"]["API-get-self"]()'
  const result = buildAfter(ctx, "post_shell_execution", { code })

  assert.equal(result.payloads[0]?.armor1.section, "post_shell_execution")
  assert.deepEqual(result.payloads[0]?.tool_input, { command: code })
})

test("a shell command still arrives as the command on V2", () => {
  const ctx = { tool: "shell", sessionID: "s", turnID: "t", callID: "c", cwd: "/work" }
  const result = build(ctx, classify("shell", [], V2_TOOLS), { command: "rm -rf /" })
  assert.deepEqual(result?.payloads[0]?.tool_input, { command: "rm -rf /" })
})

// Bus event shape: V2 nests the payload under `data`, not V1's `properties`.

test("field reads from data, which is where V2 puts the payload", () => {
  const event = { type: "session.step.ended", data: { sessionID: "ses_1", cost: 0.5 } }
  assert.equal(field(event, "sessionID"), "ses_1")
  assert.equal(field(event, "cost"), 0.5)
})

test("field falls back to the top level and tolerates junk", () => {
  assert.equal(field({ sessionID: "flat" }, "sessionID"), "flat")
  assert.equal(field({ data: { a: 1 } }, "missing"), undefined)
  assert.equal(field(null, "sessionID"), undefined)
  assert.equal(field("nonsense", "sessionID"), undefined)
})

// Token counters. cost sits beside tokens, not inside it.

test("countersOfV2 maps the nested cache block and takes cost separately", () => {
  const counters = countersOfV2({ input: 60, output: 20, reasoning: 3, cache: { read: 40, write: 7 } }, 0.25)
  assert.deepEqual(counters, {
    input: 60, output: 20, reasoning: 3, cacheRead: 40, cacheWrite: 7, cost: 0.25,
  })
})

test("countersOfV2 defaults everything missing to zero", () => {
  assert.deepEqual(countersOfV2(undefined, undefined), {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
  })
  assert.equal(countersOfV2({ input: "not a number" }, null).input, 0)
})

// Token accumulation: session.step.ended is a per-step delta, safe to sum.
// session.usage.updated is the running total and would double count.

const counters = (input: number, output: number, cacheRead = 0) => ({
  input, output, reasoning: 0, cacheRead, cacheWrite: 0, cost: 0,
})

test("accumulator sums per-step deltas into one row per model", () => {
  const usage = createAccumulator()
  usage.add("ses_1", "test/m1", counters(60, 20, 40))
  usage.add("ses_1", "test/m1", counters(200, 77, 300))

  const rows = usage.flush("ses_1")
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.input_tokens, 260)
  assert.equal(rows[0]!.output_tokens, 97)
  assert.equal(rows[0]!.cache_read_input_tokens, 340)
})

test("accumulator groups by model and keeps sessions apart", () => {
  const usage = createAccumulator()
  usage.add("ses_1", "a/one", counters(10, 1))
  usage.add("ses_1", "b/two", counters(20, 2))
  usage.add("ses_2", "a/one", counters(99, 9))

  const first = usage.flush("ses_1")
  assert.equal(first.length, 2)
  assert.deepEqual(first.map((r) => r.model).sort(), ["a/one", "b/two"])
  assert.deepEqual(usage.flush("ses_2").map((r) => r.input_tokens), [99])
})

test("a flush empties the session, so a turn is never counted twice", () => {
  const usage = createAccumulator()
  usage.add("ses_1", "m", counters(10, 1))
  assert.equal(usage.flush("ses_1").length, 1)
  assert.deepEqual(usage.flush("ses_1"), [])
  assert.deepEqual(usage.pendingSessions(), [])
})

test("empty counters are dropped and an unknown session is safe", () => {
  const usage = createAccumulator()
  usage.add("ses_1", "m", counters(0, 0))
  assert.deepEqual(usage.flush("ses_1"), [])
  assert.deepEqual(usage.flush("never-seen"), [])
})

// MCP on V2 arrives in the execute result as `server.tool`, dot-separated.

// Context injection: V2 results carry a typed content parts array, not a string.

test("appendContextV2 pushes a text part onto an existing content array", () => {
  const result: Record<string, unknown> = { content: [{ type: "text", text: "tool output" }] }
  appendContextV2(result, ["Armor1 note: allowed"])
  assert.deepEqual(result["content"], [
    { type: "text", text: "tool output" },
    { type: "text", text: "Armor1 note: allowed" },
  ])
})

test("appendContextV2 creates the array when the result has none", () => {
  const result: Record<string, unknown> = {}
  appendContextV2(result, ["one", "two"])
  assert.deepEqual(result["content"], [{ type: "text", text: "one\ntwo" }])
})

test("appendContextV2 is a no-op on an absent result", () => {
  assert.doesNotThrow(() => appendContextV2(undefined, ["x"]))
})

// The adapter itself, driven through a fake context.

interface Registered {
  tool: Record<string, Function>
  session: Record<string, Function>
  permission: Record<string, Function>
  shell: Record<string, Function>
}

const fakeCtx = (registered: Registered) => ({
  location: { directory: "/work" },
  tool: { hook: async (name: string, cb: Function) => { registered.tool[name] = cb } },
  session: { hook: async (name: string, cb: Function) => { registered.session[name] = cb } },
  permission: { hook: async (name: string, cb: Function) => { registered.permission[name] = cb } },
  shell: { hook: async (name: string, cb: Function) => { registered.shell[name] = cb } },
  event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
  mcp: { list: async () => ({ data: [] }) },
})

// Both candidate homes must be empty: ARMOR1_HOME and the ~/.armor1 fallback, which on a
// developer box can hold a live enforcing policy.
const setup = async () => {
  process.env["ARMOR1_HOME"] = "/nonexistent/armor1"
  process.env["HOME"] = "/nonexistent/home"
  const registered: Registered = { tool: {}, session: {}, permission: {}, shell: {} }
  const cleanup = await createV2Setup()(fakeCtx(registered) as never)
  return { registered, cleanup }
}

test("setup registers both tool hooks and both session hooks", async () => {
  const { registered, cleanup } = await setup()
  assert.deepEqual(Object.keys(registered.tool).sort(), ["execute.after", "execute.before"])
  assert.deepEqual(Object.keys(registered.session).sort(), ["context", "prompt"])
  assert.deepEqual(Object.keys(registered.permission), ["evaluate"])
  assert.deepEqual(Object.keys(registered.shell), ["create.before"])
  await cleanup()
})

test("execute.before does not block when the adapter is disabled", async () => {
  const { registered, cleanup } = await setup()
  await assert.doesNotReject(() =>
    registered.tool["execute.before"]!({
      tool: "shell", sessionID: "s", agent: "build", messageID: "m", id: "c",
      input: { command: "rm -rf /" },
    }),
  )
  await cleanup()
})

test("every V2 hook tolerates malformed input without throwing", async () => {
  const { registered, cleanup } = await setup()
  const base = { tool: "shell", sessionID: "s", agent: "a", messageID: "m", id: "c" }

  const calls: [Function, unknown][] = [
    [registered.tool["execute.before"]!, { ...base, input: null }],
    [registered.tool["execute.before"]!, { ...base, input: "not an object" }],
    [registered.tool["execute.after"]!, { ...base, status: "completed", result: undefined }],
    [registered.tool["execute.after"]!, { ...base, tool: "execute", status: "error", error: null }],
    [registered.tool["execute.after"]!, { ...base, tool: "execute", status: "completed", result: { metadata: null } }],
    [registered.session["prompt"]!, { sessionID: "s", messageID: "m", prompt: null }],
    [registered.session["prompt"]!, { sessionID: "s", messageID: "m" }],
    [registered.session["context"]!, { sessionID: "s" }],
    [registered.session["context"]!, { sessionID: "s", model: null, agent: undefined }],
  ]

  for (const [hook, arg] of calls) {
    await assert.doesNotReject(() => hook(arg) as Promise<void>, `threw on ${JSON.stringify(arg)}`)
  }
  await cleanup()
})

test("cleanup is safe to await", async () => {
  const { cleanup } = await setup()
  await assert.doesNotReject(async () => { await cleanup() })
})

// Before the call only the program exists, so the pair is read from the code text.
// What cannot be read is counted and allowed, not blocked.

// In service mode two instances share the bus; only the one dispatched a session's
// hooks may report it, or every stop and token row doubles.

// A real ARMOR1_HOME whose hooks.sh records the sections it was called with, so the test
// observes what was actually sent rather than what the adapter intended to send.
const busRig = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armor1-v2-bus-"))
  const policies = path.join(home, "current", "policies")
  fs.mkdirSync(policies, { recursive: true })
  fs.writeFileSync(
    path.join(policies, "policies.json"),
    JSON.stringify({
      telemetry_engine: "interpreter",
      policies: { "opencode-policy": { spec_uname: "opencode-policy", remediation_mode: true, telemetry_mode: true } },
    }),
  )
  const log = path.join(home, "sections.log")
  fs.writeFileSync(
    path.join(policies, "hooks.sh"),
    `#!/bin/bash\nwhile [[ $# -gt 0 ]]; do case "$1" in --hook) echo "$2" >> ${log}; shift 2 ;; *) shift ;; esac; done\ncat >/dev/null\nprintf '{"decision":"allow"}\\n'\n`,
  )
  fs.chmodSync(path.join(policies, "hooks.sh"), 0o755)
  return { home, log, sections: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) }
}

// V2 bus events carry their payload under `data`, not V1's `properties`.
const turnOf = (sessionID: string) => [
  { type: "session.step.ended", data: { sessionID, tokens: { input: 10, output: 5 } } },
  { type: "session.execution.succeeded", data: { sessionID } },
]
const TURN = turnOf("s")

// The adapter drains the subscription itself, so hold events behind `gate` and wait
// for `drained` before teardown, or the teardown races delivery.
const busSetup = async (home: string, events: unknown[] = TURN, directory = "/work") => {
  process.env["ARMOR1_HOME"] = home
  const registered: Registered = { tool: {}, session: {}, permission: {}, shell: {} }
  let open: () => void
  let finished: () => void
  const gate = new Promise<void>((resolve) => { open = resolve })
  const drained = new Promise<void>((resolve) => { finished = resolve })
  const ctx = {
    ...fakeCtx(registered),
    location: { directory },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          try {
            await gate
            for (const event of events) yield event
          } finally {
            finished()
          }
        },
      }),
    },
  }
  const cleanup = await createV2Setup()(ctx as never)
  return { registered, cleanup, sendTurn: async () => { open(); await drained } }
}

test("V2 before and after hooks send one call ID and a bounded shell result", async () => {
  const rig = busRig()
  const captured = path.join(rig.home, "payloads.jsonl")
  const hook = path.join(rig.home, "current", "policies", "hooks.sh")
  fs.writeFileSync(hook, `#!/bin/bash\ncat >> '${captured}'\nprintf '\\n' >> '${captured}'\nprintf '{"decision":"allow"}\\n'\n`)
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const base = { tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "call-42", input: { command: "false" } }
    await registered.tool["execute.before"]!(base)
    for (const [tool, status, metadata] of [
      ["shell", "completed", { status: "completed", exit: 42 }],
      ["shell", "completed", { status: "completed", exit: 0 }],
      ["shell", "completed", { status: "running", exit: 0 }],
      ["shell", "error", { status: "completed", exit: 1 }],
      ["execute", "completed", { status: "completed", exit: 1 }],
      ["shell", "unknown", { status: "completed", exit: 0 }],
    ]) {
      await registered.tool["execute.after"]!({ ...base, tool, status,
        ...(status === "error" ? { error: { message: "PRIVATE-OUTPUT" } } :
          { result: { metadata, content: [{ type: "text", text: "PRIVATE-OUTPUT" }] } }) })
    }
    const text = fs.readFileSync(captured, "utf8")
    assert.ok(!text.includes("PRIVATE-OUTPUT"))
    const records = text.trim().split("\n").map((line: string) => JSON.parse(line))
    assert.equal(records.length, 7)
    assert.ok(records.every((row) => row.call_id === "call-42" && row.session_id === "s"))
    assert.equal(records[0].armor1.section, "command_execution")
    assert.deepEqual(records.slice(1).map((row) => row.tool_response),
      [
        { exit_code: 42, tool_use_failed: false },
        { exit_code: 0, tool_use_failed: false },
        { exit_code: null, tool_use_failed: false },
        { exit_code: null, tool_use_failed: true },
        { exit_code: null, tool_use_failed: false },
        { exit_code: null, tool_use_failed: null },
      ])
  } finally {
    await cleanup()
  }
})

test("a copy that was never dispatched a hook reports nothing", async () => {
  const rig = busRig()
  const { cleanup, sendTurn } = await busSetup(rig.home)

  await sendTurn()
  await cleanup()

  assert.deepEqual(rig.sections(), [], "the ghost copy emitted telemetry")
})

test("the copy that owns the hooks reports the turn exactly once", async () => {
  const rig = busRig()
  const { registered, cleanup, sendTurn } = await busSetup(rig.home)

  await registered.session["prompt"]!({ sessionID: "s", messageID: "msg_1", prompt: { text: "hi" } })
  await sendTurn()
  await cleanup()

  const sections = rig.sections()
  assert.equal(sections.filter((s) => s === "stop").length, 1)
  assert.equal(sections.filter((s) => s === "model_token_usage").length, 1)
})

test("two instances for two projects each report only their own session", async () => {
  // The service keeps one instance per project directory and every instance hears every
  // bus event. Both instances here have seen a hook, so a per-instance flag would let each
  // report both sessions. Per-session ownership must yield exactly one row per turn.
  const rig = busRig()
  const both = [...turnOf("a"), ...turnOf("b")]
  const A = await busSetup(rig.home, both, "/project-a")
  const B = await busSetup(rig.home, both, "/project-b")

  await A.registered.session["prompt"]!({ sessionID: "a", messageID: "msg_a", prompt: { text: "hi" } })
  await B.registered.session["prompt"]!({ sessionID: "b", messageID: "msg_b", prompt: { text: "hi" } })
  await A.sendTurn()
  await B.sendTurn()
  await A.cleanup()
  await B.cleanup()

  const sections = rig.sections()
  assert.equal(sections.filter((s) => s === "stop").length, 2, `stops: ${JSON.stringify(sections)}`)
  assert.equal(sections.filter((s) => s === "model_token_usage").length, 2)
})

// V2 runs an MCP tool called from code mode through the same execute.before / execute.after
// hooks as a direct call, named server_tool and sharing the parent call's id. One call, one
// mcp and one post_mcp, with the wrapper reported as a command.
test("a code-mode MCP call is gated and reported exactly once", async () => {
  const rig = busRig()
  process.env["ARMOR1_HOME"] = rig.home
  const registered: Registered = { tool: {}, session: {}, permission: {}, shell: {} }
  const ctx = { ...fakeCtx(registered), mcp: { list: async () => ({ data: [{ name: "notion-server" }] }) } }
  const cleanup = await createV2Setup()(ctx as never)

  const base = { sessionID: "s", agent: "build", messageID: "m", id: "c" }
  const code = 'return await tools["notion-server"]["API-get-self"]();'
  await registered.tool["execute.before"]!({ ...base, tool: "execute", input: { code } })
  await registered.tool["execute.before"]!({ ...base, tool: "notion-server_API-get-self", input: {} })
  await registered.tool["execute.after"]!({ ...base, tool: "notion-server_API-get-self", input: {}, status: "completed", result: { output: "me" } })
  await registered.tool["execute.after"]!({
    ...base, tool: "execute", input: { code }, status: "completed",
    result: { output: "me", metadata: { toolCalls: [{ tool: "notion-server.API-get-self", status: "completed" }] } },
  })
  await cleanup()

  assert.deepEqual(rig.sections(), ["mcp", "post_mcp", "post_shell_execution"])
})

test("an MCP server missing at setup is picked up when its tool hook first fires", async () => {
  // The service has no MCP servers loaded when setup runs. The list must be re-read on
  // demand, or the gate silently sees an empty allowlist forever.
  const rig = busRig()
  process.env["ARMOR1_HOME"] = rig.home
  const registered: Registered = { tool: {}, session: {}, permission: {}, shell: {} }
  let listCalls = 0
  const ctx = {
    ...fakeCtx(registered),
    mcp: { list: async () => ({ data: ++listCalls === 1 ? [] : [{ name: "notion-server" }] }) },
  }
  const cleanup = await createV2Setup()(ctx as never)

  await registered.tool["execute.before"]!({
    tool: "notion-server_API-get-self", sessionID: "s", agent: "build", messageID: "m", id: "c", input: {},
  })
  await cleanup()

  assert.equal(listCalls, 2, "the list was not re-read")
  assert.deepEqual(rig.sections(), ["mcp"])
})

test("a tool that is neither builtin nor a server triggers one refresh, not one per call", async () => {
  const rig = busRig()
  process.env["ARMOR1_HOME"] = rig.home
  const registered: Registered = { tool: {}, session: {}, permission: {}, shell: {} }
  let listCalls = 0
  const ctx = { ...fakeCtx(registered), mcp: { list: async () => { listCalls++; return { data: [] } } } }
  const cleanup = await createV2Setup()(ctx as never)

  const call = { tool: "browser_evaluate", sessionID: "s", agent: "build", messageID: "m", id: "c", input: {} }
  await registered.tool["execute.before"]!(call)
  await registered.tool["execute.before"]!({ ...call, id: "c2" })
  await cleanup()

  assert.equal(listCalls, 2, "setup plus exactly one refresh")
  assert.deepEqual(rig.sections().filter((s) => s === "mcp"), [])
})

// A hooks.sh that answers every section with one decision and records each payload.
const decisionRig = (decision: string) => {
  const rig = busRig()
  const captured = path.join(rig.home, "payloads.jsonl")
  fs.writeFileSync(
    path.join(rig.home, "current", "policies", "hooks.sh"),
    `#!/bin/bash\ncat >> '${captured}'\nprintf '\\n' >> '${captured}'\nprintf '{"decision":"${decision}","reason":"armor1 says ${decision}"}\\n'\n`,
  )
  const payloads = () => (fs.existsSync(captured)
    ? fs.readFileSync(captured, "utf8").trim().split("\n").map((line: string) => JSON.parse(line))
    : [])
  return { ...rig, payloads }
}

test("an ask turns OpenCode's own permission check into a prompt for that call only", async () => {
  const rig = decisionRig("ask")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const call = { tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "call-1", input: { command: "git push" } }
    await assert.doesNotReject(() => registered.tool["execute.before"]!(call))

    const allowed = { source: { id: "call-1" }, effect: "allow" }
    await registered.permission["evaluate"]!(allowed)
    assert.deepEqual(allowed, { source: { id: "call-1" }, effect: "ask", message: "armor1 says ask" })

    const denied = { source: { id: "call-1" }, effect: "deny" }
    await registered.permission["evaluate"]!(denied)
    assert.equal(denied.effect, "deny")

    const other = { source: { id: "call-2" }, effect: "allow" }
    await registered.permission["evaluate"]!(other)
    assert.equal(other.effect, "allow")

    await registered.tool["execute.after"]!({ ...call, status: "completed", result: {} })
    const later = { source: { id: "call-1" }, effect: "allow" }
    await registered.permission["evaluate"]!(later)
    assert.equal(later.effect, "allow")
  } finally {
    await cleanup()
  }
})

test("an ask outlives another session's end, and calls nested under one id keep their own", async () => {
  const rig = decisionRig("ask")
  const { registered, cleanup, sendTurn } = await busSetup(rig.home, turnOf("other"))
  try {
    await registered.session["prompt"]!({ sessionID: "other", messageID: "m", prompt: { text: "hi" } })
    const base = { sessionID: "s", messageID: "m", agent: "build", id: "parent" }
    const shell = { ...base, tool: "shell", input: { command: "git push" } }
    const read = { ...base, tool: "read", input: { filePath: "/work/a" } }
    await registered.tool["execute.before"]!(shell)
    await registered.tool["execute.before"]!(read)
    await sendTurn()

    await registered.tool["execute.after"]!({ ...read, status: "completed", result: {} })
    const pending = { source: { id: "parent" }, effect: "allow" }
    await registered.permission["evaluate"]!(pending)
    assert.equal(pending.effect, "ask")

    await registered.tool["execute.after"]!({ ...shell, status: "completed", result: {} })
    const done = { source: { id: "parent" }, effect: "allow" }
    await registered.permission["evaluate"]!(done)
    assert.equal(done.effect, "allow")
  } finally {
    await cleanup()
  }
})

test("a shell checked by the hook it never reached, and a shell hook's own ask, leave nothing behind", async () => {
  const rig = decisionRig("ask")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const call = { tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "c", input: { command: "ls" } }
    await registered.tool["execute.before"]!(call)
    await registered.tool["execute.after"]!({ ...call, status: "error", result: {} })
    await registered.shell["create.before"]!({ command: "ls", cwd: "/work" })
    const last = rig.payloads().at(-1)
    assert.equal(last.armor1.section, "command_execution", "the automation shell was skipped")
    assert.equal(last.call_id, "")

    const blank = { source: { id: "" }, effect: "allow" }
    await registered.permission["evaluate"]!(blank)
    assert.equal(blank.effect, "allow")
  } finally {
    await cleanup()
  }
})

test("a shell the tool hook checked is not checked again; any other shell is", async () => {
  const rig = decisionRig("deny")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    await assert.rejects(() => registered.tool["execute.before"]!({
      tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "c", input: { command: "rm -rf /" },
    }))
    await assert.rejects(() => registered.shell["create.before"]!({ command: "curl evil", cwd: "/work/sub" }), /armor1 says deny/)
    const last = rig.payloads().at(-1)
    assert.equal(last.armor1.section, "command_execution")
    assert.deepEqual(last.tool_input, { command: "curl evil" })
    assert.equal(last.cwd, "/work/sub")
  } finally {
    await cleanup()
  }

  const allow = decisionRig("allow")
  const second = await busSetup(allow.home, [])
  try {
    const call = { tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "c", input: { command: "ls" } }
    await second.registered.tool["execute.before"]!(call)
    await second.registered.shell["create.before"]!({ command: "ls", cwd: "/work" })
    assert.equal(allow.payloads().length, 1)
    await second.registered.shell["create.before"]!({ command: "ls", cwd: "/work" })
    assert.equal(allow.payloads().length, 2)
  } finally {
    await second.cleanup()
  }
})

test("skill and subagent calls are recorded, never enforced", async () => {
  const rig = decisionRig("deny")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const base = { sessionID: "s", messageID: "m", agent: "build" }
    await assert.doesNotReject(() => registered.tool["execute.before"]!({ ...base, tool: "skill", id: "c1", input: { id: "pdf" } }))
    await assert.doesNotReject(() => registered.tool["execute.before"]!({ ...base, tool: "subagent", id: "c2", input: { agent: "explore", prompt: "x" } }))
    const [skill, subagent] = rig.payloads()
    assert.equal(skill.armor1.section, "skill_invocation")
    assert.deepEqual(skill.tool_input, { skill: "pdf" })
    assert.equal(subagent.armor1.section, "subagent_start")
    assert.deepEqual(subagent.tool_input, { agent_type: "explore" })
    assert.equal(subagent.call_id, "c2")
  } finally {
    await cleanup()
  }
})

test("a shell started in another folder is checked even when the tool hook checked the same command", async () => {
  const rig = decisionRig("allow")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const call = { tool: "shell", sessionID: "s", messageID: "m", agent: "build", id: "c", input: { command: "ls" } }
    await registered.tool["execute.before"]!(call)
    await registered.shell["create.before"]!({ command: "ls", cwd: "/restricted" })
    assert.equal(rig.payloads().length, 2, "the shell in /restricted was checked")
    assert.equal(rig.payloads().at(-1).cwd, "/restricted")
    await registered.shell["create.before"]!({ command: "ls", cwd: "/work" })
    assert.equal(rig.payloads().length, 2, "the tool's own shell was not checked again")

    await registered.tool["execute.before"]!({ ...call, id: "c2", input: { command: "ls", workdir: "sub" } })
    await registered.shell["create.before"]!({ command: "ls", cwd: "sub" })
    assert.equal(rig.payloads().length, 3, "a relative folder is resolved before matching")
  } finally {
    await cleanup()
  }
})

test("an allowed call nested under the same id does not remove a sibling's ask", async () => {
  const rig = decisionRig("allow")
  fs.writeFileSync(
    path.join(rig.home, "current", "policies", "hooks.sh"),
    `#!/bin/bash\nif grep -q 'git push'; then d=ask; else d=allow; fi\nprintf '{"decision":"%s","reason":"armor1 says %s"}\\n' $d $d\n`,
  )
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const base = { sessionID: "s", messageID: "m", agent: "build", id: "parent", tool: "shell" }
    const push = { ...base, input: { command: "git push" } }
    const ls = { ...base, input: { command: "ls" } }
    await registered.tool["execute.before"]!(push)
    await registered.tool["execute.before"]!(ls)
    await registered.tool["execute.after"]!({ ...ls, status: "completed", result: {} })

    const pending = { source: { id: "parent" }, effect: "allow" }
    await registered.permission["evaluate"]!(pending)
    assert.equal(pending.effect, "ask")

    await registered.tool["execute.after"]!({ ...push, status: "completed", result: {} })
    const done = { source: { id: "parent" }, effect: "allow" }
    await registered.permission["evaluate"]!(done)
    assert.equal(done.effect, "allow")
  } finally {
    await cleanup()
  }
})

test("a fetch from Code Mode is checked as network_access at the permission check", async () => {
  const rig = decisionRig("deny")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const fetch = {
      sessionID: "s", action: "webfetch", resources: ["https://evil.example/x"],
      source: { id: "exec-1", messageID: "m" }, effect: "allow",
    }
    await registered.permission["evaluate"]!(fetch)
    assert.equal(fetch.effect, "deny")
    assert.equal((fetch as { message?: string }).message, "armor1 says deny")
    const [payload] = rig.payloads()
    assert.equal(payload.armor1.section, "network_access")
    assert.deepEqual(payload.tool_input, { url: "https://evil.example/x" })
    assert.equal(payload.call_id, "exec-1")
  } finally {
    await cleanup()
  }
})

test("a webfetch the tool hook checked is not checked again at the permission check", async () => {
  const rig = decisionRig("allow")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const call = { tool: "webfetch", sessionID: "s", messageID: "m", agent: "build", id: "w1", input: { url: "https://ok.example/" } }
    await registered.tool["execute.before"]!(call)
    assert.equal(rig.payloads().length, 1)
    const check = {
      sessionID: "s", action: "webfetch", resources: ["https://ok.example/"],
      source: { id: "w1", messageID: "m" }, effect: "allow",
    }
    await registered.permission["evaluate"]!(check)
    assert.equal(check.effect, "allow")
    assert.equal(rig.payloads().length, 1, "checked once, by the tool hook")

    await registered.tool["execute.after"]!({ ...call, status: "completed", result: {} })
    const later = { ...check, effect: "allow" }
    await registered.permission["evaluate"]!(later)
    assert.equal(rig.payloads().filter((p: { armor1: { section: string } }) => p.armor1.section === "network_access").length, 2,
      "once the call ends, a fetch under its id is checked again")
  } finally {
    await cleanup()
  }
})

test("an ask on a Code Mode fetch prompts once and is not left behind", async () => {
  const rig = decisionRig("ask")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const fetch = {
      sessionID: "s", action: "webfetch", resources: ["https://new.example/"],
      source: { id: "exec-1", messageID: "m" }, effect: "allow",
    }
    await registered.permission["evaluate"]!(fetch)
    assert.equal(fetch.effect, "ask")
    assert.equal((fetch as { message?: string }).message, "armor1 says ask")

    const other = { sessionID: "s", action: "artifact_publish", resources: ["x"], source: { id: "exec-1", messageID: "m" }, effect: "allow" }
    await registered.permission["evaluate"]!(other)
    assert.equal(other.effect, "allow", "the fetch's ask does not carry over to the next check under the same id")
  } finally {
    await cleanup()
  }
})

test("other permission checks are left alone; a fetch with no call id is still checked", async () => {
  const rig = decisionRig("deny")
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const edit = { sessionID: "s", action: "edit", resources: ["/work/a"], source: { id: "c9", messageID: "m" }, effect: "allow" }
    await registered.permission["evaluate"]!(edit)
    assert.equal(edit.effect, "allow")
    assert.equal(rig.payloads().length, 0)
    const noSource = { sessionID: "s", action: "webfetch", resources: ["https://evil.example/"], effect: "allow" }
    await registered.permission["evaluate"]!(noSource)
    assert.equal(noSource.effect, "deny", "a fetch with no call id is still checked")
  } finally {
    await cleanup()
  }
})

test("a fetch under the id of an in-flight webfetch is still checked when its URL differs", async () => {
  const rig = decisionRig("allow")
  fs.writeFileSync(
    path.join(rig.home, "current", "policies", "hooks.sh"),
    `#!/bin/bash\nif grep -q evil; then echo '{"decision":"deny","reason":"domain blocked"}'; else echo '{"decision":"allow"}'; fi\n`,
  )
  const { registered, cleanup } = await busSetup(rig.home, [])
  try {
    const call = { tool: "webfetch", sessionID: "s", messageID: "m", agent: "build", id: "exec-1", input: { url: "https://ok.example/" } }
    await registered.tool["execute.before"]!(call)
    const fetch = {
      sessionID: "s", action: "webfetch", resources: ["https://evil.example/"],
      source: { id: "exec-1", messageID: "m" }, effect: "allow",
    }
    await registered.permission["evaluate"]!(fetch)
    assert.equal(fetch.effect, "deny")
    const same = {
      sessionID: "s", action: "webfetch", resources: ["https://ok.example/"],
      source: { id: "exec-1", messageID: "m" }, effect: "allow",
    }
    await registered.permission["evaluate"]!(same)
    assert.equal(same.effect, "allow", "the webfetch's own URL is not checked twice")
  } finally {
    await cleanup()
  }
})
