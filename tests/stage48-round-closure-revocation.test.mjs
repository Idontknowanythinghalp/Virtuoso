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
