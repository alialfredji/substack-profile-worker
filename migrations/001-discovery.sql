CREATE TABLE IF NOT EXISTS crawl_work (
  queue TEXT NOT NULL CHECK (queue IN ('profile', 'discovery')),
  key TEXT NOT NULL,
  data JSONB NOT NULL,
  job_id UUID NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error JSONB,
  output JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (queue, key)
);
CREATE INDEX IF NOT EXISTS crawl_work_pending ON crawl_work (updated_at) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS crawl_control (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  discovery_paused BOOLEAN NOT NULL DEFAULT FALSE,
  blocked_until TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  rate_limit_count INTEGER NOT NULL DEFAULT 0
);
INSERT INTO crawl_control (id) VALUES (TRUE) ON CONFLICT DO NOTHING;
