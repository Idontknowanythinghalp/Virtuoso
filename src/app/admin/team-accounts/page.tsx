import React from "react";
import Link from "next/link";
import { CmsShell } from "@/components/layout/CmsShell";
import { TeamAccountsManager } from "@/components/admin/TeamAccountsManager";
import { requireActiveUser } from "@/lib/auth/guards";
import { SUPER_ADMIN_ONLY } from "@/lib/auth/policy";
import {
  fetchTeamSessionDetails,
  fetchTeamSessionOverviews,
} from "@/lib/auth/team-sessions-read";
import { isAdminSupabaseConfigured } from "@/lib/supabase/server-env";
import { siteConfig } from "@/lib/site-config";

export const dynamic = "force-dynamic";

interface AdminTeamAccountsPageProps {
  searchParams: Promise<{
    team?: string;
  }>;
}

export default async function AdminTeamAccountsPage({
  searchParams,
}: AdminTeamAccountsPageProps) {
  const { sessionUser } = await requireActiveUser(SUPER_ADMIN_ONLY, {
    routeLabel: "/admin/team-accounts",
  });

  const params = await searchParams;
  const requestedTeam = (params.team ?? "").trim();

  const [overviewRes, initialDetailsRes] = await Promise.all([
    fetchTeamSessionOverviews(),
    requestedTeam
      ? fetchTeamSessionDetails(requestedTeam)
      : Promise.resolve(null),
  ]);

  return (
    <CmsShell
      user={sessionUser}
      breadcrumbs={[
        { label: siteConfig.appName, href: "/" },
        { label: "Administration" },
        { label: "Team Accounts" },
      ]}
    >
      <section className="flex flex-col gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-2">
          <p className="text-xs font-medium text-[#4B0507]">
            Super Admin Credential &amp; Access Operations
          </p>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Team Accounts
          </h1>
          <p className="max-w-3xl text-sm leading-relaxed text-slate-600">
            Create contingent team accounts, reset team passwords, control
            account activation, and inspect or revoke active device sessions
            under the 6-device concurrent limit.
          </p>
        </div>

        <Link
          href="/admin/team-sessions"
          className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-medium whitespace-nowrap text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4B0507]"
        >
          Open Global Session Monitor
        </Link>
      </section>

      {!overviewRes.ok ? (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-800"
        >
          Unable to load contingent team accounts right now ({overviewRes.error}
          ). Verify that Stage 3B, Stage 4.5, and Stage 4.10 database
          migrations have been applied.
        </div>
      ) : (
        <TeamAccountsManager
          initialOverview={overviewRes.data}
          initialDetails={
            initialDetailsRes && initialDetailsRes.ok
              ? initialDetailsRes.data
              : null
          }
          initialDetailsError={
            initialDetailsRes && !initialDetailsRes.ok
              ? initialDetailsRes.error
              : null
          }
          adminConfigured={isAdminSupabaseConfigured()}
        />
      )}
    </CmsShell>
  );
}
