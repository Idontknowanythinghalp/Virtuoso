import "server-only";

import crypto from "node:crypto";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type {
  CreateTeamAccountDeps,
  ResetTeamPasswordDeps,
  SetTeamAccountActiveDeps,
} from "@/lib/auth/team-account-admin";
import type { ContingentIdentityLookupDep } from "@/lib/auth/team-accounts-web-core";

export function buildWebTeamAccountDeps(params: {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  adminClient: ReturnType<typeof createSupabaseAdminClient> | null;
}): CreateTeamAccountDeps &
  ResetTeamPasswordDeps &
  SetTeamAccountActiveDeps &
  ContingentIdentityLookupDep {
  const { supabase, adminClient } = params;

  return {
    generateUuid() {
      return crypto.randomUUID();
    },

    async findContingentById(contingentId: string) {
      const { data, error } = await supabase
        .from("contingents")
        .select("id, contingent_code")
        .eq("id", contingentId)
        .maybeSingle<{ id: string; contingent_code: string }>();

      if (error) {
        return { contingent: null, error: error.message };
      }
      return { contingent: data ?? null, error: null };
    },

    async preflightCreateTeamAccount({ contingentCode }) {
      const { data, error } = await supabase.rpc(
        "admin_preflight_team_account_creation",
        {
          p_contingent_code: contingentCode,
        },
      );
      if (error || !data) {
        return {
          contingent: null,
          error: error?.message ?? "Unable to verify contingent eligibility.",
        };
      }
      return {
        contingent: data as {
          contingent_id: string;
          contingent_code: string;
          contingent_name: string;
          institution_name: string;
        },
        error: null,
      };
    },

    async createAuthUser({ email, password }) {
      if (!adminClient) {
        return {
          authUserId: null,
          error: "Service role client is required to create Auth users.",
        };
      }
      const { data, error } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          account_type: "team",
        },
      });
      if (error || !data.user) {
        return {
          authUserId: null,
          error: error?.message ?? "Auth user creation failed.",
        };
      }
      return { authUserId: data.user.id, error: null };
    },

    async insertTeamAccountRecord({ teamAccountId, contingentId, authUserId }) {
      const { data, error } = await supabase.rpc("admin_create_team_account", {
        p_team_account_id: teamAccountId,
        p_contingent_id: contingentId,
        p_auth_user_id: authUserId,
      });
      if (error || !data) {
        return {
          created: null,
          error: error?.message ?? "Team account database confirmation failed.",
        };
      }
      return {
        created: data as {
          team_account_id: string;
          contingent_id: string;
          contingent_code: string;
          contingent_name: string;
          auth_user_id: string;
          is_active: boolean;
          created_at: string;
        },
        error: null,
      };
    },

    async resolveActiveTeamAccount({ contingentCode }) {
      const { data, error } = await supabase.rpc(
        "admin_resolve_active_team_account",
        {
          p_contingent_code: contingentCode,
        },
      );
      if (error || !data) {
        return {
          account: null,
          error: error?.message ?? "Unable to resolve active team account.",
        };
      }
      return {
        account: data as {
          team_account_id: string;
          contingent_id: string;
          contingent_code: string;
          contingent_name: string;
          auth_user_id: string;
        },
        error: null,
      };
    },

    async updateAuthUserPassword({ authUserId, password }) {
      if (!adminClient) {
        return {
          error: "Service role client is required to update Auth passwords.",
        };
      }
      const { error } = await adminClient.auth.admin.updateUserById(
        authUserId,
        {
          password,
        },
      );
      return { error: error?.message ?? null };
    },

    async recordPasswordResetAudit({ contingentCode, teamAccountId }) {
      const { error } = await supabase.rpc(
        "admin_record_team_password_reset",
        {
          p_contingent_code: contingentCode,
          p_team_account_id: teamAccountId,
        },
      );
      return { error: error?.message ?? null };
    },

    async setTeamAccountActiveRpc({ contingentCode, nextIsActive }) {
      const { data, error } = await supabase.rpc(
        "admin_set_team_account_active",
        {
          p_contingent_code: contingentCode,
          p_is_active: nextIsActive,
        },
      );
      if (error || !data) {
        return {
          result: null,
          error: error?.message ?? "Team account status update failed.",
        };
      }
      return {
        result: data as {
          operation:
            | "activated"
            | "deactivated"
            | "already_active"
            | "already_inactive";
          contingent_code: string;
          contingent_is_active: boolean;
          is_active: boolean;
          revoked_session_count: number;
        },
        error: null,
      };
    },
  };
}
