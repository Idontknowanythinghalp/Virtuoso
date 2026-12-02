import {
  COMPETITION_DOCUMENTS_BUCKET,
  getCompetitionDocumentSpecByFilename,
} from "@/lib/documents/validation";
import type {
  DirectUploadStage,
  DocumentOperationResult,
  SignedUploadIntentResult,
} from "@/types/competition";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";

export type { DirectUploadStage };

export interface DirectDocumentUploadDeps {
  requestIntent: (params: {
    title: string;
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
  }) => Promise<SignedUploadIntentResult>;
  uploadToSignedUrl: (
    path: string,
    token: string,
    file: File,
    options: {
      contentType: string;
      cacheControl: string;
      upsert: boolean;
    },
  ) => Promise<{ error: { message?: string } | null }>;
  finalizeUpload: (params: {
    title: string;
    originalFilename: string;
    storageObjectPath: string;
  }) => Promise<DocumentOperationResult>;
  onStageChange?: (stage: DirectUploadStage) => void;
}

export type DirectPdfUploadDeps = DirectDocumentUploadDeps;

function classifyDirectUploadErrorMessage(rawMessage?: string): string {
  const normalized = (rawMessage ?? "").toLowerCase();
  if (
    normalized.includes("expir") ||
    normalized.includes("jwt") ||
    normalized.includes("token")
  ) {
    return "Upload permission expired before the transfer completed. Please try uploading again.";
  }
  if (
    normalized.includes("already exists") ||
    normalized.includes("duplicate")
  ) {
    return "The allocated upload path was already used. Please try again.";
  }
  if (
    normalized.includes("maximum allowed size") ||
    normalized.includes("payload too large") ||
    normalized.includes("413")
  ) {
    return "File exceeds the maximum allowed size of 25 MB.";
  }
  if (normalized.includes("mime")) {
    return "The file type is not permitted by private document storage. Upload a valid PDF, .xlsx, or .xls file.";
  }
  return "Direct upload to private storage failed. Please check your connection and try again.";
}

export function resolveUploadMimeType(file: File): string {
  const trimmed = (file.type ?? "").trim().toLowerCase();
  if (trimmed.length > 0) {
    return trimmed;
  }

  // Fallback to extension-derived MIME only when the browser leaves file.type empty;
  // non-empty unsupported or mismatched MIME types are preserved so server validation rejects them.
  return getCompetitionDocumentSpecByFilename(file.name)?.mimeType ?? "";
}

export async function runDirectDocumentUploadFlowWithDeps(
  input: {
    title: string;
    file: File;
  },
  deps: DirectDocumentUploadDeps,
): Promise<DocumentOperationResult> {
  let currentStage: DirectUploadStage = "requesting_permission";
  try {
    deps.onStageChange?.(currentStage);
    const resolvedMimeType = resolveUploadMimeType(input.file);
    const intent = await deps.requestIntent({
      title: input.title,
      fileName: input.file.name,
      mimeType: resolvedMimeType,
      fileSizeBytes: input.file.size,
    });

    if (!intent.ok || !intent.storageObjectPath || !intent.token) {
      return {
        ok: false,
        message:
          intent.message || "Unable to obtain permission for direct upload.",
      };
    }

    currentStage = "uploading_storage";
    deps.onStageChange?.(currentStage);
    let uploadResult: { error: { message?: string } | null };
    try {
      uploadResult = await deps.uploadToSignedUrl(
        intent.storageObjectPath,
        intent.token,
        input.file,
        {
          contentType: resolvedMimeType,
          cacheControl: "no-store",
          upsert: false,
        },
      );
    } catch {
      return {
        ok: false,
        message:
          "Direct upload to private storage failed due to a network error. Please try again.",
      };
    }

    if (uploadResult.error) {
      return {
        ok: false,
        message: classifyDirectUploadErrorMessage(uploadResult.error.message),
      };
    }

    currentStage = "finalising";
    deps.onStageChange?.(currentStage);
    const finalResult = await deps.finalizeUpload({
      title: input.title,
      originalFilename: input.file.name,
      storageObjectPath: intent.storageObjectPath,
    });

    return finalResult;
  } catch (err) {
    if (currentStage === "finalising") {
      const detail = err instanceof Error ? err.message : "";
      const isTimeout = /timed?\s*out|504|timeout/i.test(detail);
      return {
        ok: false,
        message: isTimeout
          ? "The file was uploaded to temporary storage, but server verification and saving timed out. The document was not saved; please try again."
          : "The file was uploaded to temporary storage, but server verification and saving failed unexpectedly. The document was not saved; please try again.",
      };
    }

    return {
      ok: false,
      message: "Unexpected error during direct document upload. Please try again.",
    };
  }
}

export async function executeRoundDocumentUploadUiFlow(params: {
  runUpload: () => Promise<DocumentOperationResult>;
  isMounted: () => boolean;
  setStage: (stage: DirectUploadStage | null) => void;
  setFeedback: (result: DocumentOperationResult) => void;
  onSuccess?: () => void;
  unexpectedErrorMessage: string;
  timeoutErrorMessage: string;
}): Promise<DocumentOperationResult> {
  try {
    const result = await params.runUpload();
    if (!params.isMounted()) {
      return result;
    }
    params.setFeedback(result);
    if (result.ok) {
      params.onSuccess?.();
    }
    return result;
  } catch (err) {
    const detail = err instanceof Error ? err.message : "";
    const isTimeout = /timed?\s*out|504|timeout|abort/i.test(detail);
    const fallbackResult: DocumentOperationResult = {
      ok: false,
      message: isTimeout
        ? params.timeoutErrorMessage
        : params.unexpectedErrorMessage,
    };
    if (params.isMounted()) {
      params.setFeedback(fallbackResult);
    }
    return fallbackResult;
  } finally {
    if (params.isMounted()) {
      params.setStage(null);
    }
  }
}

export const runDirectPdfUploadFlowWithDeps = runDirectDocumentUploadFlowWithDeps;

export async function uploadDocumentDirectToStorage(input: {
  title: string;
  file: File;
  requestIntent: DirectDocumentUploadDeps["requestIntent"];
  finalizeUpload: DirectDocumentUploadDeps["finalizeUpload"];
  onStageChange?: (stage: DirectUploadStage) => void;
}): Promise<DocumentOperationResult> {
  const supabase = createSupabaseBrowserClient();

  return runDirectDocumentUploadFlowWithDeps(
    {
      title: input.title,
      file: input.file,
    },
    {
      requestIntent: input.requestIntent,
      uploadToSignedUrl: async (path, token, file, options) => {
        const { error } = await supabase.storage
          .from(COMPETITION_DOCUMENTS_BUCKET)
          .uploadToSignedUrl(path, token, file, options);
        return { error };
      },
      finalizeUpload: input.finalizeUpload,
      onStageChange: input.onStageChange,
    },
  );
}

export const uploadPdfDirectToStorage = uploadDocumentDirectToStorage;
