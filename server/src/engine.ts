import { Cron } from "croner";
import { Agent } from "./agent.js";
import { isSchedule, type ConfigSource, type Workflow } from "./config.js";
import type { Db, EventRow, ReminderPayload } from "./db.js";
import type { PluginHost } from "./plugins.js";
import { PhoneCommands } from "./phone.js";
import { NAG_JOB, RESUME_JOB, WorkflowRunner, type RunOutcome } from "./runner.js";
import { evalCondition } from "./conditions.js";
import { eventContext, evaluateWorkflows, scheduleEventType, type Decision } from "./triggers.js";
import { fromLocal, localTime } from "./time.js";
import { Assistant, type WorkflowControl } from "./assistant.js";
import { ConfigWriteError } from "./configstore.js";

export interface DecisionView {
  workflow_id: string;
  fired: boolean;
  reason: string;
}

/** Anything that emits `reload` when the config changes (ConfigStore does). */
interface Reloadable {
  on(event: "reload", fn: (diff: unknown) => void): unknown;
  off?(event: "reload", fn: (diff: unknown) => void): unknown;
}

/**
 * The control plane: takes events in, decides which workflows fire, runs them, and drives
 * scheduled jobs. Workflow runs happen in the background so the phone's request returns at once.
 */
export class Engine {
  private tick?: NodeJS.Timeout;
  private crons: { workflow_id: string; schedule: string; cron: Cron }[] = [];
  private readonly now: () => Date;
  private readonly onReload = () => this.reload();
  readonly runner: WorkflowRunner;
  /** Phone commands the runner is waiting on; the result endpoint settles them. */
  readonly phone = new PhoneCommands();
  /** Background work, tracked so tests and shutdown can wait for it. */
  readonly pending = new Set<Promise<unknown>>();
  /** The chat's built-in personal assistant. */
  private readonly assistant: Assistant;

  constructor(
    private readonly db: Db,
    private readonly config: ConfigSource,
    private readonly plugins: PluginHost,
    readonly agent: Agent,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
    this.runner = new WorkflowRunner({ db, config, plugins, agent, notifier: agent.notifier, phone: this.phone, now: this.now });
    this.assistant = new Assistant(agent, this.control());
    (config as Partial<Reloadable>).on?.("reload", this.onReload);
  }

  /** What the chat assistant's workflow tools reach: this engine, its runner and the database. */
  private control(): WorkflowControl {
    const { db } = this;
    return {
      runNow: (id, opts) => this.runNow(id, opts),
      workflowHistory: (q) => this.workflowHistory(q),
      listWaiting: () => this.listWaiting(),
      cancelWaiting: (t) => {
        const done = t.workflow_run_id !== undefined ? this.runner.cancel(t.workflow_run_id, "cancelled from chat") : t.job_id !== undefined ? this.cancelJob(t.job_id) : false;
        return done ? { ok: true, text: "Cancelled." } : { ok: false, text: "Nothing waiting with that id; call list_waiting for the ids." };
      },
      setWorkflowEnabled: (id, enabled) => {
        const store = this.agent.workflowStore;
        if (!store) return { ok: false, text: "workflow editing isn't available" };
        try {
          store.setWorkflowEnabled(id, enabled);
        } catch (e) {
          if (e instanceof ConfigWriteError) return { ok: false, text: `Not changed: ${e.message}` };
          return { ok: false, text: `Not changed: ${(e as Error).message}` };
        }
        return { ok: true, text: `Workflow ${id} is now ${enabled ? "enabled" : "disabled"}.` };
      },
      markPickedUp: (id) => db.markPickedUp(id, this.now()),
      conversationSource: (id) => db.getConversation(id)?.source_workflow_id ?? null,
      assistantConfig: () => this.config.current.assistant ?? {},
    };
  }

  /** Why workflows did or didn't run: trigger evaluations, recent runs with their steps, load state and config errors. */
  private workflowHistory(q: { id?: string; since?: string; limit: number }) {
    const { db } = this;
    const tz = this.config.current.timezone;
    const now = this.now();
    let from: string;
    if (q.since && /^\d{4}-\d{2}-\d{2}$/.test(q.since)) from = fromLocal(`${q.since}T00:00`, tz).toISOString();
    else if (q.since) {
      const d = new Date(q.since);
      if (Number.isNaN(d.getTime())) throw new Error(`since "${q.since}" is not an ISO time or a YYYY-MM-DD date`);
      from = d.toISOString();
    } else from = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const at = (iso: string | null) => (iso ? { at: iso, local: (({ date, time }) => `${date} ${time}`)(localTime(new Date(iso), tz)) } : null);
    const feed = { workflow_id: q.id, from, limit: q.limit };
    const store = this.agent.workflowStore?.listWorkflows() ?? [];
    return {
      timezone: tz,
      since: from,
      evaluations: db.evaluations(feed).map((e) => ({
        ...at(e.at),
        workflow_id: e.workflow_id,
        event_type: e.event_type,
        trigger: e.trigger_kind,
        fired: e.fired,
        reason: e.reason,
        simulated: e.simulated,
      })),
      runs: db.workflowRunsFeed(feed).map((r) => ({
        id: r.id,
        workflow_id: r.workflow_id,
        trigger: r.trigger,
        status: r.status,
        dry_run: r.dry_run,
        started: at(r.started_at),
        finished: at(r.finished_at),
        error: r.error,
        steps: db.stepRuns(r.id).map((s) => ({ step_id: s.step_id, status: s.status, error: s.error })),
      })),
      workflows: store.filter((w) => !q.id || w.id === q.id).map((w) => ({ id: w.id, enabled: w.enabled, error: w.error })),
      config_errors: db.activityRows({ kinds: ["config_error"], from, limit: q.limit }).map((a) => ({ ...at(a.at), subject: a.subject, detail: a.detail })),
    };
  }

  /** Paused and nagging runs, and follow-ups still to be sent. */
  private listWaiting() {
    const { db } = this;
    const tz = this.config.current.timezone;
    const local = (iso: string) => (({ date, time }) => `${date} ${time}`)(localTime(new Date(iso), tz));
    const wake = [...db.pendingJobs(RESUME_JOB), ...db.pendingJobs(NAG_JOB)];
    return {
      runs: db.waitingRuns().map((r) => {
        const job = wake.find((j) => Number(j.payload.workflow_run_id) === r.id);
        const step = db.waitingStep(r.id);
        return {
          workflow_run_id: r.id,
          workflow_id: r.workflow_id,
          waiting_step: step?.step_id ?? null,
          since: step?.started_at ?? r.started_at,
          next_wake: job ? { job_id: job.id, at: job.run_at, local: local(job.run_at), kind: job.kind } : null,
        };
      }),
      followups: db.pendingJobs("followup").map((j) => ({ job_id: j.id, at: j.run_at, local: local(j.run_at), message: j.payload.message })),
    };
  }

  private get workflows(): Workflow[] {
    return this.config.current.workflows;
  }

  /** Decisions for an event without side effects (no fire recorded, nothing run). */
  evaluate(event: EventRow, now = this.now()): Decision[] {
    return evaluateWorkflows(this.workflows, event, this.db, this.config.current.timezone, now);
  }

  handleEvent(type: string, payload: Record<string, unknown>, deviceId: number | null): { event: EventRow; decisions: DecisionView[] } {
    const now = this.now();
    const event = this.db.insertEvent(type, payload, deviceId, now);
    const decisions = this.evaluate(event, now);
    const local = localTime(now, this.config.current.timezone);
    for (const d of decisions) {
      console.log(`Workflow ${d.workflow_id} on ${type}: ${d.fired ? "FIRE" : "skip"} (${d.reason})`);
      const trigger = isSchedule(d.workflow.triggers[d.trigger_index]) ? "schedule" : "event";
      this.db.recordEvaluation({
        at: now.toISOString(),
        workflow_id: d.workflow_id,
        trigger_kind: trigger,
        event_id: event.id,
        fired: d.fired,
        reason: d.reason,
        simulated: false,
      });
      if (!d.fired) continue;
      this.db.recordFire(d.workflow_id, event.id, local.date, now);
      this.background(this.runner.start(d.workflow, { event, trigger }));
    }
    this.matchListeners(event);
    return { event, decisions: decisions.map((d) => ({ workflow_id: d.workflow_id, fired: d.fired, reason: d.reason })) };
  }

  /** Wakes or ends paused runs that are listening for this event (message `until`, workflow `cancel_on`). */
  private matchListeners(event: EventRow) {
    const ctx = { event: eventContext(event), steps: {} };
    for (const l of this.db.listenersFor(event.type)) {
      if (!l.conditions.every((c) => evalCondition(c, ctx))) continue;
      // Delete first so a duplicate event can't act twice.
      if (!this.db.deleteListener(l.id)) continue;
      console.log(`Run ${l.workflow_run_id} ${l.kind === "cancel" ? "cancelled" : "resumed"} by ${event.type}`);
      if (l.kind === "cancel") this.runner.cancel(l.workflow_run_id, `cancelled by ${event.type}`);
      else if (l.step_path !== null) this.background(this.runner.resume(l.workflow_run_id, l.step_path));
    }
  }

  /**
   * What would fire for this event at `at` (default now). Nothing is stored or run: the event is
   * built in memory and no evaluations are written, so simulating never pollutes history.
   */
  simulate(type: string, payload: Record<string, unknown>, at?: Date): DecisionView[] {
    const when = at ?? this.now();
    const event: EventRow = { id: 0, device_id: null, type, payload, received_at: when.toISOString() };
    return this.evaluate(event, when).map((d) => ({ workflow_id: d.workflow_id, fired: d.fired, reason: d.reason }));
  }

  /**
   * Runs a workflow now, bypassing triggers and cooldown. Returns the run id at once; `done`
   * resolves when the run finishes, stops or starts waiting.
   */
  runNow(workflowId: string, opts: { dryRun?: boolean; payload?: Record<string, unknown> } = {}): { workflowRunId: number; done: Promise<RunOutcome> } {
    const wf = this.workflows.find((w) => w.id === workflowId);
    if (!wf) throw Object.assign(new Error(`no workflow ${workflowId}`), { notFound: true });
    const payload = opts.payload ?? {};
    // Real runs get an event row so a later `wait` can rebuild {{event.*}} on resume.
    const event = opts.dryRun
      ? { id: 0, device_id: null, type: "manual.run", payload, received_at: this.now().toISOString() }
      : this.db.insertEvent("manual.run", { workflow_id: workflowId, ...payload }, null, this.now());
    const run = this.runner.begin(wf, { event, trigger: "manual", dryRun: opts.dryRun });
    this.background(run.done);
    return run;
  }

  /** Retention: drops history older than `activity_retention_days`. Runs daily at 03:30 local time. */
  prune(now = this.now()) {
    const days = this.config.current.activity_retention_days;
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const out = this.db.prune(cutoff);
    console.log(`Pruned history older than ${days} days`, JSON.stringify(out));
    return out;
  }

  /**
   * A free-text message from the phone: stored, then answered in the background by the built-in
   * assistant. No event is emitted and no workflow triggers are evaluated.
   */
  handleUserMessage(text: string, _deviceId: number | null = null, conversationId?: number | null) {
    if (conversationId != null && !this.db.getConversation(conversationId)) {
      throw Object.assign(new Error(`no conversation ${conversationId}`), { notFound: true });
    }
    const conversation_id = conversationId ?? this.db.createConversation({ now: this.now() }).id;
    const msg = this.db.addMessage("in", text, null, null, this.now(), { conversation_id });
    this.agent.maybeTitle(conversation_id);
    this.background(this.assistant.reply(conversation_id, msg.id, text));
    return msg;
  }


  /** Cancels a pending follow-up or wait. A cancelled wait cancels its workflow run. */
  cancelJob(id: number): boolean {
    const job = this.db.getJob(id);
    if (!job || !this.db.cancelJob(id, this.now())) return false;
    if (job.kind === RESUME_JOB || job.kind === NAG_JOB) this.runner.cancel(Number(job.payload.workflow_run_id));
    return true;
  }

  /** Sends follow-ups and resumes waiting workflows whose time has come. Runs every 30 seconds. */
  async runDueJobs() {
    for (const job of this.db.claimDueJobs(this.now())) {
      try {
        if (job.kind === "followup") {
          const message = String(job.payload.message);
          const { plugin, item_id } = job.payload as { plugin?: unknown; item_id?: unknown };
          const about = typeof plugin === "string" && typeof item_id === "string" ? [{ plugin, item_id, title: message, steps: [] }] : [];
          const { conversation_id, workflow_run_id } = job.payload as { conversation_id?: unknown; workflow_run_id?: unknown };
          const conv =
            typeof conversation_id === "number" && this.db.getConversation(conversation_id)
              ? conversation_id
              : typeof workflow_run_id === "number" && this.db.getWorkflowRun(workflow_run_id)
                ? this.db.conversationFor(workflow_run_id, null, this.now())
                : undefined;
          await this.agent.sendMessage(message, about, null, { conversation_id: conv });
        } else if (job.kind === "reminder") {
          const p = job.payload as unknown as ReminderPayload;
          const msg = await this.agent.sendMessage(p.text, p.items ?? [], null, { level: p.level, due_at: job.run_at, job_id: job.id });
          this.db.addActivity("reminder_fired", job.plugin ?? null, { key: job.reminder_key, level: p.level, message_id: msg.id }, this.now());
        } else if (job.kind === RESUME_JOB) {
          await this.runner.resume(Number(job.payload.workflow_run_id), String(job.payload.step_path));
        } else if (job.kind === NAG_JOB) {
          await this.runner.nagTick(job);
        }
      } catch (e) {
        console.error(`Job ${job.id} (${job.kind}) failed`, e);
      }
    }
  }

  start() {
    // Anything still "running" was cut off by a restart: mark it failed rather than run it twice.
    const interrupted = this.db.markInterruptedSteps(this.now());
    if (interrupted) console.warn(`Marked ${interrupted} interrupted step(s) as failed`);
    this.tick = setInterval(() => void this.runDueJobs().catch((e) => console.error("Job tick failed", e)), 30_000);
    this.scheduleCrons();
  }

  /** Re-creates cron timers from the current workflows. The 30 s job tick is left alone. */
  reload() {
    this.stopCrons();
    if (this.tick) this.scheduleCrons();
  }

  /** Workflow schedules with their next run, for logs, tests and the timeline. */
  scheduled(): { workflow_id: string; schedule: string; next: string | null }[] {
    return this.crons.filter((c) => c.workflow_id).map((c) => ({ workflow_id: c.workflow_id, schedule: c.schedule, next: c.cron.nextRun()?.toISOString() ?? null }));
  }

  private scheduleCrons() {
    const retention = new Cron("30 3 * * *", { timezone: this.config.current.timezone }, () => {
      try {
        this.prune();
      } catch (e) {
        console.error("Prune failed", e);
      }
    });
    this.crons.push({ workflow_id: "", schedule: "30 3 * * *", cron: retention });
    for (const wf of this.workflows) {
      if (!wf.enabled) continue;
      for (const t of wf.triggers) {
        if (!isSchedule(t)) continue;
        try {
          const cron = new Cron(t.schedule, { timezone: this.config.current.timezone }, () => {
            this.handleEvent(scheduleEventType(wf.id), {}, null);
          });
          this.crons.push({ workflow_id: wf.id, schedule: t.schedule, cron });
          console.log(`Workflow ${wf.id} scheduled: ${t.schedule}, next ${cron.nextRun()?.toISOString()}`);
        } catch (e) {
          console.error(`Workflow ${wf.id}: bad schedule "${t.schedule}": ${(e as Error).message}`);
        }
      }
    }
  }

  private stopCrons() {
    for (const c of this.crons) c.cron.stop();
    this.crons = [];
  }

  async stop() {
    if (this.tick) clearInterval(this.tick);
    this.tick = undefined;
    this.stopCrons();
    (this.config as Partial<Reloadable>).off?.("reload", this.onReload);
    await Promise.allSettled([...this.pending]);
  }

  private background(p: Promise<unknown>) {
    const tracked = p.catch((e) => console.error("Background task failed", e)).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  /** Waits for all background runs; used by tests. */
  async idle() {
    while (this.pending.size || this.agent.pendingTitles.size) await Promise.allSettled([...this.pending, ...this.agent.pendingTitles]);
  }
}
