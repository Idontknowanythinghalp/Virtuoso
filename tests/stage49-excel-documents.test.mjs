import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  COMPETITION_DOCUMENTS_BUCKET,
  MAX_COMPETITION_DOCUMENT_BYTES,
  PDF_DOCUMENT_MIME,
  XLSX_DOCUMENT_MIME,
  XLS_DOCUMENT_MIME,
  buildCompetitionDocumentStoragePath,
  getCompetitionDocumentFormatLabel,
  isSafeCompetitionDocumentStoragePath,
  sanitizeDownloadFilename,
  validateDocumentUploadInput,
  validateDocumentUploadMetadataInput,
  validateXlsOleBufferHeader,
  validateXlsxZipAndOoxmlStructure,
} from "../src/lib/documents/validation.ts";
import {
  createRoundDocumentReplaceIntentWithDeps,
  createRoundDocumentUploadIntentWithDeps,
  finalizeRoundDocumentReplacementWithDeps,
  finalizeRoundDocumentUploadWithDeps,
  removeRoundDocumentWithDeps,
  updateRoundDocumentTitleWithDeps,
} from "../src/lib/documents/operations.ts";
import { runDirectDocumentUploadFlowWithDeps } from "../src/lib/documents/client-upload.ts";
import {
  PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  checkParticipantDocumentAccessWithDeps,
  issueParticipantDocumentViewUrlWithDeps,
  issueParticipantExcelDownloadUrlWithDeps,
  loadParticipantRoundDocumentsWithDeps,
  resolveParticipantDocumentMetadataWithDeps,
} from "../src/lib/team-portal/documents.ts";
import { loadTeamCurrentRoundsSnapshotWithDeps } from "../src/lib/team-portal/rounds-sync.ts";

const ROOT_DIR = process.cwd();

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const EVENT_ID = "22222222-2222-4222-8222-222222222222";
const ROUND_ID = "33333333-3333-4333-8333-333333333333";
const DOC_PDF_ID = "44444444-4444-4444-8444-444444444444";
const DOC_XLSX_ID = "55555555-5555-4555-8555-555555555555";
const DOC_XLS_ID = "66666666-6666-4666-8666-666666666666";
const CONTINGENT_ID = "77777777-7777-4777-8777-777777777777";
const OBJECT_UUID_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT_UUID_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const DB_NOW_ISO = "2026-11-30T10:30:00.000Z";
const STARTED_PAST = "2026-11-30T10:00:00.000Z";
const EXPIRES_FUTURE = "2026-11-30T11:30:00.000Z";
const EXPIRES_PAST = "2026-11-30T10:29:00.000Z";

function buildStoreZip(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = encoder.encode(entry.content ?? "");

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);

    localParts.push(localHeader, dataBytes);
    cdParts.push(cdHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

const VALID_XLSX_BYTES = buildStoreZip([
  { name: "[Content_Types].xml", content: "<Types/>" },
  { name: "xl/workbook.xml", content: "<workbook/>" },
  { name: "xl/worksheets/sheet1.xml", content: "<worksheet/>" },
]);

const NON_WORKBOOK_DOCX_BYTES = buildStoreZip([
  { name: "[Content_Types].xml", content: "<Types/>" },
  { name: "word/document.xml", content: "<document/>" },
]);

const PLAIN_ZIP_BYTES = buildStoreZip([
  { name: "readme.txt", content: "not an excel workbook" },
]);

const VALID_XLS_BYTES = new Uint8Array([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00,
]);

const VALID_PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\n");

function makeSession(overrides = {}) {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    event_id: EVENT_ID,
    round_id: ROUND_ID,
    session_number: 1,
    duration_minutes: 90,
    started_at: STARTED_PAST,
    expires_at: EXPIRES_FUTURE,
    closed_at: null,
    close_reason: null,
    released_by: ADMIN_ID,
    closed_by: null,
    notes: null,
    created_at: STARTED_PAST,
    updated_at: STARTED_PAST,
    ...overrides,
  };
}

function makeDocRow(overrides = {}) {
  return {
    id: DOC_XLSX_ID,
    event_id: EVENT_ID,
    round_id: ROUND_ID,
    title: "Financial Model Dataset",
    original_filename: "Round_1_Model.xlsx",
    storage_bucket: COMPETITION_DOCUMENTS_BUCKET,
    storage_object_path: `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`,
    mime_type: XLSX_DOCUMENT_MIME,
    file_size_bytes: VALID_XLSX_BYTES.byteLength,
    status: "active",
    created_by: ADMIN_ID,
    updated_by: ADMIN_ID,
    archived_by: null,
    archived_at: null,
    created_at: STARTED_PAST,
    updated_at: STARTED_PAST,
    ...overrides,
  };
}

test("Stage 4.9 (1) [Unit Test]: Excel (.xlsx/.xls) and PDF validation accepts valid signatures/OOXML and rejects unsupported formats, spoofed types, oversized files, and traversal names", () => {
  // Valid .xlsx
  assert.equal(validateXlsxZipAndOoxmlStructure(VALID_XLSX_BYTES).ok, true);
  const validXlsx = validateDocumentUploadInput({
    title: "Round 1 Financial Model",
    fileName: "Case_Dataset.xlsx",
    mimeType: XLSX_DOCUMENT_MIME,
    fileSizeBytes: VALID_XLSX_BYTES.byteLength,
    headerBytes: VALID_XLSX_BYTES,
  });
  assert.equal(validXlsx.ok, true);
  assert.equal(validXlsx.value.extension, "xlsx");

  // Valid .xls
  assert.equal(validateXlsOleBufferHeader(VALID_XLS_BYTES).ok, true);
  const validXls = validateDocumentUploadInput({
    title: "Legacy Workbook",
    fileName: "Legacy_Sheet.XLS",
    mimeType: XLS_DOCUMENT_MIME,
    fileSizeBytes: VALID_XLS_BYTES.byteLength,
    headerBytes: VALID_XLS_BYTES,
  });
  assert.equal(validXls.ok, true);
  assert.equal(validXls.value.extension, "xls");

  // Valid .pdf still works
  const validPdf = validateDocumentUploadInput({
    title: "Round Brief",
    fileName: "Brief.pdf",
    mimeType: PDF_DOCUMENT_MIME,
    fileSizeBytes: VALID_PDF_BYTES.byteLength,
    headerBytes: VALID_PDF_BYTES,
  });
  assert.equal(validPdf.ok, true);
  assert.equal(validPdf.value.extension, "pdf");

  // Reject CSV, DOCX, PPTX, ZIP
  for (const [fileName, mimeType] of [
    ["data.csv", "text/csv"],
    [
      "notes.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    [
      "deck.pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
    ["archive.zip", "application/zip"],
  ]) {
    const res = validateDocumentUploadMetadataInput({
      title: "Bad File",
      fileName,
      mimeType,
      fileSizeBytes: 1024,
    });
    assert.equal(res.ok, false, `${fileName} must be rejected`);
  }

  // Reject DOCX / plain ZIP renamed to .xlsx (missing [Content_Types].xml + xl/workbook.xml)
  const docxRenamed = validateDocumentUploadInput({
    title: "Spoofed Docx",
    fileName: "spoof.xlsx",
    mimeType: XLSX_DOCUMENT_MIME,
    fileSizeBytes: NON_WORKBOOK_DOCX_BYTES.byteLength,
    headerBytes: NON_WORKBOOK_DOCX_BYTES,
  });
  assert.equal(docxRenamed.ok, false);

  const zipRenamed = validateDocumentUploadInput({
    title: "Spoofed Zip",
    fileName: "plain.xlsx",
    mimeType: XLSX_DOCUMENT_MIME,
    fileSizeBytes: PLAIN_ZIP_BYTES.byteLength,
    headerBytes: PLAIN_ZIP_BYTES,
  });
  assert.equal(zipRenamed.ok, false);

  // Reject PDF bytes renamed to .xls
  const pdfAsXls = validateDocumentUploadInput({
    title: "Spoofed XLS",
    fileName: "fake.xls",
    mimeType: XLS_DOCUMENT_MIME,
    fileSizeBytes: VALID_PDF_BYTES.byteLength,
    headerBytes: VALID_PDF_BYTES,
  });
  assert.equal(pdfAsXls.ok, false);

  // Reject MIME vs extension mismatch
  const mismatch = validateDocumentUploadMetadataInput({
    title: "Mismatch",
    fileName: "workbook.xlsx",
    mimeType: XLS_DOCUMENT_MIME,
    fileSizeBytes: 1024,
  });
  assert.equal(mismatch.ok, false);

  // Reject empty and oversized (>25 MiB)
  assert.equal(
    validateDocumentUploadMetadataInput({
      title: "Empty",
      fileName: "empty.xlsx",
      mimeType: XLSX_DOCUMENT_MIME,
      fileSizeBytes: 0,
    }).ok,
    false,
  );
  assert.equal(
    validateDocumentUploadMetadataInput({
      title: "Too Big",
      fileName: "big.xlsx",
      mimeType: XLSX_DOCUMENT_MIME,
      fileSizeBytes: MAX_COMPETITION_DOCUMENT_BYTES + 1,
    }).ok,
    false,
  );

  // Reject unsafe traversal / separator / control filenames
  for (const badName of [
    "../secret.xlsx",
    "folder/model.xlsx",
    "folder\\model.xls",
    ".hidden.xlsx",
    "bad\u0000name.xlsx",
  ]) {
    assert.equal(
      validateDocumentUploadMetadataInput({
        title: "Unsafe Name",
        fileName: badName,
        mimeType: badName.endsWith(".xls") ? XLS_DOCUMENT_MIME : XLSX_DOCUMENT_MIME,
        fileSizeBytes: 512,
      }).ok,
      false,
    );
  }

  // Download filename sanitisation strips header-breaking / traversal chars while keeping Unicode & enforcing extension
  assert.equal(
    sanitizeDownloadFilename("../../Finals \"Q1\";\r\nModel.xlsx", "xlsx"),
    "Finals _Q1____Model.xlsx",
  );
  assert.equal(
    sanitizeDownloadFilename("Résumé_2026.pdf", "xlsx"),
    "Résumé_2026.xlsx",
  );
  assert.equal(sanitizeDownloadFilename("", "xls"), "round-document.xls");

  // Storage path builder and MIME/extension enforcement
  const builtPath = buildCompetitionDocumentStoragePath(
    EVENT_ID,
    ROUND_ID,
    OBJECT_UUID_1,
    "xlsx",
  );
  assert.equal(builtPath.ok, true);
  assert.equal(
    isSafeCompetitionDocumentStoragePath(
      builtPath.value,
      EVENT_ID,
      ROUND_ID,
      XLSX_DOCUMENT_MIME,
    ),
    true,
  );
  assert.equal(
    isSafeCompetitionDocumentStoragePath(
      builtPath.value,
      EVENT_ID,
      ROUND_ID,
      PDF_DOCUMENT_MIME,
    ),
    false,
  );
  assert.equal(getCompetitionDocumentFormatLabel(XLSX_DOCUMENT_MIME), "Excel (.xlsx)");
  assert.equal(getCompetitionDocumentFormatLabel(XLS_DOCUMENT_MIME), "Excel (.xls)");
  assert.equal(getCompetitionDocumentFormatLabel(PDF_DOCUMENT_MIME), "PDF");
});

test("Stage 4.9 (2) [Unit Test]: Organiser direct upload, rename, cross-format replacement, failure rollback, removal, and RBAC work for .xlsx and .xls", async () => {
  const superAdmin = {
    userId: ADMIN_ID,
    email: "admin@virtuoso.example",
    role: "super_admin",
    isActive: true,
  };
  const viewerActor = {
    userId: ADMIN_ID,
    email: "viewer@virtuoso.example",
    role: "admin",
    isActive: true,
  };

  let nextDocRecord = null;
  const removedPaths = [];
  const auditEntries = [];
  let uuidCounter = 0;
  const uuids = [OBJECT_UUID_1, DOC_XLSX_ID, OBJECT_UUID_2];
  let inspectionOverride = null;
  let replaceDbShouldFail = false;

  const baseDeps = {
    generateUuid: () => uuids[uuidCounter++] ?? OBJECT_UUID_2,
    nowIso: () => DB_NOW_ISO,
    async findRoundForEvent() {
      return {
        round: {
          id: ROUND_ID,
          event_id: EVENT_ID,
          round_number: 1,
          name: "Round 1",
        },
        error: null,
      };
    },
    async findActiveDocument() {
      return { document: nextDocRecord, error: null };
    },
    async uploadStorageObject() {
      return { ok: true };
    },
    async removeStorageObject({ objectPath }) {
      removedPaths.push(objectPath);
      return { ok: true };
    },
    async createSignedUpload({ objectPath }) {
      return { ok: true, path: objectPath, token: "signed-token-1" };
    },
    async isStoragePathRegistered() {
      return { exists: false, error: null };
    },
    async inspectUploadedObject({ objectPath }) {
      if (inspectionOverride) {
        return inspectionOverride(objectPath);
      }
      if (objectPath.endsWith(".xls")) {
        return {
          exists: true,
          sizeBytes: VALID_XLS_BYTES.byteLength,
          contentType: XLS_DOCUMENT_MIME,
          headerBytes: VALID_XLS_BYTES,
          ooxmlEntries: null,
          error: null,
        };
      }
      return {
        exists: true,
        sizeBytes: VALID_XLSX_BYTES.byteLength,
        contentType: XLSX_DOCUMENT_MIME,
        headerBytes: VALID_XLSX_BYTES.slice(0, 16),
        ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
        error: null,
      };
    },
    async insertDocumentMetadata(params) {
      nextDocRecord = makeDocRow({
        id: params.id,
        title: params.title,
        original_filename: params.originalFilename,
        storage_object_path: params.storageObjectPath,
        mime_type: params.mimeType,
        file_size_bytes: params.fileSizeBytes,
      });
      return { document: nextDocRecord, error: null };
    },
    async updateDocumentTitle({ title }) {
      nextDocRecord = { ...nextDocRecord, title };
      return { document: nextDocRecord, error: null };
    },
    async replaceDocumentMetadata(params) {
      if (replaceDbShouldFail) {
        return { document: null, error: "Simulated DB error" };
      }
      nextDocRecord = {
        ...nextDocRecord,
        title: params.title,
        original_filename: params.originalFilename,
        storage_object_path: params.newStorageObjectPath,
        mime_type: params.mimeType,
        file_size_bytes: params.fileSizeBytes,
      };
      return { document: nextDocRecord, error: null };
    },
    async archiveDocumentMetadata({ archivedAtIso }) {
      nextDocRecord = {
        ...nextDocRecord,
        status: "archived",
        storage_object_path: null,
        archived_at: archivedAtIso,
      };
      return { document: nextDocRecord, error: null };
    },
    async recordAudit(entry) {
      auditEntries.push(entry);
      return { ok: true };
    },
  };

  // Non-super-admin rejected
  const deniedIntent = await createRoundDocumentUploadIntentWithDeps(
    {
      actor: viewerActor,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Excel Sheet",
      fileName: "sheet.xlsx",
      mimeType: XLSX_DOCUMENT_MIME,
      fileSizeBytes: VALID_XLSX_BYTES.byteLength,
    },
    baseDeps,
  );
  assert.equal(deniedIntent.ok, false);

  // Full direct upload flow for .xlsx
  const uploadedPayloads = [];
  const xlsxFile = new File([VALID_XLSX_BYTES], "Round_1_Model.xlsx", {
    type: XLSX_DOCUMENT_MIME,
  });
  const directUploadRes = await runDirectDocumentUploadFlowWithDeps(
    { title: "Financial Dataset", file: xlsxFile },
    {
      requestIntent: (p) =>
        createRoundDocumentUploadIntentWithDeps(
          { actor: superAdmin, eventId: EVENT_ID, roundId: ROUND_ID, ...p },
          baseDeps,
        ),
      uploadToSignedUrl: async (objectPath, _token, _file, options) => {
        uploadedPayloads.push({ objectPath, contentType: options.contentType });
        return { error: null };
      },
      finalizeUpload: (p) =>
        finalizeRoundDocumentUploadWithDeps(
          { actor: superAdmin, eventId: EVENT_ID, roundId: ROUND_ID, ...p },
          baseDeps,
        ),
    },
  );
  assert.equal(directUploadRes.ok, true);
  assert.equal(uploadedPayloads[0].contentType, XLSX_DOCUMENT_MIME);
  assert.equal(uploadedPayloads[0].objectPath.endsWith(".xlsx"), true);
  assert.equal(nextDocRecord.mime_type, XLSX_DOCUMENT_MIME);
  assert.equal(auditEntries[0].action, "round_document.uploaded");

  // Rename Excel title
  const renameRes = await updateRoundDocumentTitleWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Financial Dataset v2",
    },
    baseDeps,
  );
  assert.equal(renameRes.ok, true);
  assert.equal(nextDocRecord.title, "Financial Dataset v2");
  assert.equal(auditEntries[1].action, "round_document.renamed");

  // Failed replacement (.xlsx -> invalid ZIP) cleans up new object and keeps previous .xlsx intact
  const prevPath = nextDocRecord.storage_object_path;
  const replaceIntent = await createRoundDocumentReplaceIntentWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Bad Replacement",
      fileName: "bad.xls",
      mimeType: XLS_DOCUMENT_MIME,
      fileSizeBytes: 512,
    },
    baseDeps,
  );
  assert.equal(replaceIntent.ok, true);

  inspectionOverride = () => ({
    exists: true,
    sizeBytes: 512,
    contentType: XLS_DOCUMENT_MIME,
    headerBytes: new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]),
    ooxmlEntries: null,
    error: null,
  });
  const failedReplace = await finalizeRoundDocumentReplacementWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Bad Replacement",
      originalFilename: "bad.xls",
      newStorageObjectPath: replaceIntent.storageObjectPath,
    },
    baseDeps,
  );
  assert.equal(failedReplace.ok, false);
  assert.equal(removedPaths.includes(replaceIntent.storageObjectPath), true);
  assert.equal(nextDocRecord.storage_object_path, prevPath);
  assert.equal(nextDocRecord.mime_type, XLSX_DOCUMENT_MIME);

  // Successful replacement (.xlsx -> .xls) cleans up old .xlsx object and updates DB metadata
  inspectionOverride = null;
  replaceDbShouldFail = false;
  const okReplaceIntent = await createRoundDocumentReplaceIntentWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Legacy Excel Sheet",
      fileName: "sheet_v3.xls",
      mimeType: XLS_DOCUMENT_MIME,
      fileSizeBytes: VALID_XLS_BYTES.byteLength,
    },
    baseDeps,
  );
  assert.equal(okReplaceIntent.ok, true);
  const okReplace = await finalizeRoundDocumentReplacementWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Legacy Excel Sheet",
      originalFilename: "sheet_v3.xls",
      newStorageObjectPath: okReplaceIntent.storageObjectPath,
    },
    baseDeps,
  );
  assert.equal(okReplace.ok, true);
  assert.equal(nextDocRecord.mime_type, XLS_DOCUMENT_MIME);
  assert.equal(nextDocRecord.original_filename, "sheet_v3.xls");
  assert.equal(removedPaths.includes(prevPath), true);
  assert.equal(auditEntries[2].action, "round_document.replaced");

  // Remove Excel document archives row and removes storage object
  const removeRes = await removeRoundDocumentWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
    },
    baseDeps,
  );
  assert.equal(removeRes.ok, true);
  assert.equal(nextDocRecord.status, "archived");
  assert.equal(removedPaths.includes(okReplaceIntent.storageObjectPath), true);
  assert.equal(auditEntries[3].action, "round_document.removed");
});

test("Stage 4.9 (3) [Unit Test]: Participant rounds load PDF + Excel safely, authorise Excel downloads strictly on open rounds, and enforce strict PDF vs Excel path separation", async () => {
  const pdfDoc = makeDocRow({
    id: DOC_PDF_ID,
    title: "Case Prompt PDF",
    original_filename: "Case_Prompt.pdf",
    storage_object_path: `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.pdf`,
    mime_type: PDF_DOCUMENT_MIME,
    file_size_bytes: 2048,
  });
  const xlsxDoc = makeDocRow({
    id: DOC_XLSX_ID,
    title: "Financial Workbook",
    original_filename: "../\"Financial\";\nModel.xlsx",
    storage_object_path: `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_2}.xlsx`,
    mime_type: XLSX_DOCUMENT_MIME,
    file_size_bytes: 4096,
  });
  const xlsDoc = makeDocRow({
    id: DOC_XLS_ID,
    title: "Legacy Dataset",
    original_filename: "Dataset_97.xls",
    storage_object_path: `${EVENT_ID}/${ROUND_ID}/${DOC_XLS_ID}.xls`,
    mime_type: XLS_DOCUMENT_MIME,
    file_size_bytes: 1024,
  });

  const docsById = new Map([
    [DOC_PDF_ID, pdfDoc],
    [DOC_XLSX_ID, xlsxDoc],
    [DOC_XLS_ID, xlsDoc],
  ]);

  let eventStatus = "active";
  let roundStatus = "deployed";
  let sessionOverride = makeSession();

  const sharedDeps = {
    async findDocumentById(id) {
      return { row: docsById.get(id) ?? null, error: null };
    },
    async getDbServerTimestamp() {
      return { timestampIso: DB_NOW_ISO, error: null };
    },
    async findEventById() {
      return {
        row: {
          id: EVENT_ID,
          code: "FIN-01",
          name: "Corporate Finance",
          status: eventStatus,
        },
        error: null,
      };
    },
    async findRoundById() {
      return {
        row: {
          id: ROUND_ID,
          event_id: EVENT_ID,
          round_number: 1,
          name: "Valuation Round",
          status: roundStatus,
          duration_minutes: 90,
          is_locked: false,
        },
        error: null,
      };
    },
    async findReleaseSessionsForRound() {
      return {
        rows: sessionOverride ? [sessionOverride] : [],
        error: null,
      };
    },
  };

  // 1. Participant rounds listing includes both PDF and Excel with sanitised metadata and zero storage leakage
  const listOutcome = await loadParticipantRoundDocumentsWithDeps(
    CONTINGENT_ID,
    [{ roundId: ROUND_ID, eventId: EVENT_ID }],
    {
      async findActiveDocumentsForRounds() {
        return { rows: [pdfDoc, xlsxDoc, xlsDoc], error: null };
      },
    },
  );
  assert.equal(listOutcome.ok, true);
  assert.equal(listOutcome.documentsByRoundId[ROUND_ID].length, 3);
  assert.equal(listOutcome.documentsByRoundId[ROUND_ID][0].documentKind, "pdf");
  assert.equal(listOutcome.documentsByRoundId[ROUND_ID][1].documentKind, "xlsx");
  assert.equal(listOutcome.documentsByRoundId[ROUND_ID][2].documentKind, "xls");
  assert.equal(
    JSON.stringify(listOutcome).includes("storage_object_path"),
    false,
  );

  // Snapshot loader also preserves PDF and Excel items cleanly
  const snapshot = await loadTeamCurrentRoundsSnapshotWithDeps(CONTINGENT_ID, {
    getDbServerTimestamp: sharedDeps.getDbServerTimestamp,
    findOpenReleaseSessions: async () => ({ rows: [makeSession()], error: null }),
    findActiveEventsByIds: async () => ({
      rows: [{ id: EVENT_ID, code: "FIN-01", name: "Corporate Finance", status: "active" }],
      error: null,
    }),
    findDeployedRoundsByIds: async () => ({
      rows: [
        {
          id: ROUND_ID,
          event_id: EVENT_ID,
          round_number: 1,
          name: "Valuation Round",
          description: null,
          status: "deployed",
          duration_minutes: 90,
          is_locked: false,
        },
      ],
      error: null,
    }),
    findActiveDocumentsForRounds: async () => ({
      rows: [pdfDoc, xlsxDoc],
      error: null,
    }),
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.rounds[0].documents.length, 2);

  // 2. Excel download authorised on active open round (with sanitised filename & TTL)
  let signedDownloadArgs = null;
  const excelOk = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl(params) {
        signedDownloadArgs = params;
        return {
          ok: true,
          downloadUrl: `https://storage.example/signed?download=${encodeURIComponent(params.downloadFilename)}`,
          downloadFilename: params.downloadFilename,
          expiresInSeconds: params.expiresInSeconds,
        };
      },
    },
  );
  assert.equal(excelOk.ok, true);
  assert.equal(excelOk.downloadFilename, "Financial___Model.xlsx");
  assert.equal(signedDownloadArgs.expectedExtension, "xlsx");

  // 3. Strict separation: PDF document ID MUST BE REJECTED by Excel download endpoint
  let pdfAttachmentSignedCalled = false;
  const pdfViaExcel = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_PDF_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl() {
        pdfAttachmentSignedCalled = true;
        return { ok: true, downloadUrl: "https://never.example" };
      },
    },
  );
  assert.equal(pdfViaExcel.ok, false);
  assert.equal(pdfViaExcel.reason, "not_found");
  assert.equal(pdfViaExcel.message, PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE);
  assert.equal(pdfAttachmentSignedCalled, false);

  // 4. Strict separation: Excel document IDs MUST BE REJECTED by PDF viewer routes (metadata, viewUrl, accessCheck)
  let excelInlineSignedCalled = false;
  const excelMeta = await resolveParticipantDocumentMetadataWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    sharedDeps,
  );
  assert.equal(excelMeta.ok, false);
  assert.equal(excelMeta.reason, "not_found");

  const excelView = await issueParticipantDocumentViewUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedViewUrl() {
        excelInlineSignedCalled = true;
        return { ok: true, viewUrl: "https://never.example" };
      },
    },
  );
  assert.equal(excelView.ok, false);
  assert.equal(excelView.reason, "not_found");
  assert.equal(excelInlineSignedCalled, false);

  const excelAccessCheck = await checkParticipantDocumentAccessWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLS_ID },
    sharedDeps,
  );
  assert.deepEqual(excelAccessCheck, {
    ok: true,
    accessible: false,
    reason: "not_found",
    message: PARTICIPANT_DOCUMENT_UNAVAILABLE_MESSAGE,
  });

  // 5. Excel download denied when round closes, expires, is hidden, or session is invalid
  const invalidTeam = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: "not-a-uuid", documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl() {
        return { ok: true, downloadUrl: "https://never.example" };
      },
    },
  );
  assert.equal(invalidTeam.ok, false);
  assert.equal(invalidTeam.reason, "invalid_team_session");

  // Expired round
  sessionOverride = makeSession({ expires_at: EXPIRES_PAST });
  const expiredRes = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl() {
        return { ok: true, downloadUrl: "https://never.example" };
      },
    },
  );
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.reason, "not_visible");

  // Closed round
  sessionOverride = makeSession({ closed_at: DB_NOW_ISO, close_reason: "manual" });
  roundStatus = "closed";
  const closedRes = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl() {
        return { ok: true, downloadUrl: "https://never.example" };
      },
    },
  );
  assert.equal(closedRes.ok, false);
  assert.equal(closedRes.reason, "not_visible");

  // Inactive event
  sessionOverride = makeSession();
  roundStatus = "deployed";
  eventStatus = "inactive";
  const inactiveEventRes = await issueParticipantExcelDownloadUrlWithDeps(
    { verifiedTeamContingentId: CONTINGENT_ID, documentId: DOC_XLSX_ID },
    {
      ...sharedDeps,
      async createSignedDownloadUrl() {
        return { ok: true, downloadUrl: "https://never.example" };
      },
    },
  );
  assert.equal(inactiveEventRes.ok, false);
  assert.equal(inactiveEventRes.reason, "not_visible");
});

test("Stage 4.9 (4) [Static & Security Audit]: Migration 0015, Storage download API, PDF viewer zero-download protection, and participant UI separation", () => {
  const migration0015 = fs.readFileSync(
    path.join(
      ROOT_DIR,
      "supabase/migrations/202611300015_stage49_excel_competition_documents.sql",
    ),
    "utf8",
  );
  const storageSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/lib/documents/storage.ts"),
    "utf8",
  );
  const participantDocsUi = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/ParticipantRoundDocuments.tsx"),
    "utf8",
  );
  const dedicatedPdfClient = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/DedicatedPdfViewerClient.tsx"),
    "utf8",
  );
  const pdfDocumentViewer = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/team/PdfDocumentViewer.tsx"),
    "utf8",
  );
  const organiserPanel = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/competition/RoundDocumentsPanel.tsx"),
    "utf8",
  );
  const teamDocActions = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/actions/team-documents.ts"),
    "utf8",
  );

  // Additive migration 0015 extends bucket & DB CHECKs while keeping bucket private (public = false)
  assert.match(migration0015, /public = false/);
  assert.match(
    migration0015,
    /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/,
  );
  assert.match(migration0015, /application\/vnd\.ms-excel/);
  assert.equal(/DROP\s+TABLE/i.test(migration0015), false);

  // Storage uses createSignedUrl(..., { download: safeFilename }) for Excel only, never getPublicUrl
  assert.match(storageSource, /createCompetitionDocumentSignedDownloadUrl/);
  assert.match(storageSource, /download:\s*safeFilename/);
  assert.equal(storageSource.includes("getPublicUrl"), false);

  // Dedicated PDF viewer remains 100% free of download controls
  for (const viewerSrc of [dedicatedPdfClient, pdfDocumentViewer]) {
    assert.equal(viewerSrc.includes("download="), false);
    assert.equal(viewerSrc.includes("triggerSignedFileDownload"), false);
    assert.equal(viewerSrc.includes("downloadParticipantExcelDocumentAction"), false);
    assert.equal(viewerSrc.includes("<Download"), false);
  }

  // ParticipantRoundDocuments separates PDF View Document link from Excel Download button
  assert.match(participantDocsUi, /downloadParticipantExcelDocumentAction/);
  assert.match(participantDocsUi, /<span>View Document<\/span>/);
  assert.match(participantDocsUi, /FileSpreadsheet/);
  assert.equal(participantDocsUi.includes("download="), false);
  assert.equal(participantDocsUi.includes("window.open"), false);
  assert.equal(participantDocsUi.includes("window.alert"), false);
  assert.equal(participantDocsUi.includes("getPublicUrl"), false);

  // Organiser panel accepts PDF, .xlsx, .xls
  assert.match(organiserPanel, /\.pdf,\.xlsx,\.xls/);
  assert.match(organiserPanel, /FileSpreadsheet/);

  // Team action enforces requireActiveTeamForAction before download URL creation
  assert.match(teamDocActions, /downloadParticipantExcelDocumentAction/);
  assert.match(teamDocActions, /requireActiveTeamForAction/);
});
