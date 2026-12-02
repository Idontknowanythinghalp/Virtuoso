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
  TEAM_SESSION_LIMIT_ERROR,
  TEAM_SYNTHETIC_EMAIL_DOMAIN,
  assertLocalSignOutResult,
  authenticateTeamWithDeps,
  canAccessTeamSessionRecords,
  evaluateCurrentTeamSessionAccess,
  evaluateDeactivateContingent,
  evaluateDeactivateTeamAccount,
  evaluateReactivateContingent,
  evaluateReactivateTeamAccount,
  evaluateRevokeCurrentTeamSession,
  evaluateTeamSessionRegistration,
  mapRegisterTeamSessionError,
  resolveActiveTeamSessionWithDeps,
} from "../src/lib/auth/team-account-rules.ts";
import {
  listTeamSessionsWithDeps,
  revokeAllTeamSessionsWithDeps,
  revokeTeamSessionWithDeps,
  setTeamAccountActiveWithDeps,
} from "../src/lib/auth/team-account-admin.ts";
import {
  sanitizeTeamSessionDetailsPayload,
  sanitizeTeamSessionOverviewPayload,
} from "../src/lib/auth/team-session-management.ts";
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

const TEAM_B_ROW_1 = "99990000-0000-4000-8000-000000000101";
const TEAM_B_AUTH_SESS_1 = "22220000-0000-4000-8000-000000000101";

const PAST = "2026-12-01T10:00:00Z";
const NOW = "2026-12-01T12:00:00Z";
const FUTURE = "2026-12-01T18:00:00Z";

function makeAccount(
  id = TEAM_ACCOUNT_A,
  contingentId = CONTINGENT_A,
  authUserId = AUTH_USER_A,
  isActive = true,
) {
  return {
    id,
    contingent_id: contingentId,
    auth_user_id: authUserId,
    is_active: isActive,
    created_by: SUPER_ADMIN_ID,
    updated_by: SUPER_ADMIN_ID,
    deactivated_at: isActive ? null : PAST,
    deactivated_by: isActive ? null : SUPER_ADMIN_ID,
    created_at: PAST,
    updated_at: PAST,
  };
}

function makeSixSessionsForTeamA() {
  return AUTH_SESS_IDS.slice(0, 6).map((sid, idx) => ({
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
}

// ============================================================================
// REQUIREMENT 5 (1 & 2): SIX CONCURRENT SESSIONS ACCEPTED; SEVENTH REJECTED
// ============================================================================

test("Stage 4.10 (1 & 2) [Executed]: Six concurrent device sessions are accepted and the seventh is rejected with clear message + local cleanup", async () => {
  assert.equal(MAX_TEAM_CONCURRENT_SESSIONS, 6);
  assert.match(TEAM_SESSION_LIMIT_ERROR, /6 active device sessions/i);
  assert.equal(
    mapRegisterTeamSessionError(
      "Maximum of 6 concurrent team sessions reached. Log out from an existing device before signing in.",
    ),
    TEAM_SESSION_LIMIT_ERROR,
  );

  const account = makeAccount();
  const authSessions = AUTH_SESS_IDS.map((id) => ({
    id,
    user_id: AUTH_USER_A,
    not_after: FUTURE,
  }));

  let sessions = [];
  for (let i = 0; i < 6; i += 1) {
    const res = evaluateTeamSessionRegistration({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[i],
        hasOrganiserProfile: false,
        teamAccount: account,
        contingentIsActive: true,
      },
      sessions,
      authSessions,
      nowIso: NOW,
      newSessionRowId: TEAM_ROW_IDS[i],
    });
    assert.equal(res.ok, true);
    assert.equal(res.activeSessionCount, i + 1);
    assert.equal(res.maxSessions, 6);
    sessions = res.sessions;
  }

  // 7th concurrent registration must fail without evicting any of the 6 active sessions
  const seventh = evaluateTeamSessionRegistration({
    eligibility: {
      authUserId: AUTH_USER_A,
      jwtSessionId: AUTH_SESS_IDS[6],
      hasOrganiserProfile: false,
      teamAccount: account,
      contingentIsActive: true,
    },
    sessions,
    authSessions,
    nowIso: NOW,
    newSessionRowId: TEAM_ROW_IDS[6],
  });
  assert.equal(seventh.ok, false);
  assert.equal(seventh.reason, "max_concurrent_sessions_reached");
  assert.equal(seventh.sessions.filter((s) => s.revoked_at === null).length, 6);

  // Full login flow through authenticateTeamWithDeps accepts 6 logins and rejects 7th with cleanup
  let activeDevices = 0;
  let localSignOuts = 0;
  const deps = {
    async hasCurrentOrganiserSession() {
      return { isOrganiser: false, error: null };
    },
    async findContingentsByCode() {
      return {
        rows: [{ id: CONTINGENT_A, contingent_code: "SJCC-01", is_active: true }],
        error: null,
      };
    },
    async findTeamAccountByContingentId() {
      return { row: account, error: null };
    },
    async hasOrganiserProfileByUserId() {
      return { exists: false, error: null };
    },
    async signInWithPassword() {
      return { userId: AUTH_USER_A, error: null };
    },
    async registerTeamSession() {
      if (activeDevices >= 6) {
        return {
          contingentId: null,
          error:
            "Maximum of 6 concurrent team sessions reached. Log out from an existing device before signing in.",
        };
      }
      activeDevices += 1;
      return { contingentId: CONTINGENT_A, error: null };
    },
    async signOutLocal() {
      localSignOuts += 1;
      assertLocalSignOutResult({ error: null });
    },
  };

  for (let i = 1; i <= 6; i += 1) {
    const loginRes = await authenticateTeamWithDeps({
      rawTeamCode: "SJCC-01",
      rawPassword: "TeamPassword!2026",
      deps,
    });
    assert.deepEqual(loginRes, { ok: true, redirectTo: "/team" });
  }
  assert.equal(localSignOuts, 0);

  const seventhLogin = await authenticateTeamWithDeps({
    rawTeamCode: "SJCC-01",
    rawPassword: "TeamPassword!2026",
    deps,
  });
  assert.deepEqual(seventhLogin, {
    ok: false,
    error: TEAM_SESSION_LIMIT_ERROR,
  });
  assert.equal(localSignOuts, 1);
  assert.equal(activeDevices, 6);
});

// ============================================================================
// REQUIREMENT 5 (3): LOGGING OUT ONE DEVICE LEAVES OTHER FIVE ACTIVE
// ============================================================================

test("Stage 4.10 (3) [Executed]: Logging out of one device revokes only that session, leaves the other five active, and frees slot 6", () => {
  const account = makeAccount();
  const authSessions = AUTH_SESS_IDS.map((id) => ({
    id,
    user_id: AUTH_USER_A,
    not_after: FUTURE,
  }));
  const initialSessions = makeSixSessionsForTeamA();

  const logoutRes = evaluateRevokeCurrentTeamSession({
    eligibility: {
      authUserId: AUTH_USER_A,
      jwtSessionId: AUTH_SESS_IDS[2], // device 3
      hasOrganiserProfile: false,
      teamAccount: account,
      contingentIsActive: true,
    },
    sessions: initialSessions,
    nowIso: NOW,
  });
  assert.equal(logoutRes.ok, true);
  assert.equal(logoutRes.revoked, true);

  // Device 3 is immediately rejected
  assert.deepEqual(
    evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[2],
        hasOrganiserProfile: false,
        teamAccount: account,
        contingentIsActive: true,
      },
      sessions: logoutRes.sessions,
      authSessions,
      nowIso: NOW,
    }),
    { isActive: false, contingentId: null },
  );

  // The other 5 devices remain active
  for (const idx of [0, 1, 3, 4, 5]) {
    const check = evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[idx],
        hasOrganiserProfile: false,
        teamAccount: account,
        contingentIsActive: true,
      },
      sessions: logoutRes.sessions,
      authSessions,
      nowIso: NOW,
    });
    assert.deepEqual(check, { isActive: true, contingentId: CONTINGENT_A });
  }

  // Device 7 can now sign in using the freed 6th slot
  const seventhAfterLogout = evaluateTeamSessionRegistration({
    eligibility: {
      authUserId: AUTH_USER_A,
      jwtSessionId: AUTH_SESS_IDS[6],
      hasOrganiserProfile: false,
      teamAccount: account,
      contingentIsActive: true,
    },
    sessions: logoutRes.sessions,
    authSessions,
    nowIso: NOW,
    newSessionRowId: TEAM_ROW_IDS[6],
  });
  assert.equal(seventhAfterLogout.ok, true);
  if (seventhAfterLogout.ok) {
    assert.equal(seventhAfterLogout.activeSessionCount, 6);
  }
});

// ============================================================================
// REQUIREMENT 5 (4): REVOKING ONE DEVICE LEAVES OTHER FIVE ACTIVE
// ============================================================================

test("Stage 4.10 (4) [Executed]: Admin revoking one device leaves the other five active and frees a slot", async () => {
  const account = makeAccount();
  const authSessions = AUTH_SESS_IDS.map((id) => ({
    id,
    user_id: AUTH_USER_A,
    not_after: FUTURE,
  }));
  let sessions = makeSixSessionsForTeamA();

  const revokeRes = await revokeTeamSessionWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "admin@sjcc.edu.in" },
    rawContingentCode: "SJCC-01",
    rawSessionId: TEAM_ROW_IDS[4], // 5th device
    deps: {
      async revokeTeamSessionRpc({ contingentCode, teamSessionId }) {
        sessions = sessions.map((s) =>
          s.id === teamSessionId
            ? {
                ...s,
                revoked_at: NOW,
                revoked_reason: "organiser_revoked",
                revoked_by: SUPER_ADMIN_ID,
              }
            : s,
        );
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

  assert.equal(revokeRes.ok, true);
  if (revokeRes.ok) {
    assert.equal(revokeRes.revoked, true);
    assert.equal(revokeRes.sessionId, TEAM_ROW_IDS[4]);
  }

  // Revoked session 5 is rejected
  assert.deepEqual(
    evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[4],
        hasOrganiserProfile: false,
        teamAccount: account,
        contingentIsActive: true,
      },
      sessions,
      authSessions,
      nowIso: NOW,
    }),
    { isActive: false, contingentId: null },
  );

  // Remaining 5 sessions stay active
  for (const idx of [0, 1, 2, 3, 5]) {
    const check = evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_A,
        jwtSessionId: AUTH_SESS_IDS[idx],
        hasOrganiserProfile: false,
        teamAccount: account,
        contingentIsActive: true,
      },
      sessions,
      authSessions,
      nowIso: NOW,
    });
    assert.deepEqual(check, { isActive: true, contingentId: CONTINGENT_A });
  }
});

// ============================================================================
// REQUIREMENT 5 (5 & 6): TEAM-WIDE REVOCATION ("KICK OUT TEAM") & ISOLATION
// ============================================================================

test("Stage 4.10 (5 & 6) [Executed]: Kick out team revokes all six sessions for target team, preserves account & credentials, and leaves other teams untouched", async () => {
  const accountA = makeAccount(TEAM_ACCOUNT_A, CONTINGENT_A, AUTH_USER_A, true);
  const accountB = makeAccount(TEAM_ACCOUNT_B, CONTINGENT_B, AUTH_USER_B, true);

  let allSessions = [
    ...makeSixSessionsForTeamA(),
    {
      id: TEAM_B_ROW_1,
      team_account_id: TEAM_ACCOUNT_B,
      contingent_id: CONTINGENT_B,
      supabase_session_id: TEAM_B_AUTH_SESS_1,
      created_at: PAST,
      last_seen_at: PAST,
      revoked_at: null,
      revoked_reason: null,
      revoked_by: null,
    },
  ];

  const authSessions = [
    ...AUTH_SESS_IDS.map((id) => ({
      id,
      user_id: AUTH_USER_A,
      not_after: FUTURE,
    })),
    { id: TEAM_B_AUTH_SESS_1, user_id: AUTH_USER_B, not_after: FUTURE },
  ];

  const kickRes = await revokeAllTeamSessionsWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "admin@sjcc.edu.in" },
    rawContingentCode: "SJCC-01",
    deps: {
      async revokeAllTeamSessionsRpc({ contingentCode }) {
        const targetIds = allSessions
          .filter(
            (s) => s.team_account_id === TEAM_ACCOUNT_A && s.revoked_at === null,
          )
          .map((s) => s.id);
        allSessions = allSessions.map((s) =>
          s.team_account_id === TEAM_ACCOUNT_A && s.revoked_at === null
            ? {
                ...s,
                revoked_at: NOW,
                revoked_reason: "organiser_revoked",
                revoked_by: SUPER_ADMIN_ID,
              }
            : s,
        );
        return {
          data: {
            operation: "revoked_all",
            revoked_count: targetIds.length,
            revoked_session_ids: targetIds,
            contingent_code: contingentCode,
          },
          error: null,
        };
      },
    },
  });

  assert.equal(kickRes.ok, true);
  if (kickRes.ok) {
    assert.equal(kickRes.operation, "revoked_all");
    assert.equal(kickRes.revokedCount, 6);
  }

  // All 6 sessions of Team A are rejected immediately
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual(
      evaluateCurrentTeamSessionAccess({
        eligibility: {
          authUserId: AUTH_USER_A,
          jwtSessionId: AUTH_SESS_IDS[i],
          hasOrganiserProfile: false,
          teamAccount: accountA,
          contingentIsActive: true,
        },
        sessions: allSessions,
        authSessions,
        nowIso: NOW,
      }),
      { isActive: false, contingentId: null },
    );
  }

  // Team A's account remains active (not deleted or deactivated) and can sign in again
  assert.equal(accountA.is_active, true);
  const reloginA = evaluateTeamSessionRegistration({
    eligibility: {
      authUserId: AUTH_USER_A,
      jwtSessionId: AUTH_SESS_IDS[6],
      hasOrganiserProfile: false,
      teamAccount: accountA,
      contingentIsActive: true,
    },
    sessions: allSessions,
    authSessions,
    nowIso: NOW,
    newSessionRowId: TEAM_ROW_IDS[6],
  });
  assert.equal(reloginA.ok, true);
  if (reloginA.ok) {
    assert.equal(reloginA.activeSessionCount, 1);
  }

  // Team B remains completely untouched and active
  assert.deepEqual(
    evaluateCurrentTeamSessionAccess({
      eligibility: {
        authUserId: AUTH_USER_B,
        jwtSessionId: TEAM_B_AUTH_SESS_1,
        hasOrganiserProfile: false,
        teamAccount: accountB,
        contingentIsActive: true,
      },
      sessions: allSessions,
      authSessions,
      nowIso: NOW,
    }),
    { isActive: true, contingentId: CONTINGENT_B },
  );
});

// ============================================================================
// REQUIREMENT 5 (7): NON-AUTHORISED USER CANNOT LIST OR REVOKE SESSIONS
// ============================================================================

test("Stage 4.10 (7) [Executed + Structural]: Non-authorised users (coordinators, inactive admins, teams, anonymous) cannot list or revoke sessions", async () => {
  // Policy checks
  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: COORDINATOR_ID,
      profile: {
        id: COORDINATOR_ID,
        full_name: "Coordinator",
        email: "coord@sjcc.edu.in",
        role: "event_coordinator",
        scope_mode: "all_events",
        is_active: true,
        created_at: PAST,
        updated_at: PAST,
      },
      allowedRoles: SUPER_ADMIN_ONLY,
    }),
    { ok: false, reason: "forbidden" },
  );

  assert.deepEqual(
    evaluateOrganiserAccess({
      authUserId: INACTIVE_ADMIN_ID,
      profile: {
        id: INACTIVE_ADMIN_ID,
        full_name: "Former Admin",
        email: "former@sjcc.edu.in",
        role: "super_admin",
        scope_mode: "all_events",
        is_active: false,
        created_at: PAST,
        updated_at: PAST,
      },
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

  // Admin wrappers reject invalid/non-UUID operator context before invoking any RPC
  let rpcCalled = false;
  const listDenied = await listTeamSessionsWithDeps({
    operator: { id: "not-a-uuid", email: "bad@example.com" },
    rawContingentCode: "SJCC-01",
    deps: {
      async listTeamSessionsRpc() {
        rpcCalled = true;
        return { data: null, error: null };
      },
    },
  });
  assert.equal(listDenied.ok, false);
  assert.equal(rpcCalled, false);

  const revokeDenied = await revokeTeamSessionWithDeps({
    operator: { id: "", email: "" },
    rawContingentCode: "SJCC-01",
    rawSessionId: TEAM_ROW_IDS[0],
    deps: {
      async revokeTeamSessionRpc() {
        rpcCalled = true;
        return { data: null, error: null };
      },
    },
  });
  assert.equal(revokeDenied.ok, false);
  assert.equal(rpcCalled, false);

  // Page & every Server Action in src/app/actions/team-sessions.ts enforce SUPER_ADMIN_ONLY,
  // and team-sessions-read.ts uses user-scoped Supabase RPCs guarded by assert_team_admin_actor()
  const pageSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/admin/team-sessions/page.tsx"),
    "utf8",
  );
  const actionsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-sessions.ts"),
    "utf8",
  );
  const readsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/auth/team-sessions-read.ts"),
    "utf8",
  );
  assert.match(pageSrc, /requireActiveUser\(SUPER_ADMIN_ONLY/);
  assert.equal(
    (actionsSrc.match(/requireActiveUserForAction\(SUPER_ADMIN_ONLY/g) ?? [])
      .length,
    5,
  );
  assert.equal(readsSrc.includes("createSupabaseAdminClient"), false);
  assert.match(readsSrc, /createSupabaseServerClient/);
});

// ============================================================================
// REQUIREMENT 5 (8): CROSS-TEAM ISOLATION & CLIENT PARAMETER MANIPULATION GUARD
// ============================================================================

test("Stage 4.10 (8) [Executed + Structural]: A team cannot read another team's sessions or revoke another team's sessions via tampered identifiers", () => {
  // Team account access rule denies team, coordinator, anonymous, and inactive super admin roles
  assert.equal(
    canAccessTeamSessionRecords({ kind: "team", isActive: true }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "event_coordinator", isActive: true }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "anonymous", isActive: false }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "super_admin", isActive: false }),
    false,
  );
  assert.equal(
    canAccessTeamSessionRecords({ kind: "super_admin", isActive: true }),
    true,
  );

  // Even if Team A claims Contingent B in requestedContingentId, session access fails closed
  const crossTeamCheck = evaluateCurrentTeamSessionAccess({
    eligibility: {
      authUserId: AUTH_USER_A,
      jwtSessionId: AUTH_SESS_IDS[0],
      hasOrganiserProfile: false,
      teamAccount: makeAccount(TEAM_ACCOUNT_A, CONTINGENT_A, AUTH_USER_A, true),
      contingentIsActive: true,
    },
    sessions: makeSixSessionsForTeamA(),
    authSessions: [{ id: AUTH_SESS_IDS[0], user_id: AUTH_USER_A, not_after: FUTURE }],
    nowIso: NOW,
    requestedContingentId: CONTINGENT_B,
  });
  assert.deepEqual(crossTeamCheck, { isActive: false, contingentId: null });

  // Migration 0009 RLS restricts team_sessions SELECT strictly to is_active_super_admin()
  // and revoke_current_team_session() scopes strictly by auth.uid() & current_jwt_session_id()
  const migration0009 = fs.readFileSync(
    path.join(
      ROOT_DIR,
      "supabase/migrations/202611240009_stage3b1_team_accounts.sql",
    ),
    "utf8",
  );
  const migration0010 = fs.readFileSync(
    path.join(
      ROOT_DIR,
      "supabase/migrations/202611250010_stage3b3_team_account_operations.sql",
    ),
    "utf8",
  );

  assert.match(
    migration0009,
    /CREATE POLICY team_sessions_select_super_admin[\s\S]*public\.is_active_super_admin\(\)/,
  );
  // Migration 0010 admin_revoke_team_session scopes lookup to BOTH ts.id = p_team_session_id AND ts.team_account_id = v_team.id
  // preventing one team's contingentCode from revoking another team's session UUID.
  assert.match(
    migration0010,
    /WHERE ts\.id = p_team_session_id\s+AND ts\.team_account_id = v_team\.id/,
  );
});

// ============================================================================
// REQUIREMENT 5 (9): REVOKED SESSIONS REJECTED BY PROTECTED ACTIONS & ROUTES
// ============================================================================

test("Stage 4.10 (9) [Executed + Structural]: Revoked sessions are rejected on the next request by proxy, team-guards, and all protected team server actions", async () => {
  // resolveActiveTeamSessionWithDeps rejects revoked/inactive session immediately
  const rejected = await resolveActiveTeamSessionWithDeps({
    async getAuthUser() {
      return { userId: AUTH_USER_A, error: null };
    },
    async hasOwnOrganiserProfile() {
      return { exists: false, error: null };
    },
    async checkIsActiveTeamSession() {
      return { active: false, error: null };
    },
    async getCurrentTeamContingentId() {
      return { contingentId: CONTINGENT_A, error: null };
    },
    async verifyActiveTeamAccountForSession() {
      return { active: true, error: null };
    },
    async findActiveContingentSummary() {
      return {
        contingent: {
          id: CONTINGENT_A,
          contingent_code: "SJCC-01",
          name: "Solstice Alpha",
          institution_name: "SJCC",
          is_active: true,
        },
        error: null,
      };
    },
  });
  assert.deepEqual(rejected, { ok: false, reason: "invalid_team_session" });

  // Verify middleware/proxy and every protected team server action/page enforces the active session guard
  const proxySrc = fs.readFileSync(path.join(ROOT_DIR, "src/proxy.ts"), "utf8");
  const teamGuardsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/auth/team-guards.ts"),
    "utf8",
  );
  const teamRoundsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-rounds.ts"),
    "utf8",
  );
  const teamDocsSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-documents.ts"),
    "utf8",
  );
  const teamLeaderboardSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-leaderboard.ts"),
    "utf8",
  );

  assert.match(proxySrc, /supabase\.rpc\(\s*"is_active_team_session"/);
  assert.match(teamGuardsSrc, /supabase\.rpc\("is_active_team_session"\)/);
  assert.match(teamGuardsSrc, /requireActiveTeam\(/);
  assert.match(teamGuardsSrc, /requireActiveTeamForAction\(/);
  assert.match(teamRoundsSrc, /requireActiveTeamForAction\(\)/);
  assert.equal(
    (teamDocsSrc.match(/requireActiveTeamForAction\(\)/g) ?? []).length,
    3,
  );
  assert.equal(
    (teamLeaderboardSrc.match(/requireActiveTeamForAction\(\)/g) ?? []).length,
    2,
  );
});

// ============================================================================
// REQUIREMENT 5 (10): AUDIT RECORDS FOR INDIVIDUAL & TEAM-WIDE REVOCATIONS
// ============================================================================

test("Stage 4.10 (10) [Structural]: Audit logs capture actor, affected team, session/scope, action, and timestamp for individual and team-wide revocations without secrets", () => {
  const migration0010 = fs.readFileSync(
    path.join(
      ROOT_DIR,
      "supabase/migrations/202611250010_stage3b3_team_account_operations.sql",
    ),
    "utf8",
  );

  const singleSection = migration0010.slice(
    migration0010.indexOf("CREATE OR REPLACE FUNCTION public.admin_revoke_team_session"),
    migration0010.indexOf("CREATE OR REPLACE FUNCTION public.admin_revoke_all_team_sessions"),
  );
  assert.match(singleSection, /INSERT INTO public\.audit_logs/);
  assert.match(singleSection, /'team_session\.revoked_by_admin'/);
  assert.match(singleSection, /v_actor\.actor_id/);
  assert.match(singleSection, /v_actor\.actor_email/);
  assert.match(singleSection, /'contingent_code', v_contingent\.contingent_code/);
  assert.match(singleSection, /'team_session_id', v_updated\.id/);
  assert.match(singleSection, /'timestamp', v_now/);

  const teamAllSection = migration0010.slice(
    migration0010.indexOf("CREATE OR REPLACE FUNCTION public.admin_revoke_all_team_sessions"),
  );
  assert.match(teamAllSection, /INSERT INTO public\.audit_logs/);
  assert.match(teamAllSection, /'team_session\.all_revoked_by_admin'/);
  assert.match(teamAllSection, /v_actor\.actor_id/);
  assert.match(teamAllSection, /v_actor\.actor_email/);
  assert.match(teamAllSection, /'contingent_code', v_contingent\.contingent_code/);
  assert.match(teamAllSection, /'revoked_session_count', v_revoked_count/);
  assert.match(teamAllSection, /'revoked_session_ids', pg_catalog\.to_jsonb\(v_revoked_ids\)/);
  assert.match(teamAllSection, /'timestamp', v_now/);

  // Neither admin audit payload leaks secret supabase_session_id or synthetic emails
  assert.equal(singleSection.includes("supabase_session_id"), false);
  assert.equal(teamAllSection.includes("supabase_session_id"), false);
  assert.equal(singleSection.includes(TEAM_SYNTHETIC_EMAIL_DOMAIN), false);
  assert.equal(teamAllSection.includes(TEAM_SYNTHETIC_EMAIL_DOMAIN), false);
});

// ============================================================================
// REQUIREMENT 5 (11): EXISTING DEACTIVATION & REACTIVATION REMAIN UNCHANGED
// ============================================================================

test("Stage 4.10 (11) [Executed]: Existing team account and contingent deactivation/reactivation rules and session invalidation remain unchanged", async () => {
  const account = makeAccount();
  const initialSessions = makeSixSessionsForTeamA();
  const authSessions = AUTH_SESS_IDS.slice(0, 6).map((id) => ({
    id,
    user_id: AUTH_USER_A,
    not_after: FUTURE,
  }));

  // Deactivating the team account revokes all 6 active sessions
  const deactivated = evaluateDeactivateTeamAccount({
    account,
    sessions: initialSessions,
    deactivatedByProfileId: SUPER_ADMIN_ID,
    nowIso: NOW,
  });
  assert.equal(deactivated.account.is_active, false);
  assert.equal(deactivated.revokedCount, 6);
  assert.equal(
    deactivated.sessions.every((s) => s.revoked_reason === "account_deactivated"),
    true,
  );

  // Reactivating the team account clears deactivated_at / deactivated_by and never restores old sessions
  const reactivated = evaluateReactivateTeamAccount({
    account: deactivated.account,
    sessions: deactivated.sessions,
    reactivatedByProfileId: SUPER_ADMIN_ID,
    nowIso: "2026-12-01T12:05:00Z",
  });
  assert.equal(reactivated.account.is_active, true);
  assert.equal(reactivated.account.deactivated_at, null);
  assert.equal(reactivated.account.deactivated_by, null);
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

  // Contingent deactivation revokes all active sessions; reactivation keeps them revoked
  const contDeactivated = evaluateDeactivateContingent({
    contingentId: CONTINGENT_A,
    contingentWasActive: true,
    teamAccount: account,
    sessions: initialSessions,
    actorProfileId: SUPER_ADMIN_ID,
    nowIso: NOW,
  });
  assert.equal(contDeactivated.revokedCount, 6);
  const contReactivated = evaluateReactivateContingent({
    sessions: contDeactivated.sessions,
  });
  assert.equal(contReactivated.contingentIsActive, true);
  assert.equal(
    contReactivated.sessions.every(
      (s) => s.revoked_reason === "contingent_deactivated",
    ),
    true,
  );

  // CLI/Admin wrapper still works cleanly for activate/deactivate
  const rpcRes = await setTeamAccountActiveWithDeps({
    operator: { id: SUPER_ADMIN_ID, email: "admin@sjcc.edu.in" },
    rawContingentCode: "SJCC-01",
    nextIsActive: false,
    deps: {
      async setTeamAccountActiveRpc({ contingentCode, nextIsActive }) {
        return {
          result: {
            operation: nextIsActive ? "activated" : "deactivated",
            contingent_code: contingentCode,
            contingent_is_active: true,
            is_active: nextIsActive,
            revoked_session_count: 6,
          },
          error: null,
        };
      },
    },
  });
  assert.equal(rpcRes.ok, true);
  if (rpcRes.ok) {
    assert.equal(rpcRes.revokedSessionCount, 6);
  }
});

// ============================================================================
// ADDITIVE MIGRATION 0016 & UI SANITIZATION STRUCTURAL CHECKS
// ============================================================================

test("Stage 4.10 (12) [Structural]: Migration 0016 cleanly updates limit to 6 with canonical locks, grants, and zero secret exposure; UI exposes Kick out team without 4-device copy", () => {
  const migration0016 = fs.readFileSync(
    path.join(
      ROOT_DIR,
      "supabase/migrations/202612010016_stage410_six_concurrent_sessions.sql",
    ),
    "utf8",
  );

  // Balanced $$ delimiters and no invalid pg_catalog functions
  assert.equal((migration0016.match(/\$\$/g) ?? []).length % 2, 0);
  assert.equal(/\bpg_catalog\.trim\s*\(/i.test(migration0016), false);

  // Enforces 6 concurrent sessions in register_team_session and reports 6 in admin RPCs
  assert.match(
    migration0016,
    /IF v_active_count >= 6 THEN\s+RAISE EXCEPTION 'Maximum of 6 concurrent team sessions reached/,
  );
  assert.equal((migration0016.match(/'max_sessions',\s*6/g) ?? []).length, 6);
  assert.equal(/'max_sessions',\s*4/.test(migration0016), false);

  // Canonical lock order preserved in register_team_session
  assert.match(
    migration0016,
    /register_team_session\(\)[\s\S]*FROM public\.contingents c[\s\S]*FOR SHARE;[\s\S]*FROM public\.team_accounts ta[\s\S]*FOR UPDATE;[\s\S]*pg_catalog\.pg_advisory_xact_lock\(/,
  );

  // Security definer search_path & grants preserved
  assert.equal(
    (
      migration0016.match(
        /SET search_path = pg_catalog, public, auth, pg_temp/gi,
      ) ?? []
    ).length,
    3,
  );
  assert.match(
    migration0016,
    /REVOKE ALL ON FUNCTION public\.register_team_session\(\) FROM PUBLIC, anon;/,
  );
  assert.match(
    migration0016,
    /GRANT EXECUTE ON FUNCTION public\.register_team_session\(\) TO authenticated;/,
  );
  assert.match(
    migration0016,
    /REVOKE ALL ON FUNCTION public\.admin_list_team_session_overviews\(\) FROM PUBLIC, anon, authenticated, service_role;/,
  );
  assert.match(
    migration0016,
    /REVOKE ALL ON FUNCTION public\.admin_get_team_session_details\(text\) FROM PUBLIC, anon, authenticated, service_role;/,
  );

  // UI & sanitizer checks
  const managerSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/admin/TeamSessionsManager.tsx"),
    "utf8",
  );
  const teamPageSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/team/page.tsx"),
    "utf8",
  );
  const teamLoginSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/team/login/page.tsx"),
    "utf8",
  );
  const adminPageSrc = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/admin/team-sessions/page.tsx"),
    "utf8",
  );

  assert.match(managerSrc, /Kick out team/);
  assert.match(managerSrc, /Confirm Kick Out Team/);
  assert.equal(/4-device/i.test(managerSrc), false);
  assert.equal(/4-device/i.test(teamPageSrc), false);
  assert.equal(/4 concurrent/i.test(teamLoginSrc), false);
  assert.equal(/4-device/i.test(adminPageSrc), false);
  assert.match(teamPageSrc, /6-device/);
  assert.match(teamLoginSrc, /6 concurrent/);
  assert.match(adminPageSrc, /6-device/);

  // Fallback maxSessions in sanitizers defaults to 6
  const overviewFallback = sanitizeTeamSessionOverviewPayload({ teams: [{}] });
  assert.equal(overviewFallback.maxSessions, 6);
  assert.equal(overviewFallback.teams[0].maxSessions, 6);

  const detailsFallback = sanitizeTeamSessionDetailsPayload({ sessions: [] });
  assert.equal(detailsFallback?.maxSessions, 6);
});
