"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import {
  checkParticipantDocumentAccessAction,
  viewParticipantRoundDocumentAction,
} from "@/app/actions/team-documents";
import { BrandMark } from "@/components/cms/BrandMark";
import { PdfDocumentViewer } from "@/components/team/PdfDocumentViewer";
import {
  DOCUMENT_ACCESS_POLL_INTERVAL_MS,
  createDocumentAccessPollController,
  isTerminalAccessRevocationReason,
  type DocumentAccessPollController,
} from "@/lib/documents/viewer-access-polling";
import { isDiscouragedPdfShortcut } from "@/lib/documents/pdf-preview";
import type {
  ParticipantDocumentViewDenyReason,
  ParticipantDocumentViewerContext,
} from "@/types/competition";

interface DedicatedPdfViewerClientProps {
  document: ParticipantDocumentViewerContext;
  teamCode: string;
}

type ViewerLoadState =
  | { status: "loading" }
  | {
      status: "ready";
      viewUrl: string;
      expiresInSeconds: number;
      refreshNonce: number;
    }
  | {
      status: "revoked";
      reason: ParticipantDocumentViewDenyReason;
      message: string;
    }
  | {
      status: "error";
      reason: ParticipantDocumentViewDenyReason;
      message: string;
    };

export function DedicatedPdfViewerClient({
  document,
  teamCode,
}: DedicatedPdfViewerClientProps) {
  const [viewState, setViewState] = useState<ViewerLoadState>({
    status: "loading",
  });
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [accessWarning, setAccessWarning] = useState<string | null>(null);

  const viewerShellRef = useRef<HTMLDivElement | null>(null);
  const isTerminalRevokedRef = useRef(false);
  const pollControllerRef = useRef<DocumentAccessPollController | null>(null);
  const urlRequestSeqRef = useRef(0);

  const loadAuthorizedUrl = useCallback(
    async (isRefresh: boolean) => {
      if (isTerminalRevokedRef.current) {
        return;
      }

      const seq = ++urlRequestSeqRef.current;

      if (isRefresh) {
        setIsRefreshing(true);
      } else {
        setViewState({ status: "loading" });
      }

      try {
        const result = await viewParticipantRoundDocumentAction(document.id);

        if (isTerminalRevokedRef.current || seq !== urlRequestSeqRef.current) {
          return;
        }

        if (!result.ok) {
          if (isTerminalAccessRevocationReason(result.reason)) {
            isTerminalRevokedRef.current = true;
            pollControllerRef.current?.markRevoked();
            setAccessWarning(null);
            setViewState({
              status: "revoked",
              reason: result.reason,
              message: result.message,
            });
            return;
          }

          setViewState({
            status: "error",
            reason: result.reason,
            message: result.message,
          });
          return;
        }

        setAccessWarning(null);
        setViewState((prev) => {
          if (isTerminalRevokedRef.current || prev.status === "revoked") {
            return prev;
          }
          return {
            status: "ready",
            viewUrl: result.viewUrl,
            expiresInSeconds: result.expiresInSeconds,
            refreshNonce: prev.status === "ready" ? prev.refreshNonce + 1 : 1,
          };
        });
      } catch {
        if (isTerminalRevokedRef.current) {
          return;
        }
        setViewState({
          status: "error",
          reason: "error",
          message:
            "Unable to open this document right now. Please try again.",
        });
      } finally {
        setIsRefreshing(false);
      }
    },
    [document.id],
  );

  useEffect(() => {
    let cancelled = false;
    const seq = ++urlRequestSeqRef.current;

    async function fetchInitialViewUrl() {
      try {
        const result = await viewParticipantRoundDocumentAction(document.id);
        if (
          cancelled ||
          isTerminalRevokedRef.current ||
          seq !== urlRequestSeqRef.current
        ) {
          return;
        }

        if (!result.ok) {
          if (isTerminalAccessRevocationReason(result.reason)) {
            isTerminalRevokedRef.current = true;
            pollControllerRef.current?.markRevoked();
            setAccessWarning(null);
            setViewState({
              status: "revoked",
              reason: result.reason,
              message: result.message,
            });
            return;
          }

          setViewState({
            status: "error",
            reason: result.reason,
            message: result.message,
          });
          return;
        }

        setAccessWarning(null);
        setViewState((prev) => {
          if (isTerminalRevokedRef.current || prev.status === "revoked") {
            return prev;
          }
          return {
            status: "ready",
            viewUrl: result.viewUrl,
            expiresInSeconds: result.expiresInSeconds,
            refreshNonce: 1,
          };
        });
      } catch {
        if (
          cancelled ||
          isTerminalRevokedRef.current ||
          seq !== urlRequestSeqRef.current
        ) {
          return;
        }
        setViewState({
          status: "error",
          reason: "error",
          message:
            "Unable to open this document right now. Please try again.",
        });
      }
    }

    void fetchInitialViewUrl();
    return () => {
      cancelled = true;
    };
  }, [document.id]);

  // Scoped keyboard deterrent inside the dedicated PDF viewer shell only
  useEffect(() => {
    const shell = viewerShellRef.current;
    if (!shell) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isDiscouragedPdfShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    shell.addEventListener("keydown", handleKeyDown);
    return () => {
      shell.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Lightweight background polling (every 4s) to detect round closure or session revocation
  const shouldPollAccess =
    viewState.status === "loading" || viewState.status === "ready";

  useEffect(() => {
    if (!shouldPollAccess || isTerminalRevokedRef.current) {
      return;
    }

    const controller = createDocumentAccessPollController({
      checkAccess: () => checkParticipantDocumentAccessAction(document.id),
      onRevoke: ({ reason, message }) => {
        isTerminalRevokedRef.current = true;
        setAccessWarning(null);
        setIsRefreshing(false);
        setViewState({
          status: "revoked",
          reason,
          message,
        });
      },
      onTransientError: ({ message }) => {
        setAccessWarning(message);
      },
      onAccessible: () => {
        setAccessWarning(null);
      },
    });

    pollControllerRef.current = controller;

    const intervalId = window.setInterval(() => {
      void controller.checkOnce();
    }, DOCUMENT_ACCESS_POLL_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (window.document.visibilityState === "visible") {
        void controller.checkOnce();
      }
    };
    window.document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      controller.stop();
      if (pollControllerRef.current === controller) {
        pollControllerRef.current = null;
      }
      window.clearInterval(intervalId);
      window.document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange,
      );
    };
  }, [document.id, shouldPollAccess]);

  const terminalReason =
    viewState.status === "revoked" || viewState.status === "error"
      ? viewState.reason
      : null;

  const isAuthFailure =
    terminalReason === "unauthenticated" ||
    terminalReason === "invalid_team_session";
  const isOrganiserFailure = terminalReason === "organiser_forbidden";
  const isTransientFailure =
    viewState.status === "error" && viewState.reason === "error";
  const isRevoked = viewState.status === "revoked";

  const revokedHeading = isAuthFailure
    ? "Team Session Ended"
    : isOrganiserFailure
      ? "Participant Access Only"
      : viewState.status === "revoked" && viewState.reason === "not_visible"
        ? "Round Closed — Access Revoked"
        : "Document Access Unavailable";

  return (
    <div
      ref={viewerShellRef}
      tabIndex={-1}
      onContextMenu={(e) => e.preventDefault()}
      className="flex h-dvh flex-col overflow-hidden bg-[#200000] text-[#F5F0EC] focus:outline-none"
    >
      <header className="shrink-0 border-b border-[#542525] bg-[#200000] px-3 py-2.5 sm:px-5 sm:py-3">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <BrandMark
              src="/brand/virtuoso-emblem.png"
              alt="Virtuoso Emblem"
              className="h-9 w-9 shrink-0 rounded-md border border-[#542525] bg-[#2B0808] object-contain p-1"
              fallbackLabel="V"
            />
            <div className="min-w-0">
              <p className="truncate font-mono text-[11px] font-medium tracking-wide text-[#D9AD61]">
                {document.eventCode} · Round {document.roundNumber} ·{" "}
                {document.roundName}
              </p>
              <h1 className="truncate font-display text-sm font-bold text-[#F5F0EC] sm:text-base">
                {document.title}
              </h1>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <div className="hidden items-center gap-1.5 rounded-md border border-[#542525] bg-[#2B0808] px-2.5 py-1.5 sm:inline-flex">
              <span className="text-[11px] font-medium text-[#B9AAA5]">
                Team
              </span>
              <span className="font-mono text-xs font-semibold tracking-wide text-[#D9AD61]">
                {teamCode}
              </span>
            </div>

            <button
              type="button"
              disabled={
                isRefreshing || viewState.status === "loading" || isRevoked
              }
              onClick={() => void loadAuthorizedUrl(viewState.status === "ready")}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-[#542525] bg-[#350A0A] px-3 py-1.5 text-xs font-medium whitespace-nowrap text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#401010] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${isRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>{isRefreshing ? "Refreshing..." : "Refresh Link"}</span>
            </button>
          </div>
        </div>
      </header>

      <div className="shrink-0 border-b border-[#542525] bg-[#2B0808] px-3 py-1.5 text-[11px] leading-relaxed text-[#B9AAA5] sm:px-5 sm:text-xs">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
          <span>
            {isRevoked
              ? "Access revoked — this document can no longer be viewed."
              : "Read-only round document viewer. Close this tab to return to Current Rounds."}
          </span>
          {isRevoked ? (
            <span className="font-mono text-[11px] text-red-300">
              Access revoked
            </span>
          ) : viewState.status === "ready" ? (
            <span className="font-mono text-[11px] text-[#D9AD61]">
              {accessWarning
                ? `${accessWarning} · Link ${viewState.expiresInSeconds}s`
                : `Link expires in ${viewState.expiresInSeconds}s`}
            </span>
          ) : null}
        </div>
      </div>

      <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col p-1.5 sm:p-3">
        {viewState.status === "loading" ? (
          <div
            role="status"
            aria-live="polite"
            className="flex h-full flex-col items-center justify-center gap-3 rounded border border-[#542525] bg-[#190303] p-6 text-center"
          >
            <Loader2
              className="h-7 w-7 animate-spin text-[#D9AD61]"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <p className="text-sm font-medium text-[#F5F0EC]">
                Authorising document access...
              </p>
              <p className="text-xs text-[#B9AAA5]">
                Verifying your team session and round release status.
              </p>
            </div>
          </div>
        ) : viewState.status === "revoked" ? (
          <div className="flex h-full items-center justify-center rounded border border-[#542525] bg-[#190303] p-4">
            <section
              role="alert"
              aria-live="assertive"
              className="w-full max-w-md space-y-4 rounded-lg border border-red-400/45 bg-[#2B0808] p-6 text-center text-[#F5F0EC]"
            >
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-red-400/40 bg-[#350A0A] text-red-300">
                <Lock className="h-5 w-5" aria-hidden="true" />
              </div>

              <div className="space-y-1.5">
                <h2 className="font-display text-base font-bold text-[#F5F0EC]">
                  {revokedHeading}
                </h2>
                <p className="text-sm leading-relaxed text-[#B9AAA5]">
                  {viewState.message}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                {isAuthFailure ? (
                  <Link
                    href={`/team/login?next=${encodeURIComponent(`/team/documents/${document.id}`)}`}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-[#D9AD61] px-4 py-2 text-xs font-semibold text-[#200000] transition-colors hover:bg-[#E4BC77] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
                  >
                    <span>Sign In Again</span>
                  </Link>
                ) : isOrganiserFailure ? (
                  <Link
                    href="/"
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-[#D9AD61] px-4 py-2 text-xs font-semibold text-[#200000] transition-colors hover:bg-[#E4BC77] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
                  >
                    <span>Return to Organiser CMS</span>
                  </Link>
                ) : (
                  <Link
                    href="/team/rounds"
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-md border border-[#542525] bg-[#350A0A] px-4 py-2 text-xs font-medium text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#401010] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Return to Current Rounds</span>
                  </Link>
                )}
              </div>
            </section>
          </div>
        ) : viewState.status === "error" ? (
          <div className="flex h-full items-center justify-center rounded border border-[#542525] bg-[#190303] p-4">
            <section
              role="alert"
              className="w-full max-w-md space-y-4 rounded-lg border border-red-400/45 bg-[#2B0808] p-6 text-center text-[#F5F0EC]"
            >
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-red-400/40 bg-[#350A0A] text-red-300">
                <AlertTriangle className="h-5 w-5" aria-hidden="true" />
              </div>

              <div className="space-y-1.5">
                <h2 className="font-display text-base font-bold text-[#F5F0EC]">
                  Document Unavailable
                </h2>
                <p className="text-sm leading-relaxed text-[#B9AAA5]">
                  {viewState.message}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                {isTransientFailure ? (
                  <button
                    type="button"
                    onClick={() => void loadAuthorizedUrl(false)}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-[#D9AD61] px-4 py-2 text-xs font-semibold text-[#200000] transition-colors hover:bg-[#E4BC77] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Try Again</span>
                  </button>
                ) : null}

                <Link
                  href="/team/rounds"
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-md border border-[#542525] bg-[#350A0A] px-4 py-2 text-xs font-medium text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#401010] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Return to Current Rounds</span>
                </Link>
              </div>
            </section>
          </div>
        ) : (
          <PdfDocumentViewer
            key={`${document.id}-${viewState.refreshNonce}`}
            viewUrl={viewState.viewUrl}
            title={document.title}
            expiresInSeconds={viewState.expiresInSeconds}
            isRefreshingLink={isRefreshing}
            onRefreshLink={() => void loadAuthorizedUrl(true)}
            isRevoked={false}
          />
        )}
      </main>
    </div>
  );
}
