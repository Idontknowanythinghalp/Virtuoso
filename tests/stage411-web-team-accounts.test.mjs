import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ALL_ORGANISER_ROLES,
  SUPER_ADMIN_ONLY,
  evaluateOrganiserAccess,
} from "../src/lib/auth/policy.ts";
import {
  TEAM_SYNTHETIC_EMAIL_DOMAIN,
  canAccessTeamSessionRecords,
  evaluateCurrentTeamSessionAccess,
  evaluateDeactivateTeamAccount,
  evaluateReactivateTeamAccount,
  evaluateTeamSessionRegistration,
} from "../src/lib/auth/team-account-rules.ts";
import {
  revokeAllTeamSessionsWithDeps,
  revokeTeamSessionWithDeps,
  sanitizeSecretOutput,
} from "../src/lib/auth/team-account-admin.ts";
import {
  buildTeamAccountOverviewSummary,
  filterTeamAccountOverviews,
  formatTeamAccountSessionRevocationReason,
  redactSubmittedSecrets,
  validateTeamPasswordClientHint,
} from "../src/lib/auth/team-accounts-shared.ts";
import {
  createWebTeamAccountWithDeps,
  resetWebTeamPasswordWithDeps,
  setWebTeamAccountActiveWithDeps,
} from "../src/lib/auth/team-accounts-web-core.ts";
import { sanitizeAuditPayload } from "../src/lib/audit/sanitize.ts";
import { MAX_TEAM_CONCURRENT_SESSIONS } from "../src/types/team-auth.ts";

const ROOT_DIR = process.cwd();

const SUPER_ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const COORDINATOR_ID = "22222222-2222-4222-8222-222222222222";
const INACTIVE_ADMIN_ID = "33333333-3333-4333-8333-333333333333";

const CONTINGENT_A = "cccc1111-1111-4111-8111-111111111111";
const CONTINGENT_B = "cccc2222-2222-4222-8222-222222222222";
const TEAM_ACCOUNT_A = "aaaa1111-1111-4111-8111-111111111111";
const TEAM_ACCOUNT_B = "aaaa2222-2222-4222-8222-222222222222";
const AUTH_USER_A = "dddd1111-1111-4111-8111-111111111111";
const AUTH_USER_B = "dddd2222-2222-4222-8222-222222222222";

const TEAM_ROW_IDS = [
  "99990000-0000-4000-8000-000000000001",
  "99990000-0000-4000-8000-000000000002",
  "99990000-0000-4000-8000-000000000003",
  "99990000-0000-4000-8000-000000000004",
  "99990000-0000-4000-8000-000000000005",
  "99990000-0000-4000-8000-000000000006",
  "99990000-0000-4000-8000-000000000007",
];

const AUTH_SESS_IDS = [
  "11110000-0000-4000-8000-000000000001",
  "11110000-0000-4000-8000-000000000002",
  "11110000-0000-4000-8000-000000000003",
  "11110000-0000-4000-8000-000000000004",
  "11110000-0000-4000-8000-000000000005",
  "11110000-0000-4000-8000-000000000006",
  "11110000-0000-4000-8000-000000000007",
];

const PAST = "2026-12-01T10:00:00Z";
const NOW = "2026-12-01T12:00:00Z";
const FUTURE = "2026-12-01T18:00:00Z";

function makeOverviewRow(overrides = {}) {
  return {
    contingentId: CONTINGENT_A,
    contingentCode: "SJCC-01",
    contingentName: "Solstice Alpha",
    institutionName: "St. Joseph's College of Commerce",
    contingentIsActive: true,
    hasTeamAccount: true,
    teamAccountIsActive: true,
    activeSessionCount: 2,
    maxSessions: 6,
    isLoggedIn: true,
    expiredUnprunedCount: 0,
    totalSessionCount: 3,
    mostRecentActiveAt: NOW,
    mostRecentActivityAt: NOW,
    ...overrides,
  };
}

// ============================================================================
// 1 & 2. SUPER ADMIN RBAC & UNAUTHORIZED CALLER REJECTION
// ============================================================================

test("Stage 4.11 (1 & 2) [Executed + Structural]: Active Super Admin is authorised; coordinators, inactive admins, teams, and anonymous users are rejected", async () => {
  const superAdmin = {
    id: SUPER_ADMIN_ID,
    full_name: "Sole Super Admin",
    email: "superadmin@sjcc.edu.in",
    role: "super_admin",
    scope_mode: "all_events",
    is_active: true,
    created_at: PAST,
    updated_at: PAST,
  };

  assert.equal(
    evaluateOrganiserAccess({
      authUserId: SUPER_ADMIN_ID,
      profile: superAdmin,
      allowedRoles: SUPER_ADMIN_ONLY,
    }).ok,
    true,
  );

  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: COORDINATOR_ID,
      profile: { ...superAdmin, id: COORDINATOR_ID, role: "event_coordinator" },
      allowedRoles: SUPER_ADMIN_ONLY,
    }),
    { ok: false, reason: "forbidden" },
  );

  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: INACTIVE_ADMIN_ID,
      profile: { ...superAdmin, id: INACTIVE_ADMIN_ID, is_active: false },
      allowedRoles: SUPER_ADMIN_ONLY,
    }),
    { ok: false, reason: "inactive" },
  );

  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: AUTH_USER_A,
      profile: null,
      allowedRoles: ALL_ORGANISER_ROLES,
    }),
    { ok: false, reason: "missing_profile" },
  );

  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: null,
      profile: null,
      allowedRoles: SUPER_ADMIN_ONLY,
    }),
    { ok: false, reason: "unauthenticated" },
  );

  assert.equal(
    canAccessTeamSessionRecords({ kind: "team", isActive: true }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "event_coordinator", isActive: true }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "super_admin", isActive: true }),
    true,
  );

  // Web wrapper rejects invalid/non-UUID operator before calling DB/Auth
  let touched = false;
  const badOpCreate = await createWebTeamAccountWithDeps({
    operator: { id: "not-a-uuid", email: "bad@sjcc.edu.in" },
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawPassword: "ValidPassword!2026",
    rawConfirmPassword: "ValidPassword!2026",
    deps: {
      generateUuid: () => TEAM_ACCOUNT_A,
      async findContingentById() {
        touched = true;
        return { contingent: null, error: null };
      },
      async preflightCreateTeamAccount() {
        touched = true;
        return { contingent: null, error: null };
      },
      async createAuthUser() {
        touched = true;
        return { authUserId: null, error: null };
      },
      async insertTeamAccountRecord() {
        touched = true;
        return { created: null, error: null };
      },
    },
  });
  assert.equal(badOpCreate.ok, false);
  assert.equal(touched, false);

  // Page & Server Actions strictly enforce SUPER_ADMIN_ONLY
  const pageSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/admin/team-accounts/page.tsx"),
    "utf8",
  );
  const actionsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-accounts.ts"),
    "utf8",
  );
  assert.match(pageSrc, /export const dynamic = "force-dynamic"/);
  assert.match(pageSrc, /requireActiveUser\(SUPER_ADMIN_ONLY/);
  assert.equal(
    (actionsSrc.match(/requireActiveUserForAction\(SUPER_ADMIN_ONLY/g) ?? [])
      .length,
    4,
  );
});

// ============================================================================
// 3, 4, 5 & 6. WEB TEAM ACCOUNT CREATION, DUPLICATES & PASSWORD RULES
// ============================================================================

test("Stage 4.11 (3, 4, 5 & 6) [Executed]: Creating a team account provisions linked Auth + DB records with audit log, rejects duplicates, enforces min 10 chars and confirmation match", async () => {
  const operator = { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" };
  const accountsByContingent = new Map();
  const createdAuthUsers = [];
  const auditLogs = [];

  const deps = {
    generateUuid: () => TEAM_ACCOUNT_A,
    async findContingentById(id) {
      if (id === CONTINGENT_A) {
        return {
          contingent: { id: CONTINGENT_A, contingent_code: "SJCC-01" },
          error: null,
        };
      }
      return { contingent: null, error: null };
    },
    async preflightCreateTeamAccount({ contingentCode }) {
      if (accountsByContingent.has(contingentCode)) {
        return {
          contingent: null,
          error: `A team account already exists for contingent "${contingentCode}"`,
        };
      }
      return {
        contingent: {
          contingent_id: CONTINGENT_A,
          contingent_code: "SJCC-01",
          contingent_name: "Solstice Alpha",
          institution_name: "St. Joseph's College of Commerce",
        },
        error: null,
      };
    },
    async createAuthUser({ email, password }) {
      createdAuthUsers.push({ email, passwordLength: password.length });
      return { authUserId: AUTH_USER_A, error: null };
    },
    async insertTeamAccountRecord({ teamAccountId, contingentId, authUserId }) {
      if (accountsByContingent.has("SJCC-01")) {
        return {
          created: null,
          error: 'A team account already exists for contingent "SJCC-01"',
        };
      }
      const row = {
        team_account_id: teamAccountId,
        contingent_id: contingentId,
        contingent_code: "SJCC-01",
        contingent_name: "Solstice Alpha",
        auth_user_id: authUserId,
        is_active: true,
        created_at: NOW,
      };
      accountsByContingent.set("SJCC-01", row);
      auditLogs.push({
        action: "team_account.created",
        actor_email: operator.email,
        contingent_code: "SJCC-01",
        entity_id: teamAccountId,
      });
      return { created: row, error: null };
    },
  };

  // Password confirmation mismatch rejected before touching Auth or DB
  const mismatch = await createWebTeamAccountWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "sjcc-01",
    rawPassword: "ValidPassword!2026",
    rawConfirmPassword: "DifferentPassword!2026",
    deps,
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.match(mismatch.error, /match/i);
  }
  assert.equal(createdAuthUsers.length, 0);

  // Minimum 10 characters enforced
  const tooShort = await createWebTeamAccountWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawPassword: "short9999",
    rawConfirmPassword: "short9999",
    deps,
  });
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) {
    assert.match(tooShort.error, /at least 10 characters/i);
  }
  assert.equal(createdAuthUsers.length, 0);

  // Client UX hint agrees with server rules
  assert.equal(
    validateTeamPasswordClientHint("short", "short").ok,
    false,
  );
  assert.equal(
    validateTeamPasswordClientHint("ValidPassword!2026", "Mismatch!2026").ok,
    false,
  );
  assert.equal(
    validateTeamPasswordClientHint("ValidPassword!2026", "ValidPassword!2026")
      .ok,
    true,
  );

  // Valid creation succeeds and never exposes password/authUserId/syntheticEmail
  const created = await createWebTeamAccountWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: " sjcc-01 ",
    rawPassword: "TeamLoginPass!2026",
    rawConfirmPassword: "TeamLoginPass!2026",
    deps,
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.contingentCode, "SJCC-01");
    assert.equal(created.contingentName, "Solstice Alpha");
    assert.equal(created.isActive, true);
    assert.equal("password" in created, false);
    assert.equal("authUserId" in created, false);
    assert.equal(JSON.stringify(created).includes("TeamLoginPass!2026"), false);
    assert.equal(
      JSON.stringify(created).includes(TEAM_SYNTHETIC_EMAIL_DOMAIN),
      false,
    );
  }
  assert.equal(createdAuthUsers.length, 1);
  assert.equal(
    createdAuthUsers[0].email,
    `team-${TEAM_ACCOUNT_A}@${TEAM_SYNTHETIC_EMAIL_DOMAIN}`,
  );
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, "team_account.created");

  // Duplicate account creation is rejected cleanly without creating extra Auth users
  const duplicate = await createWebTeamAccountWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawPassword: "AnotherPassword!2026",
    rawConfirmPassword: "AnotherPassword!2026",
    deps,
  });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.match(duplicate.error, /already exists/i);
  }
  assert.equal(createdAuthUsers.length, 1);
});

// ============================================================================
// 7, 8 & 9. PASSWORD RESET, AUDIT LOGS, SECRET REDACTION & CROSS-CONTINGENT GUARD
// ============================================================================

test("Stage 4.11 (7, 8 & 9) [Executed]: Password reset targets exact contingent Auth user, records audit, redacts secrets, and rejects cross-contingent tampering", async () => {
  const operator = { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" };
  const authUpdates = [];
  const auditEvents = [];

  const deps = {
    async findContingentById(id) {
      if (id === CONTINGENT_A) {
        return {
          contingent: { id: CONTINGENT_A, contingent_code: "SJCC-01" },
          error: null,
        };
      }
      if (id === CONTINGENT_B) {
        return {
          contingent: { id: CONTINGENT_B, contingent_code: "CHRS-02" },
          error: null,
        };
      }
      return { contingent: null, error: null };
    },
    async resolveActiveTeamAccount({ contingentCode }) {
      if (contingentCode === "SJCC-01") {
        return {
          account: {
            team_account_id: TEAM_ACCOUNT_A,
            contingent_id: CONTINGENT_A,
            contingent_code: "SJCC-01",
            contingent_name: "Solstice Alpha",
            auth_user_id: AUTH_USER_A,
          },
          error: null,
        };
      }
      return {
        account: null,
        error: `Team account for contingent "${contingentCode}" is inactive; activate it explicitly before resetting its password`,
      };
    },
    async updateAuthUserPassword({ authUserId, password }) {
      authUpdates.push({ authUserId, passwordLength: password.length });
      return { error: null };
    },
    async recordPasswordResetAudit({ contingentCode, teamAccountId }) {
      auditEvents.push({
        action: "team_account.password_reset",
        contingentCode,
        teamAccountId,
        actorEmail: operator.email,
      });
      return { error: null };
    },
  };

  // Cross-contingent tampering: client sends Contingent A's UUID paired with Contingent B's code
  const crossTamper = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "CHRS-02",
    rawNewPassword: "ResetPassword!2026",
    rawConfirmPassword: "ResetPassword!2026",
    deps,
  });
  assert.equal(crossTamper.ok, false);
  if (!crossTamper.ok) {
    assert.match(crossTamper.error, /does not match/i);
  }
  assert.equal(authUpdates.length, 0);
  assert.equal(auditEvents.length, 0);

  // Confirmation mismatch and min length rejected on reset
  const resetMismatch = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawNewPassword: "ResetPassword!2026",
    rawConfirmPassword: "WrongConfirm!2026",
    deps,
  });
  assert.equal(resetMismatch.ok, false);
  assert.equal(authUpdates.length, 0);

  const resetShort = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawNewPassword: "123456789",
    rawConfirmPassword: "123456789",
    deps,
  });
  assert.equal(resetShort.ok, false);
  assert.equal(authUpdates.length, 0);

  // Inactive team account cannot reset password until explicitly activated
  const resetInactive = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_B,
    rawContingentCode: "CHRS-02",
    rawNewPassword: "ResetPassword!2026",
    rawConfirmPassword: "ResetPassword!2026",
    deps,
  });
  assert.equal(resetInactive.ok, false);
  if (!resetInactive.ok) {
    assert.match(resetInactive.error, /inactive/i);
  }

  // Valid reset updates ONLY AUTH_USER_A, keeps contingentCode unchanged, writes audit log, returns no secret
  const secretPass = "SuperSecretReset!2026";
  const resetOk = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "sjcc-01",
    rawNewPassword: secretPass,
    rawConfirmPassword: secretPass,
    deps,
  });
  assert.equal(resetOk.ok, true);
  if (resetOk.ok) {
    assert.equal(resetOk.contingentCode, "SJCC-01");
    assert.equal(resetOk.contingentName, "Solstice Alpha");
    assert.equal(JSON.stringify(resetOk).includes(secretPass), false);
    assert.equal(JSON.stringify(resetOk).includes(AUTH_USER_A), false);
    assert.equal(
      JSON.stringify(resetOk).includes(TEAM_SYNTHETIC_EMAIL_DOMAIN),
      false,
    );
  }
  assert.equal(authUpdates.length, 1);
  assert.equal(authUpdates[0].authUserId, AUTH_USER_A);
  assert.equal(auditEvents.length, 1);
  assert.equal(auditEvents[0].action, "team_account.password_reset");

  // Even if an upstream error echoes a password, synthetic email, or JWT, it is redacted
  const leakingDeps = {
    ...deps,
    async updateAuthUserPassword() {
      return {
        error: `Failure for ${secretPass} team-${TEAM_ACCOUNT_A}@${TEAM_SYNTHETIC_EMAIL_DOMAIN} eyJhbGciOiJIUzI1NiJ9.abc.def`,
      };
    },
  };
  const redactedFail = await resetWebTeamPasswordWithDeps({
    operator,
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    rawNewPassword: secretPass,
    rawConfirmPassword: secretPass,
    deps: leakingDeps,
  });
  assert.equal(redactedFail.ok, false);
  if (!redactedFail.ok) {
    assert.equal(redactedFail.error.includes(secretPass), false);
    assert.equal(
      redactedFail.error.includes(TEAM_SYNTHETIC_EMAIL_DOMAIN),
      false,
    );
    assert.equal(redactedFail.error.includes("eyJhbGci"), false);
  }

  // Audit sanitizer redacts passwords/tokens
  const safeAudit = sanitizeAuditPayload({
    contingent_code: "SJCC-01",
    password: secretPass,
    new_password: secretPass,
    access_token: "secret-token",
  });
  assert.equal(safeAudit?.contingent_code, "SJCC-01");
  assert.equal(safeAudit?.password, "[redacted]");
  assert.equal(safeAudit?.new_password, "[redacted]");
  assert.equal(safeAudit?.access_token, "[redacted]");
  assert.equal(
    redactSubmittedSecrets(`Failed ${secretPass}`, [secretPass]).includes(
      secretPass,
    ),
    false,
  );
  assert.equal(
    sanitizeSecretOutput(`team-${TEAM_ACCOUNT_A}@team.virtuoso.invalid`).includes(
      "virtuoso.invalid",
    ),
    false,
  );
});

// ============================================================================
// 10 & 11. ACCOUNT ACTIVATION/DEACTIVATION & STAGE 4.10 SESSION INTEGRATION
// ============================================================================

test("Stage 4.11 (10 & 11) [Executed]: Account deactivation/reactivation and 6-device session revocation stay isolated and preserve Stage 4.10 rules", async () => {
  assert.equal(MAX_TEAM_CONCURRENT_SESSIONS, 6);

  const accountA = {
    id: TEAM_ACCOUNT_A,
    contingent_id: CONTINGENT_A,
    auth_user_id: AUTH_USER_A,
    is_active: true,
    created_by: SUPER_ADMIN_ID,
    updated_by: SUPER_ADMIN_ID,
    deactivated_at: null,
    deactivated_by: null,
    created_at: PAST,
    updated_at: PAST,
  };
  const accountB = {
    id: TEAM_ACCOUNT_B,
    contingent_id: CONTINGENT_B,
    auth_user_id: AUTH_USER_B,
    is_active: true,
    created_by: SUPER_ADMIN_ID,
    updated_by: SUPER_ADMIN_ID,
    deactivated_at: null,
    deactivated_by: null,
    created_at: PAST,
    updated_at: PAST,
  };

  let sessions = AUTH_SESS_IDS.slice(0, 6).map((sid, idx) => ({
    id: TEAM_ROW_IDS[idx],
    team_account_id: TEAM_ACCOUNT_A,
    contingent_id: CONTINGENT_A,
    supabase_session_id: sid,
    created_at: PAST,
    last_seen_at: PAST,
    revoked_at: null,
    revoked_reason: null,
    revoked_by: null,
  }));
  const teamBSession = {
    id: "99990000-0000-4000-8000-000000000201",
    team_account_id: TEAM_ACCOUNT_B,
    contingent_id: CONTINGENT_B,
    supabase_session_id: "22220000-0000-4000-8000-000000000201",
    created_at: PAST,
    last_seen_at: PAST,
    revoked_at: null,
    revoked_reason: null,
    revoked_by: null,
  };
  sessions.push(teamBSession);

  const authSessions = [
    ...AUTH_SESS_IDS.map((id) => ({
      id,
      user_id: AUTH_USER_A,
      not_after: FUTURE,
    })),
    {
      id: teamBSession.supabase_session_id,
      user_id: AUTH_USER_B,
      not_after: FUTURE,
    },
  ];

  // Cross-contingent mismatch rejected on status toggle
  const crossStatusTamper = await setWebTeamAccountActiveWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" },
    expectedContingentId: CONTINGENT_B,
    rawContingentCode: "SJCC-01",
    nextIsActive: false,
    deps: {
      async findContingentById() {
        return {
          contingent: { id: CONTINGENT_B, contingent_code: "CHRS-02" },
          error: null,
        };
      },
      async setTeamAccountActiveRpc() {
        throw new Error("Should not run on cross-contingent mismatch");
      },
    },
  });
  assert.equal(crossStatusTamper.ok, false);

  // Deactivate Team A via web wrapper
  const deactivateRes = await setWebTeamAccountActiveWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" },
    expectedContingentId: CONTINGENT_A,
    rawContingentCode: "SJCC-01",
    nextIsActive: false,
    deps: {
      async findContingentById() {
        return {
          contingent: { id: CONTINGENT_A, contingent_code: "SJCC-01" },
          error: null,
        };
      },
      async setTeamAccountActiveRpc({ contingentCode, nextIsActive }) {
        const evalRes = evaluateDeactivateTeamAccount({
          account: accountA,
          sessions,
          deactivatedByProfileId: SUPER_ADMIN_ID,
          nowIso: NOW,
        });
        sessions = evalRes.sessions;
        return {
          result: {
            operation: nextIsActive ? "activated" : "deactivated",
            contingent_code: contingentCode,
            contingent_is_active: true,
            is_active: false,
            revoked_session_count: evalRes.revokedCount,
          },
          error: null,
        };
      },
    },
  });
  assert.equal(deactivateRes.ok, true);
  if (deactivateRes.ok) {
    assert.equal(deactivateRes.operation, "deactivated");
    assert.equal(deactivateRes.revokedSessionCount, 6);
  }

  // Team B remains active & untouched
  assert.deepEqual(
    evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_B,
        jwtSessionId: teamBSession.supabase_session_id,
        hasOrganiserProfile: false,
        teamAccount: accountB,
        contingentIsActive: true,
      },
      sessions,
      authSessions,
      nowIso: NOW,
    }),
    { isActive: true, contingentId: CONTINGENT_B },
  );

  // Reactivating Team A does NOT restore previously revoked sessions
  const reactivated = evaluateReactivateTeamAccount({
    account: { ...accountA, is_active: false, deactivated_at: NOW, deactivated_by: SUPER_ADMIN_ID },
    sessions,
    reactivatedByProfileId: SUPER_ADMIN_ID,
    nowIso: "2026-12-01T12:05:00Z",
  });
  assert.equal(
    evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[0],
        hasOrganiserProfile: false,
        teamAccount: reactivated.account,
        contingentIsActive: true,
      },
      sessions: reactivated.sessions,
      authSessions,
      nowIso: "2026-12-01T12:06:00Z",
    }).isActive,
    false,
  );

  // Team A can sign in again up to 6 devices; single revoke & Kick out team keep 6-device cap and isolation
  let cleanSessions = [teamBSession];
  for (let i = 0; i < 6; i += 1) {
    const reg = evaluateTeamSessionRegistration({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[i],
        hasOrganiserProfile: false,
        teamAccount: accountA,
        contingentIsActive: true,
      },
      sessions: cleanSessions,
      authSessions,
      nowIso: NOW,
      newSessionRowId: TEAM_ROW_IDS[i],
    });
    assert.equal(reg.ok, true);
    if (reg.ok) cleanSessions = reg.sessions;
  }

  const singleRevoke = await revokeTeamSessionWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" },
    rawContingentCode: "SJCC-01",
    rawSessionId: TEAM_ROW_IDS[0],
    deps: {
      async revokeTeamSessionRpc({ contingentCode, teamSessionId }) {
        return {
          data: {
            operation: "revoked",
            revoked: true,
            session_id: teamSessionId,
            contingent_code: contingentCode,
            revoked_at: NOW,
            revoked_reason: "organiser_revoked",
          },
          error: null,
        };
      },
    },
  });
  assert.equal(singleRevoke.ok, true);

  const kickAll = await revokeAllTeamSessionsWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "superadmin@sjcc.edu.in" },
    rawContingentCode: "SJCC-01",
    deps: {
      async revokeAllTeamSessionsRpc({ contingentCode }) {
        return {
          data: {
            operation: "revoked_all",
            revoked_count: 5,
            revoked_session_ids: TEAM_ROW_IDS.slice(1, 6),
            contingent_code: contingentCode,
          },
          error: null,
        };
      },
    },
  });
  assert.equal(kickAll.ok, true);
  if (kickAll.ok) {
    assert.equal(kickAll.revokedCount, 5);
  }
});

// ============================================================================
// 12. SEARCHABLE LIST & SUMMARY LOGIC
// ============================================================================

test("Stage 4.11 (12) [Executed]: Search and filter helpers accurately filter contingents by code, name, institution, and account status", () => {
  const teams = [
    makeOverviewRow({
      contingentId: CONTINGENT_A,
      contingentCode: "SJCC-01",
      contingentName: "Solstice Alpha",
      institutionName: "St. Joseph's College of Commerce",
      hasTeamAccount: true,
      teamAccountIsActive: true,
      activeSessionCount: 3,
    }),
    makeOverviewRow({
      contingentId: CONTINGENT_B,
      contingentCode: "CHRS-02",
      contingentName: "Apex Vanguard",
      institutionName: "Christ University",
      hasTeamAccount: true,
      teamAccountIsActive: false,
      activeSessionCount: 0,
    }),
    makeOverviewRow({
      contingentId: "cccc3333-3333-4333-8333-333333333333",
      contingentCode: "MCC-03",
      contingentName: "Crimson Tide",
      institutionName: "Mount Carmel College",
      hasTeamAccount: false,
      teamAccountIsActive: false,
      activeSessionCount: 0,
    }),
  ];

  const summary = buildTeamAccountOverviewSummary(teams);
  assert.deepEqual(summary, {
    totalContingents: 3,
    createdAccounts: 2,
    notCreatedAccounts: 1,
    activeAccounts: 1,
    inactiveAccounts: 1,
    totalActiveSessions: 3,
  });

  assert.equal(filterTeamAccountOverviews(teams, "", "all").length, 3);
  assert.equal(filterTeamAccountOverviews(teams, "", "created").length, 2);
  assert.equal(
    filterTeamAccountOverviews(teams, "", "not_created")[0].contingentCode,
    "MCC-03",
  );
  assert.equal(
    filterTeamAccountOverviews(teams, "", "active")[0].contingentCode,
    "SJCC-01",
  );
  assert.equal(
    filterTeamAccountOverviews(teams, "", "inactive")[0].contingentCode,
    "CHRS-02",
  );
  assert.equal(
    filterTeamAccountOverviews(teams, "christ", "all")[0].contingentCode,
    "CHRS-02",
  );
  assert.equal(
    filterTeamAccountOverviews(teams, "crimson", "all")[0].contingentCode,
    "MCC-03",
  );
  assert.equal(
    filterTeamAccountOverviews(teams, "sjcc-01", "all")[0].contingentCode,
    "SJCC-01",
  );
  assert.equal(
    formatTeamAccountSessionRevocationReason("organiser_revoked"),
    "Revoked by Super Admin",
  );
});

// ============================================================================
// 13 & 14. NAVIGATION, UI SAFETY, SERVER SEPARATION & CLI FALLBACK
// ============================================================================

test("Stage 4.11 (13 & 14) [Structural]: Navigation link is Super Admin-only, UI exposes zero secrets, web adapter restricts service_role to Auth Admin API, and CLI fallback remains intact", () => {
  const cmsShell = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/layout/CmsShell.tsx"),
    "utf8",
  );
  const managerSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/admin/TeamAccountsManager.tsx"),
    "utf8",
  );
  const actionsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-accounts.ts"),
    "utf8",
  );
  const webAdapterSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/auth/team-accounts-web.ts"),
    "utf8",
  );
  const auditViewerSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/admin/AuditLogViewer.tsx"),
    "utf8",
  );
  const cliSrc = fs.readFileSync(
    path.join(ROOT_DIR, "scripts/team-account-cli.mjs"),
    "utf8",
  );

  // CmsShell exposes Team Accounts strictly inside isSuperAdmin block
  assert.match(
    cmsShell,
    /\{isSuperAdmin \? \([\s\S]*href="\/admin\/team-accounts"[\s\S]*Team Accounts[\s\S]*\) : null\}/,
  );

  // Client UI never imports server/admin/CLI internals or exposes secret field names
  assert.equal(managerSrc.startsWith('"use client"'), true);
  assert.equal(managerSrc.includes("SUPABASE_SERVICE_ROLE_KEY"), false);
  assert.equal(managerSrc.includes("@/lib/supabase/admin"), false);
  assert.equal(managerSrc.includes("@/lib/supabase/server"), false);
  assert.equal(managerSrc.includes("team-account-admin"), false);
  assert.equal(managerSrc.includes("team-account-cli"), false);
  assert.equal(managerSrc.includes("supabase_session_id"), false);
  assert.equal(managerSrc.includes("auth_user_id"), false);
  assert.equal(managerSrc.includes(TEAM_SYNTHETIC_EMAIL_DOMAIN), false);
  assert.equal(/\bwindow\.(alert|confirm|open)\b/.test(managerSrc), false);
  assert.equal(/<svg\b/i.test(managerSrc), false);
  assert.match(managerSrc, /from "lucide-react"/);
  assert.match(managerSrc, /Create Account/);
  assert.match(managerSrc, /Reset Password/);
  assert.match(managerSrc, /Confirm Deactivate Account/);
  assert.match(managerSrc, /Kick out team/);
  assert.match(managerSrc, /Revoke Session/);
  assert.match(managerSrc, /createTeamAccountAction/);
  assert.match(managerSrc, /resetTeamPasswordAction/);
  assert.match(managerSrc, /setTeamAccountActiveAction/);
  assert.match(managerSrc, /revokeSingleTeamSessionAction/);
  assert.match(managerSrc, /revokeTeamAllDevicesAction/);

  // Actions and server adapter never log passwords and strictly limit admin client to Auth Admin API
  assert.equal(/console\.(log|info|warn|error).*password/i.test(actionsSrc), false);
  assert.match(webAdapterSrc, /import "server-only"/);
  assert.match(webAdapterSrc, /adminClient\.auth\.admin\.createUser/);
  assert.match(webAdapterSrc, /adminClient\.auth\.admin\.updateUserById/);
  assert.equal(/adminClient\.from\(/.test(webAdapterSrc), false);
  assert.equal(/adminClient\.rpc\(/.test(webAdapterSrc), false);
  assert.match(
    webAdapterSrc,
    /supabase\.rpc\(\s*"admin_preflight_team_account_creation"/,
  );
  assert.match(webAdapterSrc, /supabase\.rpc\(\s*"admin_create_team_account"/);
  assert.match(
    webAdapterSrc,
    /supabase\.rpc\(\s*"admin_resolve_active_team_account"/,
  );
  assert.match(
    webAdapterSrc,
    /supabase\.rpc\(\s*"admin_record_team_password_reset"/,
  );
  assert.match(
    webAdapterSrc,
    /supabase\.rpc\(\s*"admin_set_team_account_active"/,
  );

  // Audit Log Viewer exposes team_account actions
  assert.match(auditViewerSrc, /team_account\.created/);
  assert.match(auditViewerSrc, /team_account\.password_reset/);
  assert.match(auditViewerSrc, /team_account\.activated/);
  assert.match(auditViewerSrc, /team_account\.deactivated/);

  // CLI fallback remains intact
  assert.match(cliSrc, /createTeamAccountWithDeps/);
  assert.match(cliSrc, /resetTeamPasswordWithDeps/);
  assert.match(cliSrc, /setTeamAccountActiveWithDeps/);
  assert.match(cliSrc, /promptHiddenPassword/);
});
