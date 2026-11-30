import type { ParticipantRoundDocumentItem } from "@/types/competition";

export const TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS = 4_000;
export const TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS = 5_000;

export const TEAM_ROUNDS_SYNC_ERROR_MESSAGE =
  "Unable to verify live round status right now. Retrying automatically.";

export interface ParticipantTimedRoundItem {
  roundId: string;
  eventId: string;
  eventCode: string;
  eventName: string;
  roundNumber: number;
  roundName: string;
  roundDescription: string | null;
  startedAt: string;
  expiresAt: string;
  documents: ParticipantRoundDocumentItem[];
}

export type TeamRoundsSyncErrorReason =
  | "unauthenticated"
  | "organiser_forbidden"
  | "invalid_team_session"
  | "error";

export type TeamRoundsSnapshotResult =
  | {
      ok: true;
      dbServerNowIso: string;
      rounds: ParticipantTimedRoundItem[];
      documentsLoadError: string | null;
    }
  | {
      ok: false;
      reason: TeamRoundsSyncErrorReason;
      message: string;
    };

export function computeRemainingRoundSeconds(params: {
  serverNowMs: number;
  expiresAtIso: string;
  elapsedPerfMs?: number;
}): number {
  const expiresMs = Date.parse(params.expiresAtIso);
  if (!Number.isFinite(params.serverNowMs) || !Number.isFinite(expiresMs)) {
    return 0;
  }
  const elapsed = Math.max(0, params.elapsedPerfMs ?? 0);
  const currentServerMs = params.serverNowMs + elapsed;
  return Math.max(0, Math.ceil((expiresMs - currentServerMs) / 1000));
}

export interface ClosedRoundNoticeItem {
  roundId: string;
  eventCode: string;
  roundNumber: number;
  roundName: string;
}

export function diffClosedRounds(
  previousRounds: readonly Pick<
    ParticipantTimedRoundItem,
    "roundId" | "eventCode" | "roundNumber" | "roundName"
  >[],
  nextRounds: readonly Pick<ParticipantTimedRoundItem, "roundId">[],
): ClosedRoundNoticeItem[] {
  const nextIds = new Set(nextRounds.map((r) => r.roundId.trim().toLowerCase()));
  const closed: ClosedRoundNoticeItem[] = [];

  for (const prev of previousRounds) {
    if (!nextIds.has(prev.roundId.trim().toLowerCase())) {
      closed.push({
        roundId: prev.roundId,
        eventCode: prev.eventCode,
        roundNumber: prev.roundNumber,
        roundName: prev.roundName,
      });
    }
  }

  return closed;
}

export function isTerminalRoundsAuthReason(
  reason: TeamRoundsSyncErrorReason | string | undefined,
): boolean {
  return (
    reason === "unauthenticated" ||
    reason === "organiser_forbidden" ||
    reason === "invalid_team_session"
  );
}

export type TeamRoundsSyncSource = "poll" | "expiry" | "visibility" | "manual";

export type TeamRoundsSyncOutcome =
  | "synced"
  | "skipped"
  | "error"
  | "auth_error"
  | "stopped";

export interface TeamRoundsSyncControllerDeps {
  fetchSnapshot: () => Promise<TeamRoundsSnapshotResult>;
  onSynced: (payload: {
    dbServerNowIso: string;
    rounds: ParticipantTimedRoundItem[];
    documentsLoadError: string | null;
    source: TeamRoundsSyncSource;
  }) => void;
  onTransientError?: (payload: {
    message: string;
    source: TeamRoundsSyncSource;
  }) => void;
  onTerminalAuthError?: (payload: {
    reason: TeamRoundsSyncErrorReason;
    message: string;
    source: TeamRoundsSyncSource;
  }) => void;
}

export interface TeamRoundsSyncController {
  syncNow: (source?: TeamRoundsSyncSource) => Promise<TeamRoundsSyncOutcome>;
  stop: () => void;
  isStopped: () => boolean;
  isAuthStopped: () => boolean;
  isInFlight: () => boolean;
}

/**
 * Coordinates periodic status polling, expiry revalidation, and visibility
 * resync for the participant Current Rounds portal.
 *
 * - Never assumes a round is closed or open on transient network failures.
 * - Coalesces urgent revalidation (`expiry` / `visibility` / `manual`) if a
 *   background poll is already in flight so post-expiry updates are never missed.
 */
export function createTeamRoundsSyncController(
  deps: TeamRoundsSyncControllerDeps,
): TeamRoundsSyncController {
  let stopped = false;
  let authStopped = false;
  let inFlight = false;
  let pendingUrgentSource: TeamRoundsSyncSource | null = null;
  let requestSeq = 0;

  async function runOnce(
    source: TeamRoundsSyncSource,
  ): Promise<TeamRoundsSyncOutcome> {
    if (stopped || authStopped) {
      return "stopped";
    }

    if (inFlight) {
      if (source !== "poll") {
        pendingUrgentSource = source;
      }
      return "skipped";
    }

    inFlight = true;
    const seq = ++requestSeq;

    try {
      const result = await deps.fetchSnapshot();
      if (stopped || seq !== requestSeq) {
        return "stopped";
      }

      if (!result.ok) {
        if (isTerminalRoundsAuthReason(result.reason)) {
          authStopped = true;
          pendingUrgentSource = null;
          deps.onTerminalAuthError?.({
            reason: result.reason,
            message: result.message,
            source,
          });
          return "auth_error";
        }

        deps.onTransientError?.({
          message: result.message,
          source,
        });
        return "error";
      }

      deps.onSynced({
        dbServerNowIso: result.dbServerNowIso,
        rounds: result.rounds,
        documentsLoadError: result.documentsLoadError,
        source,
      });
      return "synced";
    } catch {
      if (stopped || seq !== requestSeq) {
        return "stopped";
      }
      deps.onTransientError?.({
        message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
        source,
      });
      return "error";
    } finally {
      inFlight = false;
      if (!stopped && !authStopped && pendingUrgentSource !== null) {
        const nextSource = pendingUrgentSource;
        pendingUrgentSource = null;
        void runOnce(nextSource);
      }
    }
  }

  function stop(): void {
    stopped = true;
    pendingUrgentSource = null;
  }

  return {
    syncNow: (source = "poll") => runOnce(source),
    stop,
    isStopped: () => stopped,
    isAuthStopped: () => authStopped,
    isInFlight: () => inFlight,
  };
}
