"use server";

import { revalidatePath } from "next/cache";
import {
  OrganiserAuthError,
  requireActiveUserForAction,
} from "@/lib/auth/guards";
import { SUPER_ADMIN_ONLY } from "@/lib/auth/policy";
import { sanitizeSecretOutput } from "@/lib/auth/team-account-admin";
import { redactSubmittedSecrets } from "@/lib/auth/team-accounts-shared";
import { buildWebTeamAccountDeps } from "@/lib/auth/team-accounts-web";
import {
  createWebTeamAccountWithDeps,
  resetWebTeamPasswordWithDeps,
  setWebTeamAccountActiveWithDeps,
} from "@/lib/auth/team-accounts-web-core";
import {
  fetchTeamSessionDetails,
  fetchTeamSessionOverviews,
} from "@/lib/auth/team-sessions-read";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isAdminSupabaseConfigured } from "@/lib/supabase/server-env";
import type {
  TeamSessionDetailsPayload,
  TeamSessionOverviewPayload,
} from "@/types/team-auth";

export interface TeamAccountMutationResult {
  ok: boolean;
  message: string;
  reconciliationRequired?: boolean;
  overview?: TeamSessionOverviewPayload;
  details?: TeamSessionDetailsPayload | null;
}

export async function refreshTeamAccountsOverviewAction(): Promise<
  | { ok: true; overview: TeamSessionOverviewPayload }
  | { ok: false; error: string }
> {
  try {
    await requireActiveUserForAction(SUPER_ADMIN_ONLY, {
      actionName: "team_account.overview",
    });

    const result = await fetchTeamSessionOverviews();
    if (!result.ok) {
      return { ok: false, error: result.error };
    }

    return { ok: true, overview: result.data };
  } catch (err) {
    if (err instanceof OrganiserAuthError) {
      return { ok: false, error: err.message };
    }
    return {
      ok: false,
      error: sanitizeSecretOutput(
        err instanceof Error
          ? err.message
          : "Unable to refresh team accounts overview.",
      ),
    };
  }
}

export async function createTeamAccountAction(params: {
  contingentId: string;
  contingentCode: string;
  password: string;
  confirmPassword: string;
}): Promise<TeamAccountMutationResult> {
  try {
    const actor = await requireActiveUserForAction(SUPER_ADMIN_ONLY, {
      actionName: "team_account.create",
    });

    if (!isAdminSupabaseConfigured()) {
      return {
        ok: false,
        message:
          "SUPABASE_SERVICE_ROLE_KEY is missing on the server. Team account creation requires server admin configuration.",
      };
    }

    const supabase = await createSupabaseServerClient();
    const adminClient = createSupabaseAdminClient();
    const deps = buildWebTeamAccountDeps({ supabase, adminClient });

    const result = await createWebTeamAccountWithDeps({
      operator: {
        id: actor.userId,
        email: actor.profile.email,
      },
      expectedContingentId: params.contingentId,
      rawContingentCode: params.contingentCode,
      rawPassword: params.password,
      rawConfirmPassword: params.confirmPassword,
      deps,
    });

    if (!result.ok) {
      return {
        ok: false,
        message: result.error,
        reconciliationRequired: result.reconciliationRequired,
      };
    }

    revalidatePath("/admin/team-accounts");
    revalidatePath("/admin/team-sessions");
    revalidatePath("/admin/audit-logs");
    revalidatePath("/contingents");

    const overviewRes = await fetchTeamSessionOverviews();

    return {
      ok: true,
      message: `Created active team account for ${result.contingentCode} (${result.contingentName} — ${result.institutionName}). The password is not retrievable after creation; share it securely outside the CMS.`,
      overview: overviewRes.ok ? overviewRes.data : undefined,
    };
  } catch (err) {
    if (err instanceof OrganiserAuthError) {
      return { ok: false, message: err.message };
    }
    return {
      ok: false,
      message: redactSubmittedSecrets(
        sanitizeSecretOutput(
          err instanceof Error
            ? err.message
            : "Unexpected error while creating team account.",
        ),
        [params.password, params.confirmPassword],
      ),
    };
  }
}

export async function resetTeamPasswordAction(params: {
  contingentId: string;
  contingentCode: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<TeamAccountMutationResult> {
  try {
    const actor = await requireActiveUserForAction(SUPER_ADMIN_ONLY, {
      actionName: "team_account.reset_password",
    });

    if (!isAdminSupabaseConfigured()) {
      return {
        ok: false,
        message:
          "SUPABASE_SERVICE_ROLE_KEY is missing on the server. Password resets require server admin configuration.",
      };
    }

    const supabase = await createSupabaseServerClient();
    const adminClient = createSupabaseAdminClient();
    const deps = buildWebTeamAccountDeps({ supabase, adminClient });

    const result = await resetWebTeamPasswordWithDeps({
      operator: {
        id: actor.userId,
        email: actor.profile.email,
      },
      expectedContingentId: params.contingentId,
      rawContingentCode: params.contingentCode,
      rawNewPassword: params.newPassword,
      rawConfirmPassword: params.confirmPassword,
      deps,
    });

    if (!result.ok) {
      return {
        ok: false,
        message: result.error,
      };
    }

    revalidatePath("/admin/team-accounts");
    revalidatePath("/admin/team-sessions");
    revalidatePath("/admin/audit-logs");

    const overviewRes = await fetchTeamSessionOverviews();

    return {
      ok: true,
      message: `Password reset completed and audited for ${result.contingentCode} (${result.contingentName}). Future logins must use the new password.`,
      overview: overviewRes.ok ? overviewRes.data : undefined,
    };
  } catch (err) {
    if (err instanceof OrganiserAuthError) {
      return { ok: false, message: err.message };
    }
    return {
      ok: false,
      message: redactSubmittedSecrets(
        sanitizeSecretOutput(
          err instanceof Error
            ? err.message
            : "Unexpected error while resetting team password.",
        ),
        [params.newPassword, params.confirmPassword],
      ),
    };
  }
}

export async function setTeamAccountActiveAction(params: {
  contingentId: string;
  contingentCode: string;
  nextIsActive: boolean;
  includeDetails?: boolean;
}): Promise<TeamAccountMutationResult> {
  try {
    const actor = await requireActiveUserForAction(SUPER_ADMIN_ONLY, {
      actionName: params.nextIsActive
        ? "team_account.activate"
        : "team_account.deactivate",
    });

    const supabase = await createSupabaseServerClient();
    // Status updates execute strictly via user-scoped RPC (never service_role).
    const deps = buildWebTeamAccountDeps({ supabase, adminClient: null });

    const result = await setWebTeamAccountActiveWithDeps({
      operator: {
        id: actor.userId,
        email: actor.profile.email,
      },
      expectedContingentId: params.contingentId,
      rawContingentCode: params.contingentCode,
      nextIsActive: params.nextIsActive,
      deps,
    });

    if (!result.ok) {
      return { ok: false, message: result.error };
    }

    revalidatePath("/admin/team-accounts");
    revalidatePath("/admin/team-sessions");
    revalidatePath("/admin/audit-logs");

    const [overviewRes, detailsRes] = await Promise.all([
      fetchTeamSessionOverviews(),
      params.includeDetails
        ? fetchTeamSessionDetails(result.contingentCode)
        : Promise.resolve(null),
    ]);

    let message: string;
    if (result.operation === "deactivated") {
      message = `Deactivated team account for ${result.contingentCode} and revoked ${result.revokedSessionCount} active ${
        result.revokedSessionCount === 1 ? "session" : "sessions"
      }.`;
    } else if (result.operation === "activated") {
      message = `Activated team account for ${result.contingentCode}. Previously revoked sessions remain revoked.${
        result.contingentIsActive
          ? ""
          : " Note: this contingent is currently inactive, so team logins remain blocked until the contingent is activated."
      }`;
    } else {
      message = `No change needed for ${result.contingentCode}: team account is already ${
        result.isActive ? "active" : "inactive"
      }.`;
    }

    return {
      ok: true,
      message,
      overview: overviewRes.ok ? overviewRes.data : undefined,
      details: detailsRes && detailsRes.ok ? detailsRes.data : undefined,
    };
  } catch (err) {
    if (err instanceof OrganiserAuthError) {
      return { ok: false, message: err.message };
    }
    return {
      ok: false,
      message: sanitizeSecretOutput(
        err instanceof Error
          ? err.message
          : "Unexpected error while updating team account status.",
      ),
    };
  }
}
