-- Strict org-scoped table: visible and writable only in the matching org
-- context. Mirrors the tenant_isolation policies in 0002_rls.sql.
ALTER TABLE github_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_installations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_installations
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

-- No real org id may take the platform sentinel value, per 0003.
ALTER TABLE github_installations ADD CONSTRAINT github_installations_org_id_platform_ck CHECK (org_id <> '~platform');
