-- Quality events: one row per model call, validation or judge verdict. Codes and scores only.
-- `stage` and `outcome` are small closed sets the stats code knows; a pipeline with other stages
-- or outcomes adds them here and in `quality-event.ts` together.

CREATE TABLE quality_events (
  id                bigserial PRIMARY KEY,
  created_at        timestamptz NOT NULL,
  operation         text NOT NULL CHECK (length(operation) <= 80),
  prompt_key        text,
  prompt_version_id uuid,
  prompt_sha12      char(12),
  stage             text NOT NULL CHECK (stage IN ('call', 'validation', 'judge')),
  outcome           text NOT NULL
                    CHECK (outcome IN ('ok', 'invalid_output', 'error', 'timeout', 'retry',
                                       'fallback', 'rejected')),
  model             text,
  attempt           smallint CHECK (attempt BETWEEN 1 AND 20),
  latency_ms        integer CHECK (latency_ms >= 0),
  codes             text[] NOT NULL DEFAULT '{}',
  score             numeric(5, 2) CHECK (score BETWEEN 0 AND 100),
  score_min         numeric(5, 2) CHECK (score_min BETWEEN 0 AND 100),
  subject_ref       text
);
-- Every stats query is a time range, usually for one operation.
CREATE INDEX quality_events_created ON quality_events (created_at);
CREATE INDEX quality_events_op_time ON quality_events (operation, created_at);
