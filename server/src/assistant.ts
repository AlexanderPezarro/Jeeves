import type { Agent, ExtraTool } from "./agent.js";
import type { Effort } from "./config.js";
import type { RunOutcome } from "./runner.js";

/** What the assistant's workflow tools need from the engine. Keeps this unit independent of Engine and Db. */
export interface WorkflowControl {
  runNow(id: string, opts: { dryRun?: boolean }): { workflowRunId: number; done: Promise<RunOutcome> };
  workflowHistory(q: { id?: string; since?: string; limit: number }): unknown;
  listWaiting(): unknown;
  cancelWaiting(t: { workflow_run_id?: number; job_id?: number }): { ok: boolean; text: string };
  setWorkflowEnabled(id: string, enabled: boolean): { ok: boolean; text: string };
  markPickedUp(messageId: number): void;
  /** The workflow that started a conversation, if any. */
  conversationSource(conversationId: number): string | null;
  assistantConfig(): { model?: string; effort?: Effort; instructions?: string };
}

/** The fixed task prompt of the chat assistant. The user's message follows it. */
export const PA_PROMPT = `You are the user's personal assistant, and they have just written to you in the app's chat.
Work out what they mean, then act with your tools: plugin tools (for example, mark the tasks they
mention as done), reminders (set_reminder), follow-ups, and the workflow tools for their automations.
Act, then report what you did. Do not ask for confirmation first; if something is genuinely ambiguous,
make the most sensible choice and say which you made.
Reply once with send_message, briefly.
To answer "why didn't X run", call workflow_history. list_waiting shows paused workflow runs and pending
follow-ups, and cancel_waiting ends one. run_workflow runs a workflow now. set_workflow_enabled turns a
workflow on or off.`;

const RUN_WAIT_MS = 60_000;

const ok = (text: string) => ({ text, isError: false });
const fail = (text: string) => ({ text, isError: true });

function reasonOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/** Jeeves, the chat's built-in personal assistant. Chat messages are answered here, not by a workflow. */
export class Assistant {
  constructor(
    private readonly agent: Agent,
    private readonly control: WorkflowControl,
    private readonly runWaitMs = RUN_WAIT_MS,
  ) {}

  /** Answers one incoming chat message. Never throws: a failure becomes an apology in the conversation. */
  async reply(conversationId: number, messageId: number, text: string): Promise<void> {
    // First, so the app shows the message as picked up even if the run fails.
    this.control.markPickedUp(messageId);
    const cfg = this.control.assistantConfig();
    const source = this.control.conversationSource(conversationId);
    let failure: string | null = null;
    let runId: number | null = null;
    try {
      const res = await this.agent.run({
        kind: "chat",
        conversation_id: conversationId,
        history: true,
        exclude_message_id: messageId,
        workflows: true,
        extraTools: this.tools(),
        prompt: `${PA_PROMPT}\n\nThe user wrote: ${JSON.stringify(text)}`,
        model: cfg.model,
        effort: cfg.effort,
        instructions: cfg.instructions,
        context: source ? `This conversation was started by the workflow \`${source}\`; the user is replying to it.` : undefined,
      });
      runId = res.runId;
      if (res.status === "error") failure = (res.error ?? "error").slice(0, 200);
      else if (res.status === "refused") failure = "Claude declined to answer";
    } catch (e) {
      failure = reasonOf(e);
    }
    if (failure !== null) {
      console.warn(`Chat reply to message ${messageId} failed: ${failure}`);
      await this.agent.sendMessage(`Sorry, I couldn't answer that (${failure}).`, [], runId, { conversation_id: conversationId });
    }
  }

  /** The tools only the chat assistant has. */
  tools(): ExtraTool[] {
    const strict = (name: string, description: string, required: string[], properties: Record<string, unknown>): ExtraTool["def"] => ({
      name,
      description,
      strict: true,
      input_schema: { type: "object", additionalProperties: false, required, properties } as ExtraTool["def"]["input_schema"],
    });
    const { control } = this;
    return [
      {
        def: strict(
          "run_workflow",
          "Run a workflow now, ignoring its triggers and cooldown. dry_run: true records what it would do without sending or changing anything. Returns the run's id and how it ended.",
          ["id", "dry_run"],
          { id: { type: "string" }, dry_run: { type: "boolean" } },
        ),
        call: async (input, ctx) => {
          const id = String(input.id);
          let run;
          try {
            run = control.runNow(id, { dryRun: input.dry_run === true || ctx.dryRun });
          } catch (e) {
            return fail(reasonOf(e));
          }
          let timer: NodeJS.Timeout | undefined;
          const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), this.runWaitMs);
          });
          try {
            const outcome = await Promise.race([run.done, timeout]);
            if (outcome === "timeout") return ok(JSON.stringify({ workflow_run_id: run.workflowRunId, status: "started, still running" }));
            return ok(JSON.stringify({ workflow_run_id: outcome.workflowRunId, status: outcome.status, ...(outcome.error ? { error: outcome.error } : {}) }));
          } catch (e) {
            return fail(reasonOf(e));
          } finally {
            clearTimeout(timer);
          }
        },
      },
      {
        def: strict(
          "workflow_history",
          "What workflows did recently: for each trigger evaluation whether it fired and why not (cooldown, conditions, ...), then the runs with their steps, the workflow's enabled flag and config errors. Use it to answer why a workflow did or didn't run.",
          ["id", "since", "limit"],
          {
            id: { type: ["string", "null"], description: "Only this workflow, or null for all" },
            since: { type: ["string", "null"], description: "ISO timestamp or local date YYYY-MM-DD; null for the last 7 days" },
            limit: { type: ["integer", "null"], description: "Rows per section, default 10, at most 50" },
          },
        ),
        call: async (input) => {
          const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 50);
          try {
            const q = { id: typeof input.id === "string" ? input.id : undefined, since: typeof input.since === "string" ? input.since : undefined, limit };
            return ok(JSON.stringify(control.workflowHistory(q)));
          } catch (e) {
            return fail(reasonOf(e));
          }
        },
      },
      {
        def: strict("list_waiting", "List workflow runs that are paused or nagging, and the follow-ups still to be sent, with the ids cancel_waiting takes.", [], {}),
        call: async () => {
          try {
            return ok(JSON.stringify(control.listWaiting()));
          } catch (e) {
            return fail(reasonOf(e));
          }
        },
      },
      {
        def: strict(
          "cancel_waiting",
          "Cancel a paused workflow run (workflow_run_id) or a pending follow-up (job_id). Set exactly one; the other is null.",
          ["workflow_run_id", "job_id"],
          { workflow_run_id: { type: ["integer", "null"] }, job_id: { type: ["integer", "null"] } },
        ),
        call: async (input) => {
          const run = typeof input.workflow_run_id === "number" ? input.workflow_run_id : undefined;
          const job = typeof input.job_id === "number" ? input.job_id : undefined;
          if ((run === undefined) === (job === undefined)) return fail("Set exactly one of workflow_run_id and job_id.");
          const res = control.cancelWaiting(run !== undefined ? { workflow_run_id: run } : { job_id: job });
          return res.ok ? ok(res.text) : fail(res.text);
        },
      },
      {
        def: strict("set_workflow_enabled", "Turn a workflow on or off. It takes effect at once.", ["id", "enabled"], {
          id: { type: "string" },
          enabled: { type: "boolean" },
        }),
        call: async (input) => {
          const res = control.setWorkflowEnabled(String(input.id), input.enabled === true);
          return res.ok ? ok(res.text) : fail(res.text);
        },
      },
    ];
  }
}
