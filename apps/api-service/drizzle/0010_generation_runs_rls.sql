-- Strict org-scoped table: visible and writable only in the matching org
-- context. Mirrors the tenant_isolation policies in 0002_rls.sql and 0008.
ALTER TABLE generation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE generation_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON generation_runs
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

-- No real org id may take the platform sentinel value, per 0003.
ALTER TABLE generation_runs ADD CONSTRAINT generation_runs_org_id_platform_ck CHECK (org_id <> '~platform');
