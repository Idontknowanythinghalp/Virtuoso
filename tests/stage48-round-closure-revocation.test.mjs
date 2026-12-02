import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  PARTICIPANT_DOCUMENT_ACCESS_CHECK_ERROR_MESSAGE,
  PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  checkParticipantDocumentAccessWithDeps,
} from "../src/lib/team-portal/documents.ts";
import {
  DOCUMENT_ACCESS_POLL_INTERVAL_MS,
  MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS,
  createDocumentAccessPollController,
  isTerminalAccessRevocationReason,
} from "../src/lib/documents/viewer-access-polling.ts";
import {
  ALLOWED_COMPETITION_DOCUMENT_MIME,
  COMPETITION_DOCUMENTS_BUCKET,
} from "../src/lib/documents/validation.ts";
import {
  isDiscouragedPdfShortcut,
} from "../src/lib/documents/pdf-preview.ts";
import {
  TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS,
  TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS,
  TEAM_ROUNDS_SYNC_ERROR_MESSAGE,
  computeRemainingRoundSeconds,
  createTeamRoundsSyncController,
  diffClosedRounds,
} from "../src/lib/competition/rounds-polling.ts";
import { loadTeamCurrentRoundsSnapshotWithDeps } from "../src/lib/team-portal/rounds-sync.ts";

const ROOT_DIR = process.cwd();

const CONTINGENT_ALPHA = "cccc1111-1111-4111-8111-111111111111";
const EVENT_ACTIVE = "eeee1111-1111-4111-8111-111111111111";
const ROUND_OPEN = "11111111-1111-4111-8111-111111111111";
const ROUND_OTHER_OPEN = "22222222-2222-4222-8222-222222222222";
const DOC_ROUND_OPEN = "f1111111-1111-4111-8111-111111111111";
const DOC_OTHER_ROUND_OPEN = "f2222222-2222-4222-8222-222222222222";

const DB_NOW_ISO = "2026-12-04T10:30:00.000Z";
const STARTED_PAST = "2026-12-04T10:00:00.000Z";
const EXPIRES_FUTURE = "2026-12-04T11:30:00.000Z";
const EXPIRES_PAST = "2026-12-04T10:15:00.000Z";

function makeAccessDocRow(overrides = {}) {
  const id = overrides.id ?? DOC_ROUND_OPEN;
  const eventId = overrides.event_id ?? EVENT_ACTIVE;
  const roundId = overrides.round_id ?? ROUND_OPEN;
  return {
    id,
    event_id: eventId,
    round_id: roundId,
    storage_bucket:
      overrides.storage_bucket === undefined
        ? COMPETITION_DOCUMENTS_BUCKET
        : overrides.storage_bucket,
    storage_object_path:
      overrides.storage_object_path === undefined
        ? `${eventId}/${roundId}/${id}.pdf`
        : overrides.storage_object_path,
    mime_type:
      overrides.mime_type === undefined
        ? ALLOWED_COMPETITION_DOCUMENT_MIME
        : overrides.mime_type,
    status: overrides.status ?? "active",
  };
}

function makeSession(overrides = {}) {
  return {
    id: overrides.id ?? "b1111111-1111-4111-8111-111111111111",
    event_id: overrides.event_id ?? EVENT_ACTIVE,
    round_id: overrides.round_id ?? ROUND_OPEN,
    session_number: overrides.session_number ?? 1,
    duration_minutes: overrides.duration_minutes ?? 90,
    started_at: overrides.started_at ?? STARTED_PAST,
    expires_at: overrides.expires_at ?? EXPIRES_FUTURE,
    closed_at: overrides.closed_at === undefined ? null : overrides.closed_at,
    close_reason: overrides.close_reason ?? null,
    released_by: "bbbb0000-0000-4000-8000-000000000001",
    closed_by: null,
    notes: null,
    created_at: STARTED_PAST,
    updated_at: STARTED_PAST,
  };
}

test("Stage 4.8 (1) [Unit Test]: checkParticipantDocumentAccessWithDeps permits open round docs, revokes closed/expired/archived docs without signed URLs, and isolates per-round closure", async () => {
  const docsById = new Map([
    [DOC_ROUND_OPEN, makeAccessDocRow({ id: DOC_ROUND_OPEN, round_id: ROUND_OPEN })],
    [
      DOC_OTHER_ROUND_OPEN,
      makeAccessDocRow({ id: DOC_OTHER_ROUND_OPEN, round_id: ROUND_OTHER_OPEN }),
    ],
  ]);

  let round1Closed = false;

  const deps = {
    async findDocumentById(id) {
      return { row: docsById.get(id) ?? null, error: null };
    },
    async getDbServerTimestamp() {
      return { timestampIso: DB_NOW_ISO, error: null };
    },
    async findEventById() {
      return { row: { id: EVENT_ACTIVE, status: "active" }, error: null };
    },
    async findRoundById(roundId) {
      if (roundId === ROUND_OPEN) {
        return {
          row: {
            id: ROUND_OPEN,
            event_id: EVENT_ACTIVE,
            status: round1Closed ? "closed" : "deployed",
            duration_minutes: 90,
            is_locked: false,
          },
          error: null,
        };
      }
      return {
        row: {
          id: ROUND_OTHER_OPEN,
          event_id: EVENT_ACTIVE,
          status: "deployed",
          duration_minutes: 90,
          is_locked: false,
        },
        error: null,
      };
    },
    async findReleaseSessionsForRound(roundId) {
      if (roundId === ROUND_OPEN) {
        return {
          rows: round1Closed
            ? []
            : [makeSession({ round_id: ROUND_OPEN, closed_at: null })],
          error: null,
        };
      }
      return {
        rows: [makeSession({ round_id: ROUND_OTHER_OPEN, closed_at: null })],
        error: null,
      };
    },
  };

  // Both rounds are initially open -> accessible: true and minimal response (no signed URL)
  const initialRound1 = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ALPHA, documentId: DOC_ROUND_OPEN },
    deps,
  );
  assert.deepEqual(initialRound1, { ok: true, accessible: true });

  const initialRound2 = await checkParticipantDocumentAccessWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: DOC_OTHER_ROUND_OPEN,
    },
    deps,
  );
  assert.deepEqual(initialRound2, { ok: true, accessible: true });

  // Organiser closes Round 1 -> Round 1 doc immediately loses access, Round 2 doc remains open
  round1Closed = true;

  const closedRound1 = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ALPHA, documentId: DOC_ROUND_OPEN },
    deps,
  );
  assert.deepEqual(closedRound1, {
    ok: true,
    accessible: false,
    reason: "not_visible",
    message: PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  });

  const stillOpenRound2 = await checkParticipantDocumentAccessWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: DOC_OTHER_ROUND_OPEN,
    },
    deps,
  );
  assert.deepEqual(stillOpenRound2, { ok: true, accessible: true });

  // Expired release session on otherwise deployed round -> accessible: false
  const expiredRes = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ALPHA, documentId: DOC_ROUND_OPEN },
    {
      ...deps,
      async findRoundById() {
        return {
          row: {
            id: ROUND_OPEN,
            event_id: EVENT_ACTIVE,
            status: "deployed",
            duration_minutes: 90,
            is_locked: false,
          },
          error: null,
        };
      },
      async findReleaseSessionsForRound() {
        return {
          rows: [makeSession({ round_id: ROUND_OPEN, expires_at: EXPIRES_PAST })],
          error: null,
        };
      },
    },
  );
  assert.equal(expiredRes.ok, true);
  if (expiredRes.ok) {
    assert.equal(expiredRes.accessible, false);
    assert.equal(expiredRes.reason, "not_visible");
  }

  // Archived or tampered document -> accessible: false ("not_found")
  const archivedRes = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ALPHA, documentId: DOC_ROUND_OPEN },
    {
      ...deps,
      async findDocumentById() {
        return { row: makeAccessDocRow({ status: "archived" }), error: null };
      },
    },
  );
  assert.equal(archivedRes.ok, true);
  if (archivedRes.ok) {
    assert.equal(archivedRes.accessible, false);
    assert.equal(archivedRes.reason, "not_found");
  }

  // Invalid contingent -> invalid_team_session
  const badContingent = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: "invalid", documentId: DOC_ROUND_OPEN },
    deps,
  );
  assert.equal(badContingent.ok, false);
  if (!badContingent.ok) {
    assert.equal(badContingent.reason, "invalid_team_session");
  }

  // DB timestamp failure -> fails closed with safe generic error and survives throwing logger
  let errorLogs = 0;
  const dbFail = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ALPHA, documentId: DOC_ROUND_OPEN },
    {
      ...deps,
      async getDbServerTimestamp() {
        return { timestampIso: null, error: "SUPABASE_SERVICE_ROLE_KEY fail" };
      },
      onError() {
        errorLogs += 1;
        throw new Error("logger failure");
      },
    },
  );
  assert.equal(errorLogs, 1);
  assert.equal(dbFail.ok, false);
  if (!dbFail.ok) {
    assert.equal(dbFail.reason, "error");
    assert.equal(
      dbFail.message,
      PARTICIPANT_DOCUMENT_ACCESS_CHECK_ERROR_MESSAGE,
    );
    assert.equal(dbFail.message.includes("SERVICE_ROLE"), false);
  }
});

test("Stage 4.8 (2) [Unit Test]: createDocumentAccessPollController revokes immediately on round closure or auth end, prevents overlaps, and fails closed after repeated errors", async () => {
  assert.equal(isTerminalAccessRevocationReason("not_visible"), true);
  assert.equal(isTerminalAccessRevocationReason("not_found"), true);
  assert.equal(isTerminalAccessRevocationReason("unauthenticated"), true);
  assert.equal(isTerminalAccessRevocationReason("invalid_team_session"), true);
  assert.equal(isTerminalAccessRevocationReason("organiser_forbidden"), true);
  assert.equal(isTerminalAccessRevocationReason("error"), false);

  // 1. Transitions from accessible -> revoked when round closes and ignores subsequent polls
  let roundOpen = true;
  const revocations = [];
  let accessibleTicks = 0;
  let callCount = 0;

  const controller = createDocumentAccessPollController({
    async checkAccess() {
      callCount += 1;
      if (roundOpen) {
        return { ok: true, accessible: true };
      }
      return {
        ok: true,
        accessible: false,
        reason: "not_visible",
        message: PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
      };
    },
    onAccessible() {
      accessibleTicks += 1;
    },
    onRevoke(payload) {
      revocations.push(payload);
    },
  });

  assert.equal(await controller.checkOnce(), "accessible");
  assert.equal(accessibleTicks, 1);
  assert.equal(controller.isRevoked(), false);

  roundOpen = false;
  assert.equal(await controller.checkOnce(), "revoked");
  assert.equal(controller.isRevoked(), true);
  assert.equal(controller.isStopped(), true);
  assert.equal(revocations.length, 1);
  assert.equal(revocations[0].reason, "not_visible");

  // Further checks after revocation are completely skipped
  assert.equal(await controller.checkOnce(), "skipped");
  assert.equal(callCount, 2);

  // 2. Immediate revocation on invalid_team_session
  const sessionRevokes = [];
  const authController = createDocumentAccessPollController({
    async checkAccess() {
      return {
        ok: false,
        reason: "invalid_team_session",
        message: "Team session ended.",
      };
    },
    onRevoke(payload) {
      sessionRevokes.push(payload);
    },
  });
  assert.equal(await authController.checkOnce(), "revoked");
  assert.equal(sessionRevokes.length, 1);
  assert.equal(sessionRevokes[0].reason, "invalid_team_session");

  // 3. Transient error recovers if next check succeeds, but fails closed after MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS
  let mode = "error";
  const transientWarnings = [];
  const failClosedRevokes = [];
  const resilienceController = createDocumentAccessPollController({
    async checkAccess() {
      if (mode === "ok") {
        return { ok: true, accessible: true };
      }
      if (mode === "throw") {
        throw new Error("Network down");
      }
      return {
        ok: false,
        reason: "error",
        message: PARTICIPANT_DOCUMENT_ACCESS_CHECK_ERROR_MESSAGE,
      };
    },
    onTransientError(payload) {
      transientWarnings.push(payload);
    },
    onRevoke(payload) {
      failClosedRevokes.push(payload);
    },
  });

  assert.equal(await resilienceController.checkOnce(), "error");
  assert.equal(resilienceController.getConsecutiveErrors(), 1);
  assert.equal(transientWarnings.length, 1);
  assert.equal(failClosedRevokes.length, 0);

  // Transient recovery resets counter
  mode = "ok";
  assert.equal(await resilienceController.checkOnce(), "accessible");
  assert.equal(resilienceController.getConsecutiveErrors(), 0);

  // Repeated failures reach MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS -> fail-closed revoke
  mode = "throw";
  for (let i = 1; i < MAX_CONSECUTIVE_ACCESS_CHECK_ERRORS; i += 1) {
    assert.equal(await resilienceController.checkOnce(), "error");
    assert.equal(resilienceController.isRevoked(), false);
  }
  assert.equal(await resilienceController.checkOnce(), "revoked");
  assert.equal(resilienceController.isRevoked(), true);
  assert.equal(failClosedRevokes.length, 1);

  // 4. Overlapping in-flight guard & stop() ignores late resolution
  let resolveSlowCheck;
  const lateRevokes = [];
  const slowController = createDocumentAccessPollController({
    checkAccess() {
      return new Promise((resolve) => {
        resolveSlowCheck = resolve;
      });
    },
    onRevoke(payload) {
      lateRevokes.push(payload);
    },
  });

  const firstPromise = slowController.checkOnce();
  assert.equal(slowController.isInFlight(), true);
  assert.equal(await slowController.checkOnce(), "skipped");

  slowController.stop();
  resolveSlowCheck({
    ok: true,
    accessible: false,
    reason: "not_visible",
    message: PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  });
  assert.equal(await firstPromise, "stopped");
  assert.equal(lateRevokes.length, 0);
});

test("Stage 4.8 (3) [Static & Security Audit]: Viewer polling, terminal revocation, canvas/buffer teardown, SSR recheck, and no-migration rules hold", () => {
  const clientSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/DedicatedPdfViewerClient.tsx"),
    "utf8",
  );
  const pdfViewerSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/PdfDocumentViewer.tsx"),
    "utf8",
  );
  const actionsSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-documents.ts"),
    "utf8",
  );
  const documentsReadSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/team-portal/documents-read.ts"),
    "utf8",
  );
  const pageSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/team/documents/[documentId]/page.tsx"),
    "utf8",
  );

  // Poll interval must sit in the 3-5 second window
  assert.equal(
    DOCUMENT_ACCESS_POLL_INTERVAL_MS >= 3_000 &&
      DOCUMENT_ACCESS_POLL_INTERVAL_MS <= 5_000,
    true,
  );

  // Server action & lightweight server check do not generate signed URLs
  assert.match(actionsSource, /checkParticipantDocumentAccessAction/);
  assert.match(actionsSource, /requireActiveTeamForAction/);
  assert.match(documentsReadSource, /checkParticipantDocumentAccessForTeam/);
  assert.match(documentsReadSource, /get_db_server_timestamp/);

  // Extract checkParticipantDocumentAccessForTeam body to ensure it never creates signed URLs
  const accessCheckBody = documentsReadSource.slice(
    documentsReadSource.indexOf("checkParticipantDocumentAccessForTeam"),
  );
  assert.equal(
    accessCheckBody.includes("createCompetitionDocumentSignedViewUrl"),
    false,
  );
  assert.equal(accessCheckBody.includes("createSignedUrl"), false);

  // Dedicated client polls with checkParticipantDocumentAccessAction, cleans up on unmount, drops viewUrl, and blocks Refresh Link
  assert.match(clientSource, /checkParticipantDocumentAccessAction/);
  assert.match(clientSource, /DOCUMENT_ACCESS_POLL_INTERVAL_MS/);
  assert.match(clientSource, /createDocumentAccessPollController/);
  assert.match(clientSource, /controller\.stop\(\)/);
  assert.match(clientSource, /visibilitychange/);
  assert.match(clientSource, /isTerminalRevokedRef/);
  assert.match(clientSource, /status:\s*"revoked"/);
  assert.match(clientSource, /Round Closed/);

  // PdfDocumentViewer cancels renders, wipes canvases, cleans up PDF.js, zeroes byte buffer, and disables controls on revocation
  assert.match(pdfViewerSource, /activeRenderTasksRef/);
  assert.match(pdfViewerSource, /task\.cancel\(\)/);
  assert.match(pdfViewerSource, /clearRect/);
  assert.match(pdfViewerSource, /doc\.cleanup\(false\)/);
  assert.match(pdfViewerSource, /loadingTask\.destroy\(\)/);
  assert.match(pdfViewerSource, /bytes\.fill\(0\)/);
  assert.match(pdfViewerSource, /isRevoked/);
  assert.match(pdfViewerSource, /Access revoked/);

  // Reloading /team/documents/[documentId] re-checks SSR authorization
  assert.match(pageSource, /export const dynamic = "force-dynamic"/);
  assert.match(pageSource, /requireActiveTeam\(/);
  assert.match(pageSource, /loadParticipantDocumentMetadataForTeam\(/);

  // No new Supabase migrations should exist beyond Stage 4.5 / earlier stages
  const migrationsDir = path.join(ROOT_DIR, "supabase", "migrations");
  if (fs.existsSync(migrationsDir)) {
    const files = fs.readdirSync(migrationsDir);
    for (const file of files) {
      assert.equal(
        file.toLowerCase().includes("stage48") ||
          file.toLowerCase().includes("revocation"),
        false,
        `Unexpected Stage 4.8 migration file: ${file}`,
      );
    }
  }
});

test("Stage 4.8 (4) [Unit Test]: loadTeamCurrentRoundsSnapshotWithDeps enforces DB window timestamps, strips storage paths, skips extra queries when empty, and detects round closure/reopen", async () => {
  let openSessionActive = true;
  let secondaryLookups = 0;

  const baseDeps = {
    async getDbServerTimestamp() {
      return { timestampIso: DB_NOW_ISO, error: null };
    },
    async findOpenReleaseSessions() {
      return {
        rows: openSessionActive
          ? [makeSession({ round_id: ROUND_OPEN, session_number: 2 })]
          : [],
        error: null,
      };
    },
    async findActiveEventsByIds() {
      secondaryLookups += 1;
      return {
        rows: [
          {
            id: EVENT_ACTIVE,
            code: "FIN-01",
            name: "Corporate Finance",
            status: "active",
          },
        ],
        error: null,
      };
    },
    async findDeployedRoundsByIds() {
      secondaryLookups += 1;
      return {
        rows: [
          {
            id: ROUND_OPEN,
            event_id: EVENT_ACTIVE,
            round_number: 1,
            name: "Valuation Case",
            description: "Analyze multiples.",
            status: "deployed",
            duration_minutes: 90,
            is_locked: false,
          },
        ],
        error: null,
      };
    },
    async findActiveDocumentsForRounds() {
      secondaryLookups += 1;
      return {
        rows: [
          {
            ...makeAccessDocRow({ id: DOC_ROUND_OPEN, round_id: ROUND_OPEN }),
            title: "Case Pack",
            file_size_bytes: 1_200_000,
            created_at: STARTED_PAST,
            updated_at: STARTED_PAST,
          },
        ],
        error: null,
      };
    },
  };

  const openRes = await loadTeamCurrentRoundsSnapshotWithDeps(
    CONTINGENT_ALPHA,
    baseDeps,
  );
  assert.equal(openRes.ok, true);
  if (openRes.ok) {
    assert.equal(openRes.dbServerNowIso, DB_NOW_ISO);
    assert.equal(openRes.rounds.length, 1);
    assert.equal(openRes.rounds[0].startedAt, STARTED_PAST);
    assert.equal(openRes.rounds[0].expiresAt, EXPIRES_FUTURE);
    assert.equal(openRes.rounds[0].documents.length, 1);
    assert.equal(openRes.rounds[0].documents[0].title, "Case Pack");

    const serialized = JSON.stringify(openRes);
    assert.equal(serialized.includes("storage_object_path"), false);
    assert.equal(serialized.includes("storage_bucket"), false);
    assert.equal(serialized.includes("session_number"), false);
    assert.equal(serialized.includes("sessionNumber"), false);
  }

  // Countdown helper stays server-anchored and clamps cleanly to zero
  const serverNowMs = Date.parse(DB_NOW_ISO);
  assert.equal(
    computeRemainingRoundSeconds({
      serverNowMs,
      expiresAtIso: EXPIRES_FUTURE,
      elapsedPerfMs: 0,
    }),
    3600,
  );
  assert.equal(
    computeRemainingRoundSeconds({
      serverNowMs,
      expiresAtIso: EXPIRES_FUTURE,
      elapsedPerfMs: 12_500,
    }),
    3588,
  );
  assert.equal(
    computeRemainingRoundSeconds({
      serverNowMs,
      expiresAtIso: EXPIRES_FUTURE,
      elapsedPerfMs: 4_000_000,
    }),
    0,
  );

  // When no sessions are open, secondary event/round/document queries are skipped completely
  secondaryLookups = 0;
  openSessionActive = false;
  const closedRes = await loadTeamCurrentRoundsSnapshotWithDeps(
    CONTINGENT_ALPHA,
    baseDeps,
  );
  assert.deepEqual(closedRes, {
    ok: true,
    dbServerNowIso: DB_NOW_ISO,
    rounds: [],
    documentsLoadError: null,
  });
  assert.equal(secondaryLookups, 0);

  if (openRes.ok && closedRes.ok) {
    const diff = diffClosedRounds(openRes.rounds, closedRes.rounds);
    assert.deepEqual(diff, [
      {
        roundId: ROUND_OPEN,
        eventCode: "FIN-01",
        roundNumber: 1,
        roundName: "Valuation Case",
      },
    ]);
  }
});

test("Stage 4.8 (5) [Unit Test]: createTeamRoundsSyncController handles closure, reopening, urgent expiry coalescing, network failure resilience, and terminal auth stop", async () => {
  const events = [];
  let mode = "open";
  let resolveSlowPoll;

  const controller = createTeamRoundsSyncController({
    async fetchSnapshot() {
      if (mode === "slow") {
        return new Promise((resolve) => {
          resolveSlowPoll = resolve;
        });
      }
      if (mode === "error") {
        throw new Error("Network timeout");
      }
      if (mode === "auth_end") {
        return {
          ok: false,
          reason: "invalid_team_session",
          message: "Session ended.",
        };
      }
      if (mode === "closed") {
        return {
          ok: true,
          dbServerNowIso: DB_NOW_ISO,
          rounds: [],
          documentsLoadError: null,
        };
      }
      return {
        ok: true,
        dbServerNowIso: DB_NOW_ISO,
        rounds: [
          {
            roundId: ROUND_OPEN,
            eventId: EVENT_ACTIVE,
            eventCode: "FIN-01",
            eventName: "Corporate Finance",
            roundNumber: 1,
            roundName: "Valuation Case",
            roundDescription: null,
            startedAt: STARTED_PAST,
            expiresAt: EXPIRES_FUTURE,
            documents: [],
          },
        ],
        documentsLoadError: null,
      };
    },
    onSynced(payload) {
      events.push({ type: "synced", count: payload.rounds.length, source: payload.source });
    },
    onTransientError(payload) {
      events.push({ type: "transient_error", message: payload.message, source: payload.source });
    },
    onTerminalAuthError(payload) {
      events.push({ type: "auth_error", reason: payload.reason });
    },
  });

  // 1. Transient error never marks rounds closed/open and recovers cleanly
  mode = "error";
  assert.equal(await controller.syncNow("poll"), "error");
  assert.equal(events[0].type, "transient_error");
  assert.equal(events[0].message, TEAM_ROUNDS_SYNC_ERROR_MESSAGE);
  assert.equal(controller.isAuthStopped(), false);

  // 2. Urgent expiry check arriving during slow in-flight poll triggers immediate follow-up sync
  mode = "slow";
  const slowPromise = controller.syncNow("poll");
  assert.equal(controller.isInFlight(), true);
  assert.equal(await controller.syncNow("expiry"), "skipped");

  mode = "closed";
  resolveSlowPoll({
    ok: true,
    dbServerNowIso: DB_NOW_ISO,
    rounds: [],
    documentsLoadError: null,
  });
  assert.equal(await slowPromise, "synced");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(
    events.some((e) => e.type === "synced" && e.source === "expiry"),
    true,
  );

  // 3. Reopening a round re-delivers active rounds automatically
  mode = "open";
  assert.equal(await controller.syncNow("poll"), "synced");
  assert.equal(events[events.length - 1].count, 1);

  // 4. Terminal auth error stops further polling
  mode = "auth_end";
  assert.equal(await controller.syncNow("poll"), "auth_error");
  assert.equal(controller.isAuthStopped(), true);
  assert.equal(await controller.syncNow("poll"), "stopped");
});

test("Stage 4.8 (6) [Unit Test]: isDiscouragedPdfShortcut blocks Ctrl/Cmd+S and Ctrl/Cmd+P without blocking zoom or navigation keys", () => {
  assert.equal(isDiscouragedPdfShortcut({ key: "s", ctrlKey: true }), true);
  assert.equal(isDiscouragedPdfShortcut({ key: "S", metaKey: true }), true);
  assert.equal(isDiscouragedPdfShortcut({ key: "p", ctrlKey: true }), true);
  assert.equal(isDiscouragedPdfShortcut({ key: "P", metaKey: true }), true);

  assert.equal(isDiscouragedPdfShortcut({ key: "s", ctrlKey: true, altKey: true }), false);
  assert.equal(isDiscouragedPdfShortcut({ key: "+", ctrlKey: true }), false);
  assert.equal(isDiscouragedPdfShortcut({ key: "-", metaKey: true }), false);
  assert.equal(isDiscouragedPdfShortcut({ key: "ArrowDown" }), false);
  assert.equal(isDiscouragedPdfShortcut({ key: "PageDown" }), false);
  assert.equal(isDiscouragedPdfShortcut({ key: "s" }), false);
});

test("Stage 4.8 (7) [Static & Security Audit]: /team/rounds auto-closure sync, live countdown, and scoped PDF viewer restrictions do not leak globally across CMS", () => {
  const roundsPageSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/team/rounds/page.tsx"),
    "utf8",
  );
  const roundsManagerSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/ParticipantRoundsManager.tsx"),
    "utf8",
  );
  const roundsActionSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-rounds.ts"),
    "utf8",
  );
  const roundsReadSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/team-portal/rounds-read.ts"),
    "utf8",
  );
  const pdfViewerSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/PdfDocumentViewer.tsx"),
    "utf8",
  );
  const dedicatedClientSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/DedicatedPdfViewerClient.tsx"),
    "utf8",
  );

  assert.equal(
    TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS >= 3_000 &&
      TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS <= 5_000,
    true,
  );
  assert.equal(
    TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS >= 3_000 &&
      TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS <= 10_000,
    true,
  );

  // Rounds sync action & server reader enforce auth + DB server time without signed URLs
  assert.match(roundsActionSource, /^"use server";/m);
  assert.match(roundsActionSource, /requireActiveTeamForAction/);
  assert.match(roundsActionSource, /loadTeamCurrentRoundsSnapshotForTeam/);
  assert.equal(roundsReadSource.includes("createSignedUrl"), false);

  // Rounds page wires ParticipantRoundsManager and ParticipantRoundsManager implements countdown + polling + network resilience
  assert.match(roundsPageSource, /ParticipantRoundsManager/);
  assert.match(roundsPageSource, /loadTeamRoundWindowsForVisibleRounds/);
  assert.match(roundsManagerSource, /^"use client";/m);
  assert.match(roundsManagerSource, /syncTeamCurrentRoundsAction/);
  assert.match(roundsManagerSource, /createTeamRoundsSyncController/);
  assert.match(roundsManagerSource, /formatRemainingCountdown/);
  assert.match(roundsManagerSource, /computeRemainingRoundSeconds/);
  assert.match(roundsManagerSource, /performance\.now\(\)/);
  assert.match(roundsManagerSource, /visibilitychange/);
  assert.match(roundsManagerSource, /Checking round status/);
  assert.match(roundsManagerSource, /Round Closed/);
  assert.match(roundsManagerSource, /controller\.stop\(\)/);

  // Scoped PDF viewer restrictions stay inside viewer components and clean up on unmount
  assert.match(pdfViewerSource, /onContextMenu=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(pdfViewerSource, /isDiscouragedPdfShortcut/);
  assert.match(pdfViewerSource, /removeEventListener\("keydown",\s*handleKeyDown\)/);
  assert.match(pdfViewerSource, /select-none/);
  assert.match(dedicatedClientSource, /onContextMenu=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(dedicatedClientSource, /removeEventListener\("keydown",\s*handleKeyDown\)/);

  // Global CMS layouts must NOT globally disable right-click, shortcuts, or text selection
  for (const globalFile of [
    "src/app/layout.tsx",
    "src/components/layout/CmsShell.tsx",
    "src/components/team/TeamPortalShell.tsx",
  ]) {
    const content = fs.readFileSync(path.join(ROOT_DIR, globalFile), "utf8");
    assert.equal(
      content.includes("onContextMenu"),
      false,
      `${globalFile} must not globally disable context menu`,
    );
    assert.equal(
      content.includes("isDiscouragedPdfShortcut"),
      false,
      `${globalFile} must not globally intercept PDF shortcuts`,
    );
    assert.equal(
      content.includes("select-none"),
      false,
      `${globalFile} must not globally disable text selection`,
    );
  }
});
