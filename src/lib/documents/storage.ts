import "server-only";

import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  HEADER_READ_LIMIT_BYTES,
  STORAGE_CLEANUP_TIMEOUT_MS,
  STORAGE_INSPECTION_DOWNLOAD_TIMEOUT_MS,
  STORAGE_INSPECTION_METADATA_TIMEOUT_MS,
  createTimedStorageFetch,
  fetchWithTimeout,
  inspectUploadedCompetitionDocumentObjectWithDeps,
  readLeadingBytesBounded,
} from "@/lib/documents/storage-inspection";
import {
  COMPETITION_DOCUMENTS_BUCKET,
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


/**
 * Generates a single-path, non-overwriting signed upload token for direct browser upload.
 * Never returns or logs the service-role key or signedUrl.
 */
export async function createCompetitionDocumentSignedUpload(params: {
  objectPath: string;
}): Promise<SignedUploadCreationResult> {
  try {
    const admin = createSupabaseAdminClient({
      fetch: createTimedStorageFetch(STORAGE_INSPECTION_METADATA_TIMEOUT_MS),
    });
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
 * Inspects an uploaded object in private Storage using the service-role client
 * with strict AbortController timeouts on metadata, signed-URL Range requests,
 * response-body stream reading, and bounded download() fallback.
 */
export async function inspectUploadedCompetitionDocumentObject(params: {
  objectPath: string;
}): Promise<UploadedStorageObjectInspection> {
  const inspectionController = new AbortController();

  const downloadBucket = createSupabaseAdminClient({
    fetch: createTimedStorageFetch(STORAGE_INSPECTION_DOWNLOAD_TIMEOUT_MS, {
      signal: inspectionController.signal,
    }),
  }).storage.from(COMPETITION_DOCUMENTS_BUCKET);

  return inspectUploadedCompetitionDocumentObjectWithDeps(
    {
      objectPath: params.objectPath,
      abortController: inspectionController,
    },
    {
      info: (objectPath, signal) =>
        createSupabaseAdminClient({
          fetch: createTimedStorageFetch(STORAGE_INSPECTION_METADATA_TIMEOUT_MS, {
            signal,
          }),
        })
          .storage.from(COMPETITION_DOCUMENTS_BUCKET)
          .info(objectPath),
      createSignedUrl: (objectPath, expiresInSeconds, signal) =>
        createSupabaseAdminClient({
          fetch: createTimedStorageFetch(STORAGE_INSPECTION_METADATA_TIMEOUT_MS, {
            signal,
          }),
        })
          .storage.from(COMPETITION_DOCUMENTS_BUCKET)
          .createSignedUrl(objectPath, expiresInSeconds),
      download: (objectPath, options, parameters) =>
        downloadBucket.download(objectPath, options, parameters),
      fetch,
      async fetchHeaderRange({
        signedUrl,
        limitBytes,
        fetchTimeoutMs,
        readTimeoutMs,
        fetchImpl,
        signal,
      }) {
        const controller = new AbortController();
        const res = await fetchWithTimeout(signedUrl, {
          headers: { Range: `bytes=0-${limitBytes - 1}` },
          cache: "no-store",
          timeoutMs: fetchTimeoutMs,
          fetchImpl,
          abortController: controller,
          signal,
        });

        if (res.status !== 206 && res.status !== 200) {
          void res.body?.cancel().catch(() => {});
          return null;
        }

        return readLeadingBytesBounded(res, HEADER_READ_LIMIT_BYTES, {
          timeoutMs: readTimeoutMs,
          abortController: controller,
          signal,
        });
      },
      onError(context, detail) {
        console.error(`[documents-storage] ${context}:`, detail);
      },
    },
  );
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
    const admin = createSupabaseAdminClient({
      fetch: createTimedStorageFetch(STORAGE_INSPECTION_METADATA_TIMEOUT_MS),
    });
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
    const admin = createSupabaseAdminClient({
      fetch: createTimedStorageFetch(STORAGE_INSPECTION_METADATA_TIMEOUT_MS),
    });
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
    const admin = createSupabaseAdminClient({
      fetch: createTimedStorageFetch(STORAGE_CLEANUP_TIMEOUT_MS),
    });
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
