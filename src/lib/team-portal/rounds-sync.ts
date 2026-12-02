import { deriveRoundReleaseState } from "@/lib/competition/round-release";
import {
  TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
  type ParticipantTimedRoundItem,
  type TeamRoundsSnapshotResult,
} from "@/lib/competition/rounds-polling";
import { validateUuid } from "@/lib/competition/validation";
import {
  loadParticipantRoundDocumentsWithDeps,
  type ParticipantDocumentLookupRow,
} from "@/lib/team-portal/documents";
import type {
  TeamVisibleEventLookupRow,
  TeamVisibleRoundLookupRow,
} from "@/lib/team-portal/rounds";
import type { RoundReleaseSessionRecord } from "@/types/competition";

export interface TeamRoundsSnapshotDeps {
  getDbServerTimestamp: () => Promise<{
    timestampIso: string | null;
    error: string | null;
  }>;
  findOpenReleaseSessions: (params: { dbNowIso: string }) => Promise<{
    rows: RoundReleaseSessionRecord[];
    error: string | null;
  }>;
  findActiveEventsByIds: (eventIds: string[]) => Promise<{
    rows: TeamVisibleEventLookupRow[];
    error: string | null;
  }>;
  findDeployedRoundsByIds: (roundIds: string[]) => Promise<{
    rows: TeamVisibleRoundLookupRow[];
    error: string | null;
  }>;
  findActiveDocumentsForRounds: (roundIds: string[]) => Promise<{
    rows: ParticipantDocumentLookupRow[];
    error: { code?: string; message?: string } | null;
  }>;
  onError?: (context: string, detail: string) => void;
}

function safeReportError(
  onError: ((context: string, detail: string) => void) | undefined,
  context: string,
  detail: string,
): void {
  if (!onError) return;
  try {
    onError(context, detail);
  } catch {
    // Logging hooks must never interrupt participant portal responses.
  }
}

/**
 * Loads server-authoritative open rounds together with their active window
 * timestamps and visible documents for an authenticated team session.
 */
export async function loadTeamCurrentRoundsSnapshotWithDeps(
  verifiedTeamContingentId: string,
  deps: TeamRoundsSnapshotDeps,
): Promise<TeamRoundsSnapshotResult> {
  const teamCheck = validateUuid(verifiedTeamContingentId, "Contingent");
  if (!teamCheck.ok) {
    return {
      ok: false,
      reason: "invalid_team_session",
      message: "Unable to verify your team session. Please sign in again.",
    };
  }

  let dbTimeRes: { timestampIso: string | null; error: string | null };
  try {
    dbTimeRes = await deps.getDbServerTimestamp();
  } catch (err) {
    safeReportError(
      deps.onError,
      "db_timestamp_throw",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  if (dbTimeRes.error || typeof dbTimeRes.timestampIso !== "string") {
    safeReportError(
      deps.onError,
      "db_timestamp_error",
      dbTimeRes.error ?? "Missing database server timestamp",
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  const dbNowMs = Date.parse(dbTimeRes.timestampIso);
  if (!Number.isFinite(dbNowMs)) {
    safeReportError(
      deps.onError,
      "db_timestamp_invalid",
      dbTimeRes.timestampIso,
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  const dbServerNowIso = new Date(dbNowMs).toISOString();

  let sessionsRes: { rows: RoundReleaseSessionRecord[]; error: string | null };
  try {
    sessionsRes = await deps.findOpenReleaseSessions({
      dbNowIso: dbServerNowIso,
    });
  } catch (err) {
    safeReportError(
      deps.onError,
      "release_sessions_throw",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  if (sessionsRes.error) {
    safeReportError(deps.onError, "release_sessions_error", sessionsRes.error);
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  const candidateSessions = sessionsRes.rows.filter((session) => {
    if (session.closed_at !== null) {
      return false;
    }
    const startedMs = Date.parse(session.started_at);
    const expiresMs = Date.parse(session.expires_at);
    return (
      Number.isFinite(startedMs) &&
      Number.isFinite(expiresMs) &&
      dbNowMs >= startedMs &&
      dbNowMs < expiresMs
    );
  });

  if (candidateSessions.length === 0) {
    return {
      ok: true,
      dbServerNowIso,
      rounds: [],
      documentsLoadError: null,
    };
  }

  const eventIds = Array.from(
    new Set(candidateSessions.map((s) => s.event_id.trim().toLowerCase())),
  );
  const roundIds = Array.from(
    new Set(candidateSessions.map((s) => s.round_id.trim().toLowerCase())),
  );

  let eventsRes: { rows: TeamVisibleEventLookupRow[]; error: string | null };
  let roundsRes: { rows: TeamVisibleRoundLookupRow[]; error: string | null };
  try {
    [eventsRes, roundsRes] = await Promise.all([
      deps.findActiveEventsByIds(eventIds),
      deps.findDeployedRoundsByIds(roundIds),
    ]);
  } catch (err) {
    safeReportError(
      deps.onError,
      "rounds_or_events_throw",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  if (eventsRes.error) {
    safeReportError(deps.onError, "events_error", eventsRes.error);
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  if (roundsRes.error) {
    safeReportError(deps.onError, "rounds_error", roundsRes.error);
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  const activeEventById = new Map<string, TeamVisibleEventLookupRow>();
  for (const event of eventsRes.rows) {
    if (event.status === "active") {
      activeEventById.set(event.id.trim().toLowerCase(), event);
    }
  }

  const sessionsByRoundId = new Map<string, RoundReleaseSessionRecord[]>();
  for (const session of candidateSessions) {
    const key = session.round_id.trim().toLowerCase();
    const list = sessionsByRoundId.get(key) ?? [];
    list.push(session);
    sessionsByRoundId.set(key, list);
  }

  const baseVisibleRounds: Array<Omit<ParticipantTimedRoundItem, "documents">> =
    [];
  const seenRoundIds = new Set<string>();

  for (const round of roundsRes.rows) {
    const normalizedRoundId = round.id.trim().toLowerCase();
    if (seenRoundIds.has(normalizedRoundId)) {
      continue;
    }

    const normalizedEventId = round.event_id.trim().toLowerCase();
    const event = activeEventById.get(normalizedEventId);
    if (!event || event.status !== "active") {
      continue;
    }

    const matchingSessions = (
      sessionsByRoundId.get(normalizedRoundId) ?? []
    ).filter(
      (session) => session.event_id.trim().toLowerCase() === normalizedEventId,
    );

    if (matchingSessions.length === 0) {
      continue;
    }

    const derived = deriveRoundReleaseState({
      round,
      eventStatus: event.status,
      sessions: matchingSessions,
      dbNowMs,
    });

    if (!derived.isTeamVisible || !derived.openSession) {
      continue;
    }

    const startedMs = Date.parse(derived.openSession.started_at);
    const expiresMs = Date.parse(derived.openSession.expires_at);
    if (!Number.isFinite(startedMs) || !Number.isFinite(expiresMs)) {
      continue;
    }

    seenRoundIds.add(normalizedRoundId);
    baseVisibleRounds.push({
      roundId: round.id,
      eventId: event.id,
      eventCode: event.code,
      eventName: event.name,
      roundNumber: round.round_number,
      roundName: round.name,
      roundDescription: round.description,
      startedAt: new Date(startedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    });
  }

  baseVisibleRounds.sort(
    (a, b) =>
      a.eventCode.localeCompare(b.eventCode) ||
      a.eventName.localeCompare(b.eventName) ||
      a.roundNumber - b.roundNumber ||
      a.roundName.localeCompare(b.roundName),
  );

  if (baseVisibleRounds.length === 0) {
    return {
      ok: true,
      dbServerNowIso,
      rounds: [],
      documentsLoadError: null,
    };
  }

  const docsOutcome = await loadParticipantRoundDocumentsWithDeps(
    verifiedTeamContingentId,
    baseVisibleRounds.map((r) => ({ roundId: r.roundId, eventId: r.eventId })),
    {
      findActiveDocumentsForRounds: deps.findActiveDocumentsForRounds,
      onError: deps.onError,
    },
  );

  return {
    ok: true,
    dbServerNowIso,
    rounds: baseVisibleRounds.map((round) => ({
      ...round,
      documents: docsOutcome.ok
        ? (docsOutcome.documentsByRoundId[round.roundId] ?? [])
        : [],
    })),
    documentsLoadError: docsOutcome.ok ? null : docsOutcome.error,
  };
}
