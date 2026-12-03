import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, type RunRequest } from "./agent.js";
import { Assistant, PA_PROMPT, type WorkflowControl } from "./assistant.js";
import { staticConfig, type WorkflowInput } from "./config.js";
import type { CliRunInput } from "./cli.js";
import { Db } from "./db.js";
import { ARRIVE_HOME, MANUAL_PLAN, RecordingNotifier, pair, reply, setup, toolUse } from "./testkit.js";

const send = (id: string, text: string) => reply("tool_use", [toolUse(id, "send_message", { text, items: [] })]);
const done = () => reply("end_turn", []);
const post = (s: ReturnType<typeof setup>, headers: object, payload: object) => s.app.inject({ method: "POST", url: "/messages", headers, payload });

/** A workflow that pauses for an hour, then messages. */
const WAITER: WorkflowInput = {
  id: "waiter",
  cooldown: 0,
  triggers: [{ event: "wifi.disconnected" }],
  steps: [
    { id: "wait", wait: { minutes: 60 } },
    { id: "ping", message: { text: "hello again" } },
  ],
};

/** The tool results in the latest request, in order. */
function toolResults(s: ReturnType<typeof setup>) {
  return s.claude.requests
    .at(-1)!
    .messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : [])) as { content: string; is_error?: boolean }[];
}

async function chat(s: ReturnType<typeof setup>, text: string, conversation_id?: number) {
  const headers = await pair(s.app);
  const res = await post(s, headers, { text, conversation_id });
  await s.engine.idle();
  return res.json();
}

describe("the chat assistant", () => {
  it("answers a chat message with a chat run, no event and no evaluations", async () => {
    const s = setup({ store: true, script: [send("t1", "Done."), done()] });
    const msg = await chat(s, "mark the dishes done");
    expect(s.db.lastEvent("message.received", "9999")).toBeUndefined();
    expect(s.db.evaluations({ limit: 10 })).toEqual([]);
    expect(s.db.workflowRuns()).toHaveLength(0);
    expect(s.db.recentRuns()[0]).toMatchObject({ kind: "chat", status: "ok" });
    expect(s.db.conversationMessages(msg.conversation_id).map((m) => m.text)).toEqual(["mark the dishes done", "Done."]);
  });

  it("offers builtin, plugin, workflow and assistant tools, and the prompt carries the instructions after about_me", async () => {
    const s = setup({
      store: true,
      globals: { about_me: "I like quick wins.", assistant: { instructions: "Be curt.", model: "claude-sonnet-5-5", effort: "high" }, model: "claude-opus-5-5", effort: "low" },
      script: [done()],
    });
    await chat(s, "hello");
    const req = s.claude.requests[0];
    const names = req.tools!.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "send_message",
        "set_reminder",
        "todo__list_due_tasks",
        "list_workflows",
        "get_workflow",
        "save_workflow",
        "run_workflow",
        "workflow_history",
        "list_waiting",
        "cancel_waiting",
        "set_workflow_enabled",
      ]),
    );
    const system = String(req.system);
    expect(system).toContain("## Workflows");
    expect(system.indexOf("## About the user")).toBeLessThan(system.indexOf("## Your instructions"));
    expect(system).toMatch(/## Your instructions\nBe curt\.$/);
    expect(req).toMatchObject({ model: "claude-sonnet-5-5", output_config: { effort: "high" } });
    expect(JSON.stringify(req.messages[0].content)).toContain('The user wrote: \\"hello\\"');
    expect(JSON.stringify(req.messages[0].content)).toContain(PA_PROMPT.split("\n")[0]);
  });

  it("uses the global model and effort without an assistant block", async () => {
    const s = setup({ store: true, globals: { model: "claude-opus-5-5", effort: "medium" }, script: [done()] });
    await chat(s, "hello");
    expect(s.claude.requests[0]).toMatchObject({ model: "claude-opus-5-5", output_config: { effort: "medium" } });
    expect(String(s.claude.requests[0].system)).not.toContain("## Your instructions");
  });

  it("leaves the history without the message itself and says which workflow started the conversation", async () => {
    const s = setup({ store: true, script: [done()] });
    const conv = s.db.createConversation({ source_workflow_id: "arrive-home", now: s.clock.now });
    s.db.addMessage("out", "Plan ready", null, null, s.clock.now, { conversation_id: conv.id });
    await chat(s, "thanks", conv.id);
    const input = JSON.stringify(s.claude.requests[0].messages[0].content);
    expect(input).toContain("started by the workflow `arrive-home`");
    expect(input).toContain("Jeeves: Plan ready");
    expect(input).not.toContain("User: thanks");
  });

  it("sets picked_up_at after the run starts, not on the POST response", async () => {
    const s = setup({ store: true, script: [done()] });
    const headers = await pair(s.app);
    const res = await post(s, headers, { text: "hi" });
    expect(res.json().picked_up_at).toBeNull();
    await s.engine.idle();
    const all = (await s.app.inject({ method: "GET", url: "/messages?after=0", headers })).json().messages as { id: number; picked_up_at: string | null }[];
    expect(all.find((m) => m.id === res.json().id)?.picked_up_at).toBe(s.clock.now.toISOString());
  });

  it("apologises in the same conversation, and still marks picked up, when the run throws", async () => {
    const s = setup({ store: true, script: [] }); // "Script ran out"
    const msg = await chat(s, "hi");
    expect(s.db.getMessage(msg.id)?.picked_up_at).not.toBeNull();
    const texts = s.db.conversationMessages(msg.conversation_id).map((m) => m.text);
    expect(texts[1]).toMatch(/^Sorry, I couldn't answer that \(.*Script ran out.*\)\.$/);
    expect(s.db.recentRuns()[0]).toMatchObject({ kind: "chat", status: "error" });
  });

  it("apologises when Claude refuses", async () => {
    const s = setup({ store: true, script: [reply("refusal", [])] });
    const msg = await chat(s, "hi");
    expect(s.db.conversationMessages(msg.conversation_id).map((m) => m.text)[1]).toBe("Sorry, I couldn't answer that (Claude declined to answer).");
    expect(s.db.getMessage(msg.id)?.picked_up_at).not.toBeNull();
  });

  it("does not offer the assistant tools to a workflow claude step with workflows: true", async () => {
    const wf: WorkflowInput = { id: "builder", triggers: [{ event: "manual.plan" }], steps: [{ id: "s", claude: { prompt: "Build.", workflows: true } }] };
    const s = setup({ store: true, workflows: [wf], script: [done()] });
    const headers = await pair(s.app);
    await s.app.inject({ method: "POST", url: "/events", headers, payload: { type: "manual.plan" } });
    await s.engine.idle();
    const names = s.claude.requests[0].tools!.map((t) => t.name);
    expect(names).toContain("save_workflow");
    for (const n of ["run_workflow", "workflow_history", "list_waiting", "cancel_waiting", "set_workflow_enabled"]) expect(names).not.toContain(n);
  });
});

describe("the assistant's tools against the engine", () => {
  it("run_workflow runs a workflow now with trigger manual", async () => {
    const s = setup({ store: true, script: [reply("tool_use", [toolUse("a", "run_workflow", { id: "manual-plan", dry_run: false })]), send("p1", "Planned."), done(), done()] });
    await chat(s, "run manual plan");
    const [first] = toolResults(s);
    expect(JSON.parse(first.content)).toMatchObject({ status: "ok", workflow_run_id: expect.any(Number) });
    expect(s.db.workflowRuns()).toHaveLength(1);
    expect(s.db.workflowRuns()[0]).toMatchObject({ workflow_id: "manual-plan", trigger: "manual", dry_run: false, status: "ok" });
    expect(s.notifier.sent.map((m) => m.text)).toEqual(["Planned."]);
  });

  it("run_workflow does a dry run, and an unknown id is an error result", async () => {
    const s = setup({
      store: true,
      script: [reply("tool_use", [toolUse("b", "run_workflow", { id: "manual-plan", dry_run: true }), toolUse("c", "run_workflow", { id: "nope", dry_run: false })]), send("p2", "Dry."), done(), done()],
    });
    await chat(s, "dry run it");
    const [dry, unknown] = toolResults(s);
    expect(JSON.parse(dry.content)).toMatchObject({ status: "ok" });
    expect(unknown).toMatchObject({ is_error: true });
    expect(unknown.content).toMatch(/no workflow nope/);
    expect(s.db.workflowRuns()[0]).toMatchObject({ workflow_id: "manual-plan", dry_run: true });
    expect(s.notifier.sent).toEqual([]);
  });

  it("workflow_history explains skips with the evaluation reasons, and lists runs with steps", async () => {
    const s = setup({
      store: true,
      script: [
        send("p1", "Welcome home"),
        done(), // the arrive-home run
        reply("tool_use", [toolUse("h", "workflow_history", { id: "arrive-home", since: null, limit: null })]),
        done(),
      ],
    });
    const headers = await pair(s.app);
    const evt = (type: string, payload: object) => s.app.inject({ method: "POST", url: "/events", headers, payload: { type, payload } });
    await evt("wifi.disconnected", { ssid: "home" });
    s.clock.now = new Date("2026-11-14T18:20:00Z");
    await evt("wifi.connected", { ssid: "home" });
    await s.engine.idle();
    await evt("wifi.connected", { ssid: "home", away_minutes: 300 });
    await s.engine.idle();
    await chat(s, "why didn't arrive-home run again?");
    const [res] = toolResults(s);
    const out = JSON.parse(res.content);
    expect(out.evaluations.map((e: { reason: string; fired: boolean }) => [e.fired, e.reason])).toEqual(expect.arrayContaining([[true, "conditions met"], [false, "already fired today"]]));
    expect(out.runs[0]).toMatchObject({ workflow_id: "arrive-home", status: "ok", steps: [{ step_id: "plan", status: "ok" }] });
    expect(out.runs[0].started.local).toMatch(/^2026-11-14 /);
    expect(out.workflows).toEqual([{ id: "arrive-home", enabled: true, error: null }]);
  });

  it("list_waiting lists a paused run and a follow-up; cancel_waiting cancels them by id", async () => {
    const s = setup({
      store: true,
      workflows: [ARRIVE_HOME, MANUAL_PLAN, WAITER],
      script: [
        reply("tool_use", [toolUse("l", "list_waiting", {})]),
        reply("tool_use", [toolUse("bad", "cancel_waiting", { workflow_run_id: null, job_id: null }), toolUse("both", "cancel_waiting", { workflow_run_id: 1, job_id: 1 })]),
        done(),
      ],
    });
    const headers = await pair(s.app);
    await s.app.inject({ method: "POST", url: "/events", headers, payload: { type: "wifi.disconnected", payload: {} } });
    await s.engine.idle();
    const run = s.db.waitingRuns()[0];
    expect(run).toMatchObject({ workflow_id: "waiter", status: "waiting" });
    s.db.addJob(new Date(s.clock.now.getTime() + 600_000), "followup", { message: "Check the oven" });
    const job = s.db.pendingJobs("followup")[0];

    await chat(s, "what's waiting?");
    const [listed] = toolResults(s);
    const out = JSON.parse(listed.content);
    expect(out.runs).toEqual([expect.objectContaining({ workflow_run_id: run.id, workflow_id: "waiter", waiting_step: "wait", next_wake: expect.objectContaining({ kind: "workflow_resume" }) })]);
    expect(out.followups).toEqual([expect.objectContaining({ job_id: job.id, message: "Check the oven" })]);
    const [, invalid] = s.claude.requests.at(-1)!.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : [])) as { content: string; is_error?: boolean }[];
    expect(invalid).toMatchObject({ is_error: true });

    // Now cancel by run id and by job id through a second chat.
    s.claude.script.push(
      reply("tool_use", [toolUse("c1", "cancel_waiting", { workflow_run_id: run.id, job_id: null }), toolUse("c2", "cancel_waiting", { workflow_run_id: null, job_id: job.id }), toolUse("c3", "cancel_waiting", { workflow_run_id: 9999, job_id: null })]),
      done(),
    );
    await chat(s, "cancel them");
    const [c1, c2, c3] = toolResults(s);
    expect(c1.is_error).toBeFalsy();
    expect(c2.is_error).toBeFalsy();
    expect(c3.is_error).toBe(true);
    expect(s.db.getWorkflowRun(run.id)?.status).toBe("cancelled");
    expect(s.db.pendingJobs("followup")).toEqual([]);
  });

  it("set_workflow_enabled writes enabled: false and the config reloads", async () => {
    const s = setup({
      store: true,
      script: [reply("tool_use", [toolUse("e", "set_workflow_enabled", { id: "arrive-home", enabled: false }), toolUse("x", "set_workflow_enabled", { id: "nope", enabled: true })]), done()],
    });
    await chat(s, "turn off arrive-home");
    const [ok, missing] = toolResults(s);
    expect(ok.is_error).toBeFalsy();
    expect(missing.is_error).toBe(true);
    expect(readFileSync(join(s.store!.dir, "workflows", "arrive-home.yaml"), "utf8")).toContain("enabled: false");
    expect(s.config.current.workflows.find((w) => w.id === "arrive-home")?.enabled).toBe(false);
  });
});

describe("chat and the daily cap", () => {
  it("lets chat run past max_runs_per_day without using it up", async () => {
    const s = setup({ globals: { max_runs_per_day: 1 }, script: [send("p", "plan"), done(), send("c1", "Hi"), done(), send("c2", "Again"), done()] });
    const headers = await pair(s.app);
    await s.app.inject({ method: "POST", url: "/events", headers, payload: { type: "manual.plan" } });
    await s.engine.idle();
    expect(s.db.runsOn("2026-11-14")).toBe(1);
    await post(s, headers, { text: "one" });
    await s.engine.idle();
    await post(s, headers, { text: "two" });
    await s.engine.idle();
    expect(s.notifier.sent.map((m) => m.text)).toEqual(["plan", "Hi", "Again"]);
    expect(s.db.runsOn("2026-11-14")).toBe(1);
    // A second workflow run is still capped.
    const capped = await s.engine.runNow("manual-plan").done;
    expect(capped.status).toBe("capped");
  });
});

describe("Assistant against a fake control", () => {
  function fake() {
    const calls: unknown[][] = [];
    const control: WorkflowControl = {
      runNow: (id, o) => (calls.push(["runNow", id, o]), { workflowRunId: 7, done: Promise.resolve({ workflowRunId: 7, status: "ok" as const }) }),
      workflowHistory: (q) => (calls.push(["history", q]), { ok: true }),
      listWaiting: () => (calls.push(["waiting"]), { runs: [], followups: [] }),
      cancelWaiting: (t) => (calls.push(["cancel", t]), { ok: true, text: "Cancelled." }),
      setWorkflowEnabled: (id, e) => (calls.push(["enabled", id, e]), { ok: true, text: "done" }),
      markPickedUp: (id) => calls.push(["picked", id]),
      conversationSource: () => null,
      assistantConfig: () => ({}),
    };
    const agent = new Agent({ db: new Db(), config: staticConfig({}, []), plugins: { listTools: async () => [], call: async () => ({ text: "", isError: true }) }, notifier: new RecordingNotifier() });
    const tools = Object.fromEntries(new Assistant(agent, control, 30).tools().map((t) => [t.def.name, t]));
    return { calls, tools, control, agent };
  }

  it("has five strict tools", () => {
    const { tools } = fake();
    expect(Object.keys(tools).sort()).toEqual(["cancel_waiting", "list_waiting", "run_workflow", "set_workflow_enabled", "workflow_history"]);
    for (const t of Object.values(tools)) expect(t.def).toMatchObject({ strict: true, input_schema: { additionalProperties: false } });
  });

  it("dispatches and validates arguments", async () => {
    const { calls, tools } = fake();
    expect((await tools.cancel_waiting.call({ workflow_run_id: null, job_id: null }, { dryRun: false })).isError).toBe(true);
    expect((await tools.cancel_waiting.call({ workflow_run_id: 1, job_id: 2 }, { dryRun: false })).isError).toBe(true);
    expect(calls).toEqual([]);
    expect(await tools.cancel_waiting.call({ workflow_run_id: 1, job_id: null }, { dryRun: false })).toEqual({ text: "Cancelled.", isError: false });
    await tools.cancel_waiting.call({ workflow_run_id: null, job_id: 4 }, { dryRun: false });
    await tools.workflow_history.call({ id: null, since: null, limit: 500 }, { dryRun: false });
    await tools.workflow_history.call({ id: "x", since: "2026-11-01", limit: null }, { dryRun: false });
    await tools.set_workflow_enabled.call({ id: "x", enabled: true }, { dryRun: false });
    expect(calls).toEqual([
      ["cancel", { workflow_run_id: 1 }],
      ["cancel", { job_id: 4 }],
      ["history", { id: undefined, since: undefined, limit: 50 }],
      ["history", { id: "x", since: "2026-11-01", limit: 10 }],
      ["enabled", "x", true],
    ]);
  });

  it("run_workflow reports 'still running' when the run outlasts the wait", async () => {
    const { control, tools } = fake();
    control.runNow = () => ({ workflowRunId: 3, done: new Promise(() => {}) });
    const res = await tools.run_workflow.call({ id: "x", dry_run: false }, { dryRun: false });
    expect(JSON.parse(res.text)).toEqual({ workflow_run_id: 3, status: "started, still running" });
  });

  it("marks picked up first, and apologises (truncated) when the run throws", async () => {
    const { calls, control, agent } = fake();
    const conv = agent["deps"].db.createConversation();
    agent.run = async (_req: RunRequest) => {
      throw new Error("x".repeat(500));
    };
    await new Assistant(agent, control).reply(conv.id, 5, "hi");
    expect(calls[0]).toEqual(["picked", 5]);
    const [m] = agent["deps"].db.conversationMessages(conv.id);
    expect(m.text.length).toBeLessThan(260);
    expect(m.text).toMatch(/^Sorry, I couldn't answer that \(x+\)\.$/);
  });

  /** An agent whose runs stay open until released, recording each request. */
  function gated() {
    const f = fake();
    const runs: { req: RunRequest; release: () => void }[] = [];
    f.agent.run = (req: RunRequest) =>
      new Promise((resolve) => runs.push({ req, release: () => resolve({ runId: null, status: "ok", messagesSent: 1 }) }));
    const assistant = new Assistant(f.agent, f.control);
    const tick = () => new Promise((r) => setImmediate(r));
    return { ...f, runs, assistant, tick };
  }

  it("answers one message at a time per conversation, batching what arrived meanwhile into one run", async () => {
    const { calls, runs, assistant, tick } = gated();
    const first = assistant.reply(1, 10, "dishes done");
    const second = assistant.reply(1, 11, "and the bins");
    const third = assistant.reply(1, 12, "oh and laundry");
    await tick();
    expect(runs).toHaveLength(1);
    expect(runs[0].req).toMatchObject({ exclude_message_ids: [10] });
    expect(runs[0].req.prompt).toContain('The user wrote: "dishes done"');
    // Queued messages stay unpicked until the run answering them starts.
    expect(calls.filter((c) => c[0] === "picked")).toEqual([["picked", 10]]);

    runs[0].release();
    await tick();
    expect(runs).toHaveLength(2);
    expect(runs[1].req).toMatchObject({ exclude_message_ids: [11, 12] });
    expect(runs[1].req.prompt).toContain('answer them together:\n- "and the bins"\n- "oh and laundry"');
    expect(calls.filter((c) => c[0] === "picked")).toEqual([["picked", 10], ["picked", 11], ["picked", 12]]);

    runs[1].release();
    await Promise.all([first, second, third]);
    expect(runs).toHaveLength(2);
    // Idle again: the next message starts its own run straight away.
    void assistant.reply(1, 13, "thanks");
    await tick();
    expect(runs).toHaveLength(3);
    runs[2].release();
  });

  it("runs different conversations side by side", async () => {
    const { runs, assistant, tick } = gated();
    void assistant.reply(1, 10, "a");
    void assistant.reply(2, 20, "b");
    await tick();
    expect(runs.map((r) => r.req.conversation_id)).toEqual([1, 2]);
    for (const r of runs) r.release();
  });

  it("still answers queued messages after a failed run", async () => {
    const { agent, control } = fake();
    const conv = agent["deps"].db.createConversation();
    const prompts: string[] = [];
    agent.run = async (req: RunRequest) => {
      prompts.push(req.prompt);
      if (prompts.length === 1) {
        await new Promise((r) => setImmediate(r));
        throw new Error("boom");
      }
      return { runId: null, status: "ok", messagesSent: 1 };
    };
    const assistant = new Assistant(agent, control);
    await Promise.all([assistant.reply(conv.id, 1, "first"), assistant.reply(conv.id, 2, "second")]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('The user wrote: "second"');
    expect(agent["deps"].db.conversationMessages(conv.id).map((m) => m.text)).toEqual(["Sorry, I couldn't answer that (boom)."]);
  });
});

describe("quick messages over HTTP", () => {
  it("two messages sent back to back get one run each, the second seeing the first reply", async () => {
    const s = setup({ store: true, script: [send("a", "Dishes marked done."), done(), send("b", "Bins too."), done()] });
    const headers = await pair(s.app);
    const one = (await post(s, headers, { text: "dishes done" })).json();
    await post(s, headers, { text: "and the bins", conversation_id: one.conversation_id });
    await s.engine.idle();
    const chatRuns = s.db.recentRuns().filter((r) => r.kind === "chat");
    expect(chatRuns).toHaveLength(2);
    const second = JSON.stringify(s.claude.requests[2].messages[0].content);
    expect(second).toContain("Jeeves: Dishes marked done.");
    expect(second).toContain('The user wrote: \\"and the bins\\"');
    expect(s.db.conversationMessages(one.conversation_id).map((m) => m.text).sort()).toEqual(["Bins too.", "Dishes marked done.", "and the bins", "dishes done"]);
  });
});

describe("the CLI path", () => {
  it("calls an assistant tool through callTool and reaches the control", async () => {
    const db = new Db();
    const seen: CliRunInput[] = [];
    let result = "";
    const cli = async (i: CliRunInput) => {
      seen.push(i);
      result = (await i.callTool("list_waiting", {})).text;
      return { transcript: [], inputTokens: 1, outputTokens: 1, finalText: "" };
    };
    const config = staticConfig({ timezone: "Europe/London" }, []);
    const agent = new Agent({ db, config, plugins: { listTools: async () => [], call: async () => ({ text: "", isError: true }) }, notifier: new RecordingNotifier(), cli, titles: async () => null });
    let asked = 0;
    const control: WorkflowControl = {
      runNow: () => {
        throw new Error("unused");
      },
      workflowHistory: () => ({}),
      listWaiting: () => (asked++, { runs: [], followups: [] }),
      cancelWaiting: () => ({ ok: false, text: "" }),
      setWorkflowEnabled: () => ({ ok: false, text: "" }),
      markPickedUp: () => {},
      conversationSource: () => null,
      assistantConfig: () => ({ instructions: "Be curt." }),
    };
    const conv = db.createConversation();
    const msg = db.addMessage("in", "what is waiting", null, null, new Date(), { conversation_id: conv.id });
    await new Assistant(agent, control).reply(conv.id, msg.id, msg.text);
    expect(asked).toBe(1);
    expect(JSON.parse(result)).toEqual({ runs: [], followups: [] });
    expect(seen[0].tools.map((t) => t.name)).toContain("run_workflow");
    expect(seen[0].system).toContain("## Your instructions\nBe curt.");
    expect(db.recentRuns()[0]).toMatchObject({ kind: "chat" });
  });
});
