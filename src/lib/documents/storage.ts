import "server-only";

import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  COMPETITION_DOCUMENTS_BUCKET,
  MAX_COMPETITION_DOCUMENT_BYTES,
  XLSX_DOCUMENT_MIME,
  extractZipEntryNames,
  findZipEocdInfo,
  getCompetitionDocumentSpecByStoragePath,
  isSupportedCompetitionDocumentMime,
  parseZipCentralDirectoryEntries,
  sanitizeDownloadFilename,
} from "@/lib/documents/validation";
import type {
  CompetitionDocumentKind,
  UploadedStorageObjectInspection,
} from "@/types/competition";

export type { UploadedStorageObjectInspection };

if (typeof window !== "undefined") {
  throw new Error(
    "src/lib/documents/storage.ts contains server-only Storage operations and cannot run in the browser.",
  );
}

export interface StorageOperationResult {
  ok: boolean;
  error?: string;
}

export interface SignedUploadCreationResult {
  ok: boolean;
  path?: string;
  token?: string;
  error?: string;
}

const HEADER_READ_LIMIT_BYTES = 16;
const ZIP_TAIL_READ_BYTES = 65_557;

async function readLeadingBytesBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer.slice(0, maxBytes));
  }

  const reader = response.body.getReader();
  const collected: number[] = [];
  try {
    while (collected.length < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      for (let i = 0; i < value.byteLength && collected.length < maxBytes; i++) {
        collected.push(value[i]);
      }
      if (collected.length >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancel errors after reading bounded bytes.
    }
  }

  return new Uint8Array(collected);
}

async function inspectXlsxOoxmlEntriesFromSignedUrl(
  signedUrl: string,
  totalSize: number,
): Promise<string[] | null> {
  const tailStart = Math.max(0, totalSize - ZIP_TAIL_READ_BYTES);
  const tailRes = await fetch(signedUrl, {
    headers: { Range: `bytes=${tailStart}-${totalSize - 1}` },
    cache: "no-store",
  });
  if (tailRes.status !== 206 && tailRes.status !== 200) {
    return null;
  }

  const tailBytes = await readLeadingBytesBounded(
    tailRes,
    tailRes.status === 200 ? totalSize : ZIP_TAIL_READ_BYTES,
  );
  if (!tailBytes) {
    return null;
  }

  // If the signed URL ignored Range and returned the whole object (status 200),
  // extract entries directly without an extra request.
  if (tailRes.status === 200 && tailBytes.byteLength === totalSize) {
    return extractZipEntryNames(tailBytes);
  }

  const eocd = findZipEocdInfo(tailBytes, totalSize);
  if (!eocd || eocd.cdSize > MAX_COMPETITION_DOCUMENT_BYTES) {
    return null;
  }

  if (eocd.cdOffset >= eocd.tailStartOffset) {
    const localStart = eocd.cdOffset - eocd.tailStartOffset;
    const localEnd = localStart + eocd.cdSize;
    if (localEnd <= tailBytes.byteLength) {
      return parseZipCentralDirectoryEntries(
        tailBytes.subarray(localStart, localEnd),
        eocd.totalEntries,
      );
    }
  }

  const cdRes = await fetch(signedUrl, {
    headers: {
      Range: `bytes=${eocd.cdOffset}-${eocd.cdOffset + eocd.cdSize - 1}`,
    },
    cache: "no-store",
  });
  if (cdRes.status !== 206 && cdRes.status !== 200) {
    return null;
  }

  const cdBytes = await readLeadingBytesBounded(cdRes, eocd.cdSize);
  if (!cdBytes || cdBytes.byteLength < eocd.cdSize) {
    return null;
  }

  return parseZipCentralDirectoryEntries(cdBytes, eocd.totalEntries);
}

/**
 * Generates a single-path, non-overwriting signed upload token for direct browser upload.
 * Never returns or logs the service-role key or signedUrl.
 */
export async function createCompetitionDocumentSignedUpload(params: {
  objectPath: string;
}): Promise<SignedUploadCreationResult> {
  try {
    const admin = createSupabaseAdminClient();
    const { data, error } = await admin.storage
      .from(COMPETITION_DOCUMENTS_BUCKET)
      .createSignedUploadUrl(params.objectPath, { upsert: false });

    if (error || !data?.token || !data?.path) {
      console.error(
        "[documents-storage] createSignedUploadUrl failed:",
        error?.message ?? "Missing signed upload token",
      );
      return {
        ok: false,
        error: error?.message ?? "Unable to issue signed upload token.",
      };
    }

    return {
      ok: true,
      path: data.path,
      token: data.token,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown signed upload creation error";
    console.error("[documents-storage] unexpected createSignedUploadUrl error:", message);
    return { ok: false, error: message };
  }
}

/**
 * Inspects an uploaded object in private Storage using the service-role client:
 * 1. Verifies existence and authoritative metadata (size, contentType) via info().
 * 2. Performs a bounded Range read (falling back to bounded download only within 25 MiB)
 *    to read leading magic bytes (PDF %PDF-, XLS OLE2, XLSX PK\x03\x04) and, for .xlsx,
 *    the ZIP Central Directory entries for OOXML workbook verification.
 */
export async function inspectUploadedCompetitionDocumentObject(params: {
  objectPath: string;
}): Promise<UploadedStorageObjectInspection> {
  try {
    const admin = createSupabaseAdminClient();
    const bucket = admin.storage.from(COMPETITION_DOCUMENTS_BUCKET);

    const { data: infoData, error: infoError } = await bucket.info(params.objectPath);
    if (infoError || !infoData || infoData.isDeleteMarker) {
      if (infoError) {
        console.error("[documents-storage] info lookup failed:", infoError.message);
      }
      return {
        exists: false,
        sizeBytes: null,
        contentType: null,
        headerBytes: null,
        ooxmlEntries: null,
        error: infoError?.message ?? null,
      };
    }

    const rawSize =
      typeof infoData.size === "number"
        ? infoData.size
        : typeof infoData.metadata?.size === "number"
          ? infoData.metadata.size
          : null;
    const rawContentType =
      (infoData.contentType ?? infoData.metadata?.mimetype ?? "")
        .trim()
        .toLowerCase() || null;

    const pathSpec = getCompetitionDocumentSpecByStoragePath(params.objectPath);

    if (
      rawSize === null ||
      !Number.isInteger(rawSize) ||
      rawSize <= 0 ||
      rawSize > MAX_COMPETITION_DOCUMENT_BYTES ||
      !isSupportedCompetitionDocumentMime(rawContentType) ||
      !pathSpec ||
      rawContentType !== pathSpec.mimeType
    ) {
      return {
        exists: true,
        sizeBytes: rawSize,
        contentType: rawContentType,
        headerBytes: null,
        ooxmlEntries: null,
        error: null,
      };
    }

    const isXlsx = rawContentType === XLSX_DOCUMENT_MIME;
    let headerBytes: Uint8Array | null = null;
    let ooxmlEntries: string[] | null = null;

    try {
      const { data: signedData, error: signedErr } = await bucket.createSignedUrl(
        params.objectPath,
        60,
      );
      if (!signedErr && signedData?.signedUrl) {
        const res = await fetch(signedData.signedUrl, {
          headers: { Range: `bytes=0-${HEADER_READ_LIMIT_BYTES - 1}` },
          cache: "no-store",
        });
        if (res.status === 206 || res.status === 200) {
          headerBytes = await readLeadingBytesBounded(
            res,
            HEADER_READ_LIMIT_BYTES,
          );
        }

        if (isXlsx && headerBytes) {
          ooxmlEntries = await inspectXlsxOoxmlEntriesFromSignedUrl(
            signedData.signedUrl,
            rawSize,
          );
        }
      }
    } catch (rangeErr) {
      console.error(
        "[documents-storage] bounded range read failed, falling back to bounded download:",
        rangeErr instanceof Error ? rangeErr.message : rangeErr,
      );
    }

    // Fallback to bounded download only after size <= 25 MiB is already confirmed via info().
    if (!headerBytes || (isXlsx && !ooxmlEntries)) {
      const { data: blob, error: downloadError } = await bucket.download(
        params.objectPath,
      );
      if (downloadError || !blob) {
        console.error(
          "[documents-storage] header verification download failed:",
          downloadError?.message ?? "No blob returned",
        );
        return {
          exists: true,
          sizeBytes: rawSize,
          contentType: rawContentType,
          headerBytes: null,
          ooxmlEntries: null,
          error:
            downloadError?.message ?? "Unable to read uploaded document bytes",
        };
      }

      if (isXlsx) {
        const fullBytes = new Uint8Array(await blob.arrayBuffer());
        headerBytes = fullBytes.slice(0, HEADER_READ_LIMIT_BYTES);
        ooxmlEntries = extractZipEntryNames(fullBytes);
      } else {
        const sliceBuffer = await blob
          .slice(0, HEADER_READ_LIMIT_BYTES)
          .arrayBuffer();
        headerBytes = new Uint8Array(sliceBuffer);
      }
    }

    return {
      exists: true,
      sizeBytes: rawSize,
      contentType: rawContentType,
      headerBytes,
      ooxmlEntries,
      error: null,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown storage inspection error";
    console.error("[documents-storage] unexpected inspect error:", message);
    return {
      exists: false,
      sizeBytes: null,
      contentType: null,
      headerBytes: null,
      ooxmlEntries: null,
      error: message,
    };
  }
}

export interface SignedViewCreationResult {
  ok: boolean;
  viewUrl?: string;
  expiresInSeconds?: number;
  error?: string;
}

export interface SignedDownloadCreationResult {
  ok: boolean;
  downloadUrl?: string;
  downloadFilename?: string;
  expiresInSeconds?: number;
  error?: string;
}

export function clampCompetitionDocumentSignedViewTtl(
  expiresInSeconds?: number,
): number {
  if (
    typeof expiresInSeconds === "number" &&
    Number.isFinite(expiresInSeconds)
  ) {
    return Math.min(Math.max(Math.floor(expiresInSeconds), 15), 120);
  }
  return 60;
}

/**
 * Generates a short-lived signed URL for inline browser viewing of a private PDF.
 * Does not pass the download option (allowing inline PDF viewing) and never logs
 * or returns the service-role key or signed URL token.
 */
export async function createCompetitionDocumentSignedViewUrl(params: {
  objectPath: string;
  expiresInSeconds?: number;
}): Promise<SignedViewCreationResult> {
  try {
    const clampedTtl = clampCompetitionDocumentSignedViewTtl(
      params.expiresInSeconds,
    );
    const admin = createSupabaseAdminClient();
    const { data, error } = await admin.storage
      .from(COMPETITION_DOCUMENTS_BUCKET)
      .createSignedUrl(params.objectPath, clampedTtl);

    if (error || !data?.signedUrl) {
      console.error(
        "[documents-storage] createSignedUrl failed:",
        error?.message ?? "Missing signed view URL",
      );
      return {
        ok: false,
        error: error?.message ?? "Unable to generate temporary document view link.",
      };
    }

    return {
      ok: true,
      viewUrl: data.signedUrl,
      expiresInSeconds: clampedTtl,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown signed view URL error";
    console.error("[documents-storage] unexpected createSignedUrl error:", message);
    return { ok: false, error: message };
  }
}

/**
 * Generates a short-lived signed URL configured for attachment download
 * (`Content-Disposition: attachment`) of an authorised Excel workbook.
 */
export async function createCompetitionDocumentSignedDownloadUrl(params: {
  objectPath: string;
  downloadFilename: string;
  expectedExtension: Extract<CompetitionDocumentKind, "xlsx" | "xls">;
  expiresInSeconds?: number;
}): Promise<SignedDownloadCreationResult> {
  try {
    const clampedTtl = clampCompetitionDocumentSignedViewTtl(
      params.expiresInSeconds,
    );
    const safeFilename = sanitizeDownloadFilename(
      params.downloadFilename,
      params.expectedExtension,
    );
    const admin = createSupabaseAdminClient();
    const { data, error } = await admin.storage
      .from(COMPETITION_DOCUMENTS_BUCKET)
      .createSignedUrl(params.objectPath, clampedTtl, {
        download: safeFilename,
      });

    if (error || !data?.signedUrl) {
      console.error(
        "[documents-storage] createSignedUrl (download) failed:",
        error?.message ?? "Missing signed download URL",
      );
      return {
        ok: false,
        error: error?.message ?? "Unable to generate temporary download link.",
      };
    }

    return {
      ok: true,
      downloadUrl: data.signedUrl,
      downloadFilename: safeFilename,
      expiresInSeconds: clampedTtl,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown signed download URL error";
    console.error(
      "[documents-storage] unexpected createSignedUrl (download) error:",
      message,
    );
    return { ok: false, error: message };
  }
}

/**
 * Removes an object from the private competition-documents bucket.
 */
export async function removeCompetitionDocumentObject(params: {
  objectPath: string;
}): Promise<StorageOperationResult> {
  try {
    const admin = createSupabaseAdminClient();
    const { error } = await admin.storage
      .from(COMPETITION_DOCUMENTS_BUCKET)
      .remove([params.objectPath]);

    if (error) {
      console.error("[documents-storage] remove failed:", error.message);
      return { ok: false, error: error.message };
    }

    return { ok: true };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown storage remove error";
    console.error("[documents-storage] unexpected remove error:", message);
    return { ok: false, error: message };
  }
}
