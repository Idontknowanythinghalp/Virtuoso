import { validateUuid, type ValidationResult } from "@/lib/competition/validation";
import type { CompetitionDocumentKind } from "@/types/competition";

export const COMPETITION_DOCUMENTS_BUCKET = "competition-documents";
export const MAX_COMPETITION_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MiB

export const PDF_DOCUMENT_MIME = "application/pdf";
export const XLSX_DOCUMENT_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const XLS_DOCUMENT_MIME = "application/vnd.ms-excel";

/** Backwards-compatible alias for the PDF MIME type. */
export const ALLOWED_COMPETITION_DOCUMENT_MIME = PDF_DOCUMENT_MIME;

export const EXCEL_DOCUMENT_MIMES = [
  XLSX_DOCUMENT_MIME,
  XLS_DOCUMENT_MIME,
] as const;

export const ALLOWED_COMPETITION_DOCUMENT_MIMES = [
  PDF_DOCUMENT_MIME,
  XLSX_DOCUMENT_MIME,
  XLS_DOCUMENT_MIME,
] as const;

export type AllowedCompetitionDocumentMime =
  (typeof ALLOWED_COMPETITION_DOCUMENT_MIMES)[number];

export const PARTICIPANT_DOCUMENT_VIEW_TTL_SECONDS = 60;

export interface CompetitionDocumentFormatSpec {
  kind: CompetitionDocumentKind;
  extension: "pdf" | "xlsx" | "xls";
  mimeType: AllowedCompetitionDocumentMime;
  label: string;
  shortLabel: string;
  isExcel: boolean;
  isPdf: boolean;
}

const FORMAT_SPECS_BY_KIND: Record<
  CompetitionDocumentKind,
  CompetitionDocumentFormatSpec
> = {
  pdf: {
    kind: "pdf",
    extension: "pdf",
    mimeType: PDF_DOCUMENT_MIME,
    label: "PDF Document (.pdf)",
    shortLabel: "PDF",
    isExcel: false,
    isPdf: true,
  },
  xlsx: {
    kind: "xlsx",
    extension: "xlsx",
    mimeType: XLSX_DOCUMENT_MIME,
    label: "Excel Workbook (.xlsx)",
    shortLabel: "Excel (.xlsx)",
    isExcel: true,
    isPdf: false,
  },
  xls: {
    kind: "xls",
    extension: "xls",
    mimeType: XLS_DOCUMENT_MIME,
    label: "Excel 97–2003 Workbook (.xls)",
    shortLabel: "Excel (.xls)",
    isExcel: true,
    isPdf: false,
  },
};

const FORMAT_SPECS_BY_MIME: Record<string, CompetitionDocumentFormatSpec> = {
  [PDF_DOCUMENT_MIME]: FORMAT_SPECS_BY_KIND.pdf,
  [XLSX_DOCUMENT_MIME]: FORMAT_SPECS_BY_KIND.xlsx,
  [XLS_DOCUMENT_MIME]: FORMAT_SPECS_BY_KIND.xls,
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STRICT_STORAGE_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|xlsx|xls)$/;

const CONTROL_CHARS_REGEX = /[\u0000-\u001f\u007f]/;
const UNSAFE_DOWNLOAD_HEADER_CHARS_REGEX = /["';<>`\\\/\r\n\u0000-\u001f\u007f]/g;
const MAX_ZIP_CENTRAL_DIRECTORY_ENTRIES = 10_000;
const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_EOCD_MAX_SEARCH_BYTES = 65_557; // 22 + 65,535 max comment length

export function getCompetitionDocumentSpecByMime(
  mimeType: string | null | undefined,
): CompetitionDocumentFormatSpec | null {
  const normalized = (mimeType ?? "").trim().toLowerCase();
  return FORMAT_SPECS_BY_MIME[normalized] ?? null;
}

export function getCompetitionDocumentSpecByFilename(
  fileName: string | null | undefined,
): CompetitionDocumentFormatSpec | null {
  const normalized = (fileName ?? "").trim().toLowerCase();
  if (normalized.endsWith(".xlsx")) return FORMAT_SPECS_BY_KIND.xlsx;
  if (normalized.endsWith(".xls")) return FORMAT_SPECS_BY_KIND.xls;
  if (normalized.endsWith(".pdf")) return FORMAT_SPECS_BY_KIND.pdf;
  return null;
}

export function getCompetitionDocumentSpecByStoragePath(
  objectPath: string | null | undefined,
): CompetitionDocumentFormatSpec | null {
  const normalized = (objectPath ?? "").trim().toLowerCase();
  if (normalized.endsWith(".xlsx")) return FORMAT_SPECS_BY_KIND.xlsx;
  if (normalized.endsWith(".xls")) return FORMAT_SPECS_BY_KIND.xls;
  if (normalized.endsWith(".pdf")) return FORMAT_SPECS_BY_KIND.pdf;
  return null;
}

export function isSupportedCompetitionDocumentMime(
  mimeType: string | null | undefined,
): mimeType is AllowedCompetitionDocumentMime {
  return getCompetitionDocumentSpecByMime(mimeType) !== null;
}

export function isPdfCompetitionDocumentMime(
  mimeType: string | null | undefined,
): boolean {
  return (mimeType ?? "").trim().toLowerCase() === PDF_DOCUMENT_MIME;
}

export function isExcelCompetitionDocumentMime(
  mimeType: string | null | undefined,
): boolean {
  const normalized = (mimeType ?? "").trim().toLowerCase();
  return (
    normalized === XLSX_DOCUMENT_MIME || normalized === XLS_DOCUMENT_MIME
  );
}

export function getCompetitionDocumentFormatLabel(
  mimeType: string | null | undefined,
): string {
  return getCompetitionDocumentSpecByMime(mimeType)?.shortLabel ?? "Document";
}

export function validateDocumentTitle(
  rawTitle: string | null | undefined,
): ValidationResult<string> {
  const raw = rawTitle ?? "";
  if (CONTROL_CHARS_REGEX.test(raw)) {
    return {
      ok: false,
      error: "Document title contains invalid control characters.",
    };
  }

  const normalized = raw.trim().replace(/\s+/g, " ");
  if (normalized.length < 2 || normalized.length > 160) {
    return {
      ok: false,
      error: "Document title must be between 2 and 160 characters.",
    };
  }

  return { ok: true, value: normalized };
}

export function validateSafeDocumentFilename(
  rawFilename: string | null | undefined,
): ValidationResult<{ filename: string; spec: CompetitionDocumentFormatSpec }> {
  const raw = rawFilename ?? "";
  if (CONTROL_CHARS_REGEX.test(raw)) {
    return {
      ok: false,
      error: "Filename contains invalid control characters.",
    };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Select a supported PDF (.pdf) or Excel (.xlsx, .xls) file to upload.",
    };
  }

  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.startsWith(".")
  ) {
    return {
      ok: false,
      error:
        "Filename contains unsafe path characters. Rename the file and try again.",
    };
  }

  if (trimmed.length < 5 || trimmed.length > 255) {
    return {
      ok: false,
      error: "Filename must be between 5 and 255 characters.",
    };
  }

  const spec = getCompetitionDocumentSpecByFilename(trimmed);
  if (!spec) {
    return {
      ok: false,
      error: "Only PDF (.pdf) and Excel (.xlsx, .xls) files are allowed.",
    };
  }

  return {
    ok: true,
    value: {
      filename: trimmed,
      spec,
    },
  };
}

export function validateSafePdfFilename(
  rawFilename: string | null | undefined,
): ValidationResult<string> {
  const check = validateSafeDocumentFilename(rawFilename);
  if (!check.ok) {
    return check;
  }

  if (!check.value.spec.isPdf) {
    return {
      ok: false,
      error: "Only PDF files with a .pdf extension are allowed.",
    };
  }

  return { ok: true, value: check.value.filename };
}

/**
 * Produces a safe, deterministic filename for Content-Disposition attachment downloads.
 * Strips traversal patterns, path separators, control/header-breaking characters,
 * preserves legitimate Unicode characters, and enforces the authoritative extension.
 */
export function sanitizeDownloadFilename(
  rawFilename: string | null | undefined,
  expectedExtension: CompetitionDocumentKind,
): string {
  const ext = `.${expectedExtension}`;
  const raw = (rawFilename ?? "").trim();

  // Drop any directory prefix if an unexpected path ever appeared
  const leafOnly = raw.split(/[\\/]/).pop() ?? "";
  const withoutControls = leafOnly
    .replace(UNSAFE_DOWNLOAD_HEADER_CHARS_REGEX, "_")
    .replace(/\.{2,}/g, ".")
    .trim();

  // Strip known extension (case-insensitive) from base before re-attaching authoritative ext
  const strippedExt = withoutControls
    .replace(/\.(pdf|xlsx|xls)$/i, "")
    .replace(/^[.\s_-]+/, "")
    .replace(/[.\s]+$/, "")
    .replace(/\s+/g, " ");

  const safeBase = strippedExt.length > 0 ? strippedExt : "round-document";
  const maxBaseLength = Math.max(16, 180 - ext.length);
  const truncatedBase =
    safeBase.length > maxBaseLength
      ? safeBase.slice(0, maxBaseLength).trim() || "round-document"
      : safeBase;

  return `${truncatedBase}${ext}`;
}

export function validatePdfBufferHeader(
  bytes: Uint8Array | ArrayBuffer,
): ValidationResult<null> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 5) {
    return {
      ok: false,
      error: "Uploaded file is too small to be a valid PDF document.",
    };
  }

  // Standard PDF header signature: %PDF- (0x25 0x50 0x44 0x46 0x2D)
  if (
    view[0] !== 0x25 ||
    view[1] !== 0x50 ||
    view[2] !== 0x44 ||
    view[3] !== 0x46 ||
    view[4] !== 0x2d
  ) {
    return {
      ok: false,
      error: "File contents do not match a valid PDF document signature.",
    };
  }

  return { ok: true, value: null };
}

export function validateXlsOleBufferHeader(
  bytes: Uint8Array | ArrayBuffer,
): ValidationResult<null> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 8) {
    return {
      ok: false,
      error: "Uploaded file is too small to be a valid legacy Excel (.xls) workbook.",
    };
  }

  // OLE2 Compound Binary File signature: D0 CF 11 E0 A1 B1 1A E1
  const oleSignature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  for (let i = 0; i < oleSignature.length; i++) {
    if (view[i] !== oleSignature[i]) {
      return {
        ok: false,
        error:
          "File contents do not match a valid Excel (.xls) OLE Compound File signature.",
      };
    }
  }

  return { ok: true, value: null };
}

function readUint16LE(view: Uint8Array, offset: number): number {
  return view[offset] | (view[offset + 1] << 8);
}

function readUint32LE(view: Uint8Array, offset: number): number {
  return (
    (view[offset] |
      (view[offset + 1] << 8) |
      (view[offset + 2] << 16) |
      (view[offset + 3] << 24)) >>>
    0
  );
}

export function hasZipLocalHeaderSignature(
  bytes: Uint8Array | ArrayBuffer,
): boolean {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    view.byteLength >= 4 &&
    view[0] === 0x50 &&
    view[1] === 0x4b &&
    view[2] === 0x03 &&
    view[3] === 0x04
  );
}

export function findZipEocdInfo(
  tailBytes: Uint8Array,
  totalObjectSize: number,
): { cdOffset: number; cdSize: number; totalEntries: number; tailStartOffset: number } | null {
  if (tailBytes.byteLength < ZIP_EOCD_MIN_SIZE || totalObjectSize < ZIP_EOCD_MIN_SIZE) {
    return null;
  }

  const tailStartOffset = totalObjectSize - tailBytes.byteLength;
  const minScanIndex = Math.max(
    0,
    tailBytes.byteLength - ZIP_EOCD_MAX_SEARCH_BYTES,
  );

  for (let i = tailBytes.byteLength - ZIP_EOCD_MIN_SIZE; i >= minScanIndex; i--) {
    if (
      tailBytes[i] === 0x50 &&
      tailBytes[i + 1] === 0x4b &&
      tailBytes[i + 2] === 0x05 &&
      tailBytes[i + 3] === 0x06
    ) {
      const commentLen = readUint16LE(tailBytes, i + 20);
      if (i + ZIP_EOCD_MIN_SIZE + commentLen !== tailBytes.byteLength) {
        continue;
      }

      const totalEntries = readUint16LE(tailBytes, i + 10);
      const cdSize = readUint32LE(tailBytes, i + 12);
      const cdOffset = readUint32LE(tailBytes, i + 16);

      if (
        cdSize > 0 &&
        cdOffset <= totalObjectSize &&
        cdOffset + cdSize <= tailStartOffset + i
      ) {
        return { cdOffset, cdSize, totalEntries, tailStartOffset };
      }
    }
  }

  return null;
}

export function parseZipCentralDirectoryEntries(
  cdBytes: Uint8Array,
  expectedEntries?: number,
): string[] | null {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: string[] = [];
  let pos = 0;

  while (pos + 46 <= cdBytes.byteLength) {
    if (
      cdBytes[pos] !== 0x50 ||
      cdBytes[pos + 1] !== 0x4b ||
      cdBytes[pos + 2] !== 0x01 ||
      cdBytes[pos + 3] !== 0x02
    ) {
      return null;
    }

    const nameLen = readUint16LE(cdBytes, pos + 28);
    const extraLen = readUint16LE(cdBytes, pos + 30);
    const commentLen = readUint16LE(cdBytes, pos + 32);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdBytes.byteLength) {
      return null;
    }

    const entryName = decoder.decode(
      cdBytes.subarray(pos + 46, pos + 46 + nameLen),
    );
    entries.push(entryName);
    if (entries.length >= MAX_ZIP_CENTRAL_DIRECTORY_ENTRIES) {
      break;
    }

    pos = nextPos;
    if (
      typeof expectedEntries === "number" &&
      entries.length >= expectedEntries
    ) {
      break;
    }
  }

  return entries.length > 0 ? entries : null;
}

function parseZipLocalHeaderEntries(bytes: Uint8Array): string[] {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: string[] = [];
  let pos = 0;

  while (pos + 30 <= bytes.byteLength) {
    if (
      bytes[pos] !== 0x50 ||
      bytes[pos + 1] !== 0x4b ||
      bytes[pos + 2] !== 0x03 ||
      bytes[pos + 3] !== 0x04
    ) {
      break;
    }

    const flags = readUint16LE(bytes, pos + 6);
    const compressedSize = readUint32LE(bytes, pos + 18);
    const nameLen = readUint16LE(bytes, pos + 26);
    const extraLen = readUint16LE(bytes, pos + 28);
    const headerEnd = pos + 30 + nameLen + extraLen;
    if (headerEnd > bytes.byteLength || nameLen === 0) {
      break;
    }

    const entryName = decoder.decode(bytes.subarray(pos + 30, pos + 30 + nameLen));
    entries.push(entryName);
    if (entries.length >= MAX_ZIP_CENTRAL_DIRECTORY_ENTRIES) {
      break;
    }

    // If bit 3 (data descriptor) is set without compressedSize, local walk cannot jump reliably
    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      break;
    }

    const nextPos = headerEnd + compressedSize;
    if (nextPos <= pos || nextPos > bytes.byteLength) {
      break;
    }
    pos = nextPos;
  }

  return entries;
}

export function extractZipEntryNames(bytes: Uint8Array): string[] | null {
  if (!hasZipLocalHeaderSignature(bytes)) {
    return null;
  }

  const tailSliceStart = Math.max(
    0,
    bytes.byteLength - ZIP_EOCD_MAX_SEARCH_BYTES,
  );
  const tailSlice = bytes.subarray(tailSliceStart);
  const eocd = findZipEocdInfo(tailSlice, bytes.byteLength);

  if (eocd) {
    const cdBytes = bytes.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize);
    const parsedCd = parseZipCentralDirectoryEntries(cdBytes, eocd.totalEntries);
    if (parsedCd) {
      return parsedCd;
    }
  }

  const localEntries = parseZipLocalHeaderEntries(bytes);
  return localEntries.length > 0 ? localEntries : null;
}

export function hasValidOoxmlWorkbookEntries(
  entryNames: readonly string[],
): boolean {
  let hasContentTypes = false;
  let hasWorkbookXml = false;

  for (const rawEntry of entryNames) {
    const normalized = rawEntry.replace(/^\/+/, "").trim();
    if (normalized === "[Content_Types].xml") {
      hasContentTypes = true;
    } else if (normalized === "xl/workbook.xml") {
      hasWorkbookXml = true;
    }

    if (hasContentTypes && hasWorkbookXml) {
      return true;
    }
  }

  return false;
}

export function validateXlsxZipAndOoxmlStructure(
  bytes: Uint8Array | ArrayBuffer,
  preParsedEntries?: readonly string[] | null,
): ValidationResult<null> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!hasZipLocalHeaderSignature(view)) {
    return {
      ok: false,
      error:
        "File contents do not match a valid Excel (.xlsx) ZIP/OOXML signature.",
    };
  }

  if (preParsedEntries && preParsedEntries.length > 0) {
    if (!hasValidOoxmlWorkbookEntries(preParsedEntries)) {
      return {
        ok: false,
        error:
          "Uploaded .xlsx archive is missing expected Office Open XML workbook structure ([Content_Types].xml and xl/workbook.xml).",
      };
    }
    return { ok: true, value: null };
  }

  const entries = extractZipEntryNames(view);
  if (!entries || !hasValidOoxmlWorkbookEntries(entries)) {
    return {
      ok: false,
      error:
        "Uploaded .xlsx archive does not have a valid Office Open XML Excel workbook structure.",
    };
  }

  return { ok: true, value: null };
}

export function validateCompetitionDocumentContent(params: {
  mimeType: string;
  headerBytes: Uint8Array | ArrayBuffer;
  ooxmlEntries?: readonly string[] | null;
}): ValidationResult<null> {
  const spec = getCompetitionDocumentSpecByMime(params.mimeType);
  if (!spec) {
    return {
      ok: false,
      error: "Only PDF (.pdf) and Excel (.xlsx, .xls) files are accepted.",
    };
  }

  switch (spec.kind) {
    case "pdf":
      return validatePdfBufferHeader(params.headerBytes);
    case "xls":
      return validateXlsOleBufferHeader(params.headerBytes);
    case "xlsx":
      return validateXlsxZipAndOoxmlStructure(
        params.headerBytes,
        params.ooxmlEntries,
      );
  }
}

export interface ValidatedDocumentUpload {
  title: string;
  originalFilename: string;
  mimeType: AllowedCompetitionDocumentMime;
  extension: "pdf" | "xlsx" | "xls";
  kind: CompetitionDocumentKind;
  fileSizeBytes: number;
}

export type ValidatedPdfUpload = ValidatedDocumentUpload;

export function validateDocumentUploadMetadataInput(raw: {
  title: string | null | undefined;
  fileName: string | null | undefined;
  mimeType: string | null | undefined;
  fileSizeBytes: number;
}): ValidationResult<ValidatedDocumentUpload> {
  const titleCheck = validateDocumentTitle(raw.title);
  if (!titleCheck.ok) {
    return titleCheck;
  }

  const filenameCheck = validateSafeDocumentFilename(raw.fileName);
  if (!filenameCheck.ok) {
    return filenameCheck;
  }

  const normalizedMime = (raw.mimeType ?? "").trim().toLowerCase();
  const mimeSpec = getCompetitionDocumentSpecByMime(normalizedMime);
  if (!mimeSpec) {
    return {
      ok: false,
      error:
        "Unsupported file MIME type. Only PDF (.pdf) and Excel (.xlsx, .xls) files are accepted.",
    };
  }

  if (mimeSpec.kind !== filenameCheck.value.spec.kind) {
    return {
      ok: false,
      error: `File extension (.${filenameCheck.value.spec.extension}) does not match declared file type (${normalizedMime}).`,
    };
  }

  if (
    !Number.isInteger(raw.fileSizeBytes) ||
    raw.fileSizeBytes <= 0
  ) {
    return {
      ok: false,
      error: "Uploaded file cannot be empty.",
    };
  }

  if (raw.fileSizeBytes > MAX_COMPETITION_DOCUMENT_BYTES) {
    return {
      ok: false,
      error: "Uploaded file exceeds the maximum allowed size of 25 MB.",
    };
  }

  return {
    ok: true,
    value: {
      title: titleCheck.value,
      originalFilename: filenameCheck.value.filename,
      mimeType: mimeSpec.mimeType,
      extension: mimeSpec.extension,
      kind: mimeSpec.kind,
      fileSizeBytes: raw.fileSizeBytes,
    },
  };
}

export function validateDocumentUploadInput(raw: {
  title: string | null | undefined;
  fileName: string | null | undefined;
  mimeType: string | null | undefined;
  fileSizeBytes: number;
  headerBytes: Uint8Array | ArrayBuffer;
  ooxmlEntries?: readonly string[] | null;
}): ValidationResult<ValidatedDocumentUpload> {
  const metadataCheck = validateDocumentUploadMetadataInput(raw);
  if (!metadataCheck.ok) {
    return metadataCheck;
  }

  const contentCheck = validateCompetitionDocumentContent({
    mimeType: metadataCheck.value.mimeType,
    headerBytes: raw.headerBytes,
    ooxmlEntries: raw.ooxmlEntries,
  });
  if (!contentCheck.ok) {
    return contentCheck;
  }

  return metadataCheck;
}

export function validatePdfUploadMetadataInput(raw: {
  title: string | null | undefined;
  fileName: string | null | undefined;
  mimeType: string | null | undefined;
  fileSizeBytes: number;
}): ValidationResult<ValidatedPdfUpload> {
  const res = validateDocumentUploadMetadataInput(raw);
  if (!res.ok) return res;
  if (res.value.mimeType !== PDF_DOCUMENT_MIME) {
    return {
      ok: false,
      error: "Only PDF files (application/pdf) are accepted.",
    };
  }
  return res;
}

export function validatePdfUploadInput(raw: {
  title: string | null | undefined;
  fileName: string | null | undefined;
  mimeType: string | null | undefined;
  fileSizeBytes: number;
  headerBytes: Uint8Array | ArrayBuffer;
}): ValidationResult<ValidatedPdfUpload> {
  const metadataCheck = validatePdfUploadMetadataInput(raw);
  if (!metadataCheck.ok) {
    return metadataCheck;
  }

  const headerCheck = validatePdfBufferHeader(raw.headerBytes);
  if (!headerCheck.ok) {
    return headerCheck;
  }

  return metadataCheck;
}

export function buildCompetitionDocumentStoragePath(
  eventId: string,
  roundId: string,
  objectUuid: string,
  extension: CompetitionDocumentKind = "pdf",
): ValidationResult<string> {
  const eventCheck = validateUuid(eventId, "Event");
  if (!eventCheck.ok) return eventCheck;

  const roundCheck = validateUuid(roundId, "Round");
  if (!roundCheck.ok) return roundCheck;

  const objTrimmed = objectUuid.trim().toLowerCase();
  if (!UUID_REGEX.test(objTrimmed)) {
    return { ok: false, error: "Storage object identifier is invalid." };
  }

  if (extension !== "pdf" && extension !== "xlsx" && extension !== "xls") {
    return { ok: false, error: "Unsupported storage document extension." };
  }

  return {
    ok: true,
    value: `${eventCheck.value.toLowerCase()}/${roundCheck.value.toLowerCase()}/${objTrimmed}.${extension}`,
  };
}

export function isSafeCompetitionDocumentStoragePath(
  objectPath: string | null | undefined,
  expectedEventId: string,
  expectedRoundId: string,
  expectedMimeType?: string,
): boolean {
  if (!objectPath) return false;
  const trimmed = objectPath.trim();
  if (
    trimmed !== objectPath ||
    trimmed.startsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("\\")
  ) {
    return false;
  }

  if (!STRICT_STORAGE_PATH_REGEX.test(trimmed)) {
    return false;
  }

  const expectedPrefix = `${expectedEventId.trim().toLowerCase()}/${expectedRoundId.trim().toLowerCase()}/`;
  if (!trimmed.startsWith(expectedPrefix)) {
    return false;
  }

  if (expectedMimeType !== undefined) {
    const mimeSpec = getCompetitionDocumentSpecByMime(expectedMimeType);
    const pathSpec = getCompetitionDocumentSpecByStoragePath(trimmed);
    if (!mimeSpec || !pathSpec || mimeSpec.kind !== pathSpec.kind) {
      return false;
    }
  }

  return true;
}

export function formatFileSizeBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function classifyCompetitionDocumentsLoadError(
  error: { code?: string; message?: string } | null | undefined,
): "none" | "migration_missing" | "load_error" {
  if (!error) return "none";

  const code = error.code ?? "";
  const message = (error.message ?? "").toLowerCase();
  if (
    code === "42P01" ||
    code === "PGRST205" ||
    message.includes("competition_documents")
  ) {
    return "migration_missing";
  }

  return "load_error";
}
