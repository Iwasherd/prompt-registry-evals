-- A prompt version is evidence: eval runs, quality events and audit rows refer to it by id and hash.
-- The application never edits one, and now the database refuses to as well. Only the lifecycle
-- columns (status, retired_at) may change, and a row is never deleted.

CREATE FUNCTION prompt_versions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'prompt_versions is append-only (DELETE rejected)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.prompt_key IS DISTINCT FROM OLD.prompt_key
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.body IS DISTINCT FROM OLD.body
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.base_version_id IS DISTINCT FROM OLD.base_version_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'prompt_versions: only status and retired_at may change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER prompt_versions_immutable
  BEFORE UPDATE OR DELETE ON prompt_versions
  FOR EACH ROW EXECUTE FUNCTION prompt_versions_immutable();
