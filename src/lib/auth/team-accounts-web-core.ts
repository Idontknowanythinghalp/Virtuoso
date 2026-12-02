import {
  createTeamAccountWithDeps,
  resetTeamPasswordWithDeps,
  sanitizeSecretOutput,
  setTeamAccountActiveWithDeps,
  validateTeamCodeForAdmin,
  type CreateTeamAccountDeps,
  type CreateTeamAccountResult,
  type ResetTeamPasswordDeps,
  type ResetTeamPasswordResult,
  type SetTeamAccountActiveDeps,
  type SetTeamAccountActiveResult,
  type VerifiedSuperAdminOperator,
} from "@/lib/auth/team-account-admin";
import { isValidUuid, normalizeTeamCodeInput } from "@/lib/auth/team-account-rules";
import { redactSubmittedSecrets } from "@/lib/auth/team-accounts-shared";

export interface ContingentIdentityLookupDep {
  findContingentById: (contingentId: string) => Promise<{
    contingent: {
      id: string;
      contingent_code: string;
    } | null;
    error: string | null;
  }>;
}

async function verifyExpectedContingentIdentity(params: {
  operator: VerifiedSuperAdminOperator;
  expectedContingentId?: string | null;
  rawContingentCode: string;
  findContingentById?: ContingentIdentityLookupDep["findContingentById"];
}): Promise<
  | { ok: true; contingentCode: string }
  | { ok: false; error: string }
> {
  if (!isValidUuid(params.operator.id)) {
    return {
      ok: false,
      error: "Authenticated Super Admin session is required.",
    };
  }

  const codeCheck = validateTeamCodeForAdmin(params.rawContingentCode);
  if (!codeCheck.ok) {
    return { ok: false, error: codeCheck.error };
  }

  if (
    params.expectedContingentId !== undefined &&
    params.expectedContingentId !== null
  ) {
    const trimmedId = params.expectedContingentId.trim().toLowerCase();
    if (!isValidUuid(trimmedId)) {
      return {
        ok: false,
        error: "Invalid contingent identifier.",
      };
    }

    if (params.findContingentById) {
      const lookup = await params.findContingentById(trimmedId);
      if (lookup.error) {
        return {
          ok: false,
          error: sanitizeSecretOutput(
            `Unable to verify selected contingent: ${lookup.error}`,
          ),
        };
      }
      if (!lookup.contingent) {
        return {
          ok: false,
          error: "Selected contingent could not be found.",
        };
      }
      if (
        normalizeTeamCodeInput(lookup.contingent.contingent_code) !==
        codeCheck.contingentCode
      ) {
        return {
          ok: false,
          error:
            "Selected contingent does not match the submitted contingent code. Refresh the page and try again.",
        };
      }
    }
  }

  return { ok: true, contingentCode: codeCheck.contingentCode };
}

export async function createWebTeamAccountWithDeps(params: {
  operator: VerifiedSuperAdminOperator;
  expectedContingentId?: string | null;
  rawContingentCode: string;
  rawPassword: string;
  rawConfirmPassword: string;
  deps: CreateTeamAccountDeps & Partial<ContingentIdentityLookupDep>;
}): Promise<CreateTeamAccountResult> {
  const identityCheck = await verifyExpectedContingentIdentity({
    operator: params.operator,
    expectedContingentId: params.expectedContingentId,
    rawContingentCode: params.rawContingentCode,
    findContingentById: params.deps.findContingentById,
  });

  if (!identityCheck.ok) {
    return {
      ok: false,
      error: redactSubmittedSecrets(sanitizeSecretOutput(identityCheck.error), [
        params.rawPassword,
        params.rawConfirmPassword,
      ]),
    };
  }

  const result = await createTeamAccountWithDeps({
    operator: params.operator,
    rawContingentCode: identityCheck.contingentCode,
    rawPassword: params.rawPassword,
    rawConfirmPassword: params.rawConfirmPassword,
    deps: params.deps,
  });

  if (!result.ok) {
    return {
      ...result,
      error: redactSubmittedSecrets(sanitizeSecretOutput(result.error), [
        params.rawPassword,
        params.rawConfirmPassword,
      ]),
    };
  }

  return result;
}

export async function resetWebTeamPasswordWithDeps(params: {
  operator: VerifiedSuperAdminOperator;
  expectedContingentId?: string | null;
  rawContingentCode: string;
  rawNewPassword: string;
  rawConfirmPassword: string;
  deps: ResetTeamPasswordDeps & Partial<ContingentIdentityLookupDep>;
}): Promise<ResetTeamPasswordResult> {
  const identityCheck = await verifyExpectedContingentIdentity({
    operator: params.operator,
    expectedContingentId: params.expectedContingentId,
    rawContingentCode: params.rawContingentCode,
    findContingentById: params.deps.findContingentById,
  });

  if (!identityCheck.ok) {
    return {
      ok: false,
      error: redactSubmittedSecrets(sanitizeSecretOutput(identityCheck.error), [
        params.rawNewPassword,
        params.rawConfirmPassword,
      ]),
    };
  }

  const result = await resetTeamPasswordWithDeps({
    operator: params.operator,
    rawContingentCode: identityCheck.contingentCode,
    rawNewPassword: params.rawNewPassword,
    rawConfirmPassword: params.rawConfirmPassword,
    deps: params.deps,
  });

  if (!result.ok) {
    return {
      ...result,
      error: redactSubmittedSecrets(sanitizeSecretOutput(result.error), [
        params.rawNewPassword,
        params.rawConfirmPassword,
      ]),
    };
  }

  return result;
}

export async function setWebTeamAccountActiveWithDeps(params: {
  operator: VerifiedSuperAdminOperator;
  expectedContingentId?: string | null;
  rawContingentCode: string;
  nextIsActive: boolean;
  deps: SetTeamAccountActiveDeps & Partial<ContingentIdentityLookupDep>;
}): Promise<SetTeamAccountActiveResult> {
  const identityCheck = await verifyExpectedContingentIdentity({
    operator: params.operator,
    expectedContingentId: params.expectedContingentId,
    rawContingentCode: params.rawContingentCode,
    findContingentById: params.deps.findContingentById,
  });

  if (!identityCheck.ok) {
    return { ok: false, error: identityCheck.error };
  }

  return setTeamAccountActiveWithDeps({
    operator: params.operator,
    rawContingentCode: identityCheck.contingentCode,
    nextIsActive: params.nextIsActive,
    deps: params.deps,
  });
}
