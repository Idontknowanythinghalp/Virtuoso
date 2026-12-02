"use client";

import React, { useState } from "react";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
} from "lucide-react";
import { downloadParticipantExcelDocumentAction } from "@/app/actions/team-documents";
import { triggerSignedFileDownload } from "@/lib/documents/client-download";
import {
  formatFileSizeBytes,
  getCompetitionDocumentFormatLabel,
} from "@/lib/documents/validation";
import type { ParticipantRoundDocumentItem } from "@/types/competition";

interface ParticipantRoundDocumentsProps {
  eventCode: string;
  roundNumber: number;
  roundName?: string;
  documents: ParticipantRoundDocumentItem[];
  loadError: string | null;
}

export function ParticipantRoundDocuments({
  eventCode,
  roundNumber,
  documents,
  loadError,
}: ParticipantRoundDocumentsProps) {
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{
    documentId: string;
    message: string;
  } | null>(null);

  async function handleExcelDownload(documentId: string) {
    if (downloadingDocId !== null) return;
    setDownloadError(null);
    setDownloadingDocId(documentId);

    try {
      const result = await downloadParticipantExcelDocumentAction(documentId);
      if (!result.ok) {
        setDownloadError({
          documentId,
          message: result.message,
        });
        return;
      }

      triggerSignedFileDownload(result.downloadUrl, result.downloadFilename);
    } catch {
      setDownloadError({
        documentId,
        message:
          "Unable to download this Excel workbook right now. Please try again.",
      });
    } finally {
      setDownloadingDocId(null);
    }
  }

  return (
    <div className="border-t border-[#542525] pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-[#F5F0EC]">
          Round Documents
        </h3>
        {!loadError && documents.length > 0 ? (
          <span className="font-mono text-xs tabular-nums text-[#B9AAA5]">
            {documents.length} {documents.length === 1 ? "file" : "files"}
          </span>
        ) : null}
      </div>

      {loadError ? (
        <div
          role="alert"
          className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-400/45 bg-[#350A0A] px-3 py-2.5 text-xs text-amber-200"
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
            aria-hidden="true"
          />
          <span>{loadError}</span>
        </div>
      ) : documents.length === 0 ? (
        <p className="mt-2.5 rounded-md border border-[#542525] bg-[#350A0A] px-3 py-2.5 text-xs text-[#B9AAA5]">
          No documents have been attached to this round yet.
        </p>
      ) : (
        <ul className="mt-2.5 space-y-2">
          {documents.map((doc) => {
            const isExcel =
              doc.documentKind === "xlsx" || doc.documentKind === "xls";
            const formatLabel = getCompetitionDocumentFormatLabel(doc.mimeType);
            const isDownloading = downloadingDocId === doc.id;
            const itemError =
              downloadError?.documentId === doc.id
                ? downloadError.message
                : null;

            return (
              <li
                key={doc.id}
                className="rounded-md border border-[#542525] bg-[#350A0A] px-3.5 py-2.5 space-y-2"
              >
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[#542525] bg-[#2B0808] text-[#D9AD61]">
                      {isExcel ? (
                        <FileSpreadsheet
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                      ) : (
                        <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-[#F5F0EC]">
                          {doc.title}
                        </p>
                        <span className="inline-flex shrink-0 items-center rounded border border-[#542525] bg-[#2B0808] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#D9AD61]">
                          {formatLabel}
                        </span>
                      </div>
                      {isExcel ? (
                        <p className="truncate font-mono text-[11px] text-[#B9AAA5]">
                          {doc.originalFilename} ·{" "}
                          {formatFileSizeBytes(doc.fileSizeBytes)}
                        </p>
                      ) : (
                        <p className="font-mono text-[11px] tabular-nums text-[#B9AAA5]">
                          {formatFileSizeBytes(doc.fileSizeBytes)}
                        </p>
                      )}
                    </div>
                  </div>

                  {isExcel ? (
                    <button
                      type="button"
                      disabled={downloadingDocId !== null}
                      onClick={() => void handleExcelDownload(doc.id)}
                      aria-label={`Download ${doc.title} (${formatLabel}, ${eventCode} Round ${roundNumber})`}
                      className="inline-flex min-h-10 w-full shrink-0 items-center justify-center gap-1.5 rounded-md border border-[#D9AD61]/60 bg-[#401010] px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#D9AD61] hover:text-[#200000] disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61] sm:w-auto"
                    >
                      <Download
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span>
                        {isDownloading ? "Preparing..." : "Download"}
                      </span>
                    </button>
                  ) : (
                    <a
                      href={`/team/documents/${doc.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`View Document: ${doc.title} (${eventCode} Round ${roundNumber}) in a new tab`}
                      className="inline-flex min-h-10 w-full shrink-0 items-center justify-center gap-1.5 rounded-md border border-[#D9AD61]/60 bg-[#401010] px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#D9AD61] hover:text-[#200000] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61] sm:w-auto"
                    >
                      <span>View Document</span>
                      <ExternalLink
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                    </a>
                  )}
                </div>

                {itemError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded border border-red-400/45 bg-[#2B0808] px-2.5 py-2 text-xs text-red-200"
                  >
                    <AlertTriangle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300"
                      aria-hidden="true"
                    />
                    <span>{itemError}</span>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
