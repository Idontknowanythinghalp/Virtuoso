import React from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import { requireActiveTeam } from "@/lib/auth/team-guards";
import { loadParticipantDocumentMetadataForTeam } from "@/lib/team-portal/documents-read";
import { BrandMark } from "@/components/cms/BrandMark";
import { DedicatedPdfViewerClient } from "@/components/team/DedicatedPdfViewerClient";
import { siteConfig } from "@/lib/site-config";

export const dynamic = "force-dynamic";

interface TeamDocumentViewerPageProps {
  params: Promise<{
    documentId: string;
  }>;
}

export default async function TeamDocumentViewerPage({
  params,
}: TeamDocumentViewerPageProps) {
  const { documentId } = await params;
  const team = await requireActiveTeam({
    nextPath: `/team/documents/${documentId}`,
  });

  const metadataResult = await loadParticipantDocumentMetadataForTeam(
    team,
    documentId,
  );

  if (!metadataResult.ok) {
    return (
      <div className="flex min-h-screen flex-col justify-between bg-[#200000] text-[#F5F0EC]">
        <header className="border-b border-[#542525] bg-[#200000] px-4 py-3.5 sm:px-6">
          <div className="mx-auto flex max-w-4xl items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <BrandMark
                src="/brand/virtuoso-emblem.png"
                alt="Virtuoso Emblem"
                className="h-9 w-9 shrink-0 rounded-md border border-[#542525] bg-[#2B0808] object-contain p-1"
                fallbackLabel="V"
              />
              <div className="min-w-0">
                <p className="truncate text-[11px] font-medium tracking-wide text-[#D9AD61]">
                  {siteConfig.institution}
                </p>
                <p className="truncate font-display text-base font-bold tracking-tight text-[#F5F0EC]">
                  Virtuoso 2026 Team Portal
                </p>
              </div>
            </div>

            <div className="hidden items-center gap-2 rounded-md border border-[#542525] bg-[#2B0808] px-3 py-1.5 sm:inline-flex">
              <span className="text-[11px] font-medium text-[#B9AAA5]">
                Team
              </span>
              <span className="font-mono text-xs font-semibold tracking-wide text-[#D9AD61]">
                {team.contingentCode}
              </span>
            </div>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-4xl flex-1 items-center justify-center px-4 py-8 sm:px-6">
          <section
            role="alert"
            className="w-full max-w-md space-y-4 rounded-lg border border-red-400/45 bg-[#2B0808] p-6 text-center"
          >
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-red-400/40 bg-[#350A0A] text-red-300">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </div>

            <div className="space-y-1.5">
              <h1 className="font-display text-lg font-bold text-[#F5F0EC]">
                Document Unavailable
              </h1>
              <p className="text-sm leading-relaxed text-[#B9AAA5]">
                {metadataResult.message}
              </p>
            </div>

            <div className="pt-2">
              <Link
                href="/team/rounds"
                className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-[#D9AD61]/70 bg-[#401010] px-4 py-2 text-sm font-semibold text-[#F5F0EC] transition-colors hover:border-[#D9AD61] hover:bg-[#D9AD61] hover:text-[#200000] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9AD61]"
              >
                <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Return to Current Rounds</span>
              </Link>
            </div>
          </section>
        </main>

        <footer className="border-t border-[#542525] bg-[#200000] px-4 py-3 text-center text-xs text-[#B9AAA5]">
          {siteConfig.department} · 4–5 December 2026
        </footer>
      </div>
    );
  }

  return (
    <DedicatedPdfViewerClient
      document={metadataResult.document}
      teamCode={team.contingentCode}
    />
  );
}
