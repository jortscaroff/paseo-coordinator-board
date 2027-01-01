import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { resumeBoardWaits, waitInput, type WaitInput } from "../shared/board-waits";
import { prepareJob, retireJob, revokeUnstartedJob } from "./board-job";
import { coordinatorTool } from "./board-guide";
import { OutsideWaitScope, WaitSources, type TurnEvent } from "./board-wait-sources";
import { BoardWaitStore, pending, type Signal, type WaitRecord } from "./board-wait-store";
import { creationUuid, hasSourcedMessage } from "./dispatch";
import { canReceiveBoardInput } from "./discovery";
import type { PreferenceStore } from "./preferences";
import { verifyBoardRecipient } from "./provider-guard";
import type { ProjectPullRequests } from "./prs";

type Sdk = PluginHandlerContext["paseo"];
type WaitContext = { paseo: Sdk; agent: { id: string } };
const week = 7 * 24 * 60 * 60_000;
async function bounded<T>(result: Promise<T>, limit = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("대기 상태 조회 시간 초과 / Wait observation timed out")), limit);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const ownerError = () =>
  new Error("현재 지정된 코디네이터만 사용할 수 있습니다. / Only the current coordinator can use this wait.");
const deadlineError = () => new Error("앞으로 7일 이내의 기한을 정하세요. / Choose a future deadline within seven days.");
class WaitConflict extends Error {
  constructor(message: string, readonly existing?: WaitRecord) {
    super(message);
  }
}
function notice(row: WaitRecord) {
  return [
    "[Coordinator Board · 대기 결과 / Wait observation]",
    JSON.stringify({ waitId: row.id, ...row.result }),
    "기존 근거를 확인하세요. 이 알림은 승인이 아닙니다. / Inspect the original evidence. This observation grants no approval.",
  ].join("\n");
}
const transient = new Set<Signal["event"]>([
  "needs-input",
  "worker-stalled",
  "pull-checks-failed",
  "pull-blocked",
  "pull-ready",
]);

export class BoardWaits {
  private records: BoardWaitStore;
  private sources: WaitSources;
  private sdk?: Sdk;
  private timer?: ReturnType<typeof setTimeout>;
  private jobs?: FSWatcher;
  private backgrounds = new Map<string, () => void>();
  private arming = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private ownerRevision = 0;

  constructor(
    private prefs: PreferenceStore,
    pulls: Pick<ProjectPullRequests, "read" | "lifecycle">,
    private now = Date.now,
  ) {
    this.records = new BoardWaitStore(prefs.directory, row => retireJob(prefs.directory, row));
    this.sources = new WaitSources(pulls, prefs.directory, now);
  }

  readonly tool = coordinatorTool({
    name: "wait_for_board_event",
    actionOnly: true,
    input: waitInput,
    description:
      "지정한 작업을 모델 호출 없이 기다립니다. / Wait for an owned worker, background item, workspace command receipt, or pinned pull without polling the model.",
    usage: [
      "arm, 고유 요청 키, 7일 이내의 기한으로 등록하고 watching이면 턴을 마치세요. status와 cancel은 반환된 id를 사용합니다. 작업 영수증은 표시된 작업 폴더에서 기존 허가 명령의 종료 코드를 기록합니다. 배경 목록에서 사라졌다는 것만으로 성공을 판단하지 마세요. / Read this action's input schema. Use arm once with a stable requestKey and an absolute UTC deadline within seven days. End the turn when watching. A sourced notification wakes the same idle coordinator. Use status or cancel with its returned id. For a registered workspace-job, run the already authorized command from job.cwd as node <job.runner> <job.ticket> -- PROGRAM ARGS. Preserve queue wrappers. A background-ended event has no exit status. For a pull, pin its current 40-character head. Required review may be the next action. Use the original worker, command or CI receipts to verify the result.",
      "오래 걸리는 승인된 대기열 검사는 작업자가 job.cwd에서 node <job.runner> <job.ticket> --detach -- PROGRAM ARGS로 시작할 수 있습니다. 연결된 작업 트리는 --detach --worktree ABSOLUTE_LINKED_TREE -- gradle-queue TASKS를 사용하세요. 출력된 로그 경로를 보관하고 종료 후 결과물을 확인하세요. 시작 영수증은 완료를 뜻하지 않습니다.",
      "For a long authorized queue check the worker can launch from job.cwd with node <job.runner> <job.ticket> --detach -- PROGRAM ARGS. For a linked worktree use node <job.runner> <job.ticket> --detach --worktree ABSOLUTE_LINKED_TREE -- gradle-queue TASKS. Keep the reported log path and verify artifacts on exit. A launch receipt does not confirm completion.",
    ].join("\n"),
    execute: async (input, context) => ({ text: JSON.stringify(await this.execute(input, context)) }),
  });

  private serial<T>(work: () => Promise<T>) {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
  private allowed(r: Pick<WaitRecord, "owner" | "projectId">) {
    const s = this.prefs.read();
    return !this.stopped && s.coordinator === r.owner && s.projects.includes(r.projectId);
  }
  private view(row: WaitRecord) {
    const job =
      row.status === "watching" && row.target.kind === "workspace-job"
        ? prepareJob(this.prefs.directory, row)
        : undefined;
    return {
      id: row.id,
      status: row.status,
      deadline: row.deadline,
      target: row.target,
      baseline: row.baseline,
      result: row.result,
      ...(job && { job }),
    };
  }

  private validDeadline(until: number) {
    const now = this.now();
    return until > now && until <= now + week;
  }

  prepareAssignmentWait(projectId: string, assignmentKey: string, deadline: string, context: WaitContext) {
    const owner = context.agent.id;
    const requestKey = "assignment:" + assignmentKey;
    const revision = this.ownerRevision;
    // A lost response can be retried even after the wait expired.
    const until = Date.parse(deadline);
    if (!this.validDeadline(until)) {
      const workerId = creationUuid(assignmentKey, "agent");
      const replay = this.records.all().some(row =>
        row.owner === owner && row.projectId === projectId && row.requestKey === requestKey &&
        row.target.kind === "worker" && row.target.workerId === workerId && Date.parse(row.deadline) === until);
      if (!replay) throw deadlineError();
    }

    return async (workerId: string) => {
      const arm = { operation: "arm", projectId, requestKey, deadline, target: { kind: "worker", workerId } } as const;
      try {
        return { requestKey, ...await this.execute(arm, context, revision) };
      } catch (error) {
        if (error instanceof WaitConflict) {
          const row = error.existing;
          return {
            status: "conflict", message: error.message,
            ...(row && { id: row.id, deadline: row.deadline }),
          };
        }
        // Assignment has succeeded. The coordinator can retry just the wait with this exact input.
        return {
          ...arm, status: "unconfirmed",
          message: "배정이 완료됐습니다. 대기 등록만 확인하세요. / Worker assigned. Check only the wait. Do not redispatch.",
        };
      }
    };
  }

  execute(input: WaitInput, { paseo, agent }: WaitContext, ownerRevision = this.ownerRevision) {
    return this.serial(async () => {
      if (this.stopped || this.ownerRevision !== ownerRevision || this.prefs.read().coordinator !== agent.id) throw ownerError();
      this.sdk = paseo;
      if (input.operation !== "arm") {
        const row = this.records.all().find(r => r.id === input.id && r.owner === agent.id);
        if (!row || !this.allowed(row)) throw ownerError();
        if (input.operation === "cancel" && pending(row)) {
          revokeUnstartedJob(this.prefs.directory, row);
          const cancelled: WaitRecord = { ...row, status: "cancelled" };
          this.records.save(cancelled, row);
          this.schedule();
          return this.view(cancelled);
        }
        if (row.status === "unconfirmed") {
          const handle = paseo.agents.ref(row.owner);
          try {
            const page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 48 });
            const arrived = hasSourcedMessage(page, row.id, "plugin:coordinator-board", notice(row));
            if (arrived && this.allowed(row)) {
              const sent: WaitRecord = { ...row, status: "sent" };
              this.records.save(sent, row);
              return this.view(sent);
            }
          } catch {
            /* Missing evidence leaves the attempt unconfirmed. */
          }
        }
        return this.view(row);
      }
      const source = { ...input, owner: agent.id };
      if (!this.allowed(source)) throw new OutsideWaitScope();
      const until = Date.parse(input.deadline);
      if (!Number.isFinite(until)) throw Error("기한을 확인하세요. / Check the deadline.");
      const deadline = new Date(until).toISOString();
      const previous = this.records.all().find(r => r.owner === agent.id && r.requestKey === input.requestKey);
      if (previous) {
        if (
          previous.projectId !== input.projectId ||
          previous.deadline !== deadline ||
          JSON.stringify(previous.target) !== JSON.stringify(input.target)
        )
          throw new WaitConflict(
            "요청 키가 다른 대기에 쓰였습니다. / This request key belongs to a different wait.",
            previous.projectId === input.projectId && JSON.stringify(previous.target) === JSON.stringify(input.target)
              ? previous : undefined,
          );
        this.schedule();
        return this.view(previous);
      }
      if (!this.validDeadline(until)) throw deadlineError();
      if (input.target.kind !== "workspace-job") {
        const duplicate = this.records
          .all()
          .find(
            r =>
              pending(r) &&
              r.owner === agent.id &&
              r.projectId === input.projectId &&
              JSON.stringify(r.target) === JSON.stringify(input.target),
          );
        if (duplicate) throw new WaitConflict("이미 같은 대상을 기다립니다. / Already watching this target: " + duplicate.id, duplicate);
      }
      const workerId = "workerId" in input.target ? input.target.workerId : null;
      if (workerId) this.arming.add(workerId);
      let observed;
      try {
        observed = await bounded(this.sources.read(paseo, source));
      } finally {
        if (workerId) this.arming.delete(workerId);
      }
      if (this.ownerRevision !== ownerRevision || !this.allowed(source)) throw new OutsideWaitScope();
      const waiting = observed.result.event === "waiting";
      const row: WaitRecord = {
        id: randomUUID(),
        owner: agent.id,
        projectId: input.projectId,
        requestKey: input.requestKey,
        target: input.target,
        deadline,
        startedAt: new Date(this.now()).toISOString(),
        baseline: observed.baseline,
        status: waiting ? "watching" : "observed",
        ...(!waiting && { result: observed.result }),
      };
      this.records.save(row);
      this.schedule();
      if (waiting) void this.resume(paseo).catch(() => undefined);
      return this.view(row);
    });
  }

  register(server: PluginServerContext) {
    server.handle(resumeBoardWaits, (_, { paseo }) => {
      const active = this.records.all().filter(pending).length;
      return this.sdk && (!active || this.timer) ? { active } : this.resume(paseo);
    });
    const interested = (id: string) =>
      !this.stopped &&
      this.records
        .all()
        .some(
          r =>
            pending(r) &&
            (r.owner === id ||
              ((r.target.kind === "worker" || r.target.kind === "background") && r.target.workerId === id)),
        );
    const sync = async (id: string, sdk: Sdk, ended?: TurnEvent) => {
      try {
        // An agent send may synchronously enter a turn hook. Never wait here for the send's own queue.
        if (!this.sdk || this.arming.has(id) || interested(id)) void this.resume(sdk, ended).catch(() => undefined);
      } catch {
        /* Invalid wait storage does not interrupt Paseo's hook. */
      }
    };
    const removes = [
      server.addHook("agent.turn.before", (e, c) => sync(e.agent.id, c.paseo)),
      server.addHook("agent.turn.after", (e, c) =>
        sync(e.agent.id, c.paseo, { workerId: e.agent.id, turnId: e.turnId, outcome: e.outcome }),
      ),
      server.addHook("agent.permission.before", (e, c) => sync(e.agent.id, c.paseo)),
      server.addHook("agent.permission.after", (e, c) => sync(e.agent.id, c.paseo)),
      server.addHook("agent.close.after", (e, c) => sync(e.agent.id, c.paseo)),
      server.addHook("agent.archive.after", (e, c) => sync(e.agent.id, c.paseo)),
      this.prefs.onCoordinatorChange(scope => {
        this.ownerRevision++;
        try {
          // A quick change away and back still retires the previous appointment.
          for (const row of this.records.all().filter(r => pending(r) && r.owner !== scope.coordinator)) {
            revokeUnstartedJob(this.prefs.directory, row);
            this.records.save({ ...row, status: "out-of-scope" }, row);
          }
          this.schedule();
        } catch {
          /* The next reconciliation checks scope before sending. */
        }
      }),
    ];
    return () => {
      this.stop();
      for (const remove of removes) remove();
    };
  }

  // Board reads can be frequent. One initial reconciliation after loading is enough; hooks,
  // subscriptions and the host's occasional recovery tick take over from there.
  attach(sdk: Sdk) {
    if (!this.sdk && !this.stopped) void this.resume(sdk).catch(() => undefined);
  }

  resume(sdk: Sdk, ended?: TurnEvent) {
    return this.serial(async () => {
      if (this.stopped) return { active: 0 };
      this.sdk = sdk;
      try {
        const rows = this.records.all().filter(pending);
        // Observe independent targets in parallel, then serialize recipient checks and sends.
        const observed = await Promise.all(
          rows.map(async row => {
            if (!this.allowed(row)) return { row, outside: true };
            const remaining = Date.parse(row.deadline) - this.now();
            const bound = Math.max(250, Math.min(10_000, remaining));
            try {
              return { row, source: await bounded(this.sources.read(sdk, row, row, ended), bound) };
            } catch (error) {
              return { row, outside: error instanceof OutsideWaitScope };
            }
          }),
        );
        for (const observation of observed) {
          let { row } = observation;
          const { source, outside } = observation;
          if (this.stopped) break;
          if (outside || !this.allowed(row)) {
            this.records.save({ ...row, status: "out-of-scope" }, row);
            continue;
          }
          if (
            source &&
            row.baseline.kind === "worker" &&
            row.baseline.turnId === null &&
            source.baseline.kind === "worker" &&
            source.baseline.turnId
          ) {
            const armed = { ...row, baseline: source.baseline };
            this.records.save(armed, row);
            row = armed;
          }
          let result = row.result;
          if (!source && row.status === "ready" && result?.event !== "deadline") {
            if (this.now() < Date.parse(row.deadline)) continue;
            result = { event: "deadline" };
          }
          if (row.status === "watching" || (result && transient.has(result.event))) {
            if (source) result = source.result;
            // A failed observation cannot certify an outcome. A finite elapsed deadline can still be reported.
            else if (!result || transient.has(result.event)) result = undefined;
            if ((!result || result.event === "waiting") && this.now() >= Date.parse(row.deadline))
              result = { event: "deadline" };
          }
          if (!result || result.event === "waiting") {
            if (row.status === "ready" && source)
              this.records.save({ ...row, status: "watching", result: undefined }, row);
            continue;
          }
          let ready = row;
          if (row.status !== "ready" || JSON.stringify(row.result) !== JSON.stringify(result)) {
            ready = { ...row, status: "ready", result };
            this.records.save(ready, row);
          }
          await this.deliver(sdk, ready, ended);
        }
        return { active: this.records.all().filter(pending).length };
      } finally {
        this.schedule();
      }
    });
  }
  private async deliver(sdk: Sdk, row: WaitRecord, ended?: TurnEvent) {
    const recipient = sdk.agents.ref(row.owner);
    const ready = async () => {
      const agent = (await bounded(recipient.refresh()))?.agent;
      if (!this.allowed(row) || !agent) return false;
      if (agent.id !== row.owner || agent.internal || agent.archivedAt) {
        this.records.save({ ...row, status: "unavailable" }, row);
        return false;
      }
      // A daemon restart can leave the same owner resting. Keep the receipt until it reopens.
      return canReceiveBoardInput(agent, false);
    };
    try {
      if (!(await ready())) return;
      if (row.result?.event !== "deadline") {
        const observed = await bounded(this.sources.read(sdk, row, row, ended));
        // A decision may have been answered and a PR head may have moved while awaiting this recipient.
        if (
          row.result &&
          (transient.has(row.result.event) || observed.result.event === "head-changed") &&
          observed.result.event !== row.result.event
        ) {
          this.records.save(
            { ...row, status: observed.result.event === "waiting" ? "watching" : "ready", result: observed.result },
            row,
          );
          return;
        }
      }
      if (!(await ready())) return;
      if (this.prefs.read().providerPolicy)
        await bounded(verifyBoardRecipient(sdk, this.prefs, row.owner, { coordinator: true, projectId: row.projectId }));
      if (!this.allowed(row)) return;
    } catch (error) {
      if (!this.stopped && error instanceof OutsideWaitScope)
        this.records.save({ ...row, status: "out-of-scope" }, row);
      return;
    }
    const attempted: WaitRecord = { ...row, status: "unconfirmed" };
    if (!this.records.save(attempted, row)) return;
    try {
      await bounded(
        recipient.send(notice(row), {
          sourceAgentId: "plugin:coordinator-board",
          messageId: row.id,
          activeTurnBehavior: "steer",
        }),
      );
      if (!this.stopped) this.records.save({ ...attempted, status: "sent" }, attempted);
    } catch {
      /* The send may have started a turn. Never resend an unconfirmed notification. */
    }
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || !this.sdk) return;
    const sdk = this.sdk,
      rows = this.records.all().filter(pending);
    const refresh = () => {
      if (!this.stopped) void this.resume(sdk).catch(() => undefined);
    };
    const needed = new Set(rows.filter(r => r.status === "watching" && r.target.kind === "background").map(r => r.id));
    for (const [id, remove] of this.backgrounds)
      if (!needed.has(id)) {
        remove();
        this.backgrounds.delete(id);
      }
    for (const row of rows) {
      const t = row.target;
      if (
        !needed.has(row.id) ||
        this.backgrounds.has(row.id) ||
        t.kind !== "background" ||
        row.baseline.kind !== "background"
      )
        continue;
      const start = row.baseline.startedAt;
      try {
        const release = sdk.agents.ref(t.workerId).backgroundWork.subscribe(
          items => {
            if (!items.some(item => item.id === t.itemId && item.startedAt === start)) refresh();
          },
          {
            onError: () => {
              /* The periodic reconciliation still works. */
            },
          },
        );
        this.backgrounds.set(row.id, release);
      } catch {
        /* Older providers can expose list without updates. */
      }
    }
    const jobWait = rows.some(r => r.target.kind === "workspace-job" && r.status === "watching");
    if (jobWait && !this.jobs)
      try {
        this.jobs = watch(this.prefs.directory, { persistent: false }, (_event, name) => {
          if (name?.endsWith(".json.result")) refresh();
        });
        this.jobs.on("error", () => {
          this.jobs?.close();
          this.jobs = undefined;
        });
      } catch {
        /* A missing filesystem watch falls back to bounded reconciliation. */
      }
    if (!jobWait) {
      this.jobs?.close();
      this.jobs = undefined;
    }
    if (!rows.length) return;
    const deadlines = rows.filter(r => r.status === "watching").map(r => Date.parse(r.deadline) - this.now());
    this.timer = setTimeout(refresh, Math.max(100, Math.min(60_000, ...deadlines)));
    this.timer.unref?.();
  }
  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.jobs?.close();
    this.jobs = undefined;
    for (const release of this.backgrounds.values()) release();
    this.backgrounds.clear();
  }
}
