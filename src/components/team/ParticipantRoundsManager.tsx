"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Clock,
  Lock,
  Radio,
  RefreshCw,
  WifiOff,
  X,
} from "lucide-react";
import { syncTeamCurrentRoundsAction } from "@/app/actions/team-rounds";
import { ParticipantRoundDocuments } from "@/components/team/ParticipantRoundDocuments";
import { formatRemainingCountdown } from "@/lib/competition/round-release";
import {
  TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS,
  TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS,
  computeRemainingRoundSeconds,
  createTeamRoundsSyncController,
  diffClosedRounds,
  type ClosedRoundNoticeItem,
  type ParticipantTimedRoundItem,
  type TeamRoundsSyncController,
  type TeamRoundsSyncErrorReason,
} from "@/lib/competition/rounds-polling";

interface ParticipantRoundsManagerProps {
  initialRounds: ParticipantTimedRoundItem[];
  initialDbServerNowIso: string;
  initialDocumentsLoadError: string | null;
  emptyStateContent: React.ReactNode;
  initialRoundNumbers: Record<string, React.ReactNode>;
  initialDocumentPanels: Record<string, React.ReactNode>;
}

interface ClientSyncedSnapshot {
  baseSsrIso: string;
  rounds: ParticipantTimedRoundItem[];
  documentsLoadError: string | null;
  serverNowMs: number;
  perfAnchorMs: number;
}

export function ParticipantRoundsManager({
  initialRounds,
  initialDbServerNowIso,
  initialDocumentsLoadError,
  emptyStateContent,
  initialRoundNumbers,
  initialDocumentPanels,
}: ParticipantRoundsManagerProps) {
  const initialServerMs = useMemo(() => {
    const parsed = Date.parse(initialDbServerNowIso);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [initialDbServerNowIso]);

  const [clientSnapshot, setClientSnapshot] =
    useState<ClientSyncedSnapshot | null>(null);
  const [tickPerfMs, setTickPerfMs] = useState<{
    baseSsrIso: string;
    anchorPerfMs: number;
    nowPerfMs: number;
  } | null>(null);
  const [closedNotices, setClosedNotices] = useState<ClosedRoundNoticeItem[]>(
    [],
  );
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [isVerifyingExpiry, setIsVerifyingExpiry] = useState(false);
  const [authError, setAuthError] = useState<{
    reason: TeamRoundsSyncErrorReason;
    message: string;
  } | null>(null);

  const hasClientSynced =
    clientSnapshot !== null &&
    clientSnapshot.baseSsrIso === initialDbServerNowIso;

  const rounds = hasClientSynced ? clientSnapshot.rounds : initialRounds;
  const documentsLoadError = hasClientSynced
    ? clientSnapshot.documentsLoadError
    : initialDocumentsLoadError;
  const activeServerNowMs = hasClientSynced
    ? clientSnapshot.serverNowMs
    : initialServerMs;

  const roundsRef = useRef<ParticipantTimedRoundItem[]>(rounds);
  const serverNowMsRef = useRef<number>(activeServerNowMs);
  const perfAnchorRef = useRef<number>(0);
  const controllerRef = useRef<TeamRoundsSyncController | null>(null);
  const expiryTriggeredKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    roundsRef.current = rounds;
  }, [rounds]);

  useEffect(() => {
    serverNowMsRef.current = activeServerNowMs;
  }, [activeServerNowMs]);

  useEffect(() => {
    if (!hasClientSynced) {
      perfAnchorRef.current = performance.now();
    }
  }, [hasClientSynced, initialDbServerNowIso]);

  // 1-second countdown ticker + zero-expiry server revalidation while active rounds exist
  const hasActiveRounds = rounds.length > 0 && authError === null;
  useEffect(() => {
    if (!hasActiveRounds) {
      return;
    }

    const intervalId = window.setInterval(() => {
      const nowPerf = performance.now();
      if (perfAnchorRef.current === 0) {
        perfAnchorRef.current = nowPerf;
      }
      const anchorPerf = perfAnchorRef.current;
      const elapsed = Math.max(0, nowPerf - anchorPerf);

      setTickPerfMs({
        baseSsrIso: initialDbServerNowIso,
        anchorPerfMs: anchorPerf,
        nowPerfMs: nowPerf,
      });

      let shouldVerifyExpiry = false;
      for (const item of roundsRef.current) {
        const remaining = computeRemainingRoundSeconds({
          serverNowMs: serverNowMsRef.current,
          expiresAtIso: item.expiresAt,
          elapsedPerfMs: elapsed,
        });
        if (remaining === 0) {
          const expiryKey = `${item.roundId}:${item.expiresAt}`;
          if (!expiryTriggeredKeysRef.current.has(expiryKey)) {
            expiryTriggeredKeysRef.current.add(expiryKey);
            shouldVerifyExpiry = true;
          }
        }
      }

      if (shouldVerifyExpiry) {
        setIsVerifyingExpiry(true);
        void controllerRef.current?.syncNow("expiry");
      }
    }, 1000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [hasActiveRounds, initialDbServerNowIso]);

  // Server-authoritative polling controller (4s while active, 5s standby for reopens, immediate on expiry/visibility)
  const pollIntervalMs = hasActiveRounds
    ? TEAM_ROUNDS_ACTIVE_POLL_INTERVAL_MS
    : TEAM_ROUNDS_IDLE_POLL_INTERVAL_MS;

  useEffect(() => {
    if (authError !== null) {
      return;
    }

    const controller = createTeamRoundsSyncController({
      fetchSnapshot: () => syncTeamCurrentRoundsAction(),
      onSynced: ({
        dbServerNowIso,
        rounds: nextRounds,
        documentsLoadError: nextDocsErr,
      }) => {
        const nextServerMs = Date.parse(dbServerNowIso);
        const safeServerMs = Number.isFinite(nextServerMs) ? nextServerMs : 0;
        const nowPerf = performance.now();
        const prevRounds = roundsRef.current;
        const newlyClosed = diffClosedRounds(prevRounds, nextRounds);
        const nextActiveIds = new Set(
          nextRounds.map((r) => r.roundId.trim().toLowerCase()),
        );

        const validExpiryKeys = new Set(
          nextRounds.map((r) => `${r.roundId}:${r.expiresAt}`),
        );
        for (const key of Array.from(expiryTriggeredKeysRef.current)) {
          if (!validExpiryKeys.has(key)) {
            expiryTriggeredKeysRef.current.delete(key);
          }
        }

        roundsRef.current = nextRounds;
        serverNowMsRef.current = safeServerMs;
        perfAnchorRef.current = nowPerf;

        setClientSnapshot({
          baseSsrIso: initialDbServerNowIso,
          rounds: nextRounds,
          documentsLoadError: nextDocsErr,
          serverNowMs: safeServerMs,
          perfAnchorMs: nowPerf,
        });
        setTickPerfMs({
          baseSsrIso: initialDbServerNowIso,
          anchorPerfMs: nowPerf,
          nowPerfMs: nowPerf,
        });
        setConnectionError(null);
        setIsVerifyingExpiry(false);

        if (newlyClosed.length > 0 || nextActiveIds.size > 0) {
          setClosedNotices((prev) => {
            const withoutReopened = prev.filter(
              (item) => !nextActiveIds.has(item.roundId.trim().toLowerCase()),
            );
            const existingIds = new Set(
              withoutReopened.map((item) => item.roundId.trim().toLowerCase()),
            );
            const appended = newlyClosed.filter(
              (item) => !existingIds.has(item.roundId.trim().toLowerCase()),
            );
            return [...appended, ...withoutReopened];
          });
        }
      },
      onTransientError: ({ message }) => {
        setConnectionError(message);
        setIsVerifyingExpiry(false);
      },
      onTerminalAuthError: ({ reason, message }) => {
        setConnectionError(null);
        setIsVerifyingExpiry(false);
        setAuthError({ reason, message });
      },
    });

    controllerRef.current = controller;

    const intervalId = window.setInterval(() => {
      if (window.document.visibilityState === "visible") {
        void controller.syncNow("poll");
      }
    }, pollIntervalMs);

    const handleVisibilityChange = () => {
      if (window.document.visibilityState === "visible") {
        void controller.syncNow("visibility");
      }
    };
    window.document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      controller.stop();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      window.clearInterval(intervalId);
      window.document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange,
      );
    };
  }, [authError, initialDbServerNowIso, pollIntervalMs]);

  const elapsedPerfMs = useMemo(() => {
    if (!tickPerfMs || tickPerfMs.baseSsrIso !== initialDbServerNowIso) {
      return 0;
    }
    const anchor = hasClientSynced
      ? clientSnapshot.perfAnchorMs
      : tickPerfMs.anchorPerfMs;
    return Math.max(0, tickPerfMs.nowPerfMs - anchor);
  }, [clientSnapshot, hasClientSynced, initialDbServerNowIso, tickPerfMs]);

  if (authError !== null) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-red-400/45 bg-[#350A0A] p-6 text-[#F5F0EC]"
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <Lock
              className="mt-0.5 h-5 w-5 shrink-0 text-red-300"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h2 className="font-display text-sm font-bold text-[#F5F0EC]">
                {authError.reason === "organiser_forbidden"
                  ? "Participant Access Only"
                  : "Team Session Ended"}
              </h2>
              <p className="text-sm leading-relaxed text-[#B9AAA5]">
                {authError.message}
              </p>
            </div>
          </div>

          <Link
            href={
              authError.reason === "organiser_forbidden"
                ? "/"
                : `/team/login?next=${encodeURIComponent("/team/rounds")}`
            }
            className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-md bg-[#D9AD61] px-4 py-2 text-xs font-semibold text-[#200000] transition-colors hover:bg-[#E4BC77] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
          >
            {authError.reason === "organiser_forbidden"
              ? "Return to Organiser CMS"
              : "Sign In Again"}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {connectionError ? (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col gap-3 rounded-lg border border-amber-400/45 bg-[#350A0A] px-4 py-3 text-sm text-[#F5F0EC] sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <WifiOff
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-300"
              aria-hidden="true"
            />
            <div className="space-y-0.5">
              <p className="font-medium text-amber-200">
                Checking round status — reconnecting...
              </p>
              <p className="text-xs text-[#B9AAA5]">{connectionError}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void controllerRef.current?.syncNow("manual")}
            className="inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border border-amber-400/40 bg-[#2B0808] px-3 py-1.5 text-xs font-medium text-amber-100 transition-colors hover:border-[#D9AD61] hover:bg-[#401010] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry Now</span>
          </button>
        </div>
      ) : null}

      {closedNotices.length > 0 ? (
        <div
          role="status"
          aria-live="polite"
          className="space-y-2 rounded-lg border border-red-400/40 bg-[#2B0808] p-4 text-[#F5F0EC]"
        >
          {closedNotices.map((closed) => (
            <div
              key={closed.roundId}
              className="flex items-start justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <Lock
                  className="mt-0.5 h-4 w-4 shrink-0 text-red-300"
                  aria-hidden="true"
                />
                <div className="space-y-0.5">
                  <p className="text-sm font-semibold text-[#F5F0EC]">
                    Round Closed — {closed.eventCode} · Round{" "}
                    {closed.roundNumber} ({closed.roundName})
                  </p>
                  <p className="text-xs text-[#B9AAA5]">
                    This round window has closed and access to its round
                    documents is no longer available.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label={`Dismiss notice for ${closed.eventCode} Round ${closed.roundNumber}`}
                onClick={() =>
                  setClosedNotices((prev) =>
                    prev.filter((item) => item.roundId !== closed.roundId),
                  )
                }
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[#542525] bg-[#350A0A] text-[#B9AAA5] transition-colors hover:border-[#D9AD61] hover:text-[#F5F0EC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {rounds.length === 0 ? (
        emptyStateContent
      ) : (
        <ul className="grid gap-5 md:grid-cols-2">
          {rounds.map((item) => {
            const remainingSeconds = computeRemainingRoundSeconds({
              serverNowMs: activeServerNowMs,
              expiresAtIso: item.expiresAt,
              elapsedPerfMs,
            });
            const awaitingExpiryConfirmation = remainingSeconds === 0;

            return (
              <li key={item.roundId}>
                <article className="flex h-full flex-col justify-between overflow-hidden rounded-lg border border-[#542525] bg-[#2B0808] transition-colors hover:border-[#D9AD61]/55">
                  <div className="flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#542525] bg-[#350A0A] px-5 py-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold uppercase tracking-wide text-[#D9AD61]">
                          {item.eventCode}
                        </span>
                        <span
                          className="text-xs text-[#542525]"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <span className="font-display text-xs font-semibold text-[#F5F0EC]">
                          {!hasClientSynced && initialRoundNumbers[item.roundId]
                            ? initialRoundNumbers[item.roundId]
                            : `Round ${item.roundNumber}`}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {awaitingExpiryConfirmation ? (
                          <span className="inline-flex items-center gap-1.5 rounded border border-amber-400/40 bg-amber-950/60 px-2.5 py-0.5 text-xs font-semibold text-amber-200">
                            <AlertTriangle
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                            <span>
                              {isVerifyingExpiry || connectionError
                                ? "Checking status..."
                                : "Closing check..."}
                            </span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 rounded border border-emerald-400/40 bg-emerald-950/60 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
                            <Radio className="h-3 w-3" aria-hidden="true" />
                            <span>Open Now</span>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-medium text-[#B9AAA5]">
                            {item.eventName}
                          </p>
                          <h2 className="mt-1 font-display text-lg font-bold text-[#F5F0EC]">
                            {item.roundName}
                          </h2>
                        </div>

                        <div
                          aria-label={`Time remaining for ${item.eventCode} Round ${item.roundNumber}`}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#542525] bg-[#200000] px-2.5 py-1.5"
                        >
                          <Clock
                            className="h-3.5 w-3.5 text-[#D9AD61]"
                            aria-hidden="true"
                          />
                          <span className="font-mono text-sm font-bold tabular-nums text-[#F5F0EC]">
                            {formatRemainingCountdown(remainingSeconds)}
                          </span>
                        </div>
                      </div>

                      <p className="mt-2.5 text-sm leading-relaxed text-[#B9AAA5]">
                        {item.roundDescription?.trim()
                          ? item.roundDescription
                          : "No round description has been added yet."}
                      </p>
                    </div>
                  </div>

                  <div className="px-5 pb-5">
                    {!hasClientSynced && initialDocumentPanels[item.roundId] ? (
                      initialDocumentPanels[item.roundId]
                    ) : (
                      <ParticipantRoundDocuments
                        eventCode={item.eventCode}
                        roundNumber={item.roundNumber}
                        roundName={item.roundName}
                        documents={item.documents}
                        loadError={documentsLoadError}
                      />
                    )}
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
