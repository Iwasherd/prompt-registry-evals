-- Offline eval runs and the sampled inputs they replay.

CREATE TABLE eval_runs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prompt_key           text NOT NULL,
  candidate_version_id uuid NOT NULL REFERENCES prompt_versions (id),
  -- The version the stable arm served when the run was queued (stale-eval guard).
  baseline_version_id  uuid NOT NULL REFERENCES prompt_versions (id),
  status               text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
  gate                 text CHECK (gate IN ('pass', 'fail')),
  inputs               text CHECK (inputs IN ('samples', 'smoke')),
  failure_reason       text,
  summary              jsonb,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at           timestamptz,
  finished_at          timestamptz
);
CREATE INDEX eval_runs_key_time ON eval_runs (prompt_key, created_at DESC, id DESC);
CREATE INDEX eval_runs_candidate ON eval_runs (candidate_version_id, created_at DESC, id DESC);
-- One queued or running eval per key.
CREATE UNIQUE INDEX eval_runs_one_active
  ON eval_runs (prompt_key) WHERE status IN ('queued', 'running');

CREATE TABLE eval_samples (
  id              bigserial PRIMARY KEY,
  prompt_key      text NOT NULL,
  input           text NOT NULL,
  response_schema jsonb,
  created_at      timestamptz NOT NULL
);
CREATE INDEX eval_samples_key_time ON eval_samples (prompt_key, created_at DESC, id DESC);
