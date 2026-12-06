import { describe, expect, it } from "vitest";
import {
  RECOVERY_RETRY_LIMIT_REACHED,
  RECOVERY_RETRY_PAYLOAD_TOO_LARGE,
  recoveryRetryDecision,
  recoveryRetryGuardApplies,
  commentReopenPayloadGuardApplies,
  commentReopenPayloadRefusal,
} from "./incident-recovery-retry-guard.js";

const restore = "issue_recovery_action_restored";
const failover = "quota_failover_v2:next";
function run(id: string, retryOfRunId: string | null = null, wakeReason: string | null = null,
  errorCode = "native_session_interrupted", status = "failed") {
  return { id, retryOfRunId, wakeReason, errorCode, status };
}

describe("opt-in incident recovery retry guard", () => {
  it.each([[restore, "automation"], [failover, "on_demand"]])("scopes %s to the configured issue and system trigger", (reason, source) => {
    const input = { configuredIssueId: "selected", issueId: "selected", triggerDetail: "system", reason, source };
    expect(recoveryRetryGuardApplies(input)).toBe(true);
    expect(recoveryRetryGuardApplies({ ...input, configuredIssueId: undefined })).toBe(false);
    expect(recoveryRetryGuardApplies({ ...input, issueId: "other" })).toBe(false);
    expect(recoveryRetryGuardApplies({ ...input, triggerDetail: "manual" })).toBe(false);
    expect(recoveryRetryGuardApplies({ ...input, reason: "heartbeat_timer" })).toBe(false);
  });

  it.each(["native_runner_process_exited", "native_session_interrupted"])(
    "stops immediately on recorded pre-turn size evidence even when the final code is %s", errorCode => {
      const original = run("root", null, null, errorCode);
      expect(recoveryRetryDecision([original], new Set(["root"])))
        .toEqual({ sourceRunId: "root", refusal: RECOVERY_RETRY_PAYLOAD_TOO_LARGE });
    },
  );

  it("lets a transient failure retry, but shares two slots across both wakes including old unlinked failover", () => {
    const root = run("root", null, null, "provider_initialize_timeout");
    const first = run("first", null, failover, "provider_initialize_timeout");
    const second = run("second", "first", restore);
    expect(recoveryRetryDecision([root], new Set())).toEqual({ sourceRunId: "root", refusal: null });
    expect(recoveryRetryDecision([first, root], new Set())).toEqual({ sourceRunId: "first", refusal: null });
    expect(recoveryRetryDecision([second, first, root], new Set()))
      .toEqual({ sourceRunId: "second", refusal: RECOVERY_RETRY_LIMIT_REACHED });
  });

  it("allows the next independent failed root after a successful scheduled cycle", () => {
    const beforeSuccess = run("old", "older", restore, "native_run_payload_too_large");
    const success = run("scheduled", null, null, "", "succeeded");
    const after = run("new-root", null, null, "provider_initialize_timeout");
    expect(recoveryRetryDecision([success, beforeSuccess], new Set())).toBeNull();
    expect(recoveryRetryDecision([after, success, beforeSuccess], new Set(["old"])))
      .toEqual({ sourceRunId: "new-root", refusal: null });
  });
});

describe("opt-in comment reopen payload guard", () => {
  it("binds only a saved automatic comment reopen on the selected issue", () => {
    const input = { configuredIssueId: "selected", issueId: "selected",
      reason: "issue_reopened_via_comment", source: "automation", triggerDetail: "system",
      contextSource: "issue.comment.reopen", commentId: "saved-comment" };
    expect(commentReopenPayloadGuardApplies(input)).toBe(true);
    expect(commentReopenPayloadGuardApplies({ ...input, configuredIssueId: undefined })).toBe(false);
    expect(commentReopenPayloadGuardApplies({ ...input, issueId: "other" })).toBe(false);
    expect(commentReopenPayloadGuardApplies({ ...input, triggerDetail: "manual" })).toBe(false);
    expect(commentReopenPayloadGuardApplies({ ...input, reason: "issue_commented" })).toBe(false);
    expect(commentReopenPayloadGuardApplies({ ...input, contextSource: "issue.comment" })).toBe(false);
    expect(commentReopenPayloadGuardApplies({ ...input, commentId: null })).toBe(false);
  });

  it("does not reuse oversized evidence from before a successful scheduled cycle", () => {
    const old = run("old", null, null, "native_run_payload_too_large");
    const success = run("scheduled", null, null, "", "succeeded");
    const transient = run("later", null, null, "provider_initialize_timeout");
    const evidence = new Set(["old"]);
    expect(commentReopenPayloadRefusal(recoveryRetryDecision([success, old], evidence))).toBeNull();
    expect(commentReopenPayloadRefusal(recoveryRetryDecision([transient, success, old], evidence))).toBeNull();
  });

  it("refuses proven oversize but does not apply the recovery retry budget", () => {
    const root = run("root", null, null, "native_session_interrupted");
    const chain = [run("second", "first", restore), run("first", "root", failover), root];
    expect(commentReopenPayloadRefusal(recoveryRetryDecision([root], new Set()))).toBeNull();
    expect(commentReopenPayloadRefusal(recoveryRetryDecision(chain, new Set()))).toBeNull();
    expect(commentReopenPayloadRefusal(recoveryRetryDecision(chain, new Set(["root"]))))
      .toMatchObject({ sourceRunId: "root", refusal: RECOVERY_RETRY_PAYLOAD_TOO_LARGE });
  });
});
