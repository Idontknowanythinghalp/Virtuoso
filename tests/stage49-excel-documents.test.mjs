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
import {
  StorageRequestTimeoutError,
  createTimedStorageFetch,
  fetchWithTimeout,
  inspectUploadedCompetitionDocumentObjectWithDeps,
  readLeadingBytesBounded,
} from "../src/lib/documents/storage-inspection.ts";
import {
  executeRoundDocumentUploadUiFlow,
  resolveUploadMimeType,
  runDirectDocumentUploadFlowWithDeps,
} from "../src/lib/documents/client-upload.ts";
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

  // Storage uses time-bounded inspection helpers and RoundDocumentsPanel uses executeRoundDocumentUploadUiFlow
  assert.match(storageSource, /inspectUploadedCompetitionDocumentObjectWithDeps/);
  assert.match(storageSource, /fetchWithTimeout/);
  assert.match(organiserPanel, /executeRoundDocumentUploadUiFlow/);
  assert.equal(organiserPanel.includes("Promise.race"), false);
});

function createSliceResponse(bytes, rangeHeader, forceStatus) {
  const total = bytes.byteLength;
  if (forceStatus === 200 || !rangeHeader) {
    return new Response(bytes, { status: forceStatus ?? 200 });
  }
  const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
  if (!match) {
    return new Response(null, { status: 416 });
  }
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), total - 1);
  if (start > end || start >= total) {
    return new Response(null, { status: 416 });
  }
  return new Response(bytes.subarray(start, end + 1), {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end}/${total}` },
  });
}

test("Stage 4.9 (5) [Unit Test]: Time-bounded Storage inspection succeeds for PDF, XLS, and >65KB XLSX via Range reads and bounded download fallback", async () => {
  const pdfPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.pdf`;
  const xlsPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xls`;
  const largeXlsxBytes = buildStoreZip([
    { name: "[Content_Types].xml", content: "<Types/>" },
    { name: "xl/workbook.xml", content: "<workbook/>" },
    { name: "xl/worksheets/sheet1.xml", content: "A".repeat(75_500) },
  ]);
  assert.ok(largeXlsxBytes.byteLength > 65_557);
  const xlsxPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_2}.xlsx`;

  // 1. Successful PDF inspection
  const pdfInspection = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: pdfPath },
    {
      info: async () => ({
        data: { size: VALID_PDF_BYTES.byteLength, contentType: PDF_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: "https://storage.example/signed-pdf?token=secret" },
        error: null,
      }),
      download: async () => {
        throw new Error("download fallback should not run for valid PDF range");
      },
      fetch: async (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        return createSliceResponse(VALID_PDF_BYTES, range);
      },
    },
  );
  assert.equal(pdfInspection.exists, true);
  assert.equal(pdfInspection.error, null);
  assert.equal(pdfInspection.timedOut, undefined);
  assert.deepEqual(pdfInspection.headerBytes, VALID_PDF_BYTES.slice(0, 16));

  // 2. Successful XLS inspection
  const xlsInspection = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsPath },
    {
      info: async () => ({
        data: { size: VALID_XLS_BYTES.byteLength, contentType: XLS_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: "https://storage.example/signed-xls?token=secret" },
        error: null,
      }),
      download: async () => {
        throw new Error("download fallback should not run for valid XLS range");
      },
      fetch: async (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        return createSliceResponse(VALID_XLS_BYTES, range);
      },
    },
  );
  assert.equal(xlsInspection.exists, true);
  assert.equal(xlsInspection.error, null);
  assert.deepEqual(xlsInspection.headerBytes, VALID_XLS_BYTES);

  // 3a. Successful >65KB XLSX inspection via Range EOCD/Central Directory (without download fallback)
  let rangeCallCount = 0;
  const xlsxRangeInspection = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: "https://storage.example/signed-xlsx?token=secret" },
        error: null,
      }),
      download: async () => {
        throw new Error("download fallback should not run when Range succeeds");
      },
      fetch: async (_url, init) => {
        rangeCallCount += 1;
        assert.ok(init?.signal instanceof AbortSignal);
        const range = new Headers(init?.headers).get("range");
        return createSliceResponse(largeXlsxBytes, range);
      },
    },
  );
  assert.equal(xlsxRangeInspection.exists, true);
  assert.equal(xlsxRangeInspection.error, null);
  assert.equal(rangeCallCount, 2);
  assert.ok(xlsxRangeInspection.ooxmlEntries?.includes("[Content_Types].xml"));
  assert.ok(xlsxRangeInspection.ooxmlEntries?.includes("xl/workbook.xml"));

  // 3b. Successful XLSX inspection via bounded download() fallback (passes AbortSignal) when Range returns 501
  let fallbackSignalSeen = false;
  const xlsxFallbackInspection = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: "https://storage.example/signed-xlsx?token=secret" },
        error: null,
      }),
      fetch: async () => new Response(null, { status: 501 }),
      download: async (_objectPath, _opts, parameters) => {
        fallbackSignalSeen = parameters.signal instanceof AbortSignal;
        return {
          data: new Blob([largeXlsxBytes], { type: XLSX_DOCUMENT_MIME }),
          error: null,
        };
      },
    },
  );
  assert.equal(fallbackSignalSeen, true);
  assert.equal(xlsxFallbackInspection.exists, true);
  assert.equal(xlsxFallbackInspection.error, null);
  assert.ok(xlsxFallbackInspection.ooxmlEntries?.includes("xl/workbook.xml"));
});

test("Stage 4.9 (6) [Unit Test]: Signed-URL fetch timeout, stalled response-body read timeout, and aborted request cleanup cancel streams cleanly without hanging or leaking signed URLs", async () => {
  const xlsxPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`;
  const secretUrl = "https://storage.example/object?token=top-secret-signed-token";

  // 4. Signed-URL fetch() timeout aborts signal, does not leak signedUrl, and skips slow download fallback
  let fetchAborted = false;
  let fallbackCalledOnTimeout = false;
  const fetchTimeoutInspection = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      timeouts: { metadataMs: 200, fetchMs: 25, readMs: 50, downloadMs: 50, overallMs: 400 },
      info: async () => ({
        data: { size: VALID_XLSX_BYTES.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: secretUrl },
        error: null,
      }),
      download: async () => {
        fallbackCalledOnTimeout = true;
        return { data: null, error: { message: "should not run" } };
      },
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              fetchAborted = true;
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        }),
    },
  );
  assert.equal(fetchAborted, true);
  assert.equal(fallbackCalledOnTimeout, false);
  assert.equal(fetchTimeoutInspection.exists, true);
  assert.equal(fetchTimeoutInspection.headerBytes, null);
  assert.equal(fetchTimeoutInspection.timedOut, true);
  assert.match(fetchTimeoutInspection.error ?? "", /timed out/i);
  assert.equal((fetchTimeoutInspection.error ?? "").includes("top-secret-signed-token"), false);

  // 5. Response-body read timeout cancels stalled reader, aborts controller, and rejects with StorageRequestTimeoutError
  let stalledReaderCancelled = false;
  const stalledBodyController = new AbortController();
  const stalledStream = new ReadableStream({
    pull() {
      return new Promise(() => {
        // Intentionally never resolves to simulate hung CDN chunk transfer
      });
    },
    cancel() {
      stalledReaderCancelled = true;
    },
  });
  const stalledResponse = new Response(stalledStream, { status: 206 });

  await assert.rejects(
    () =>
      readLeadingBytesBounded(stalledResponse, 16, {
        timeoutMs: 25,
        abortController: stalledBodyController,
      }),
    (err) => err instanceof StorageRequestTimeoutError,
  );
  assert.equal(stalledReaderCancelled, true);
  assert.equal(stalledBodyController.signal.aborted, true);

  // 6. Aborted request cleanup cancels reader & rejects fetchWithTimeout immediately
  const externalController = new AbortController();
  let abortReaderCancelled = false;
  const hangingAbortStream = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      abortReaderCancelled = true;
    },
  });
  setTimeout(() => externalController.abort(new Error("caller aborted")), 15);
  await assert.rejects(
    () =>
      readLeadingBytesBounded(new Response(hangingAbortStream, { status: 206 }), 64, {
        timeoutMs: 500,
        signal: externalController.signal,
      }),
    /caller aborted/i,
  );
  assert.equal(abortReaderCancelled, true);

  await assert.rejects(
    () =>
      fetchWithTimeout(secretUrl, {
        timeoutMs: 20,
        fetchImpl: (_u, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      }),
    (err) =>
      err instanceof StorageRequestTimeoutError &&
      !err.message.includes("top-secret-signed-token"),
  );
});

test("Stage 4.9 (7) [Unit Test]: Finalisation cleans up single object on invalid XLSX, inspection failure/timeout, DB failure, reports cleanup failure, and preserves active doc on replace failure", async () => {
  const superAdmin = {
    userId: ADMIN_ID,
    email: "admin@virtuoso.example",
    role: "super_admin",
    isActive: true,
  };

  const activeOldPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`;
  const storageObjects = new Map([
    [
      activeOldPath,
      {
        sizeBytes: VALID_XLSX_BYTES.byteLength,
        contentType: XLSX_DOCUMENT_MIME,
        bytes: VALID_XLSX_BYTES,
      },
    ],
  ]);
  const documents = new Map([
    [
      DOC_XLSX_ID,
      makeDocRow({
        id: DOC_XLSX_ID,
        storage_object_path: activeOldPath,
      }),
    ],
  ]);
  const removedPaths = [];
  const loggedErrors = [];
  let insertCalled = false;
  let replaceCalled = false;
  let removeOverride = null;
  let insertOverride = null;
  let replaceOverride = null;
  let inspectOverride = null;

  const deps = {
    generateUuid: () => OBJECT_UUID_2,
    nowIso: () => DB_NOW_ISO,
    onError(context, detail) {
      loggedErrors.push({ context, detail });
    },
    async findRoundForEvent() {
      return {
        round: { id: ROUND_ID, event_id: EVENT_ID, round_number: 1, name: "Round 1" },
        error: null,
      };
    },
    async findActiveDocument(_e, _r, docId) {
      const row = documents.get(docId);
      return { document: row && row.status === "active" ? { ...row } : null, error: null };
    },
    async isStoragePathRegistered(storageObjectPath) {
      for (const row of documents.values()) {
        if (row.storage_object_path === storageObjectPath) {
          return { exists: true, error: null };
        }
      }
      return { exists: false, error: null };
    },
    async createSignedUpload({ objectPath }) {
      return { ok: true, path: objectPath, token: "token-1" };
    },
    async inspectUploadedObject({ objectPath }) {
      if (inspectOverride) return inspectOverride(objectPath);
      const entry = storageObjects.get(objectPath);
      if (!entry) {
        return {
          exists: false,
          sizeBytes: null,
          contentType: null,
          headerBytes: null,
          ooxmlEntries: null,
          error: null,
        };
      }
      return {
        exists: true,
        sizeBytes: entry.sizeBytes,
        contentType: entry.contentType,
        headerBytes: entry.bytes.slice(0, 16),
        ooxmlEntries: entry.ooxmlEntries ?? null,
        error: null,
      };
    },
    async uploadStorageObject() {
      return { ok: false, error: "disabled" };
    },
    async removeStorageObject({ objectPath }) {
      removedPaths.push(objectPath);
      if (removeOverride) return removeOverride(objectPath);
      storageObjects.delete(objectPath);
      return { ok: true };
    },
    async insertDocumentMetadata(params) {
      insertCalled = true;
      if (insertOverride) return insertOverride(params);
      const row = makeDocRow({
        id: params.id,
        title: params.title,
        original_filename: params.originalFilename,
        storage_object_path: params.storageObjectPath,
        mime_type: params.mimeType,
        file_size_bytes: params.fileSizeBytes,
      });
      documents.set(row.id, row);
      return { document: row, error: null };
    },
    async updateDocumentTitle() {
      return { document: null, error: "unused" };
    },
    async replaceDocumentMetadata(params) {
      replaceCalled = true;
      if (replaceOverride) return replaceOverride(params);
      const updated = {
        ...documents.get(params.documentId),
        storage_object_path: params.newStorageObjectPath,
        original_filename: params.originalFilename,
        file_size_bytes: params.fileSizeBytes,
      };
      documents.set(params.documentId, updated);
      return { document: updated, error: null };
    },
    async archiveDocumentMetadata() {
      return { document: null, error: "unused" };
    },
    async recordAudit() {
      return { ok: true };
    },
  };

  // 7. Invalid XLSX structure (ZIP without xl/workbook.xml) deletes only that upload and never inserts DB row
  const invalidXlsxPath = `${EVENT_ID}/${ROUND_ID}/12121212-1212-4121-8121-121212121212.xlsx`;
  storageObjects.set(invalidXlsxPath, {
    sizeBytes: NON_WORKBOOK_DOCX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: NON_WORKBOOK_DOCX_BYTES,
    ooxmlEntries: ["[Content_Types].xml", "word/document.xml"],
  });
  const invalidXlsxRes = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Disguised DOCX",
      originalFilename: "disguised.xlsx",
      storageObjectPath: invalidXlsxPath,
    },
    deps,
  );
  assert.equal(invalidXlsxRes.ok, false);
  assert.equal(insertCalled, false);
  assert.equal(storageObjects.has(invalidXlsxPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);

  // 8a. Failed Storage inspection due to timeout cleans up only that uploaded object
  const timedOutPath = `${EVENT_ID}/${ROUND_ID}/23232323-2323-4232-8232-232323232323.xlsx`;
  storageObjects.set(timedOutPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  inspectOverride = async () => ({
    exists: true,
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    headerBytes: null,
    ooxmlEntries: null,
    timedOut: true,
    error: "Storage request timed out after 4500ms.",
  });
  const timedOutRes = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Timed Out Workbook",
      originalFilename: "timeout.xlsx",
      storageObjectPath: timedOutPath,
    },
    deps,
  );
  assert.equal(timedOutRes.ok, false);
  assert.match(timedOutRes.message, /timed out/i);
  assert.equal(insertCalled, false);
  assert.equal(storageObjects.has(timedOutPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);

  // 8b. Inspection exception ALSO attempts single-object cleanup and does not leave silent orphan
  const threwPath = `${EVENT_ID}/${ROUND_ID}/34343434-3434-4343-8343-343434343434.xlsx`;
  storageObjects.set(threwPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  inspectOverride = async () => {
    throw new StorageRequestTimeoutError("Inspection aborted on timeout", 4000);
  };
  const threwRes = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Thrown Inspection",
      originalFilename: "thrown.xlsx",
      storageObjectPath: threwPath,
    },
    deps,
  );
  assert.equal(threwRes.ok, false);
  assert.match(threwRes.message, /timed out/i);
  assert.equal(storageObjects.has(threwPath), false);

  // 9 & 10. Failed DB insertion deletes single uploaded object, and cleanup failure is reported + logged
  inspectOverride = null;
  const dbFailPath = `${EVENT_ID}/${ROUND_ID}/45454545-4545-4454-8454-454545454545.xlsx`;
  storageObjects.set(dbFailPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
    ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
  });
  insertOverride = async () => ({ document: null, error: "db write timeout" });
  const dbFailCleanupOk = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "DB Failure",
      originalFilename: "dbfail.xlsx",
      storageObjectPath: dbFailPath,
    },
    deps,
  );
  assert.equal(dbFailCleanupOk.ok, false);
  assert.equal(storageObjects.has(dbFailPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);

  const orphanPath = `${EVENT_ID}/${ROUND_ID}/56565656-5656-4565-8565-565656565656.xlsx`;
  storageObjects.set(orphanPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
    ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
  });
  removeOverride = async () => ({ ok: false, error: "storage remove 503" });
  const dbFailOrphan = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "DB Failure Orphan",
      originalFilename: "orphan.xlsx",
      storageObjectPath: orphanPath,
    },
    deps,
  );
  assert.equal(dbFailOrphan.ok, false);
  assert.ok(dbFailOrphan.message.includes(orphanPath));
  assert.match(dbFailOrphan.message, /orphaned/i);
  assert.ok(loggedErrors.some((e) => e.detail.includes("storage remove 503")));

  // 11. Replacement failure (verification timeout AND DB update failure) preserves previous active document
  removeOverride = null;
  insertOverride = null;
  const replaceTimeoutPath = `${EVENT_ID}/${ROUND_ID}/67676767-6767-4676-8676-676767676767.xlsx`;
  storageObjects.set(replaceTimeoutPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  inspectOverride = async () => ({
    exists: true,
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    headerBytes: null,
    ooxmlEntries: null,
    timedOut: true,
    error: "Verification timed out",
  });
  const replaceTimeoutRes = await finalizeRoundDocumentReplacementWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "Timeout Replacement",
      originalFilename: "replace-timeout.xlsx",
      newStorageObjectPath: replaceTimeoutPath,
    },
    deps,
  );
  assert.equal(replaceTimeoutRes.ok, false);
  assert.match(replaceTimeoutRes.message, /timed out/i);
  assert.match(replaceTimeoutRes.message, /previous .* remains active/i);
  assert.equal(replaceCalled, false);
  assert.equal(storageObjects.has(replaceTimeoutPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);
  assert.equal(documents.get(DOC_XLSX_ID).storage_object_path, activeOldPath);

  inspectOverride = null;
  const replaceDbFailPath = `${EVENT_ID}/${ROUND_ID}/78787878-7878-4787-8787-787878787878.xlsx`;
  storageObjects.set(replaceDbFailPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
    ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
  });
  replaceOverride = async () => ({ document: null, error: "update rejected" });
  const replaceDbFailRes = await finalizeRoundDocumentReplacementWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "DB Fail Replacement",
      originalFilename: "replace-dbfail.xlsx",
      newStorageObjectPath: replaceDbFailPath,
    },
    deps,
  );
  assert.equal(replaceDbFailRes.ok, false);
  assert.match(replaceDbFailRes.message, /previous .* remains active/i);
  assert.equal(storageObjects.has(replaceDbFailPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);
  assert.equal(removedPaths.includes(activeOldPath), false);
  assert.equal(documents.get(DOC_XLSX_ID).storage_object_path, activeOldPath);
});

test("Stage 4.9 (8) [Unit Test]: Upload and replacement UI controllers clear loading stage and display error feedback on failed or thrown finalisation", async () => {
  const sampleXlsx = new File([VALID_XLSX_BYTES], "Round1.xlsx", {
    type: XLSX_DOCUMENT_MIME,
  });

  // 12. Upload UI stage reset & error feedback after thrown finalisation timeout and failed finalisation
  const uploadStages = [];
  let uploadFeedback = null;
  let uploadSuccessCalls = 0;

  await executeRoundDocumentUploadUiFlow({
    runUpload: () =>
      runDirectDocumentUploadFlowWithDeps(
        { title: "Round 1 Model", file: sampleXlsx },
        {
          onStageChange: (stage) => uploadStages.push(stage),
          requestIntent: async () => ({
            ok: true,
            message: "ok",
            storageObjectPath: `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`,
            token: "signed-token",
          }),
          uploadToSignedUrl: async () => ({ error: null }),
          finalizeUpload: async () => {
            throw new Error("Server action request timed out (504)");
          },
        },
      ),
    isMounted: () => true,
    setStage: (stage) => uploadStages.push(stage),
    setFeedback: (res) => {
      uploadFeedback = res;
    },
    onSuccess: () => {
      uploadSuccessCalls += 1;
    },
    timeoutErrorMessage:
      "Document verification and saving timed out. No document was attached; please try again.",
    unexpectedErrorMessage:
      "Document verification and saving failed unexpectedly. No document was attached; please try again.",
  });

  assert.deepEqual(uploadStages, [
    "requesting_permission",
    "uploading_storage",
    "finalising",
    null,
  ]);
  assert.equal(uploadSuccessCalls, 0);
  assert.equal(uploadFeedback?.ok, false);
  assert.match(uploadFeedback?.message ?? "", /timed out/i);

  // Also test unexpected direct rejection escaping runUpload (e.g. client wrapper transport rejection)
  const directThrowStages = ["finalising"];
  let directThrowFeedback = null;
  await executeRoundDocumentUploadUiFlow({
    runUpload: async () => {
      throw new Error("Network connection reset");
    },
    isMounted: () => true,
    setStage: (stage) => directThrowStages.push(stage),
    setFeedback: (res) => {
      directThrowFeedback = res;
    },
    onSuccess: () => {
      uploadSuccessCalls += 1;
    },
    timeoutErrorMessage: "timeout",
    unexpectedErrorMessage:
      "Document verification and saving failed unexpectedly. No document was attached; please try again.",
  });
  assert.equal(directThrowStages.at(-1), null);
  assert.equal(directThrowFeedback?.ok, false);
  assert.match(directThrowFeedback?.message ?? "", /failed unexpectedly/i);
  assert.equal(uploadSuccessCalls, 0);

  // 13. Replacement UI stage reset & error feedback after failed/thrown finalisation
  const replaceStages = [];
  let replaceFeedback = null;
  let replaceSuccessCalls = 0;

  await executeRoundDocumentUploadUiFlow({
    runUpload: () =>
      runDirectDocumentUploadFlowWithDeps(
        { title: "Updated Model", file: sampleXlsx },
        {
          onStageChange: (stage) => replaceStages.push(stage),
          requestIntent: async () => ({
            ok: true,
            message: "ok",
            storageObjectPath: `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_2}.xlsx`,
            token: "signed-token",
          }),
          uploadToSignedUrl: async () => ({ error: null }),
          finalizeUpload: async () => ({
            ok: false,
            documentId: DOC_XLSX_ID,
            message:
              "Document verification timed out while inspecting the uploaded .xlsx workbook in private storage. The document was not saved; please try uploading again. The previous .xlsx workbook remains active and unchanged.",
          }),
        },
      ),
    isMounted: () => true,
    setStage: (stage) => replaceStages.push(stage),
    setFeedback: (res) => {
      replaceFeedback = res;
    },
    onSuccess: () => {
      replaceSuccessCalls += 1;
    },
    timeoutErrorMessage:
      "Replacement verification and saving timed out. The existing document remains active; please try again.",
    unexpectedErrorMessage:
      "Replacement verification and saving failed unexpectedly. The existing document remains active; please try again.",
  });

  assert.deepEqual(replaceStages, [
    "requesting_permission",
    "uploading_storage",
    "finalising",
    null,
  ]);
  assert.equal(replaceSuccessCalls, 0);
  assert.equal(replaceFeedback?.ok, false);
  assert.match(replaceFeedback?.message ?? "", /remains active/i);

  const replaceThrowStages = ["finalising"];
  let replaceThrowFeedback = null;
  await executeRoundDocumentUploadUiFlow({
    runUpload: async () => {
      throw new Error("Gateway timeout 504");
    },
    isMounted: () => true,
    setStage: (stage) => replaceThrowStages.push(stage),
    setFeedback: (res) => {
      replaceThrowFeedback = res;
    },
    onSuccess: () => {
      replaceSuccessCalls += 1;
    },
    timeoutErrorMessage:
      "Replacement verification and saving timed out. The existing document remains active; please try again.",
    unexpectedErrorMessage:
      "Replacement verification and saving failed unexpectedly. The existing document remains active; please try again.",
  });
  assert.equal(replaceThrowStages.at(-1), null);
  assert.equal(replaceThrowFeedback?.ok, false);
  assert.match(replaceThrowFeedback?.message ?? "", /timed out.*remains active/i);
  assert.equal(replaceSuccessCalls, 0);
});

test("Stage 4.9 (9) [Regression Test]: Overall inspection deadline aborts active header Range, XLSX tail/CD, and fallback download operations and composes Request signals cleanly", async () => {
  const xlsxPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`;
  const secretUrl = "https://storage.example/signed-xlsx?token=secret-token";
  const largeXlsxBytes = buildStoreZip([
    { name: "[Content_Types].xml", content: "<Types/>" },
    { name: "xl/workbook.xml", content: "<workbook/>" },
    { name: "xl/worksheets/sheet1.xml", content: "B".repeat(75_500) },
  ]);

  // A. Overall deadline expires during header Range request (fetchTimeoutMs >> overallMs)
  let headerFetchAborted = false;
  let fallbackCalledAfterHeaderDeadline = false;
  const headerOverallTimeout = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      timeouts: {
        metadataMs: 500,
        fetchMs: 5_000,
        readMs: 5_000,
        downloadMs: 5_000,
        overallMs: 35,
      },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: secretUrl },
        error: null,
      }),
      download: async () => {
        fallbackCalledAfterHeaderDeadline = true;
        return { data: null, error: { message: "should not run" } };
      },
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              headerFetchAborted = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        }),
    },
  );
  assert.equal(headerFetchAborted, true);
  assert.equal(fallbackCalledAfterHeaderDeadline, false);
  assert.equal(headerOverallTimeout.timedOut, true);
  assert.equal(headerOverallTimeout.headerBytes, null);

  // B. Overall deadline expires during XLSX tail / Central Directory inspection (both tail fetch and stalled CD stream)
  let tailAborted = false;
  const tailOverallTimeout = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      timeouts: {
        metadataMs: 500,
        fetchMs: 5_000,
        readMs: 5_000,
        downloadMs: 5_000,
        overallMs: 40,
      },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: secretUrl },
        error: null,
      }),
      download: async () => ({ data: null, error: { message: "should not run" } }),
      fetch: (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-15") {
          return Promise.resolve(createSliceResponse(largeXlsxBytes, range));
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              tailAborted = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      },
    },
  );
  assert.equal(tailAborted, true);
  assert.equal(tailOverallTimeout.timedOut, true);
  assert.equal(tailOverallTimeout.ooxmlEntries, null);

  // Also test overall deadline expiring inside stalled Central Directory stream read
  let cdStreamCancelled = false;
  const cdOverallTimeout = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      timeouts: {
        metadataMs: 500,
        fetchMs: 5_000,
        readMs: 5_000,
        downloadMs: 5_000,
        overallMs: 50,
      },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: { signedUrl: secretUrl },
        error: null,
      }),
      download: async () => ({ data: null, error: { message: "should not run" } }),
      fetch: (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-15") {
          return Promise.resolve(createSliceResponse(largeXlsxBytes, range));
        }
        const hangingTailStream = new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            cdStreamCancelled = true;
          },
        });
        return Promise.resolve(new Response(hangingTailStream, { status: 206 }));
      },
    },
  );
  assert.equal(cdStreamCancelled, true);
  assert.equal(cdOverallTimeout.timedOut, true);

  // C. Overall deadline expires during fallback download() and aborts download signal
  let downloadAborted = false;
  const downloadOverallTimeout = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath },
    {
      timeouts: {
        metadataMs: 500,
        fetchMs: 5_000,
        readMs: 5_000,
        downloadMs: 5_000,
        overallMs: 40,
      },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({
        data: null,
        error: { message: "signed url unavailable" },
      }),
      fetch: async () => new Response(null, { status: 501 }),
      download: (_path, _opts, parameters) =>
        new Promise((_resolve, reject) => {
          parameters.signal?.addEventListener(
            "abort",
            () => {
              downloadAborted = true;
              reject(parameters.signal?.reason);
            },
            { once: true },
          );
        }),
    },
  );
  assert.equal(downloadAborted, true);
  assert.equal(downloadOverallTimeout.timedOut, true);
  assert.equal(downloadOverallTimeout.headerBytes, null);

  // D. Abort signal propagation into nested hooks while active (info, createSignedUrl, fetchHeaderRange, stream reads)
  let inFlightInfoAborted = false;
  const infoAbortCtrl = new AbortController();
  setTimeout(() => infoAbortCtrl.abort(new Error("caller cancelled during info")), 15);
  const infoAbortResult = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath, signal: infoAbortCtrl.signal },
    {
      timeouts: { overallMs: 5_000, metadataMs: 5_000 },
      info: (_p, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              inFlightInfoAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      createSignedUrl: async () => ({ data: { signedUrl: secretUrl }, error: null }),
      download: async () => ({ data: null, error: { message: "unused" } }),
      fetch: async () => new Response(null, { status: 500 }),
    },
  );
  assert.equal(inFlightInfoAborted, true);
  assert.match(infoAbortResult.error ?? "", /caller cancelled during info/i);

  let inFlightSignedUrlAborted = false;
  const signedUrlAbortCtrl = new AbortController();
  setTimeout(
    () => signedUrlAbortCtrl.abort(new Error("caller cancelled during signedUrl")),
    15,
  );
  const signedUrlAbortResult = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath, signal: signedUrlAbortCtrl.signal },
    {
      timeouts: { overallMs: 5_000, metadataMs: 5_000 },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: (_p, _ttl, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              inFlightSignedUrlAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      download: async () => ({ data: null, error: { message: "should not run" } }),
      fetch: async () => new Response(null, { status: 500 }),
    },
  );
  assert.equal(inFlightSignedUrlAborted, true);
  assert.match(signedUrlAbortResult.error ?? "", /caller cancelled during signedUrl/i);

  let inFlightHeaderRangeAborted = false;
  const headerRangeAbortCtrl = new AbortController();
  setTimeout(
    () => headerRangeAbortCtrl.abort(new Error("caller cancelled during headerRange")),
    15,
  );
  const headerRangeAbortResult = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath, signal: headerRangeAbortCtrl.signal },
    {
      timeouts: { overallMs: 5_000, fetchMs: 5_000 },
      info: async () => ({
        data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
        error: null,
      }),
      createSignedUrl: async () => ({ data: { signedUrl: secretUrl }, error: null }),
      fetchHeaderRange: ({ signal }) =>
        new Promise((_resolve, reject) => {
          assert.ok(signal instanceof AbortSignal);
          signal.addEventListener(
            "abort",
            () => {
              inFlightHeaderRangeAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      download: async () => ({ data: null, error: { message: "should not run" } }),
      fetch: async () => new Response(null, { status: 500 }),
    },
  );
  assert.equal(inFlightHeaderRangeAborted, true);
  assert.match(
    headerRangeAbortResult.error ?? "",
    /caller cancelled during headerRange/i,
  );

  let nestedStreamCancelled = false;
  let observedFetchHeaderSignal = null;
  const callerAbortController = new AbortController();
  setTimeout(() => callerAbortController.abort(new Error("caller cancelled inspection")), 25);

  const nestedAbortResult = await inspectUploadedCompetitionDocumentObjectWithDeps(
    { objectPath: xlsxPath, signal: callerAbortController.signal },
    {
      timeouts: { overallMs: 5_000 },
      info: async (_p, signal) => {
        assert.ok(signal instanceof AbortSignal);
        return {
          data: { size: largeXlsxBytes.byteLength, contentType: XLSX_DOCUMENT_MIME },
          error: null,
        };
      },
      createSignedUrl: async (_p, _ttl, signal) => {
        assert.ok(signal instanceof AbortSignal);
        return { data: { signedUrl: secretUrl }, error: null };
      },
      fetchHeaderRange: async ({ signal }) => {
        observedFetchHeaderSignal = signal ?? null;
        return largeXlsxBytes.slice(0, 16);
      },
      download: async () => ({ data: null, error: { message: "should not run" } }),
      fetch: (_url, init) => {
        assert.ok(init?.signal instanceof AbortSignal);
        const hangingStream = new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            nestedStreamCancelled = true;
          },
        });
        return Promise.resolve(new Response(hangingStream, { status: 206 }));
      },
    },
  );
  assert.equal(observedFetchHeaderSignal?.aborted, true);
  assert.equal(nestedStreamCancelled, true);
  assert.equal(nestedAbortResult.headerBytes, null);
  assert.match(nestedAbortResult.error ?? "", /caller cancelled inspection/i);

  // E. createTimedStorageFetch preserves Request properties and composes Request.signal + parentSignal + timeout
  const reqAbortController = new AbortController();
  const parentAbortController = new AbortController();
  let capturedReqMeta = null;

  const timedFetchFromReqSignal = createTimedStorageFetch(5_000, {
    signal: parentAbortController.signal,
    fetchImpl: async (url, init) => {
      capturedReqMeta = {
        url: String(url),
        method: init?.method,
        headerVal: new Headers(init?.headers).get("x-test-header"),
        hasSignal: init?.signal instanceof AbortSignal,
      };
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      });
    },
  });

  const originalReq = new Request("https://storage.example/storage/v1/object/info", {
    method: "POST",
    headers: { "x-test-header": "preserved-value" },
    body: JSON.stringify({ ok: true }),
    signal: reqAbortController.signal,
  });

  setTimeout(() => reqAbortController.abort(new Error("original request aborted")), 15);
  await assert.rejects(
    () => timedFetchFromReqSignal(originalReq),
    /original request aborted/i,
  );
  assert.equal(capturedReqMeta?.method, "POST");
  assert.equal(capturedReqMeta?.headerVal, "preserved-value");
  assert.equal(capturedReqMeta?.hasSignal, true);

  // Also verify parentSignal aborts Request even when original Request.signal did not fire
  const unAbortedReq = new Request("https://storage.example/storage/v1/object/info", {
    method: "GET",
    signal: new AbortController().signal,
  });
  setTimeout(() => parentAbortController.abort(new Error("parent overall deadline aborted")), 15);
  await assert.rejects(
    () => timedFetchFromReqSignal(unAbortedReq),
    /parent overall deadline aborted/i,
  );
});

test("Stage 4.9 (10) [Regression Test]: Rejects exists:true with error/timedOut before accepting fields, resolves client MIME consistently, cleans only new upload, and preserves replacement & duplicate-conflict safety", async () => {
  const superAdmin = {
    userId: ADMIN_ID,
    email: "admin@virtuoso.example",
    role: "super_admin",
    isActive: true,
  };

  const activeOldPath = `${EVENT_ID}/${ROUND_ID}/${OBJECT_UUID_1}.xlsx`;
  const storageObjects = new Map([
    [
      activeOldPath,
      {
        sizeBytes: VALID_XLSX_BYTES.byteLength,
        contentType: XLSX_DOCUMENT_MIME,
        bytes: VALID_XLSX_BYTES,
      },
    ],
  ]);
  const documents = new Map([
    [
      DOC_XLSX_ID,
      makeDocRow({
        id: DOC_XLSX_ID,
        storage_object_path: activeOldPath,
      }),
    ],
  ]);
  const removedPaths = [];
  let inspectResultOverride = null;
  let forceConflictOnInsert = false;
  let forceFailReplace = false;

  const deps = {
    generateUuid: () => OBJECT_UUID_2,
    nowIso: () => DB_NOW_ISO,
    async findRoundForEvent() {
      return {
        round: { id: ROUND_ID, event_id: EVENT_ID, round_number: 1, name: "Round 1" },
        error: null,
      };
    },
    async findActiveDocument(_e, _r, docId) {
      const row = documents.get(docId);
      return { document: row && row.status === "active" ? { ...row } : null, error: null };
    },
    async isStoragePathRegistered(storageObjectPath) {
      for (const row of documents.values()) {
        if (row.storage_object_path === storageObjectPath) {
          return { exists: true, error: null };
        }
      }
      return { exists: false, error: null };
    },
    async createSignedUpload({ objectPath }) {
      return { ok: true, path: objectPath, token: "token-reg" };
    },
    async inspectUploadedObject({ objectPath }) {
      if (inspectResultOverride) return inspectResultOverride(objectPath);
      const entry = storageObjects.get(objectPath);
      return entry
        ? {
            exists: true,
            sizeBytes: entry.sizeBytes,
            contentType: entry.contentType,
            headerBytes: entry.bytes.slice(0, 16),
            ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
            error: null,
          }
        : {
            exists: false,
            sizeBytes: null,
            contentType: null,
            headerBytes: null,
            ooxmlEntries: null,
            error: null,
          };
    },
    async uploadStorageObject() {
      return { ok: false, error: "disabled" };
    },
    async removeStorageObject({ objectPath }) {
      removedPaths.push(objectPath);
      storageObjects.delete(objectPath);
      return { ok: true };
    },
    async insertDocumentMetadata(params) {
      if (forceConflictOnInsert) {
        return { document: null, error: "duplicate key", isConflict: true };
      }
      const row = makeDocRow({
        id: params.id,
        storage_object_path: params.storageObjectPath,
        mime_type: params.mimeType,
        file_size_bytes: params.fileSizeBytes,
      });
      documents.set(row.id, row);
      return { document: row, error: null };
    },
    async updateDocumentTitle() {
      return { document: null, error: "unused" };
    },
    async replaceDocumentMetadata(params) {
      if (forceFailReplace) {
        return { document: null, error: "db replace failed" };
      }
      const updated = {
        ...documents.get(params.documentId),
        storage_object_path: params.newStorageObjectPath,
      };
      documents.set(params.documentId, updated);
      return { document: updated, error: null };
    },
    async archiveDocumentMetadata() {
      return { document: null, error: "unused" };
    },
    async recordAudit() {
      return { ok: true };
    },
  };

  // 1. exists:true WITH error (even when size/MIME/headerBytes/ooxmlEntries look valid!) is rejected and cleans only new upload
  const newPathWithError = `${EVENT_ID}/${ROUND_ID}/89898989-8989-4898-8989-898989898989.xlsx`;
  storageObjects.set(newPathWithError, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  inspectResultOverride = async () => ({
    exists: true,
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    headerBytes: VALID_XLSX_BYTES.slice(0, 16),
    ooxmlEntries: ["[Content_Types].xml", "xl/workbook.xml"],
    error: "Upstream storage stream truncated",
  });
  const errWithExistsTrue = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Error Despite Exists",
      originalFilename: "err.xlsx",
      storageObjectPath: newPathWithError,
    },
    deps,
  );
  assert.equal(errWithExistsTrue.ok, false);
  assert.match(errWithExistsTrue.message, /Upstream storage stream truncated/);
  assert.equal(storageObjects.has(newPathWithError), false);
  assert.equal(storageObjects.has(activeOldPath), true);
  assert.deepEqual(removedPaths, [newPathWithError]);

  // 2. exists:true WITH timedOut:true (even when size/MIME are null) returns timeout failure, not size failure
  const newPathWithTimeout = `${EVENT_ID}/${ROUND_ID}/90909090-9090-4909-8909-909090909090.xlsx`;
  storageObjects.set(newPathWithTimeout, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  inspectResultOverride = async () => ({
    exists: true,
    sizeBytes: null,
    contentType: null,
    headerBytes: null,
    ooxmlEntries: null,
    timedOut: true,
    error: null,
  });
  const timedOutWithNullFields = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Timeout Null Size",
      originalFilename: "timeout-null.xlsx",
      storageObjectPath: newPathWithTimeout,
    },
    deps,
  );
  assert.equal(timedOutWithNullFields.ok, false);
  assert.match(timedOutWithNullFields.message, /timed out/i);
  assert.equal(storageObjects.has(newPathWithTimeout), false);
  assert.equal(storageObjects.has(activeOldPath), true);

  // 3. Empty browser MIME uses the SAME extension-derived MIME for both requestIntent and uploadToSignedUrl
  const emptyMimeXlsx = new File([VALID_XLSX_BYTES], "Workbook.xlsx", { type: "" });
  assert.equal(resolveUploadMimeType(emptyMimeXlsx), XLSX_DOCUMENT_MIME);
  let capturedIntentMime = null;
  let capturedSignedUploadMime = null;
  const emptyMimeFlow = await runDirectDocumentUploadFlowWithDeps(
    { title: "Empty Browser MIME", file: emptyMimeXlsx },
    {
      async requestIntent(p) {
        capturedIntentMime = p.mimeType;
        return createRoundDocumentUploadIntentWithDeps(
          { actor: superAdmin, eventId: EVENT_ID, roundId: ROUND_ID, ...p },
          deps,
        );
      },
      async uploadToSignedUrl(_path, _token, _file, options) {
        capturedSignedUploadMime = options.contentType;
        return { error: null };
      },
      async finalizeUpload() {
        return { ok: true, message: "ok" };
      },
    },
  );
  assert.equal(emptyMimeFlow.ok, true);
  assert.equal(capturedIntentMime, XLSX_DOCUMENT_MIME);
  assert.equal(capturedSignedUploadMime, XLSX_DOCUMENT_MIME);

  // 4. Unsupported non-empty MIME is NOT overridden and remains rejected by server validation
  const badBrowserMimeXlsx = new File([VALID_XLSX_BYTES], "Workbook.xlsx", {
    type: "text/plain",
  });
  assert.equal(resolveUploadMimeType(badBrowserMimeXlsx), "text/plain");
  let uploadCalledForBadMime = false;
  const rejectedBadMime = await runDirectDocumentUploadFlowWithDeps(
    { title: "Bad Browser MIME", file: badBrowserMimeXlsx },
    {
      async requestIntent(p) {
        assert.equal(p.mimeType, "text/plain");
        return createRoundDocumentUploadIntentWithDeps(
          { actor: superAdmin, eventId: EVENT_ID, roundId: ROUND_ID, ...p },
          deps,
        );
      },
      async uploadToSignedUrl() {
        uploadCalledForBadMime = true;
        return { error: null };
      },
      async finalizeUpload() {
        return { ok: true, message: "ok" };
      },
    },
  );
  assert.equal(rejectedBadMime.ok, false);
  assert.equal(uploadCalledForBadMime, false);

  // 5. Failed replacement preserves old DB record and old Storage object
  inspectResultOverride = null;
  forceFailReplace = true;
  const replaceNewPath = `${EVENT_ID}/${ROUND_ID}/91919191-9191-4919-8919-919191919191.xlsx`;
  storageObjects.set(replaceNewPath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  const failedReplace = await finalizeRoundDocumentReplacementWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      documentId: DOC_XLSX_ID,
      title: "New Title Should Roll Back",
      originalFilename: "v2.xlsx",
      newStorageObjectPath: replaceNewPath,
    },
    deps,
  );
  assert.equal(failedReplace.ok, false);
  assert.equal(storageObjects.has(replaceNewPath), false);
  assert.equal(storageObjects.has(activeOldPath), true);
  assert.equal(documents.get(DOC_XLSX_ID).storage_object_path, activeOldPath);
  assert.equal(documents.get(DOC_XLSX_ID).title, "Financial Model Dataset");

  // 6. Existing duplicate-path conflict behaviour never deletes registered active Storage object
  const replayConflict = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Replay Registered Path",
      originalFilename: "Round_1_Model.xlsx",
      storageObjectPath: activeOldPath,
    },
    deps,
  );
  assert.equal(replayConflict.ok, false);
  assert.match(replayConflict.message, /already been registered/i);
  assert.equal(storageObjects.has(activeOldPath), true);

  forceConflictOnInsert = true;
  const racePath = `${EVENT_ID}/${ROUND_ID}/92929292-9292-4929-8929-929292929292.xlsx`;
  storageObjects.set(racePath, {
    sizeBytes: VALID_XLSX_BYTES.byteLength,
    contentType: XLSX_DOCUMENT_MIME,
    bytes: VALID_XLSX_BYTES,
  });
  const dbRaceConflict = await finalizeRoundDocumentUploadWithDeps(
    {
      actor: superAdmin,
      eventId: EVENT_ID,
      roundId: ROUND_ID,
      title: "Race Conflict",
      originalFilename: "race.xlsx",
      storageObjectPath: racePath,
    },
    deps,
  );
  assert.equal(dbRaceConflict.ok, false);
  assert.match(dbRaceConflict.message, /already been registered/i);
  assert.equal(storageObjects.has(racePath), true);
});
