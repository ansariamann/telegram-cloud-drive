-- Add SHA-256 hash and original path to files for exact deduplication and backup index
ALTER TABLE public.files
  ADD COLUMN IF NOT EXISTS sha256 TEXT,
  ADD COLUMN IF NOT EXISTS original_path TEXT;

CREATE INDEX IF NOT EXISTS idx_files_sha256 ON public.files (sha256);
CREATE INDEX IF NOT EXISTS idx_files_original_path ON public.files (original_path);
