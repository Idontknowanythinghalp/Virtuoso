"use client";

import React from "react";
import { AlertTriangle, ExternalLink, FileText } from "lucide-react";
import { formatFileSizeBytes } from "@/lib/documents/validation";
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
          {documents.map((doc) => (
            <li
              key={doc.id}
              className="flex flex-col gap-2.5 rounded-md border border-[#542525] bg-[#350A0A] px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[#542525] bg-[#2B0808] text-[#D9AD61]">
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-[#F5F0EC]">
                    {doc.title}
                  </p>
                  <p className="font-mono text-[11px] tabular-nums text-[#B9AAA5]">
                    {formatFileSizeBytes(doc.fileSizeBytes)}
                  </p>
                </div>
              </div>

              <a
                href={`/team/documents/${doc.id}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`View Document: ${doc.title} (${eventCode} Round ${roundNumber}) in a new tab`}
                className="inline-flex min-h-10 w-full shrink-0 items-center justify-center gap-1.5 rounded-md border border-[#D9AD61]/60 bg-[#401010] px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#D9AD61] hover:text-[#200000] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61] sm:w-auto"
              >
                <span>View Document</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
