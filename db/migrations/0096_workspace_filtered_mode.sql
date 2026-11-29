SET LOCAL lock_timeout = '30s';

-- Preserve the legacy category selection as the source of the mode while the flag is unset.
ALTER TABLE public.workspace_settings
  ADD COLUMN filtered_mode_enabled BOOLEAN;
