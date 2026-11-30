import {
  MAX_COMPETITION_DOCUMENT_BYTES,
  XLSX_DOCUMENT_MIME,
  extractZipEntryNames,
  findZipEocdInfo,
  getCompetitionDocumentSpecByStoragePath,
  isSupportedCompetitionDocumentMime,
  parseZipCentralDirectoryEntries,
} from "@/lib/documents/validation";
import type { UploadedStorageObjectInspection } from "@/types/competition";

if (typeof window !== "undefined") {
  throw new Error(
    "src/lib/documents/storage-inspection.ts contains server-only Storage inspection helpers and cannot run in the browser.",
  );
}

export const HEADER_READ_LIMIT_BYTES = 16;
export const ZIP_TAIL_READ_BYTES = 65_557;

export const STORAGE_INSPECTION_METADATA_TIMEOUT_MS = 3_500;
export const STORAGE_INSPECTION_FETCH_TIMEOUT_MS = 4_500;
export const STORAGE_INSPECTION_READ_TIMEOUT_MS = 4_500;
export const STORAGE_INSPECTION_DOWNLOAD_TIMEOUT_MS = 5_000;
export const STORAGE_INSPECTION_OVERALL_TIMEOUT_MS = 8_500;
export const STORAGE_CLEANUP_TIMEOUT_MS = 4_000;

export class StorageRequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = "StorageRequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isStorageTimeoutError(err: unknown): boolean {
  if (err instanceof StorageRequestTimeoutError) {
    return true;
  }
  if (err instanceof Error) {
    if (err.name === "TimeoutError") {
      return true;
    }
    if (err.name === "AbortError" && /timed?\s*out/i.test(err.message)) {
      return true;
    }
    return /timed?\s*out/i.test(err.message);
  }
  return false;
}

function normalizeTimeoutMs(value: number | undefined, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.floor(value));
  }
  return fallbackMs;
}

function toSafeErrorDetail(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    // Strip query strings from any accidental URL fragments before logging/returning.
    return err.message.replace(/https?:\/\/\S+/gi, "[redacted-url]");
  }
  return fallback;
}

function linkAbortSignals(
  target: AbortController,
  signals: Array<AbortSignal | null | undefined>,
  fallbackMessage: string,
): () => void {
  const cleanups: Array<() => void> = [];

  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      target.abort(sig.reason ?? new Error(fallbackMessage));
      break;
    }
    const onAbort = () => {
      target.abort(sig.reason ?? new Error(fallbackMessage));
    };
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

export interface FetchWithTimeoutOptions extends RequestInit {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  abortController?: AbortController;
  parentSignal?: AbortSignal;
}

/**
 * Executes fetch() with a strict AbortController timeout, optional shared controller,
 * and optional parent AbortSignal composition.
 * Never embeds the target URL (which may contain signed tokens) in thrown error messages.
 */
export async function fetchWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions = {},
): Promise<Response> {
  const {
    timeoutMs: rawTimeoutMs,
    fetchImpl = fetch,
    abortController,
    parentSignal,
    signal: externalSignal,
    ...requestInit
  } = options;

  const timeoutMs = normalizeTimeoutMs(
    rawTimeoutMs,
    STORAGE_INSPECTION_FETCH_TIMEOUT_MS,
  );
  const controller = abortController ?? new AbortController();
  const unlinkSignals = linkAbortSignals(
    controller,
    [externalSignal, parentSignal],
    "Storage request was aborted.",
  );

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    if (!controller.signal.aborted) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new StorageRequestTimeoutError(
            `Storage request timed out after ${timeoutMs}ms.`,
            timeoutMs,
          ),
        );
      }, timeoutMs);
    }

    return await fetchImpl(url, {
      ...requestInit,
      signal: controller.signal,
    });
  } catch (err) {
    if (
      timedOut ||
      controller.signal.reason instanceof StorageRequestTimeoutError
    ) {
      throw controller.signal.reason instanceof StorageRequestTimeoutError
        ? controller.signal.reason
        : new StorageRequestTimeoutError(
            `Storage request timed out after ${timeoutMs}ms.`,
            timeoutMs,
          );
    }
    throw err;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    unlinkSignals();
  }
}

export interface TimedStorageFetchOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Wraps fetch() for Supabase client calls while preserving Request properties
 * (including Request.signal unless overridden by init.signal) and composing with
 * both the per-request timeout and an optional overall AbortSignal.
 */
export function createTimedStorageFetch(
  timeoutMs: number,
  options: TimedStorageFetchOptions = {},
): typeof fetch {
  const baseFetch = options.fetchImpl ?? fetch;

  return async (input, init) => {
    const isRequest = input instanceof Request;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const mergedInit: FetchWithTimeoutOptions = isRequest
      ? {
          method: init?.method ?? input.method,
          headers: init?.headers ?? input.headers,
          body: init?.body !== undefined ? init.body : input.body,
          cache: init?.cache ?? input.cache,
          credentials: init?.credentials ?? input.credentials,
          mode: init?.mode ?? input.mode,
          redirect: init?.redirect ?? input.redirect,
          referrer: init?.referrer ?? input.referrer,
          referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy,
          integrity: init?.integrity ?? input.integrity,
          keepalive: init?.keepalive ?? input.keepalive,
          ...(init && "duplex" in init
            ? { duplex: (init as { duplex?: string }).duplex }
            : input.body
              ? { duplex: "half" }
              : {}),
          signal: init?.signal !== undefined ? init.signal : input.signal,
        }
      : {
          ...init,
        };

    return fetchWithTimeout(url, {
      ...mergedInit,
      timeoutMs,
      fetchImpl: baseFetch,
      parentSignal: options.signal,
    });
  };
}

export async function runWithTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  externalSignal?: AbortSignal,
): Promise<T> {
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs, 5_000);
  const controller = new AbortController();

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ?? new Error("Storage operation was aborted."),
    );
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let onAbortReject: (() => void) | undefined;

  const abortPromise = new Promise<never>((_, reject) => {
    onAbortReject = () => {
      const reason = controller.signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new StorageRequestTimeoutError(timeoutMessage, effectiveTimeoutMs),
      );
    };

    if (controller.signal.aborted) {
      onAbortReject();
    } else {
      controller.signal.addEventListener("abort", onAbortReject, { once: true });
    }
  });

  const timeoutId = setTimeout(() => {
    controller.abort(
      new StorageRequestTimeoutError(timeoutMessage, effectiveTimeoutMs),
    );
  }, effectiveTimeoutMs);

  try {
    return await Promise.race([task(controller.signal), abortPromise]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    if (onAbortReject) {
      controller.signal.removeEventListener("abort", onAbortReject);
    }
  }
}

async function safeCancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cancelPromise = reader.cancel().catch(() => {});
    await Promise.race([
      cancelPromise,
      new Promise<void>((resolve) => {
        cancelTimer = setTimeout(resolve, 50);
      }),
    ]);
  } catch {
    // Ignore stream cancellation failures during bounded cleanup.
  } finally {
    if (cancelTimer !== undefined) {
      clearTimeout(cancelTimer);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failures if stream already closed.
    }
  }
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Stream read was aborted.");
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Stream read was aborted."),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([reader.read(), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface ReadLeadingBytesOptions {
  timeoutMs?: number;
  abortController?: AbortController;
  signal?: AbortSignal;
}

export async function readLeadingBytesBounded(
  response: Response,
  maxBytes: number,
  options: ReadLeadingBytesOptions = {},
): Promise<Uint8Array | null> {
  const timeoutMs = normalizeTimeoutMs(
    options.timeoutMs,
    STORAGE_INSPECTION_READ_TIMEOUT_MS,
  );
  const readController = new AbortController();

  const unlinkExternal = linkAbortSignals(
    readController,
    [options.signal],
    "Response body read was aborted.",
  );

  // Propagate read aborts/timeouts back to any underlying request AbortController.
  const onReadAborted = () => {
    options.abortController?.abort(
      readController.signal.reason ??
        new Error("Response body read was aborted."),
    );
  };
  if (readController.signal.aborted) {
    onReadAborted();
  } else {
    readController.signal.addEventListener("abort", onReadAborted, {
      once: true,
    });
  }

  if (!response.body) {
    try {
      const buffer = await runWithTimeout(
        async () => response.arrayBuffer(),
        timeoutMs,
        `Reading storage response body timed out after ${timeoutMs}ms.`,
        readController.signal,
      );
      return new Uint8Array(buffer.slice(0, maxBytes));
    } catch (err) {
      if (isStorageTimeoutError(err)) {
        options.abortController?.abort(err);
      }
      throw err;
    } finally {
      readController.signal.removeEventListener("abort", onReadAborted);
      unlinkExternal();
    }
  }

  const reader = response.body.getReader();
  const collected: number[] = [];

  const timeoutId = readController.signal.aborted
    ? undefined
    : setTimeout(() => {
        const timeoutErr = new StorageRequestTimeoutError(
          `Reading storage response body timed out after ${timeoutMs}ms.`,
          timeoutMs,
        );
        readController.abort(timeoutErr);
      }, timeoutMs);

  try {
    while (collected.length < maxBytes) {
      const { done, value } = await readChunkWithAbort(
        reader,
        readController.signal,
      );
      if (readController.signal.aborted) {
        throw readController.signal.reason instanceof Error
          ? readController.signal.reason
          : new Error("Response body read was aborted.");
      }
      if (done || !value) break;
      for (let i = 0; i < value.byteLength && collected.length < maxBytes; i++) {
        collected.push(value[i]);
      }
      if (collected.length >= maxBytes) {
        break;
      }
    }

    if (readController.signal.aborted) {
      throw readController.signal.reason instanceof Error
        ? readController.signal.reason
        : new Error("Response body read was aborted.");
    }
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    readController.signal.removeEventListener("abort", onReadAborted);
    unlinkExternal();
    await safeCancelReader(reader);
  }

  return new Uint8Array(collected);
}

export interface StorageObjectInfoResult {
  data: {
    size?: number | null;
    contentType?: string | null;
    isDeleteMarker?: boolean | null;
    metadata?: {
      size?: number | null;
      mimetype?: string | null;
    } | null;
  } | null;
  error: { message?: string; statusCode?: string | number } | null;
}

export interface StorageInspectionDeps {
  info: (
    objectPath: string,
    signal: AbortSignal,
  ) => Promise<StorageObjectInfoResult>;
  createSignedUrl: (
    objectPath: string,
    expiresInSeconds: number,
    signal: AbortSignal,
  ) => Promise<{
    data: { signedUrl?: string | null } | null;
    error: { message?: string } | null;
  }>;
  download: (
    objectPath: string,
    options: Record<string, never>,
    parameters: { signal?: AbortSignal; cache?: RequestCache },
  ) => Promise<{
    data: Blob | null;
    error: { message?: string } | null;
  }>;
  fetch: typeof fetch;
  fetchHeaderRange?: (params: {
    signedUrl: string;
    limitBytes: number;
    fetchTimeoutMs: number;
    readTimeoutMs: number;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  }) => Promise<Uint8Array | null>;
  timeouts?: {
    metadataMs?: number;
    fetchMs?: number;
    readMs?: number;
    downloadMs?: number;
    overallMs?: number;
  };
  onError?: (context: string, detail: string) => void;
}

function isNotFoundStorageError(
  error: { message?: string; statusCode?: string | number } | null | undefined,
): boolean {
  if (!error) return false;
  const statusStr = String(error.statusCode ?? "").trim();
  if (statusStr === "404") return true;
  const msg = (error.message ?? "").toLowerCase();
  return msg.includes("not found") || msg.includes("object not found");
}

async function fetchSignedRangeBytes(params: {
  signedUrl: string;
  rangeStart: number;
  rangeEnd: number;
  maxBytes: number;
  fetchTimeoutMs: number;
  readTimeoutMs: number;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ status: number; bytes: Uint8Array | null }> {
  const controller = new AbortController();
  const res = await fetchWithTimeout(params.signedUrl, {
    headers: { Range: `bytes=${params.rangeStart}-${params.rangeEnd}` },
    cache: "no-store",
    timeoutMs: params.fetchTimeoutMs,
    fetchImpl: params.fetchImpl,
    abortController: controller,
    signal: params.signal,
  });

  if (res.status !== 206 && res.status !== 200) {
    void res.body?.cancel().catch(() => {});
    return { status: res.status, bytes: null };
  }

  const limit =
    res.status === 200
      ? Math.max(params.maxBytes, params.rangeEnd - params.rangeStart + 1)
      : params.maxBytes;

  const bytes = await readLeadingBytesBounded(res, limit, {
    timeoutMs: params.readTimeoutMs,
    abortController: controller,
    signal: params.signal,
  });

  return { status: res.status, bytes };
}

export async function inspectXlsxOoxmlEntriesFromSignedUrlWithDeps(params: {
  signedUrl: string;
  totalSize: number;
  fetchImpl: typeof fetch;
  getFetchTimeoutMs: () => number;
  getReadTimeoutMs: () => number;
  signal?: AbortSignal;
}): Promise<string[] | null> {
  const { signedUrl, totalSize, fetchImpl, getFetchTimeoutMs, getReadTimeoutMs, signal } =
    params;

  const tailStart = Math.max(0, totalSize - ZIP_TAIL_READ_BYTES);
  const tailResult = await fetchSignedRangeBytes({
    signedUrl,
    rangeStart: tailStart,
    rangeEnd: totalSize - 1,
    maxBytes: tailStart === 0 ? totalSize : ZIP_TAIL_READ_BYTES,
    fetchTimeoutMs: getFetchTimeoutMs(),
    readTimeoutMs: getReadTimeoutMs(),
    fetchImpl,
    signal,
  });

  if (!tailResult.bytes) {
    return null;
  }

  // If the signed URL returned the complete object (HTTP 200 or tailStart === 0 covering full file),
  // extract ZIP entries directly without an additional Range request.
  if (
    (tailResult.status === 200 || tailStart === 0) &&
    tailResult.bytes.byteLength === totalSize
  ) {
    return extractZipEntryNames(tailResult.bytes);
  }

  const eocd = findZipEocdInfo(tailResult.bytes, totalSize);
  if (!eocd || eocd.cdSize > MAX_COMPETITION_DOCUMENT_BYTES) {
    return null;
  }

  if (eocd.cdOffset >= eocd.tailStartOffset) {
    const localStart = eocd.cdOffset - eocd.tailStartOffset;
    const localEnd = localStart + eocd.cdSize;
    if (localEnd <= tailResult.bytes.byteLength) {
      return parseZipCentralDirectoryEntries(
        tailResult.bytes.subarray(localStart, localEnd),
        eocd.totalEntries,
      );
    }
  }

  const cdResult = await fetchSignedRangeBytes({
    signedUrl,
    rangeStart: eocd.cdOffset,
    rangeEnd: eocd.cdOffset + eocd.cdSize - 1,
    maxBytes: eocd.cdSize,
    fetchTimeoutMs: getFetchTimeoutMs(),
    readTimeoutMs: getReadTimeoutMs(),
    fetchImpl,
    signal,
  });

  if (!cdResult.bytes || cdResult.bytes.byteLength < eocd.cdSize) {
    return null;
  }

  return parseZipCentralDirectoryEntries(cdResult.bytes, eocd.totalEntries);
}

/**
 * Time-bounded, abort-safe Storage inspection:
 * 1. Confirms object existence, authoritative size, and MIME type via info().
 * 2. Reads leading magic bytes via bounded Range request (and OOXML Central Directory for .xlsx).
 * 3. Falls back to bounded download() with AbortSignal only for non-timeout Range failures,
 *    strictly within the overall verification deadline.
 */
export async function inspectUploadedCompetitionDocumentObjectWithDeps(
  params: {
    objectPath: string;
    signal?: AbortSignal;
    abortController?: AbortController;
  },
  deps: StorageInspectionDeps,
): Promise<UploadedStorageObjectInspection> {
  const metadataTimeoutMs = normalizeTimeoutMs(
    deps.timeouts?.metadataMs,
    STORAGE_INSPECTION_METADATA_TIMEOUT_MS,
  );
  const fetchTimeoutMs = normalizeTimeoutMs(
    deps.timeouts?.fetchMs,
    STORAGE_INSPECTION_FETCH_TIMEOUT_MS,
  );
  const readTimeoutMs = normalizeTimeoutMs(
    deps.timeouts?.readMs,
    STORAGE_INSPECTION_READ_TIMEOUT_MS,
  );
  const downloadTimeoutMs = normalizeTimeoutMs(
    deps.timeouts?.downloadMs,
    STORAGE_INSPECTION_DOWNLOAD_TIMEOUT_MS,
  );
  const overallTimeoutMs = normalizeTimeoutMs(
    deps.timeouts?.overallMs,
    STORAGE_INSPECTION_OVERALL_TIMEOUT_MS,
  );

  const overallController = params.abortController ?? new AbortController();
  const unlinkCallerSignal = linkAbortSignals(
    overallController,
    [params.signal],
    "Document verification was aborted.",
  );

  const overallDeadlineError = () =>
    overallController.signal.reason instanceof Error
      ? overallController.signal.reason
      : new StorageRequestTimeoutError(
          `Document verification timed out after ${overallTimeoutMs}ms.`,
          overallTimeoutMs,
        );

  const overallTimerId = overallController.signal.aborted
    ? undefined
    : setTimeout(() => {
        overallController.abort(
          new StorageRequestTimeoutError(
            `Document verification timed out after ${overallTimeoutMs}ms.`,
            overallTimeoutMs,
          ),
        );
      }, overallTimeoutMs);

  const deadlineAt = Date.now() + overallTimeoutMs;
  const getRemainingBudget = (stepCapMs: number): number => {
    if (overallController.signal.aborted) {
      throw overallDeadlineError();
    }
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      const timeoutErr = new StorageRequestTimeoutError(
        `Document verification timed out after ${overallTimeoutMs}ms.`,
        overallTimeoutMs,
      );
      overallController.abort(timeoutErr);
      throw timeoutErr;
    }
    return Math.max(1, Math.min(stepCapMs, remaining));
  };

  try {
    let infoResult: StorageObjectInfoResult;
    try {
      infoResult = await runWithTimeout(
        (signal) => deps.info(params.objectPath, signal),
        getRemainingBudget(metadataTimeoutMs),
        `Storage metadata lookup timed out after ${metadataTimeoutMs}ms.`,
        overallController.signal,
      );
    } catch (infoErr) {
      const timedOut =
        isStorageTimeoutError(infoErr) ||
        isStorageTimeoutError(overallController.signal.reason);
      const detail = toSafeErrorDetail(
        infoErr,
        "Storage metadata lookup failed",
      );
      deps.onError?.("info-lookup-error", detail);
      return {
        exists: false,
        sizeBytes: null,
        contentType: null,
        headerBytes: null,
        ooxmlEntries: null,
        timedOut,
        error: timedOut
          ? "Document verification timed out while checking uploaded file metadata in private storage."
          : detail,
      };
    }

    const { data: infoData, error: infoError } = infoResult;
    if (infoError || !infoData || infoData.isDeleteMarker) {
      if (
        !infoError ||
        infoData?.isDeleteMarker ||
        isNotFoundStorageError(infoError)
      ) {
        return {
          exists: false,
          sizeBytes: null,
          contentType: null,
          headerBytes: null,
          ooxmlEntries: null,
          error: null,
        };
      }

      const detail = infoError.message ?? "Storage metadata lookup failed";
      const timedOut =
        isStorageTimeoutError(new Error(detail)) ||
        isStorageTimeoutError(overallController.signal.reason);
      deps.onError?.("info-lookup-failed", detail);
      return {
        exists: false,
        sizeBytes: null,
        contentType: null,
        headerBytes: null,
        ooxmlEntries: null,
        timedOut,
        error: detail,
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
    let rangeTimedOut = false;
    let rangeErrorDetail: string | null = null;

    try {
      const signedResult = await runWithTimeout(
        (signal) => deps.createSignedUrl(params.objectPath, 60, signal),
        getRemainingBudget(metadataTimeoutMs),
        `Signed inspection URL creation timed out after ${metadataTimeoutMs}ms.`,
        overallController.signal,
      );

      if (signedResult.error || !signedResult.data?.signedUrl) {
        rangeErrorDetail =
          signedResult.error?.message ?? "Unable to create signed inspection URL.";
      } else {
        const signedUrl = signedResult.data.signedUrl;
        if (deps.fetchHeaderRange) {
          headerBytes = await deps.fetchHeaderRange({
            signedUrl,
            limitBytes: HEADER_READ_LIMIT_BYTES,
            fetchTimeoutMs: getRemainingBudget(fetchTimeoutMs),
            readTimeoutMs: getRemainingBudget(readTimeoutMs),
            fetchImpl: deps.fetch,
            signal: overallController.signal,
          });
        } else {
          const headerResult = await fetchSignedRangeBytes({
            signedUrl,
            rangeStart: 0,
            rangeEnd: HEADER_READ_LIMIT_BYTES - 1,
            maxBytes: HEADER_READ_LIMIT_BYTES,
            fetchTimeoutMs: getRemainingBudget(fetchTimeoutMs),
            readTimeoutMs: getRemainingBudget(readTimeoutMs),
            fetchImpl: deps.fetch,
            signal: overallController.signal,
          });
          headerBytes = headerResult.bytes;
        }

        if (isXlsx && headerBytes) {
          ooxmlEntries = await inspectXlsxOoxmlEntriesFromSignedUrlWithDeps({
            signedUrl,
            totalSize: rawSize,
            fetchImpl: deps.fetch,
            getFetchTimeoutMs: () => getRemainingBudget(fetchTimeoutMs),
            getReadTimeoutMs: () => getRemainingBudget(readTimeoutMs),
            signal: overallController.signal,
          });
        }
      }
    } catch (rangeErr) {
      rangeTimedOut =
        isStorageTimeoutError(rangeErr) ||
        isStorageTimeoutError(overallController.signal.reason);
      rangeErrorDetail = toSafeErrorDetail(
        rangeErr,
        "Bounded range inspection failed",
      );
      deps.onError?.("bounded-range-inspect", rangeErrorDetail);
    }

    // If a Storage HTTP request, stream read, or overall deadline timed out, fail immediately
    // with a timeout error rather than starting a fallback download().
    if (rangeTimedOut || overallController.signal.aborted) {
      return {
        exists: true,
        sizeBytes: rawSize,
        contentType: rawContentType,
        headerBytes: null,
        ooxmlEntries: null,
        timedOut:
          rangeTimedOut ||
          isStorageTimeoutError(overallController.signal.reason),
        error:
          rangeErrorDetail ??
          "Document verification timed out while inspecting uploaded bytes in private storage.",
      };
    }

    // Fallback to bounded download() with AbortSignal only for non-timeout Range issues
    // (e.g. Range rejected by proxy/CDN) and strictly within remaining overall budget.
    if (!headerBytes || (isXlsx && !ooxmlEntries)) {
      try {
        const dlBudgetMs = getRemainingBudget(downloadTimeoutMs);
        const { data: blob, error: downloadError } = await runWithTimeout(
          (signal) =>
            deps.download(
              params.objectPath,
              {},
              { signal, cache: "no-store" },
            ),
          dlBudgetMs,
          `Storage fallback download timed out after ${dlBudgetMs}ms.`,
          overallController.signal,
        );

        if (downloadError || !blob) {
          const msg =
            downloadError?.message ?? "Unable to read uploaded document bytes";
          const timedOut =
            isStorageTimeoutError(new Error(msg)) ||
            isStorageTimeoutError(overallController.signal.reason);
          deps.onError?.("fallback-download-failed", msg);
          return {
            exists: true,
            sizeBytes: rawSize,
            contentType: rawContentType,
            headerBytes: null,
            ooxmlEntries: null,
            timedOut,
            error: msg,
          };
        }

        if (isXlsx) {
          const bufferBudgetMs = getRemainingBudget(readTimeoutMs);
          const fullBuffer = await runWithTimeout(
            async () => blob.arrayBuffer(),
            bufferBudgetMs,
            `Reading downloaded workbook bytes timed out after ${bufferBudgetMs}ms.`,
            overallController.signal,
          );
          const fullBytes = new Uint8Array(fullBuffer);
          headerBytes = fullBytes.slice(0, HEADER_READ_LIMIT_BYTES);
          ooxmlEntries = extractZipEntryNames(fullBytes);
        } else {
          const bufferBudgetMs = getRemainingBudget(readTimeoutMs);
          const sliceBuffer = await runWithTimeout(
            async () => blob.slice(0, HEADER_READ_LIMIT_BYTES).arrayBuffer(),
            bufferBudgetMs,
            `Reading downloaded header bytes timed out after ${bufferBudgetMs}ms.`,
            overallController.signal,
          );
          headerBytes = new Uint8Array(sliceBuffer);
        }
      } catch (dlErr) {
        const timedOut =
          isStorageTimeoutError(dlErr) ||
          isStorageTimeoutError(overallController.signal.reason);
        const detail = toSafeErrorDetail(
          dlErr,
          rangeErrorDetail ?? "Unable to read uploaded document bytes",
        );
        deps.onError?.("fallback-download-error", detail);
        return {
          exists: true,
          sizeBytes: rawSize,
          contentType: rawContentType,
          headerBytes: null,
          ooxmlEntries: null,
          timedOut,
          error: detail,
        };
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
    const timedOut =
      isStorageTimeoutError(err) ||
      isStorageTimeoutError(overallController.signal.reason);
    const message = toSafeErrorDetail(err, "Unknown storage inspection error");
    deps.onError?.("unexpected-inspect-error", message);
    return {
      exists: false,
      sizeBytes: null,
      contentType: null,
      headerBytes: null,
      ooxmlEntries: null,
      timedOut,
      error: message,
    };
  } finally {
    if (overallTimerId !== undefined) {
      clearTimeout(overallTimerId);
    }
    unlinkCallerSignal();
  }
}
