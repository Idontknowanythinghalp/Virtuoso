-- Stage 4.9 Migration 0015: Extend Competition Documents to Support Excel (.xlsx, .xls)
-- Depends on:
--   202611260011_stage43a_competition_documents.sql
-- Additive and reversible. Preserves all existing PDF rows, RLS policies, and private bucket settings.

-- ============================================================================
-- 1. EXTEND COMPETITION DOCUMENTS TABLE CHECK CONSTRAINTS
-- ============================================================================
ALTER TABLE public.competition_documents
  DROP CONSTRAINT IF EXISTS competition_documents_filename_length_check;

ALTER TABLE public.competition_documents
  ADD CONSTRAINT competition_documents_filename_length_check
  CHECK (
    pg_catalog.char_length(pg_catalog.btrim(original_filename)) BETWEEN 5 AND 255
    AND original_filename NOT LIKE '%/%'
    AND pg_catalog.strpos(original_filename, pg_catalog.chr(92)) = 0
    AND original_filename NOT LIKE '%..%'
    AND (
      pg_catalog.right(pg_catalog.lower(pg_catalog.btrim(original_filename)), 4) = '.pdf'
      OR pg_catalog.right(pg_catalog.lower(pg_catalog.btrim(original_filename)), 5) = '.xlsx'
      OR pg_catalog.right(pg_catalog.lower(pg_catalog.btrim(original_filename)), 4) = '.xls'
    )
  );

ALTER TABLE public.competition_documents
  DROP CONSTRAINT IF EXISTS competition_documents_mime_type_check;

ALTER TABLE public.competition_documents
  ADD CONSTRAINT competition_documents_mime_type_check
  CHECK (
    mime_type IN (
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel'
    )
  );

ALTER TABLE public.competition_documents
  DROP CONSTRAINT IF EXISTS competition_documents_storage_path_safety_check;

ALTER TABLE public.competition_documents
  ADD CONSTRAINT competition_documents_storage_path_safety_check
  CHECK (
    storage_object_path IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(storage_object_path)) BETWEEN 10 AND 500
      AND storage_object_path NOT LIKE '/%'
      AND storage_object_path NOT LIKE '%..%'
      AND pg_catalog.strpos(storage_object_path, pg_catalog.chr(92)) = 0
      AND storage_object_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|xlsx|xls)$'
      AND pg_catalog.split_part(storage_object_path, '/', 1) = event_id::text
      AND pg_catalog.split_part(storage_object_path, '/', 2) = round_id::text
      AND (
        (mime_type = 'application/pdf' AND storage_object_path ~ '\.pdf$')
        OR (
          mime_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          AND storage_object_path ~ '\.xlsx$'
        )
        OR (mime_type = 'application/vnd.ms-excel' AND storage_object_path ~ '\.xls$')
      )
    )
  );

-- ============================================================================
-- 2. EXTEND PRIVATE SUPABASE STORAGE BUCKET ALLOWED MIME TYPES
-- ============================================================================
-- Keeps bucket private (public = false) and 25 MiB (26,214,400 bytes) file size limit,
-- while permitting .xlsx and .xls alongside application/pdf.
UPDATE storage.buckets
SET
  public = false,
  file_size_limit = 26214400,
  allowed_mime_types = ARRAY[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel'
  ]::text[]
WHERE id = 'competition-documents';
