-- Prompt registry: immutable versions, one rollout row per key, and the audit trail.

CREATE TABLE prompt_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prompt_key      text NOT NULL
                  CHECK (prompt_key ~ '^[a-z0-9_]+(:[a-z0-9_-]+)*$' AND length(prompt_key) <= 120),
  version_no      integer NOT NULL CHECK (version_no >= 1),
  source          text NOT NULL CHECK (source IN ('code', 'admin')),
  status          text NOT NULL CHECK (status IN ('draft', 'live', 'retired')),
  body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 120000),
  sha256          char(64) NOT NULL,
  note            text CHECK (note IS NULL OR length(note) <= 500),
  base_version_id uuid REFERENCES prompt_versions (id),
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Set when the version stops being a stable; orders "previous stable" for rollback.
  retired_at      timestamptz,
  UNIQUE (prompt_key, version_no)
);

-- A code text is stored once per key and hash: a restart with the same text inserts nothing.
CREATE UNIQUE INDEX prompt_versions_code_sha
  ON prompt_versions (prompt_key, sha256) WHERE source = 'code';

CREATE TABLE prompt_rollouts (
  prompt_key           text PRIMARY KEY,
  follow_code          boolean NOT NULL DEFAULT true,
  stable_version_id    uuid REFERENCES prompt_versions (id),
  candidate_version_id uuid REFERENCES prompt_versions (id),
  candidate_percent    smallint NOT NULL DEFAULT 0 CHECK (candidate_percent IN (0, 10, 50)),
  -- Optimistic lock: every admin write states the version it read and bumps it.
  version              integer NOT NULL DEFAULT 1,
  updated_by           text,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (follow_code OR stable_version_id IS NOT NULL),
  CHECK ((candidate_version_id IS NULL) = (candidate_percent = 0))
);

CREATE TABLE audit_log (
  seq         bigserial PRIMARY KEY,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id    text NOT NULL,
  action      text NOT NULL,
  target_type text NOT NULL,
  target_id   text NOT NULL,
  reason      text,
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX audit_log_target ON audit_log (target_id, seq DESC);
