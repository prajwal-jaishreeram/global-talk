-- MCP API keys for connecting external AI assistants (e.g. Muse) to Ring Ringa
CREATE TABLE IF NOT EXISTS public.mcp_api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'Muse AI',
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_api_keys_user_id_idx ON public.mcp_api_keys(user_id);
CREATE INDEX IF NOT EXISTS mcp_api_keys_key_hash_idx ON public.mcp_api_keys(key_hash);

ALTER TABLE public.mcp_api_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own MCP API keys" ON public.mcp_api_keys;
CREATE POLICY "Users can view their own MCP API keys"
  ON public.mcp_api_keys
  FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create their own MCP API keys" ON public.mcp_api_keys;
CREATE POLICY "Users can create their own MCP API keys"
  ON public.mcp_api_keys
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own MCP API keys" ON public.mcp_api_keys;
CREATE POLICY "Users can update their own MCP API keys"
  ON public.mcp_api_keys
  FOR UPDATE
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own MCP API keys" ON public.mcp_api_keys;
CREATE POLICY "Users can delete their own MCP API keys"
  ON public.mcp_api_keys
  FOR DELETE
  USING (auth.uid() = user_id);
