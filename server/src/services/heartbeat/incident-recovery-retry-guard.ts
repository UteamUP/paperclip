import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { NATIVE_RUN_PAYLOAD_TOO_LARGE } from "../native-runtime/native-run-payload-too-large.js";

/** Opt-in containment for one incident task. The deployment owns the issue UUID. */
export const RECOVERY_RETRY_SCOPE_ENV = "PAPERCLIP_RECOVERY_RETRY_GUARD_ISSUE_ID";
export const RECOVERY_RETRY_LIMIT = 2;
export const RECOVERY_RETRY_LIMIT_REACHED = "automatic_recovery_retry_limit_reached";
export const RECOVERY_RETRY_PAYLOAD_TOO_LARGE = "automatic_recovery_payload_too_large";
export const RECOVERY_RETRY_IN_FLIGHT = "automatic_recovery_run_in_flight";
const RECOVERY_WAKE_REASONS = ["issue_recovery_action_restored", "quota_failover_v2:next"] as const;
const failedStatuses = new Set(["failed", "timed_out", "interrupted"]);
const activeStatuses = new Set(["queued", "running", "scheduled_retry"]);

type RecoveryRun = {
  id: string;
  status: string;
  retryOfRunId: string | null;
  wakeReason: string | null;
  errorCode: string | null;
};

function isRecoveryWake(reason: string | null): boolean {
  return RECOVERY_WAKE_REASONS.some(candidate => candidate === reason);
}

export function recoveryRetryGuardApplies(input: {
  configuredIssueId: string | undefined;
  issueId: string;
  reason: string | null;
  source: string;
  triggerDetail: string | null;
}): boolean {
  return input.configuredIssueId === input.issueId
    && input.triggerDetail === "system"
    && ((input.reason === "issue_recovery_action_restored" && input.source === "automation")
      || (input.reason === "quota_failover_v2:next" && input.source === "on_demand"));
}

function isRecoveryAttempt(run: RecoveryRun): boolean {
  if (isRecoveryWake(run.wakeReason)) return true;
  return run.retryOfRunId !== null && run.wakeReason !== "retry_failed_run" && run.wakeReason !== "task_retry";
}

function recentRecoveryLine(newestFirst: readonly RecoveryRun[]): RecoveryRun[] {
  const line: RecoveryRun[] = [];
  for (const run of newestFirst) {
    if (!failedStatuses.has(run.status)) break;
    line.push(run);
    // Historical external wakeups may lack a retryOfRunId. Their stored wake
    // reason still consumes the shared budget. An independent run ends the line.
    if (!isRecoveryAttempt(run)) break;
  }
  return line;
}

export function recoveryRetryDecision(newestFirst: readonly RecoveryRun[], oversizedRunIds: ReadonlySet<string>) {
  const latest = newestFirst[0];
  if (!latest) return null;
  if (activeStatuses.has(latest.status)) return { sourceRunId: latest.id, refusal: RECOVERY_RETRY_IN_FLIGHT };
  const line = recentRecoveryLine(newestFirst);
  if (!line.length) return null;
  const oversized = line.find(run => run.errorCode === NATIVE_RUN_PAYLOAD_TOO_LARGE || oversizedRunIds.has(run.id));
  if (oversized) return { sourceRunId: oversized.id, refusal: RECOVERY_RETRY_PAYLOAD_TOO_LARGE };
  const attempts = line.filter(isRecoveryAttempt).length;
  return {
    sourceRunId: latest.id,
    refusal: attempts >= RECOVERY_RETRY_LIMIT ? RECOVERY_RETRY_LIMIT_REACHED : null,
  };
}

/** Called while the issue's normal admission lock is held, before creating a run. */
export async function readIncidentRecoveryRetryDecision(db: Db, companyId: string, issueId: string, agentId: string) {
  const wakeReason = sql<string | null>`coalesce(${agentWakeupRequests.reason}, ${heartbeatRuns.contextSnapshot}->>'wakeReason')`;
  const recent = await db.select({
    id: heartbeatRuns.id,
    status: heartbeatRuns.status,
    retryOfRunId: heartbeatRuns.retryOfRunId,
    // Use the persisted request for old rows and the server wake context as fallback.
    wakeReason,
    errorCode: heartbeatRuns.errorCode,
  }).from(heartbeatRuns)
    .leftJoin(agentWakeupRequests, and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId)))
    .where(and(eq(heartbeatRuns.companyId, companyId),
      // Ignore unrelated work on this issue by other agents, but retain
      // a previous assignee's guarded attempt if failover changed the agent.
      or(eq(heartbeatRuns.agentId, agentId), inArray(wakeReason, [...RECOVERY_WAKE_REASONS])),
      or(eq(heartbeatRuns.issueId, issueId), eq(heartbeatRuns.nativeIssueId, issueId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`)))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(RECOVERY_RETRY_LIMIT + 1);
  const candidateIds = recentRecoveryLine(recent).map(run => run.id);
  // Read the controller's immutable transition, not arbitrary output or the
  // later exit code. A provider turn that already started rules it out.
  const evidence = candidateIds.length ? await db.selectDistinct({ runId: heartbeatRunEvents.runId })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      inArray(heartbeatRunEvents.runId, candidateIds),
      eq(heartbeatRunEvents.eventType, "lifecycle"),
      eq(heartbeatRunEvents.stream, "system"),
      isNull(heartbeatRunEvents.sourceInstanceId),
      eq(heartbeatRunEvents.message, "native session transport interrupted; same-run resume persisted"),
      sql`${heartbeatRunEvents.payload}#>>'{failureDetail,message}' =
        'Durable PRP command journal bound exceeded: command_payload_too_large.'`,
      sql`not exists (select 1 from ${heartbeatRunEvents} started
        where started.company_id = ${heartbeatRunEvents.companyId}
          and started.run_id = ${heartbeatRunEvents.runId}
          and started.event_type = 'turn.started' and started.seq < ${heartbeatRunEvents.seq})`,
    )) : [];
  return recoveryRetryDecision(recent, new Set(evidence.map(row => row.runId)));
}
