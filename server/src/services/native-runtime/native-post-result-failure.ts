import { isTransientLockContention } from "../transient-lock-contention.js";
import { NativeSessionCloseUnrecoverableError } from "../../vendor/paperclip-runner/index.js";

/**
 * Closed labels for a native execution failure after its result was accepted.
 * The labels explain the failure; they grant no finalization or retry authority.
 */
export const NATIVE_POST_RESULT_EXECUTION_FAILED = "native_post_result_execution_failed";
export type NativePostResultFailureStep = "accounting" | "credential_cleanup" | "accepted_outcome" | "wake_fence";

const NATIVE_POST_RESULT_FAILURE_STEPS: readonly NativePostResultFailureStep[] = [
  "accounting", "credential_cleanup", "accepted_outcome", "wake_fence",
];

export const NATIVE_POST_RESULT_FAILURE_CATEGORIES = [
  "io_not_found", "io_permission_denied", "io_failure", "runner_settlement_incomplete", "database_contention", "wake_fence_refused", "execution_failure",
] as const;

/** Closed errors thrown by the current-wake comment fence. Exact messages only. */
const WAKE_FENCE_REFUSAL_MESSAGES: ReadonlySet<string> = new Set([
  "native_current_wake_comments_unread",
  "native_current_wake_comments_changed_after_read",
  "native_current_wake_comments_binding_changed",
  "paperclip_current_wake_comments_already_complete",
  "paperclip_current_wake_comments_binding_changed",
  "paperclip_current_wake_comments_binding_not_authorized",
  "paperclip_current_wake_comments_cursor_invalid",
  "paperclip_current_wake_comments_cursor_out_of_order",
  "paperclip_current_wake_comments_input_invalid",
  "paperclip_current_wake_comments_snapshot_changed",
]);

export type NativePostResultFailureCategory = typeof NATIVE_POST_RESULT_FAILURE_CATEGORIES[number];

export type NativePostResultFailureDiagnostic = Readonly<{
  stage: "post_result_execution";
  category: NativePostResultFailureCategory;
  resultAlreadyAccepted: true;
  step?: NativePostResultFailureStep;
}>;

function closeUnrecoverable(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (current instanceof NativeSessionCloseUnrecoverableError) return true;
    if (current instanceof AggregateError && current.errors.some(item => item instanceof NativeSessionCloseUnrecoverableError)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function wakeFenceRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (current: unknown, depth: number): boolean => {
    if (!current || typeof current !== "object" || depth >= 4 || seen.has(current)) return false;
    seen.add(current);
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string" && WAKE_FENCE_REFUSAL_MESSAGES.has(message)) return true;
    if (current instanceof AggregateError && current.errors.some(item => visit(item, depth + 1))) return true;
    return visit((current as { cause?: unknown }).cause, depth + 1);
  };
  return visit(error, 0);
}

/** Classify the execution error whose failure write an accepted result prevented. */
export function nativePostResultFailureCategory(error: unknown): NativePostResultFailureCategory {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" ? "io_not_found"
    : code === "EACCES" || code === "EPERM" ? "io_permission_denied"
    : code === "EIO" ? "io_failure"
    // The runner kept the result but did not prove a durable suspension before
    // shutdown. This is not an ownership loss.
    : closeUnrecoverable(error) ? "runner_settlement_incomplete"
    : isTransientLockContention(error) ? "database_contention"
    // Unread or stale wake comments are a real refusal. A generic bookkeeping
    // error is not, and must not be labeled as one.
    : wakeFenceRefused(error) ? "wake_fence_refused"
    : "execution_failure";
}

/** Read the diagnostic from an error or its causes; only the closed labels pass. */
export function readNativePostResultFailureDiagnostic(error: unknown): NativePostResultFailureDiagnostic | null {
  for (let current = error, depth = 0; current && depth < 4; current = (current as { cause?: unknown }).cause, depth++) {
    const diagnostic = (current as { diagnostic?: unknown }).diagnostic;
    if (!diagnostic || typeof diagnostic !== "object") continue;
    const { stage, category, resultAlreadyAccepted, step } = diagnostic as Record<string, unknown>;
    if (stage === "post_result_execution" && resultAlreadyAccepted === true
      && (NATIVE_POST_RESULT_FAILURE_CATEGORIES as readonly unknown[]).includes(category)) {
      return { stage, category: category as NativePostResultFailureCategory, resultAlreadyAccepted,
        ...((NATIVE_POST_RESULT_FAILURE_STEPS as readonly unknown[]).includes(step) ? { step: step as NativePostResultFailureStep } : {}),
      };
    }
  }
  return null;
}
