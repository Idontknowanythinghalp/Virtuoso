import "server-only";
import { createClient } from "@supabase/supabase-js";
import { requireAdminSupabaseConfig } from "@/lib/supabase/server-env";

export interface SupabaseAdminClientOptions {
  fetch?: typeof fetch;
}

export function createSupabaseAdminClient(
  options?: SupabaseAdminClientOptions,
) {
  const { url, serviceRoleKey } = requireAdminSupabaseConfig();

  return createClient(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    ...(options?.fetch
      ? {
          global: {
            fetch: options.fetch,
          },
        }
      : {}),
  });
}
