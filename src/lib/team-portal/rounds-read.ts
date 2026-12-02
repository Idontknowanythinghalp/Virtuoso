import "server-only";

import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isAdminSupabaseConfigured } from "@/lib/supabase/server-env";
import {
  deriveRoundReleaseState,
  isSessionActiveAtTime,
} from "@/lib/competition/round-release";
import type { ParticipantDocumentLookupRow } from "@/lib/team-portal/documents";
import {
  loadTeamCurrentRoundsWithDeps,
  type ParticipantCurrentRoundItem,
  type TeamCurrentRoundsResult,
  type TeamVisibleEventLookupRow,
  type TeamVisibleRoundLookupRow,
} from "@/lib/team-portal/rounds";
import {
  TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
  type TeamRoundsSnapshotResult,
} from "@/lib/competition/rounds-polling";
import { loadTeamCurrentRoundsSnapshotWithDeps } from "@/lib/team-portal/rounds-sync";
import type { RoundReleaseSessionRecord } from "@/types/competition";
import type { ActiveTeamSession } from "@/types/team-auth";

if (typeof window !== "undefined") {
  throw new Error(
    "src/lib/team-portal/rounds-read.ts contains server-only database access and cannot run in the browser.",
  );
}

export type { ParticipantCurrentRoundItem, TeamCurrentRoundsResult };

const PARTICIPANT_DOCUMENT_SELECT =
  "id, event_id, round_id, title, original_filename, storage_bucket, storage_object_path, mime_type, file_size_bytes, status, created_at, updated_at";

/**
 * Server-only reader for currently released and open rounds visible to any
 * authenticated team. Enforces visibility at both the database query level
 * (active event + deployed round + open unexpired release session against DB
 * server time) and in loadTeamCurrentRoundsWithDeps().
 */
export async function loadTeamCurrentRoundsForTeam(
  team: ActiveTeamSession,
): Promise<TeamCurrentRoundsResult> {
  if (!isAdminSupabaseConfigured()) {
    return {
      ok: false,
      error:
        "Current rounds data is temporarily unavailable. Please contact a Virtuoso organiser.",
    };
  }

  const supabase = await createSupabaseServerClient();
  const admin = createSupabaseAdminClient();

  return loadTeamCurrentRoundsWithDeps(team.contingentId, {
    async getDbServerTimestamp() {
      const { data, error } = await supabase.rpc("get_db_server_timestamp");
      if (error || typeof data !== "string") {
        return {
          timestampIso: null,
          error: error?.message ?? "Unable to verify database server time",
        };
      }
      return { timestampIso: data, error: null };
    },

    async findOpenReleaseSessions({ dbNowIso }) {
      const { data, error } = await admin
        .from("round_release_sessions")
        .select(
          "id, event_id, round_id, session_number, duration_minutes, started_at, expires_at, closed_at, close_reason, released_by, closed_by, notes, created_at, updated_at",
        )
        .is("closed_at", null)
        .lte("started_at", dbNowIso)
        .gt("expires_at", dbNowIso)
        .returns<RoundReleaseSessionRecord[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    async findActiveEventsByIds(eventIds) {
      const { data, error } = await admin
        .from("events")
        .select("id, code, name, status")
        .eq("status", "active")
        .in("id", eventIds)
        .returns<TeamVisibleEventLookupRow[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    async findDeployedRoundsByIds(roundIds) {
      const { data, error } = await admin
        .from("rounds")
        .select(
          "id, event_id, round_number, name, description, status, duration_minutes, is_locked",
        )
        .eq("status", "deployed")
        .in("id", roundIds)
        .order("round_number", { ascending: true })
        .returns<TeamVisibleRoundLookupRow[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    onError(context) {
      console.error(`[team-portal-rounds] ${context}`);
    },
  });
}

/**
 * Loads server-authoritative timing windows (DB timestamp + active session
 * started_at/expires_at) for already-loaded visible rounds during initial SSR.
 */
export async function loadTeamRoundWindowsForVisibleRounds(
  team: ActiveTeamSession,
  visibleRounds: readonly Pick<ParticipantCurrentRoundItem, "roundId">[],
): Promise<
  | {
      ok: true;
      dbServerNowIso: string;
      windowsByRoundId: Record<string, { startedAt: string; expiresAt: string }>;
    }
  | { ok: false; dbServerNowIso: null; windowsByRoundId: Record<string, never> }
> {
  if (!team.contingentId || !isAdminSupabaseConfigured()) {
    return { ok: false, dbServerNowIso: null, windowsByRoundId: {} };
  }

  const supabase = await createSupabaseServerClient();
  const { data: dbTime, error: dbTimeError } = await supabase.rpc(
    "get_db_server_timestamp",
  );

  if (dbTimeError || typeof dbTime !== "string") {
    return { ok: false, dbServerNowIso: null, windowsByRoundId: {} };
  }

  const dbNowMs = Date.parse(dbTime);
  if (!Number.isFinite(dbNowMs)) {
    return { ok: false, dbServerNowIso: null, windowsByRoundId: {} };
  }

  const dbServerNowIso = new Date(dbNowMs).toISOString();
  if (visibleRounds.length === 0) {
    return { ok: true, dbServerNowIso, windowsByRoundId: {} };
  }

  const admin = createSupabaseAdminClient();
  const roundIds = Array.from(
    new Set(visibleRounds.map((r) => r.roundId.trim().toLowerCase())),
  );

  const { data: sessions, error: sessionsError } = await admin
    .from("round_release_sessions")
    .select(
      "id, event_id, round_id, session_number, duration_minutes, started_at, expires_at, closed_at, close_reason, released_by, closed_by, notes, created_at, updated_at",
    )
    .in("round_id", roundIds)
    .is("closed_at", null)
    .lte("started_at", dbServerNowIso)
    .gt("expires_at", dbServerNowIso)
    .returns<RoundReleaseSessionRecord[]>();

  if (sessionsError || !sessions) {
    return { ok: true, dbServerNowIso, windowsByRoundId: {} };
  }

  const windowsByRoundId: Record<
    string,
    { startedAt: string; expiresAt: string }
  > = {};

  for (const session of sessions) {
    if (!isSessionActiveAtTime(session, dbNowMs)) {
      continue;
    }
    const derived = deriveRoundReleaseState({
      round: { status: "deployed", duration_minutes: session.duration_minutes, is_locked: false },
      eventStatus: "active",
      sessions: [session],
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
    windowsByRoundId[session.round_id.trim().toLowerCase()] = {
      startedAt: new Date(startedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };
  }

  return { ok: true, dbServerNowIso, windowsByRoundId };
}

/**
 * Single-pass server snapshot loader used by Stage 4.8 live polling & expiry
 * revalidation on /team/rounds.
 */
export async function loadTeamCurrentRoundsSnapshotForTeam(
  team: ActiveTeamSession,
): Promise<TeamRoundsSnapshotResult> {
  if (!isAdminSupabaseConfigured()) {
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }

  const supabase = await createSupabaseServerClient();
  const admin = createSupabaseAdminClient();

  return loadTeamCurrentRoundsSnapshotWithDeps(team.contingentId, {
    async getDbServerTimestamp() {
      const { data, error } = await supabase.rpc("get_db_server_timestamp");
      if (error || typeof data !== "string") {
        return {
          timestampIso: null,
          error: error?.message ?? "Unable to verify database server time",
        };
      }
      return { timestampIso: data, error: null };
    },

    async findOpenReleaseSessions({ dbNowIso }) {
      const { data, error } = await admin
        .from("round_release_sessions")
        .select(
          "id, event_id, round_id, session_number, duration_minutes, started_at, expires_at, closed_at, close_reason, released_by, closed_by, notes, created_at, updated_at",
        )
        .is("closed_at", null)
        .lte("started_at", dbNowIso)
        .gt("expires_at", dbNowIso)
        .returns<RoundReleaseSessionRecord[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    async findActiveEventsByIds(eventIds) {
      const { data, error } = await admin
        .from("events")
        .select("id, code, name, status")
        .eq("status", "active")
        .in("id", eventIds)
        .returns<TeamVisibleEventLookupRow[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    async findDeployedRoundsByIds(roundIds) {
      const { data, error } = await admin
        .from("rounds")
        .select(
          "id, event_id, round_number, name, description, status, duration_minutes, is_locked",
        )
        .eq("status", "deployed")
        .in("id", roundIds)
        .order("round_number", { ascending: true })
        .returns<TeamVisibleRoundLookupRow[]>();

      if (error) {
        return { rows: [], error: error.message };
      }

      return { rows: data ?? [], error: null };
    },

    async findActiveDocumentsForRounds(roundIds) {
      const { data, error } = await admin
        .from("competition_documents")
        .select(PARTICIPANT_DOCUMENT_SELECT)
        .in("round_id", roundIds)
        .eq("status", "active")
        .order("created_at", { ascending: true })
        .returns<ParticipantDocumentLookupRow[]>();

      return {
        rows: data ?? [],
        error: error ? { code: error.code, message: error.message } : null,
      };
    },

    onError(context) {
      console.error(`[team-portal-rounds-sync] ${context}`);
    },
  });
}
