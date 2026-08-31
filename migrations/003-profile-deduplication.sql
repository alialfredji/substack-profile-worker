-- Expand durable history without rewriting or restarting existing work.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'crawl_work'::regclass AND conname = 'crawl_work_state_check'
      AND pg_get_constraintdef(oid) LIKE '%superseded%'
  ) THEN
    ALTER TABLE crawl_work DROP CONSTRAINT IF EXISTS crawl_work_state_check;
    ALTER TABLE crawl_work ADD CONSTRAINT crawl_work_state_check
      CHECK (state IN ('pending', 'completed', 'failed', 'superseded'));
  END IF;
END $$;
