import type {
  ParticipantDocumentAccessStatusResult,
  ParticipantDocumentViewDenyReason,
} from "@/types/competition";

export const DOCUMENT_ACCESS_POLL_INTERVAL_MS = 4_000;
export const MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS = 3;

export type TerminalAccessRevocationReason = Exclude<
  ParticipantDocumentViewDenyReason,
  "error"
>;

export function isTerminalAccessRevocationReason(
  reason: ParticipantDocumentViewDenyReason | string | undefined,
): reason is TerminalAccessRevocationReason {
  return (
    reason === "unauthenticated" ||
    reason === "organiser_forbidden" ||
    reason === "invalid_team_session" ||
    reason === "not_visible" ||
    reason === "not_found"
  );
}

export type DocumentAccessPollOutcome =
  | "accessible"
  | "revoked"
  | "error"
  | "skipped"
  | "stopped";

export interface DocumentAccessPollControllerDeps {
  checkAccess: () => Promise<ParticipantDocumentAccessStatusResult>;
  onRevoke: (payload: {
    reason: ParticipantDocumentViewDenyReason;
    message: string;
  }) => void;
  onTransientError?: (payload: {
    message: string;
    consecutiveErrors: number;
  }) => void;
  onAccessible?: () => void;
  maxConsecutiveErrors?: number;
}

export interface DocumentAccessPollController {
  checkOnce: () => Promise<DocumentAccessPollOutcome>;
  markRevoked: () => void;
  stop: () => void;
  isStopped: () => boolean;
  isRevoked: () => boolean;
  isInFlight: () => boolean;
  getConsecutiveErrors: () => number;
}

const FAIL_CLOSED_REPEATED_ERRORS_MESSAGE =
  "Unable to verify that this round remains open. Document access has been closed.";

/**
 * Coordinates lightweight polling of server-side participant document access.
 *
 * - Prevents overlapping concurrent requests (`inFlight` guard).
 * - Immediately enters a terminal revoked state when the round closes or the
 *   team session becomes invalid.
 * - Never grants access on transient errors; fails closed if consecutive
 *   verification failures reach `maxConsecutiveErrors`.
 * - Ignores late responses after `stop()` or terminal revocation.
 */
export function createDocumentAccessPollController(
  deps: DocumentAccessPollControllerDeps,
): DocumentAccessPollController {
  const maxErrors = Math.max(
    1,
    deps.maxConsecutiveErrors ?? MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS,
  );

  let stopped = false;
  let revoked = false;
  let inFlight = false;
  let consecutiveErrors = 0;

  function triggerRevoke(
    reason: ParticipantDocumentViewDenyReason,
    message: string,
  ): "revoked" {
    revoked = true;
    stopped = true;
    deps.onRevoke({ reason, message });
    return "revoked";
  }

  async function checkOnce(): Promise<DocumentAccessPollOutcome> {
    if (stopped || revoked || inFlight) {
      return "skipped";
    }

    inFlight = true;

    try {
      const result = await deps.checkAccess();
      if (stopped || revoked) {
        return "stopped";
      }

      if (result.ok) {
        if (result.accessible) {
          consecutiveErrors = 0;
          deps.onAccessible?.();
          return "accessible";
        }

        return triggerRevoke(result.reason, result.message);
      }

      if (isTerminalAccessRevocationReason(result.reason)) {
        return triggerRevoke(result.reason, result.message);
      }

      consecutiveErrors += 1;
      if (consecutiveErrors >= maxErrors) {
        return triggerRevoke("error", FAIL_CLOSED_REPEATED_ERRORS_MESSAGE);
      }

      deps.onTransientError?.({
        message: result.message,
        consecutiveErrors,
      });
      return "error";
    } catch {
      if (stopped || revoked) {
        return "stopped";
      }

      consecutiveErrors += 1;
      if (consecutiveErrors >= maxErrors) {
        return triggerRevoke("error", FAIL_CLOSED_REPEATED_ERRORS_MESSAGE);
      }

      deps.onTransientError?.({
        message: "Unable to verify document access status right now.",
        consecutiveErrors,
      });
      return "error";
    } finally {
      inFlight = false;
    }
  }

  function markRevoked(): void {
    revoked = true;
    stopped = true;
  }

  function stop(): void {
    stopped = true;
  }

  return {
    checkOnce,
    markRevoked,
    stop,
    isStopped: () => stopped,
    isRevoked: () => revoked,
    isInFlight: () => inFlight,
    getConsecutiveErrors: () => consecutiveErrors,
  };
}
