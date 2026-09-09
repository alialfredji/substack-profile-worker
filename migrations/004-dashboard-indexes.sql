-- Run through `npm run migrate:dashboard`. The runner safely substitutes the
-- configured pg-boss schema and executes each statement outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS profiles_dashboard_created_at_idx
  ON profiles (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS profiles_dashboard_updated_at_idx
  ON profiles (updated_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS profiles_dashboard_subscribers_desc_idx
  ON profiles (subscriber_count DESC NULLS LAST, profile_id ASC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS profiles_dashboard_subscribers_asc_idx
  ON profiles (subscriber_count ASC NULLS LAST, profile_id ASC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS crawl_work_dashboard_completed_idx
  ON crawl_work (queue, updated_at DESC) WHERE state = 'completed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS crawl_work_dashboard_failures_idx
  ON crawl_work (updated_at DESC, job_id) WHERE state = 'failed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS job_common_dashboard_active_idx
  ON __QUEUE_SCHEMA__.job_common (name, started_on) INCLUDE (expire_seconds)
  WHERE state = 'active';
