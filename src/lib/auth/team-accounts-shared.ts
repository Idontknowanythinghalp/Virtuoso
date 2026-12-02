import type {
  TeamSessionOverviewItem,
  TeamSessionRevocationReason,
} from "@/types/team-auth";

export const TEAM_PASSWORD_MIN_LENGTH = 10 as const;
export const TEAM_PASSWORD_MAX_LENGTH = 128 as const;

export const TEAM_ACCOUNT_FILTER_OPTIONS = [
  "all",
  "created",
  "not_created",
  "active",
  "inactive",
] as const;

export type TeamAccountFilter = (typeof TEAM_ACCOUNT_FILTER_OPTIONS)[number];

export interface TeamAccountOverviewSummary {
  totalContingents: number;
  createdAccounts: number;
  notCreatedAccounts: number;
  activeAccounts: number;
  inactiveAccounts: number;
  totalActiveSessions: number;
}

export function buildTeamAccountOverviewSummary(
  teams: readonly TeamSessionOverviewItem[],
): TeamAccountOverviewSummary {
  let createdAccounts = 0;
  let notCreatedAccounts = 0;
  let activeAccounts = 0;
  let inactiveAccounts = 0;
  let totalActiveSessions = 0;

  for (const team of teams) {
    if (team.hasTeamAccount) {
      createdAccounts += 1;
      if (team.teamAccountIsActive) {
        activeAccounts += 1;
      } else {
        inactiveAccounts += 1;
      }
    } else {
      notCreatedAccounts += 1;
    }
    totalActiveSessions += team.activeSessionCount;
  }

  return {
    totalContingents: teams.length,
    createdAccounts,
    notCreatedAccounts,
    activeAccounts,
    inactiveAccounts,
    totalActiveSessions,
  };
}

export function filterTeamAccountOverviews(
  teams: readonly TeamSessionOverviewItem[],
  rawQuery: string,
  accountFilter: TeamAccountFilter,
): TeamSessionOverviewItem[] {
  const query = rawQuery.trim().toLowerCase();

  return teams.filter((team) => {
    if (accountFilter === "created" && !team.hasTeamAccount) {
      return false;
    }
    if (accountFilter === "not_created" && team.hasTeamAccount) {
      return false;
    }
    if (
      accountFilter === "active" &&
      (!team.hasTeamAccount || !team.teamAccountIsActive)
    ) {
      return false;
    }
    if (
      accountFilter === "inactive" &&
      (!team.hasTeamAccount || team.teamAccountIsActive)
    ) {
      return false;
    }

    if (!query) {
      return true;
    }

    return (
      team.contingentCode.toLowerCase().includes(query) ||
      team.contingentName.toLowerCase().includes(query) ||
      team.institutionName.toLowerCase().includes(query)
    );
  });
}

export function validateTeamPasswordClientHint(
  rawPassword: string,
  rawConfirmPassword: string,
): { ok: true } | { ok: false; error: string } {
  if (!rawPassword) {
    return { ok: false, error: "Password is required." };
  }
  if (rawPassword.length < TEAM_PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      error: `Team password must be at least ${TEAM_PASSWORD_MIN_LENGTH} characters.`,
    };
  }
  if (rawPassword.length > TEAM_PASSWORD_MAX_LENGTH) {
    return {
      ok: false,
      error: `Team password must be ${TEAM_PASSWORD_MAX_LENGTH} characters or fewer.`,
    };
  }
  if (rawPassword !== rawConfirmPassword) {
    return { ok: false, error: "Passwords do not match." };
  }
  return { ok: true };
}

export function redactSubmittedSecrets(
  message: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      clean = clean.split(secret).join("[redacted-secret]");
    }
  }
  return clean;
}

export function formatTeamAccountSessionRevocationReason(
  reason: TeamSessionRevocationReason | null,
): string {
  switch (reason) {
    case "logout":
      return "Team signed out";
    case "organiser_revoked":
      return "Revoked by Super Admin";
    case "account_deactivated":
      return "Team account deactivated";
    case "contingent_deactivated":
      return "Contingent deactivated";
    case "auth_session_expired":
      return "Auth session expired";
    default:
      return "Revoked";
  }
}
