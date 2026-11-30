"use server";

import { TeamAuthError, requireActiveTeamForAction } from "@/lib/auth/team-guards";
import { loadTeamCurrentRoundsSnapshotForTeam } from "@/lib/team-portal/rounds-read";
import {
  TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
  type TeamRoundsSnapshotResult,
} from "@/lib/competition/rounds-polling";

export async function syncTeamCurrentRoundsAction(): Promise<TeamRoundsSnapshotResult> {
  try {
    const team = await requireActiveTeamForAction();
    return await loadTeamCurrentRoundsSnapshotForTeam(team);
  } catch (err) {
    if (err instanceof TeamAuthError) {
      if (err.code === "unauthenticated") {
        return {
          ok: false,
          reason: "unauthenticated",
          message: "Please sign in as a team to view active competition rounds.",
        };
      }
      if (err.code === "organiser_forbidden") {
        return {
          ok: false,
          reason: "organiser_forbidden",
          message: "Organiser accounts cannot access participant rounds.",
        };
      }
      if (err.code === "invalid_team_session") {
        return {
          ok: false,
          reason: "invalid_team_session",
          message: "Your team session is no longer active. Please sign in again.",
        };
      }
      return {
        ok: false,
        reason: "error",
        message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
      };
    }

    console.error(
      "[team-rounds-action] unexpected error syncing active rounds:",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
    };
  }
}
