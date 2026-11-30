import React from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, Layers } from "lucide-react";
import { logoutTeamAction } from "@/app/actions/team-auth";
import { requireActiveTeam } from "@/lib/auth/team-guards";
import {
  loadTeamCurrentRoundsForTeam,
  loadTeamRoundWindowsForVisibleRounds,
} from "@/lib/team-portal/rounds-read";
import { loadParticipantDocumentsForVisibleRounds } from "@/lib/team-portal/documents-read";
import type { ParticipantTimedRoundItem } from "@/lib/competition/rounds-polling";
import { BrandMark } from "@/components/cms/BrandMark";
import { ParticipantRoundDocuments } from "@/components/team/ParticipantRoundDocuments";
import { ParticipantRoundsManager } from "@/components/team/ParticipantRoundsManager";
import { RefreshRoundsButton } from "@/components/team/RefreshRoundsButton";
import { TeamPortalShell } from "@/components/team/TeamPortalShell";
import { TeamStandingsNavLink } from "@/components/team/TeamStandingsLink";

export const dynamic = "force-dynamic";

export default async function TeamCurrentRoundsPage() {
  const team = await requireActiveTeam({ nextPath: "/team/rounds" });
  const roundsResult = await loadTeamCurrentRoundsForTeam(team);
  const [documentsResult, windowsResult] = roundsResult.ok
    ? await Promise.all([
        loadParticipantDocumentsForVisibleRounds(team, roundsResult.rounds),
        loadTeamRoundWindowsForVisibleRounds(team, roundsResult.rounds),
      ])
    : [null, null];

  const initialTimedRounds: ParticipantTimedRoundItem[] = [];
  const initialRoundNumbers: Record<string, React.ReactNode> = {};
  const initialDocumentPanels: Record<string, React.ReactNode> = {};

  if (roundsResult.ok && windowsResult?.ok) {
    for (const item of roundsResult.rounds) {
      const windowRange =
        windowsResult.windowsByRoundId[item.roundId.trim().toLowerCase()];
      if (!windowRange) {
        continue;
      }

      const docs = documentsResult?.ok
        ? (documentsResult.documentsByRoundId[item.roundId] ?? [])
        : [];

      initialTimedRounds.push({
        ...item,
        startedAt: windowRange.startedAt,
        expiresAt: windowRange.expiresAt,
        documents: docs,
      });

      initialRoundNumbers[item.roundId] = <>Round {item.roundNumber}</>;
      initialDocumentPanels[item.roundId] = (
        <ParticipantRoundDocuments
          eventCode={item.eventCode}
          roundNumber={item.roundNumber}
          roundName={item.roundName}
          documents={docs}
          loadError={
            documentsResult && !documentsResult.ok
              ? documentsResult.error
              : null
          }
        />
      );
    }
  }

  const emptyStateContent = (
    <div className="rounded-lg border border-[#542525] bg-[#2B0808] p-8 text-center sm:p-12">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-md border border-[#542525] bg-[#350A0A] text-[#D9AD61]">
        <Layers className="h-6 w-6" aria-hidden="true" />
      </div>
      <h2 className="mt-4 font-display text-base font-bold text-[#F5F0EC] sm:text-lg">
        There are no active rounds available right now.
      </h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[#B9AAA5]">
        When a competition round is open for teams, its details and round
        documents will appear here automatically. You can also use{" "}
        <span className="font-medium text-[#F5F0EC]">Refresh Rounds</span>{" "}
        anytime.
      </p>
      <div className="mt-5">
        <Link
          href="/team"
          className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-[#D9AD61]/60 bg-[#401010] px-4 py-2 text-sm font-medium text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#D9AD61] hover:text-[#200000] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61] focus-visible:ring-offset-2 focus-visible:ring-offset-[#2B0808]"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Back to Dashboard</span>
        </Link>
      </div>
    </div>
  );

  return (
    <TeamPortalShell
      activeNav="rounds"
      teamIdentity={{
        contingentCode: team.contingentCode,
        contingentName: team.contingentName,
        institutionName: team.institutionName,
      }}
      brandMark={
        <BrandMark
          src="/brand/virtuoso-emblem.png"
          alt="Virtuoso Emblem"
          className="h-10 w-10 shrink-0 rounded-md border border-[#542525] bg-[#2B0808] object-contain p-1"
          fallbackLabel="V"
        />
      }
      logoutAction={logoutTeamAction}
      standingsNavLink={<TeamStandingsNavLink />}
    >
      <section aria-labelledby="current-rounds-heading" className="space-y-5">
        <div className="flex flex-col gap-4 border-b border-[#542525] pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <p className="text-xs font-semibold tracking-wide text-[#D9AD61]">
              Virtuoso 2026 · Live Round Windows
            </p>
            <h1
              id="current-rounds-heading"
              className="font-display text-2xl font-bold tracking-tight text-[#F5F0EC]"
            >
              Current Rounds
            </h1>
            <p className="text-sm text-[#B9AAA5]">
              Competition rounds that are currently open for participating
              teams.
            </p>
          </div>
          <RefreshRoundsButton />
        </div>

        {!roundsResult.ok || !windowsResult?.ok ? (
          <div
            role="alert"
            className="rounded-lg border border-amber-400/45 bg-[#350A0A] p-5 text-[#F5F0EC]"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="mt-0.5 h-5 w-5 shrink-0 text-amber-300"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <h2 className="font-display text-sm font-semibold text-amber-200">
                  Unable to Load Active Rounds
                </h2>
                <p className="text-sm leading-relaxed text-[#F5F0EC]/90">
                  {!roundsResult.ok
                    ? roundsResult.error
                    : "Unable to verify live round timing right now. Please refresh the page or contact a Virtuoso organiser."}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <ParticipantRoundsManager
            initialRounds={initialTimedRounds}
            initialDbServerNowIso={windowsResult.dbServerNowIso}
            initialDocumentsLoadError={
              documentsResult && !documentsResult.ok
                ? documentsResult.error
                : null
            }
            emptyStateContent={emptyStateContent}
            initialRoundNumbers={initialRoundNumbers}
            initialDocumentPanels={initialDocumentPanels}
          />
        )}
      </section>
    </TeamPortalShell>
  );
}
