import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { sanitizeTeamRedirectPath } from "../src/lib/auth/team-account-rules.ts";
import {
  PARTICIPANT_DOCUMENT_OPEN_ERROR_MESSAGE,
  PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  resolveParticipantDocumentMetadataWithDeps,
} from "../src/lib/team-portal/documents.ts";
import {
  ALLOWED_COMPETITION_DOCUMENT_MIME,
  COMPETITION_DOCUMENTS_BUCKET,
} from "../src/lib/documents/validation.ts";

const ROOT_DIR = process.cwd();

const CONTINGENT_ALPHA = "cccc1111-1111-4111-8111-111111111111";
const EVENT_ACTIVE = "eeee1111-1111-4111-8111-111111111111";
const EVENT_DRAFT = "eeee2222-2222-4222-8222-222222222222";
const ROUND_LIVE = "11111111-1111-4111-8111-111111111111";
const ROUND_CLOSED = "66666666-6666-4666-8666-666666666666";
const ROUND_EXPIRED = "77777777-7777-4777-8777-777777777777";
const ROUND_IN_DRAFT_EVENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DOC_LIVE_ID = "f1111111-1111-4111-8111-111111111111";

const DB_NOW_ISO = "2026-12-04T10:30:00.000Z";
const STARTED_PAST = "2026-12-04T10:00:00.000Z";
const EXPIRES_FUTURE = "2026-12-04T11:30:00.000Z";
const EXPIRES_PAST = "2026-12-04T10:15:00.000Z";

function makeDocRow(overrides = {}) {
  const id = overrides.id ?? DOC_LIVE_ID;
  const eventId = overrides.event_id ?? EVENT_ACTIVE;
  const roundId = overrides.round_id ?? ROUND_LIVE;
  return {
    id,
    event_id: eventId,
    round_id: roundId,
    title: overrides.title ?? "Round Case Brief",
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
    file_size_bytes: overrides.file_size_bytes ?? 1_500_000,
    status: overrides.status ?? "active",
    created_at: overrides.created_at ?? "2026-12-04T09:00:00.000Z",
    updated_at: overrides.updated_at ?? "2026-12-04T09:00:00.000Z",
  };
}

function makeSession(overrides = {}) {
  return {
    id: overrides.id ?? "b1111111-1111-4111-8111-111111111111",
    event_id: overrides.event_id ?? EVENT_ACTIVE,
    round_id: overrides.round_id ?? ROUND_LIVE,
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

test("Stage 4.7 (1) [Unit Test]: resolveParticipantDocumentMetadataWithDeps authorizes live round documents without leaking storage paths or URLs", async () => {
  const doc = makeDocRow();
  const res = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: doc.id,
    },
    {
      async findDocumentById(id) {
        assert.equal(id, doc.id);
        return { row: doc, error: null };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return {
          row: {
            id: EVENT_ACTIVE,
            code: "FIN-01",
            name: "Corporate Finance",
            status: "active",
          },
          error: null,
        };
      },
      async findRoundById() {
        return {
          row: {
            id: ROUND_LIVE,
            event_id: EVENT_ACTIVE,
            round_number: 2,
            name: "Boardroom Simulation",
            status: "deployed",
            duration_minutes: 90,
            is_locked: false,
          },
          error: null,
        };
      },
      async findReleaseSessionsForRound() {
        return { rows: [makeSession()], error: null };
      },
    },
  );

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.document.id, doc.id);
    assert.equal(res.document.eventCode, "FIN-01");
    assert.equal(res.document.roundNumber, 2);
    assert.equal(res.document.roundName, "Boardroom Simulation");
    assert.equal(res.document.title, "Round Case Brief");
    assert.equal(res.document.fileSizeBytes, 1_500_000);
  }

  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes("storage_object_path"), false);
  assert.equal(serialized.includes("storage_bucket"), false);
  assert.equal(serialized.includes(COMPETITION_DOCUMENTS_BUCKET), false);
  assert.equal(serialized.includes("signedUrl"), false);
  assert.equal(serialized.includes("token="), false);
});

test("Stage 4.7 (2) [Unit Test]: resolveParticipantDocumentMetadataWithDeps blocks invalid sessions, malformed IDs, archived docs, and unreleased/closed/expired rounds", async () => {
  let dbCalled = false;
  const invalidSession = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: "bad-contingent",
      documentId: DOC_LIVE_ID,
    },
    {
      async findDocumentById() {
        dbCalled = true;
        return { row: null, error: null };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return { row: null, error: null };
      },
      async findRoundById() {
        return { row: null, error: null };
      },
      async findReleaseSessionsForRound() {
        return { rows: [], error: null };
      },
    },
  );
  assert.equal(invalidSession.ok, false);
  assert.equal(dbCalled, false);
  if (!invalidSession.ok) {
    assert.equal(invalidSession.reason, "invalid_team_session");
  }

  for (const badDocId of ["", "not-a-uuid", "../../etc/passwd"]) {
    const res = await resolveParticipantDocumentMetadataWithDeps(
      {
        verifiedTeamContingentId: CONTINGENT_ALPHA,
        documentId: badDocId,
      },
      {
        async findDocumentById() {
          dbCalled = true;
          return { row: null, error: null };
        },
        async getDbServerTimestamp() {
          return { timestampIso: DB_NOW_ISO, error: null };
        },
        async findEventById() {
          return { row: null, error: null };
        },
        async findRoundById() {
          return { row: null, error: null };
        },
        async findReleaseSessionsForRound() {
          return { rows: [], error: null };
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(dbCalled, false);
    if (!res.ok) {
      assert.equal(res.reason, "not_found");
      assert.equal(res.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
    }
  }

  const archivedRes = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: DOC_LIVE_ID,
    },
    {
      async findDocumentById() {
        return {
          row: makeDocRow({ status: "archived", storage_object_path: null }),
          error: null,
        };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return { row: null, error: null };
      },
      async findRoundById() {
        return { row: null, error: null };
      },
      async findReleaseSessionsForRound() {
        return { rows: [], error: null };
      },
    },
  );
  assert.equal(archivedRes.ok, false);
  if (!archivedRes.ok) {
    assert.equal(archivedRes.reason, "not_found");
    assert.equal(archivedRes.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
  }

  const closedDoc = makeDocRow({ round_id: ROUND_CLOSED });
  const closedRes = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: closedDoc.id,
    },
    {
      async findDocumentById() {
        return { row: closedDoc, error: null };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return {
          row: { id: EVENT_ACTIVE, code: "FIN-01", name: "Finance", status: "active" },
          error: null,
        };
      },
      async findRoundById() {
        return {
          row: {
            id: ROUND_CLOSED,
            event_id: EVENT_ACTIVE,
            round_number: 1,
            name: "Closed Round",
            status: "closed",
            duration_minutes: 60,
            is_locked: false,
          },
          error: null,
        };
      },
      async findReleaseSessionsForRound() {
        return {
          rows: [
            makeSession({
              round_id: ROUND_CLOSED,
              closed_at: "2026-12-04T10:20:00.000Z",
              close_reason: "manual",
            }),
          ],
          error: null,
        };
      },
    },
  );
  assert.equal(closedRes.ok, false);
  if (!closedRes.ok) {
    assert.equal(closedRes.reason, "not_visible");
    assert.equal(closedRes.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
  }

  const expiredDoc = makeDocRow({ round_id: ROUND_EXPIRED });
  const expiredRes = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: expiredDoc.id,
    },
    {
      async findDocumentById() {
        return { row: expiredDoc, error: null };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return {
          row: { id: EVENT_ACTIVE, code: "FIN-01", name: "Finance", status: "active" },
          error: null,
        };
      },
      async findRoundById() {
        return {
          row: {
            id: ROUND_EXPIRED,
            event_id: EVENT_ACTIVE,
            round_number: 2,
            name: "Expired Round",
            status: "deployed",
            duration_minutes: 60,
            is_locked: false,
          },
          error: null,
        };
      },
      async findReleaseSessionsForRound() {
        return {
          rows: [
            makeSession({
              round_id: ROUND_EXPIRED,
              expires_at: EXPIRES_PAST,
            }),
          ],
          error: null,
        };
      },
    },
  );
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.reason, "not_visible");
    assert.equal(expiredRes.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
  }

  const draftEventDoc = makeDocRow({
    event_id: EVENT_DRAFT,
    round_id: ROUND_IN_DRAFT_EVENT,
  });
  const draftEventRes = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: draftEventDoc.id,
    },
    {
      async findDocumentById() {
        return { row: draftEventDoc, error: null };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return {
          row: { id: EVENT_DRAFT, code: "DRF-01", name: "Draft", status: "draft" },
          error: null,
        };
      },
      async findRoundById() {
        return {
          row: {
            id: ROUND_IN_DRAFT_EVENT,
            event_id: EVENT_DRAFT,
            round_number: 1,
            name: "Round 1",
            status: "deployed",
            duration_minutes: 60,
            is_locked: false,
          },
          error: null,
        };
      },
      async findReleaseSessionsForRound() {
        return {
          rows: [
            makeSession({
              event_id: EVENT_DRAFT,
              round_id: ROUND_IN_DRAFT_EVENT,
            }),
          ],
          error: null,
        };
      },
    },
  );
  assert.equal(draftEventRes.ok, false);
  if (!draftEventRes.ok) {
    assert.equal(draftEventRes.reason, "not_visible");
    assert.equal(draftEventRes.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
  }

  // DB failure returns safe generic error message and survives throwing logger
  let errorLogs = 0;
  const dbErrRes = await resolveParticipantDocumentMetadataWithDeps(
    {
      verifiedTeamContingentId: CONTINGENT_ALPHA,
      documentId: DOC_LIVE_ID,
    },
    {
      async findDocumentById() {
        return { row: null, error: "SUPABASE_SERVICE_ROLE_KEY connection fail" };
      },
      async getDbServerTimestamp() {
        return { timestampIso: DB_NOW_ISO, error: null };
      },
      async findEventById() {
        return { row: null, error: null };
      },
      async findRoundById() {
        return { row: null, error: null };
      },
      async findReleaseSessionsForRound() {
        return { rows: [], error: null };
      },
      onError() {
        errorLogs += 1;
        throw new Error("logger failure");
      },
    },
  );
  assert.equal(dbErrRes.ok, false);
  assert.equal(errorLogs, 1);
  if (!dbErrRes.ok) {
    assert.equal(dbErrRes.reason, "error");
    assert.equal(dbErrRes.message, PARTICIPANT_DOCUMENT_OPEN_ERROR_MESSAGE);
    assert.equal(dbErrRes.message.includes("SERVICE_ROLE"), false);
  }
});

test("Stage 4.7 (3) [Unit Test]: Team redirect sanitizer preserves /team/documents/[documentId] for login next flow", () => {
  const docPath = `/team/documents/${DOC_LIVE_ID}`;
  assert.equal(sanitizeTeamRedirectPath(docPath, "/team"), docPath);
  assert.equal(sanitizeTeamRedirectPath(`${docPath}?token=abc`, "/team"), `${docPath}?token=abc`);
  assert.equal(sanitizeTeamRedirectPath("//evil.example/team/documents/1", "/team"), "/team");
  assert.equal(sanitizeTeamRedirectPath("/team/documents/../admin", "/team"), "/team");
});

test("Stage 4.7 (4) [Static & Security Audit]: Dedicated viewer route, read-only UI, new-tab link, and proxy protection enforce all Stage 4.7 rules", () => {
  const pageSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/team/documents/[documentId]/page.tsx"),
    "utf8",
  );
  const clientSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/DedicatedPdfViewerClient.tsx"),
    "utf8",
  );
  const listSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/ParticipantRoundDocuments.tsx"),
    "utf8",
  );
  const pdfViewerSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/PdfDocumentViewer.tsx"),
    "utf8",
  );
  const pdfPreviewSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/documents/pdf-preview.ts"),
    "utf8",
  );
  const proxySource = fs.readFileSync(
    path.join(ROOT_DIR, "src/proxy.ts"),
    "utf8",
  );

  // Proxy automatically protects /team/documents/[documentId] under isTeamRoute
  assert.match(proxySource, /pathname\.startsWith\("\/team\/"\)/);
  assert.match(proxySource, /is_active_team_session/);

  // Dedicated server page enforces dynamic rendering, team session guard, and metadata check
  assert.match(pageSource, /export const dynamic = "force-dynamic"/);
  assert.match(pageSource, /requireActiveTeam\(/);
  assert.match(pageSource, /loadParticipantDocumentMetadataForTeam\(/);
  assert.equal(pageSource.includes("createSignedUrl"), false);
  assert.equal(pageSource.includes("getPublicUrl"), false);

  // Rounds page View Document link opens dedicated opaque route in new tab safely
  assert.match(listSource, /href=\{`\/team\/documents\/\$\{doc\.id\}`\}/);
  assert.match(listSource, /target="_blank"/);
  assert.match(listSource, /rel="noopener noreferrer"/);
  assert.match(listSource, /<span>View Document<\/span>/);
  assert.equal(listSource.includes('role="dialog"'), false);
  assert.equal(listSource.includes("viewUrl"), false);

  // Dedicated client retrieves signed URL via authorized Server Action and handles all error states safely
  assert.match(clientSource, /^"use client";/m);
  assert.match(clientSource, /viewParticipantRoundDocumentAction/);
  assert.match(clientSource, /invalid_team_session/);
  assert.match(clientSource, /organiser_forbidden/);
  assert.match(clientSource, /Refresh Link/);
  assert.match(clientSource, /h-dvh/);
  assert.match(clientSource, /<PdfDocumentViewer/);

  // Read-only viewer: zero download, copy, print, or raw-URL external links
  for (const fileContent of [clientSource, pdfViewerSource, listSource]) {
    for (const disallowedControl of [
      "window.print",
      "navigator.clipboard",
      "execCommand",
      "download=",
      "Open in New Tab",
      "href={viewUrl}",
      "<iframe",
      "window.open",
      "getPublicUrl",
      "SUPABASE_SERVICE_ROLE_KEY",
    ]) {
      assert.equal(
        fileContent.includes(disallowedControl),
        false,
        `Viewer source must not include ${disallowedControl}`,
      );
    }
  }

  // Error guidance no longer tells participants to Open in New Tab
  assert.equal(pdfPreviewSource.includes("Open in New Tab"), false);

  // Retain scrolling, zoom, page indicators, loading/error states, retry, and refresh
  assert.match(pdfViewerSource, /ZoomIn/);
  assert.match(pdfViewerSource, /ZoomOut/);
  assert.match(pdfViewerSource, /Page \{currentPage\} of \{numPages\}/);
  assert.match(pdfViewerSource, /Rendering PDF pages/);
  assert.match(pdfViewerSource, /onRefreshLink/);
  assert.match(pdfViewerSource, /Retry Preview/);
});
