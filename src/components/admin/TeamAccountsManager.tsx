"use client";

import React, { useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  Power,
  RefreshCw,
  Search,
  UserPlus,
  X,
  XCircle,
} from "lucide-react";
import {
  createTeamAccountAction,
  refreshTeamAccountsOverviewAction,
  resetTeamPasswordAction,
  setTeamAccountActiveAction,
} from "@/app/actions/team-accounts";
import {
  inspectTeamSessionsAction,
  revokeSingleTeamSessionAction,
  revokeTeamAllDevicesAction,
} from "@/app/actions/team-sessions";
import {
  TEAM_PASSWORD_MAX_LENGTH,
  TEAM_PASSWORD_MIN_LENGTH,
  buildTeamAccountOverviewSummary,
  filterTeamAccountOverviews,
  formatTeamAccountSessionRevocationReason,
  validateTeamPasswordClientHint,
  type TeamAccountFilter,
} from "@/lib/auth/team-accounts-shared";
import { formatIstDateTimeWithSeconds, formatIstTimestamp } from "@/lib/date-time";
import type {
  TeamSessionDetailItem,
  TeamSessionDetailsPayload,
  TeamSessionOverviewItem,
  TeamSessionOverviewPayload,
} from "@/types/team-auth";

interface TeamAccountsManagerProps {
  initialOverview: TeamSessionOverviewPayload;
  initialDetails: TeamSessionDetailsPayload | null;
  initialDetailsError?: string | null;
  adminConfigured: boolean;
}

type CredentialModalState =
  | {
      kind: "create";
      team: TeamSessionOverviewItem;
    }
  | {
      kind: "reset";
      team: TeamSessionOverviewItem;
    };

type ConfirmationModalState =
  | {
      kind: "deactivate_account";
      team: TeamSessionOverviewItem;
    }
  | {
      kind: "revoke_single";
      contingentCode: string;
      contingentName: string;
      session: TeamSessionDetailItem;
    }
  | {
      kind: "kick_out_team";
      contingentCode: string;
      contingentName: string;
      activeSessionCount: number;
    };

export function TeamAccountsManager({
  initialOverview,
  initialDetails,
  initialDetailsError = null,
  adminConfigured,
}: TeamAccountsManagerProps) {
  const [overview, setOverview] =
    useState<TeamSessionOverviewPayload>(initialOverview);
  const [selectedDetails, setSelectedDetails] =
    useState<TeamSessionDetailsPayload | null>(initialDetails);
  const [detailsError, setDetailsError] = useState<string | null>(
    initialDetailsError,
  );
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<TeamAccountFilter>("all");
  const [loadingTeamCode, setLoadingTeamCode] = useState<string | null>(null);
  const [activatingTeamCode, setActivatingTeamCode] = useState<string | null>(
    null,
  );

  const [credentialModal, setCredentialModal] =
    useState<CredentialModalState | null>(null);
  const [passwordInput, setPasswordInput] = useState("");
  const [confirmPasswordInput, setConfirmPasswordInput] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);

  const [confirmModal, setConfirmModal] =
    useState<ConfirmationModalState | null>(null);

  const [isRefreshing, startRefreshTransition] = useTransition();
  const [isInspecting, startInspectTransition] = useTransition();
  const [isMutating, startMutationTransition] = useTransition();

  const detailSectionRef = useRef<HTMLElement | null>(null);
  const passwordFieldRef = useRef<HTMLInputElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  const summary = useMemo(
    () => buildTeamAccountOverviewSummary(overview.teams),
    [overview.teams],
  );

  const filteredTeams = useMemo(
    () => filterTeamAccountOverviews(overview.teams, query, statusFilter),
    [overview.teams, query, statusFilter],
  );

  const passwordValidation = useMemo(() => {
    if (!passwordInput && !confirmPasswordInput) {
      return null;
    }
    return validateTeamPasswordClientHint(passwordInput, confirmPasswordInput);
  }, [passwordInput, confirmPasswordInput]);

  useEffect(() => {
    if (!credentialModal && !confirmModal) {
      return;
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    if (credentialModal) {
      passwordFieldRef.current?.focus();
    } else if (confirmModal) {
      confirmCancelRef.current?.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isMutating) {
        setCredentialModal(null);
        setConfirmModal(null);
        setPasswordInput("");
        setConfirmPasswordInput("");
        setModalError(null);
        lastTriggerRef.current?.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [credentialModal, confirmModal, isMutating]);

  function openCredentialModal(
    next: CredentialModalState,
    triggerElement?: HTMLElement | null,
  ) {
    lastTriggerRef.current = triggerElement ?? null;
    setPasswordInput("");
    setConfirmPasswordInput("");
    setModalError(null);
    setCredentialModal(next);
  }

  function closeCredentialModal() {
    if (isMutating) return;
    setCredentialModal(null);
    setPasswordInput("");
    setConfirmPasswordInput("");
    setModalError(null);
    lastTriggerRef.current?.focus();
  }

  function openConfirmModal(
    next: ConfirmationModalState,
    triggerElement?: HTMLElement | null,
  ) {
    lastTriggerRef.current = triggerElement ?? null;
    setConfirmModal(next);
  }

  function closeConfirmModal() {
    if (isMutating) return;
    setConfirmModal(null);
    lastTriggerRef.current?.focus();
  }

  function handleRefreshAll() {
    setFeedback(null);
    setDetailsError(null);
    const activeCode = selectedDetails?.contingentCode ?? null;

    startRefreshTransition(async () => {
      const [overviewRes, detailsRes] = await Promise.all([
        refreshTeamAccountsOverviewAction(),
        activeCode
          ? inspectTeamSessionsAction(activeCode)
          : Promise.resolve(null),
      ]);

      if (!overviewRes.ok) {
        setFeedback({ ok: false, message: overviewRes.error });
        return;
      }

      setOverview(overviewRes.overview);
      if (detailsRes) {
        if (detailsRes.ok) {
          setSelectedDetails(detailsRes.details);
        } else {
          setDetailsError(detailsRes.error);
        }
      }
    });
  }

  function handleInspectTeam(team: TeamSessionOverviewItem) {
    if (!team.hasTeamAccount) return;
    setDetailsError(null);
    setFeedback(null);
    setLoadingTeamCode(team.contingentCode);

    startInspectTransition(async () => {
      const result = await inspectTeamSessionsAction(team.contingentCode);
      setLoadingTeamCode(null);

      if (!result.ok) {
        setDetailsError(result.error);
        return;
      }

      setSelectedDetails(result.details);
      requestAnimationFrame(() => {
        detailSectionRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      });
    });
  }

  function handleActivateAccount(team: TeamSessionOverviewItem) {
    setFeedback(null);
    setActivatingTeamCode(team.contingentCode);

    startMutationTransition(async () => {
      const res = await setTeamAccountActiveAction({
        contingentId: team.contingentId,
        contingentCode: team.contingentCode,
        nextIsActive: true,
        includeDetails:
          selectedDetails?.contingentCode === team.contingentCode,
      });

      setActivatingTeamCode(null);
      setFeedback({ ok: res.ok, message: res.message });
      if (res.overview) setOverview(res.overview);
      if (res.details !== undefined) setSelectedDetails(res.details);
    });
  }

  function handleCredentialSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!credentialModal || isMutating) return;

    const clientCheck = validateTeamPasswordClientHint(
      passwordInput,
      confirmPasswordInput,
    );
    if (!clientCheck.ok) {
      setModalError(clientCheck.error);
      return;
    }

    setModalError(null);
    const modal = credentialModal;
    const submittedPassword = passwordInput;
    const submittedConfirm = confirmPasswordInput;

    startMutationTransition(async () => {
      const res =
        modal.kind === "create"
          ? await createTeamAccountAction({
              contingentId: modal.team.contingentId,
              contingentCode: modal.team.contingentCode,
              password: submittedPassword,
              confirmPassword: submittedConfirm,
            })
          : await resetTeamPasswordAction({
              contingentId: modal.team.contingentId,
              contingentCode: modal.team.contingentCode,
              newPassword: submittedPassword,
              confirmPassword: submittedConfirm,
            });

      setPasswordInput("");
      setConfirmPasswordInput("");

      if (!res.ok) {
        setModalError(res.message);
        return;
      }

      setCredentialModal(null);
      setFeedback({ ok: true, message: res.message });
      if (res.overview) {
        setOverview(res.overview);
      }
      if (selectedDetails?.contingentCode === modal.team.contingentCode) {
        const refreshedDetails = await inspectTeamSessionsAction(
          modal.team.contingentCode,
        );
        if (refreshedDetails.ok) {
          setSelectedDetails(refreshedDetails.details);
        }
      }
    });
  }

  function handleConfirmModalAction() {
    if (!confirmModal || isMutating) return;
    const current = confirmModal;

    startMutationTransition(async () => {
      if (current.kind === "deactivate_account") {
        const res = await setTeamAccountActiveAction({
          contingentId: current.team.contingentId,
          contingentCode: current.team.contingentCode,
          nextIsActive: false,
          includeDetails:
            selectedDetails?.contingentCode === current.team.contingentCode,
        });
        setConfirmModal(null);
        setFeedback({ ok: res.ok, message: res.message });
        if (res.overview) setOverview(res.overview);
        if (res.details !== undefined) setSelectedDetails(res.details);
        return;
      }

      if (current.kind === "revoke_single") {
        const res = await revokeSingleTeamSessionAction({
          contingentCode: current.contingentCode,
          sessionId: current.session.sessionId,
        });
        setConfirmModal(null);
        setFeedback({ ok: res.ok, message: res.message });
        if (res.overview) setOverview(res.overview);
        if (res.details !== undefined) setSelectedDetails(res.details);
        return;
      }

      const res = await revokeTeamAllDevicesAction({
        contingentCode: current.contingentCode,
      });
      setConfirmModal(null);
      setFeedback({ ok: res.ok, message: res.message });
      if (res.overview) setOverview(res.overview);
      if (
        res.details !== undefined &&
        selectedDetails?.contingentCode === current.contingentCode
      ) {
        setSelectedDetails(res.details);
      }
    });
  }

  return (
    <div className="space-y-8">
      {!adminConfigured ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-5 py-4 text-sm text-amber-900"
        >
          Server-side Supabase admin configuration is incomplete. You can
          inspect contingent team accounts, toggle active status, and revoke
          sessions, but creating accounts or resetting passwords requires
          configuring the server admin key.
        </div>
      ) : null}

      {/* Summary Strip */}
      <section
        aria-label="Team Account Summary"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
      >
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Accounts Provisioned
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900">
            {summary.createdAccounts}
            <span className="ml-1.5 text-sm font-normal text-slate-500">
              / {summary.totalContingents} contingents
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Pending Provisioning
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900">
            {summary.notCreatedAccounts}
            <span className="ml-1.5 text-xs font-sans font-normal text-slate-500">
              without login
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Account Activation
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-emerald-700">
            {summary.activeAccounts}
            <span className="ml-1.5 text-xs font-sans font-normal text-slate-500">
              active · {summary.inactiveAccounts} inactive
            </span>
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Active Device Sessions
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#4B0507]">
            {summary.totalActiveSessions}
            <span className="ml-1.5 text-xs font-sans font-normal text-slate-500">
              max {overview.maxSessions}/team
            </span>
          </p>
        </div>
      </section>

      {feedback ? (
        <div
          role={feedback.ok ? "status" : "alert"}
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            feedback.ok
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-red-200 bg-red-50 text-red-900"
          }`}
        >
          <div className="flex items-start gap-2.5">
            {feedback.ok ? (
              <CheckCircle2
                className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                aria-hidden="true"
              />
            ) : (
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-red-700"
                aria-hidden="true"
              />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss status message"
            className="rounded p-1 opacity-70 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {detailsError ? (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900"
        >
          {detailsError}
        </div>
      ) : null}

      {/* Selected Team Session Management Drawer */}
      {selectedDetails ? (
        <section
          ref={detailSectionRef}
          aria-labelledby="team-account-sessions-heading"
          className="rounded-lg border border-slate-300 bg-white shadow-sm"
        >
          <div className="flex flex-col gap-4 border-b border-slate-200 bg-slate-50/70 px-6 py-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="rounded bg-[#4B0507] px-2 py-0.5 font-mono text-xs font-semibold text-white">
                  {selectedDetails.contingentCode}
                </span>
                <h2
                  id="team-account-sessions-heading"
                  className="font-display text-lg font-bold text-slate-900"
                >
                  {selectedDetails.contingentName} — Device Sessions
                </h2>
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    selectedDetails.activeSessionCount > 0
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-slate-200 text-slate-700"
                  }`}
                >
                  {selectedDetails.activeSessionCount} /{" "}
                  {selectedDetails.maxSessions} active
                </span>
              </div>
              <p className="text-xs text-slate-600">
                {selectedDetails.institutionName}
                {!selectedDetails.contingentIsActive
                  ? " · Contingent Inactive"
                  : !selectedDetails.teamAccountIsActive
                    ? " · Team Account Inactive"
                    : ""}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={
                  isMutating || selectedDetails.activeSessionCount === 0
                }
                onClick={(event) =>
                  openConfirmModal(
                    {
                      kind: "kick_out_team",
                      contingentCode: selectedDetails.contingentCode,
                      contingentName: selectedDetails.contingentName,
                      activeSessionCount: selectedDetails.activeSessionCount,
                    },
                    event.currentTarget,
                  )
                }
                className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-red-300 bg-red-600 px-4 py-2 text-xs font-semibold whitespace-nowrap text-white transition-colors hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Kick out team</span>
              </button>

              <button
                type="button"
                onClick={() => setSelectedDetails(null)}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium whitespace-nowrap text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507]"
              >
                <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Close</span>
              </button>
            </div>
          </div>

          <div className="border-b border-slate-200 bg-amber-50/50 px-6 py-3 text-xs text-slate-700">
            <div className="flex items-start gap-2">
              <Info
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <p>
                Revoking one device session frees 1 slot under the{" "}
                {selectedDetails.maxSessions}-device limit while leaving the
                team&apos;s other sessions active.{" "}
                <span className="font-medium">Kick out team</span> revokes all
                active sessions for this contingent without modifying its
                account or password.
              </p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-medium text-slate-600">
                  <th scope="col" className="px-4 py-3">
                    Session ID
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Device / Browser
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Created
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Last Activity
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Expires
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {selectedDetails.sessions.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-sm text-slate-500"
                    >
                      No device sessions recorded for this team account yet.
                    </td>
                  </tr>
                ) : (
                  selectedDetails.sessions.map((session) => (
                    <tr
                      key={session.sessionId}
                      className="align-top hover:bg-slate-50/60"
                    >
                      <td className="px-4 py-3 font-mono text-xs text-slate-800">
                        <span title={session.sessionId}>
                          {session.sessionId}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {session.deviceInfoStatus}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs tabular-nums whitespace-nowrap text-slate-700">
                        {formatIstDateTimeWithSeconds(session.createdAt)}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs tabular-nums whitespace-nowrap text-slate-700">
                        {formatIstDateTimeWithSeconds(session.lastSeenAt)}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs tabular-nums whitespace-nowrap text-slate-600">
                        {session.expiresAt
                          ? formatIstDateTimeWithSeconds(session.expiresAt)
                          : "Not set (GoTrue default)"}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {session.status === "active" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                            <CheckCircle2
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                            Active
                          </span>
                        ) : session.status === "expired" ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                              <Clock className="h-3 w-3" aria-hidden="true" />
                              Expired
                            </span>
                            {session.revokedAt ? (
                              <p className="font-mono text-[11px] text-slate-500">
                                Pruned {formatIstTimestamp(session.revokedAt)}
                              </p>
                            ) : (
                              <p className="text-[11px] text-amber-700">
                                Awaiting next prune (slot excluded)
                              </p>
                            )}
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-medium text-slate-800">
                              <XCircle className="h-3 w-3" aria-hidden="true" />
                              Revoked
                            </span>
                            <p className="text-[11px] text-slate-600">
                              {formatTeamAccountSessionRevocationReason(
                                session.revokedReason,
                              )}
                            </p>
                            {session.revokedAt ? (
                              <p className="font-mono text-[11px] text-slate-500">
                                {formatIstTimestamp(session.revokedAt)}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {session.status === "active" ? (
                          <button
                            type="button"
                            disabled={isMutating}
                            onClick={(event) =>
                              openConfirmModal(
                                {
                                  kind: "revoke_single",
                                  contingentCode:
                                    selectedDetails.contingentCode,
                                  contingentName:
                                    selectedDetails.contingentName,
                                  session,
                                },
                                event.currentTarget,
                              )
                            }
                            className="min-h-8 rounded-md border border-red-200 bg-white px-3 py-1 text-xs font-medium whitespace-nowrap text-red-700 transition-colors hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            Revoke Session
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* Searchable Contingents & Team Accounts Directory */}
      <section aria-labelledby="team-accounts-directory-heading" className="space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2
              id="team-accounts-directory-heading"
              className="font-display text-lg font-semibold text-slate-900"
            >
              Contingent Team Accounts
            </h2>
            <p className="text-sm text-slate-600">
              Showing {filteredTeams.length} of {overview.teams.length}{" "}
              {overview.teams.length === 1 ? "contingent" : "contingents"}.
              Passwords are write-only and never displayed or retrievable.
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search code, contingent, or college..."
                aria-label="Search contingents by code, name, or institution"
                className="min-h-10 w-full rounded-md border border-slate-300 bg-white pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#4B0507] focus:outline-none focus:ring-2 focus:ring-[#4B0507]/20 sm:w-72"
              />
            </div>

            <div
              role="group"
              aria-label="Filter contingents by team account status"
              className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-1"
            >
              {(
                [
                  { id: "all", label: "All" },
                  { id: "created", label: "Created" },
                  { id: "not_created", label: "Not Created" },
                  { id: "active", label: "Active" },
                  { id: "inactive", label: "Inactive" },
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setStatusFilter(option.id)}
                  className={`min-h-8 rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] ${
                    statusFilter === option.id
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleRefreshAll}
              disabled={isRefreshing || isMutating}
              className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium whitespace-nowrap text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${
                  isRefreshing ? "animate-spin" : ""
                }`}
                aria-hidden="true"
              />
              <span>{isRefreshing ? "Refreshing..." : "Refresh"}</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-medium text-slate-600">
                <th scope="col" className="px-4 py-3">
                  Code
                </th>
                <th scope="col" className="px-4 py-3">
                  Contingent &amp; Institution
                </th>
                <th scope="col" className="px-4 py-3">
                  Contingent Status
                </th>
                <th scope="col" className="px-4 py-3">
                  Team Account
                </th>
                <th scope="col" className="px-4 py-3">
                  Sessions
                </th>
                <th scope="col" className="px-4 py-3 text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredTeams.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-sm text-slate-500"
                  >
                    No contingents match the current search or filter.
                  </td>
                </tr>
              ) : (
                filteredTeams.map((team) => {
                  const isSelected =
                    selectedDetails?.contingentCode === team.contingentCode;
                  const isLoadingSessions =
                    isInspecting && loadingTeamCode === team.contingentCode;
                  const isTogglingActive =
                    isMutating && activatingTeamCode === team.contingentCode;
                  const canCreateAccount =
                    adminConfigured &&
                    !team.hasTeamAccount &&
                    team.contingentIsActive;
                  const canResetPassword =
                    adminConfigured &&
                    team.hasTeamAccount &&
                    team.teamAccountIsActive &&
                    team.contingentIsActive;

                  return (
                    <tr
                      key={team.contingentId}
                      className={`transition-colors ${
                        isSelected
                          ? "bg-[#4B0507]/[0.04]"
                          : "hover:bg-slate-50/60"
                      }`}
                    >
                      <td className="px-4 py-3 font-mono text-xs font-semibold whitespace-nowrap text-slate-900">
                        {team.contingentCode}
                      </td>

                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">
                          {team.contingentName}
                        </div>
                        <div className="text-xs text-slate-500">
                          {team.institutionName}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            team.contingentIsActive
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-red-100 text-red-800"
                          }`}
                        >
                          {team.contingentIsActive ? "Active" : "Inactive"}
                        </span>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        {!team.hasTeamAccount ? (
                          <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                            Not Created
                          </span>
                        ) : team.teamAccountIsActive ? (
                          <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                            Created · Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-900">
                            Created · Inactive
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        {team.hasTeamAccount ? (
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs font-semibold tabular-nums text-slate-900">
                              {team.activeSessionCount} / {team.maxSessions}
                            </span>
                            <div
                              className="flex items-center gap-1"
                              aria-hidden="true"
                            >
                              {Array.from(
                                { length: team.maxSessions },
                                (_, idx) => (
                                  <span
                                    key={idx}
                                    className={`h-2 w-2 rounded-full ${
                                      idx < team.activeSessionCount
                                        ? "bg-[#4B0507]"
                                        : "bg-slate-200"
                                    }`}
                                  />
                                ),
                              )}
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {!team.hasTeamAccount ? (
                          <button
                            type="button"
                            disabled={!canCreateAccount || isMutating}
                            title={
                              !adminConfigured
                                ? "Server admin key required to create team accounts"
                                : !team.contingentIsActive
                                  ? "Activate the contingent before creating a team account"
                                  : undefined
                            }
                            onClick={(event) =>
                              openCredentialModal(
                                { kind: "create", team },
                                event.currentTarget,
                              )
                            }
                            className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-[#4B0507] px-3 py-1.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-[#380305] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                          >
                            <UserPlus
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {team.contingentIsActive
                                ? "Create Account"
                                : "Contingent Inactive"}
                            </span>
                          </button>
                        ) : (
                          <div className="inline-flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={!canResetPassword || isMutating}
                              title={
                                !adminConfigured
                                  ? "Server admin key required to reset passwords"
                                  : !team.contingentIsActive
                                    ? "Activate the contingent before resetting the password"
                                    : !team.teamAccountIsActive
                                      ? "Activate this team account before resetting its password"
                                      : undefined
                              }
                              onClick={(event) =>
                                openCredentialModal(
                                  { kind: "reset", team },
                                  event.currentTarget,
                                )
                              }
                              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium whitespace-nowrap text-slate-800 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                            >
                              <KeyRound
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>Reset Password</span>
                            </button>

                            {team.teamAccountIsActive ? (
                              <button
                                type="button"
                                disabled={isMutating}
                                onClick={(event) =>
                                  openConfirmModal(
                                    { kind: "deactivate_account", team },
                                    event.currentTarget,
                                  )
                                }
                                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-medium whitespace-nowrap text-red-700 transition-colors hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <Power
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>Deactivate</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={isMutating}
                                onClick={() => handleActivateAccount(team)}
                                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-emerald-200 bg-white px-3 py-1.5 text-xs font-medium whitespace-nowrap text-emerald-700 transition-colors hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <Power
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>
                                  {isTogglingActive
                                    ? "Activating..."
                                    : "Activate"}
                                </span>
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isInspecting}
                              onClick={() => handleInspectTeam(team)}
                              className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:cursor-not-allowed disabled:opacity-60 ${
                                isSelected
                                  ? "border-[#4B0507] bg-[#4B0507] text-white"
                                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                              }`}
                            >
                              <MonitorSmartphone
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                {isLoadingSessions
                                  ? "Loading..."
                                  : isSelected
                                    ? "Managing Sessions"
                                    : "Sessions"}
                              </span>
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Create Team Account / Reset Password Modal */}
      {credentialModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="team-credential-modal-title"
        >
          <button
            type="button"
            aria-label="Close modal"
            onClick={closeCredentialModal}
            className="fixed inset-0 bg-slate-900/50"
          />

          <div className="relative z-10 w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="font-mono text-xs font-semibold text-[#4B0507]">
                  {credentialModal.team.contingentCode}
                </p>
                <h3
                  id="team-credential-modal-title"
                  className="font-display text-lg font-bold text-slate-900"
                >
                  {credentialModal.kind === "create"
                    ? "Create Team Account"
                    : "Reset Team Password"}
                </h3>
                <p className="text-xs text-slate-600">
                  {credentialModal.team.contingentName} —{" "}
                  {credentialModal.team.institutionName}
                </p>
              </div>

              <button
                type="button"
                disabled={isMutating}
                onClick={closeCredentialModal}
                aria-label="Close modal"
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleCredentialSubmit} className="mt-5 space-y-4">
              {modalError ? (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
                >
                  {modalError}
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label
                  htmlFor="team-credential-password"
                  className="block text-xs font-medium text-slate-700"
                >
                  {credentialModal.kind === "create"
                    ? "Team Password"
                    : "New Team Password"}{" "}
                  (min {TEAM_PASSWORD_MIN_LENGTH} characters)
                </label>
                <input
                  ref={passwordFieldRef}
                  id="team-credential-password"
                  type="password"
                  required
                  minLength={TEAM_PASSWORD_MIN_LENGTH}
                  maxLength={TEAM_PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                  disabled={isMutating}
                  value={passwordInput}
                  onChange={(event) => setPasswordInput(event.target.value)}
                  placeholder={`At least ${TEAM_PASSWORD_MIN_LENGTH} characters`}
                  className="block min-h-10 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#4B0507] focus:outline-none focus:ring-2 focus:ring-[#4B0507]/20 disabled:bg-slate-100"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="team-credential-confirm-password"
                  className="block text-xs font-medium text-slate-700"
                >
                  Confirm Password
                </label>
                <input
                  id="team-credential-confirm-password"
                  type="password"
                  required
                  minLength={TEAM_PASSWORD_MIN_LENGTH}
                  maxLength={TEAM_PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                  disabled={isMutating}
                  value={confirmPasswordInput}
                  onChange={(event) =>
                    setConfirmPasswordInput(event.target.value)
                  }
                  placeholder="Re-enter password"
                  className="block min-h-10 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#4B0507] focus:outline-none focus:ring-2 focus:ring-[#4B0507]/20 disabled:bg-slate-100"
                />
              </div>

              {passwordValidation && !passwordValidation.ok ? (
                <p className="text-xs text-amber-800">
                  {passwordValidation.error}
                </p>
              ) : (
                <p className="text-xs text-slate-500">
                  {credentialModal.kind === "create"
                    ? "Teams sign in with their contingent code and this password. Passwords are never stored in readable form or shown again."
                    : "Existing passwords are never retrievable. Setting a new password takes effect immediately for subsequent sign-ins."}
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={closeCredentialModal}
                  className="min-h-10 rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isMutating}
                  className="min-h-10 rounded-md bg-[#4B0507] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#380305] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isMutating
                    ? credentialModal.kind === "create"
                      ? "Creating..."
                      : "Resetting..."
                    : credentialModal.kind === "create"
                      ? "Create Team Account"
                      : "Confirm Password Reset"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Confirmation Dialog for Destructive Account / Session Actions */}
      {confirmModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="team-account-confirm-title"
        >
          <button
            type="button"
            aria-label="Close confirmation dialog"
            onClick={closeConfirmModal}
            className="fixed inset-0 bg-slate-900/50"
          />

          <div className="relative z-10 w-full max-w-lg rounded-lg border border-slate-200 bg-white p-6 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="rounded-full bg-red-100 p-2 text-red-700">
                  <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3
                  id="team-account-confirm-title"
                  className="font-display text-lg font-bold text-slate-900"
                >
                  {confirmModal.kind === "deactivate_account"
                    ? `Deactivate team account ${confirmModal.team.contingentCode}?`
                    : confirmModal.kind === "revoke_single"
                      ? "Revoke Team Device Session"
                      : `Kick out team ${confirmModal.contingentCode}?`}
                </h3>
              </div>

              <button
                type="button"
                disabled={isMutating}
                onClick={closeConfirmModal}
                aria-label="Close dialog"
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-sm text-slate-700">
              {confirmModal.kind === "deactivate_account" ? (
                <>
                  <p>
                    You are about to deactivate the team account for{" "}
                    <strong className="text-slate-900">
                      {confirmModal.team.contingentName} (
                      {confirmModal.team.contingentCode})
                    </strong>
                    .
                  </p>
                  <p className="text-xs text-slate-600">
                    All currently active device sessions (
                    {confirmModal.team.activeSessionCount}) will be revoked
                    immediately and future team logins will be blocked until the
                    account is explicitly reactivated. Reactivating later will
                    never restore revoked sessions.
                  </p>
                </>
              ) : confirmModal.kind === "revoke_single" ? (
                <>
                  <p>
                    You are about to revoke one active session for{" "}
                    <strong className="text-slate-900">
                      {confirmModal.contingentName} (
                      {confirmModal.contingentCode})
                    </strong>
                    .
                  </p>
                  <div className="rounded-md border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700">
                    Session ID: {confirmModal.session.sessionId}
                  </div>
                  <p className="text-xs text-slate-600">
                    Only this specific device session will be terminated on its
                    next request, freeing 1 slot under the{" "}
                    {overview.maxSessions}-device limit.
                  </p>
                </>
              ) : (
                <>
                  <p>
                    You are about to revoke all{" "}
                    <strong className="text-slate-900">
                      {confirmModal.activeSessionCount} active{" "}
                      {confirmModal.activeSessionCount === 1
                        ? "device session"
                        : "device sessions"}
                    </strong>{" "}
                    for{" "}
                    <strong className="text-slate-900">
                      {confirmModal.contingentName} (
                      {confirmModal.contingentCode})
                    </strong>
                    .
                  </p>
                  <p className="text-xs text-slate-600">
                    Every active session for this team will be invalidated on
                    the next protected request and the team will need to sign in
                    again. Its account and password remain active, and other
                    teams are unaffected.
                  </p>
                </>
              )}
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                ref={confirmCancelRef}
                type="button"
                disabled={isMutating}
                onClick={closeConfirmModal}
                className="min-h-10 rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isMutating}
                onClick={handleConfirmModalAction}
                className="min-h-10 rounded-md bg-red-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isMutating
                  ? "Applying..."
                  : confirmModal.kind === "deactivate_account"
                    ? "Confirm Deactivate Account"
                    : confirmModal.kind === "revoke_single"
                      ? "Confirm Revoke Session"
                      : "Confirm Kick Out Team"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
