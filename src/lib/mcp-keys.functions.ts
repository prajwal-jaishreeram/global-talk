import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Computes a SHA-256 hex digest using Web Crypto so it works across Node and edge runtimes.
 */
export async function hashMcpApiKey(rawKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(rawKey);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateRawApiKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `rr_live_${hex}`;
}

/**
 * Resolves a Bearer API key to a Ring Ringa user ID, updating last_used_at best-effort.
 */
export async function resolveMcpApiKeyUserId(rawKey: string): Promise<string | null> {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;

  const envKey = process.env.MCP_API_KEY;
  const envUserId = process.env.MCP_USER_ID;
  if (envKey && envUserId && trimmed === envKey) {
    return envUserId;
  }

  const keyHash = await hashMcpApiKey(trimmed);
  const { data, error } = await supabaseAdmin
    .from("mcp_api_keys")
    .select("id, user_id, revoked_at")
    .eq("key_hash", keyHash)
    .is("revoked_at", null)
    .maybeSingle();

  if (error || !data) return null;

  // Best-effort last_used_at update; don't block the request on it.
  void supabaseAdmin
    .from("mcp_api_keys")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", data.id);

  return data.user_id;
}

export const listMcpApiKeys = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data, error } = await supabase
      .from("mcp_api_keys")
      .select("id, name, key_prefix, last_used_at, created_at")
      .eq("user_id", userId)
      .is("revoked_at", null)
      .order("created_at", { ascending: false });

    if (error) throw new Error(error.message);
    return { keys: data ?? [] };
  });

export const createMcpApiKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { name?: string }) =>
    z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
      })
      .parse(input ?? {}),
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const rawKey = generateRawApiKey();
    const keyHash = await hashMcpApiKey(rawKey);
    const keyPrefix = `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`;
    const name = data.name || "Muse AI";

    const { data: inserted, error } = await supabase
      .from("mcp_api_keys")
      .insert({
        user_id: userId,
        name,
        key_prefix: keyPrefix,
        key_hash: keyHash,
      })
      .select("id, name, key_prefix, last_used_at, created_at")
      .single();

    if (error) throw new Error(error.message);

    return {
      key: inserted,
      rawKey,
    };
  });

export const revokeMcpApiKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { id: string }) =>
    z.object({ id: z.string().uuid() }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { error } = await supabase
      .from("mcp_api_keys")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("user_id", userId);

    if (error) throw new Error(error.message);
    return { ok: true, id: data.id };
  });
