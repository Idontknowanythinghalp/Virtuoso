"use server";

import { TeamAuthError, requireActiveTeamForAction } from "@/lib/auth/team-guards";
import {
  checkParticipantDocumentAccessForTeam,
  issueParticipantDocumentViewUrl,
  issueParticipantExcelDownloadUrl,
} from "@/lib/team-portal/documents-read";
import type {
  ParticipantDocumentAccessStatusResult,
  ParticipantDocumentViewResult,
  ParticipantExcelDownloadResult,
} from "@/types/competition";

export async function viewParticipantRoundDocumentAction(
  documentId: string,
): Promise<ParticipantDocumentViewResult> {
  try {
    const team = await requireActiveTeamForAction();
    return await issueParticipantDocumentViewUrl(team, documentId);
  } catch (err) {
    if (err instanceof TeamAuthError) {
      if (err.code === "unauthenticated") {
        return {
          ok: false,
          reason: "unauthenticated",
          message: "Please sign in as a team to view competition documents.",
        };
      }
      if (err.code === "organiser_forbidden") {
        return {
          ok: false,
          reason: "organiser_forbidden",
          message: "Organiser accounts cannot access participant documents.",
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
        message:
          "Team document viewing is temporarily unavailable. Please contact a Virtuoso organiser.",
      };
    }

    console.error(
      "[team-documents-action] unexpected error opening participant document:",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: "Unable to open this document right now. Please try again.",
    };
  }
}

export async function downloadParticipantExcelDocumentAction(
  documentId: string,
): Promise<ParticipantExcelDownloadResult> {
  try {
    const team = await requireActiveTeamForAction();
    return await issueParticipantExcelDownloadUrl(team, documentId);
  } catch (err) {
    if (err instanceof TeamAuthError) {
      if (err.code === "unauthenticated") {
        return {
          ok: false,
          reason: "unauthenticated",
          message:
            "Please sign in as a team to download competition workbooks.",
        };
      }
      if (err.code === "organiser_forbidden") {
        return {
          ok: false,
          reason: "organiser_forbidden",
          message: "Organiser accounts cannot access participant documents.",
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
        message:
          "Team workbook downloads are temporarily unavailable. Please contact a Virtuoso organiser.",
      };
    }

    console.error(
      "[team-documents-action] unexpected error preparing Excel download:",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message:
        "Unable to download this Excel workbook right now. Please try again.",
    };
  }
}

export async function checkParticipantDocumentAccessAction(
  documentId: string,
): Promise<ParticipantDocumentAccessStatusResult> {
  try {
    const team = await requireActiveTeamForAction();
    return await checkParticipantDocumentAccessForTeam(team, documentId);
  } catch (err) {
    if (err instanceof TeamAuthError) {
      if (err.code === "unauthenticated") {
        return {
          ok: false,
          reason: "unauthenticated",
          message: "Please sign in as a team to view competition documents.",
        };
      }
      if (err.code === "organiser_forbidden") {
        return {
          ok: false,
          reason: "organiser_forbidden",
          message: "Organiser accounts cannot access participant documents.",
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
        message: "Unable to verify document access right now.",
      };
    }

    console.error(
      "[team-documents-action] unexpected error verifying document access:",
      err instanceof Error ? err.message : "Unknown error",
    );
    return {
      ok: false,
      reason: "error",
      message: "Unable to verify document access right now.",
    };
  }
}

