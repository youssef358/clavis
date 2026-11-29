-- Session variable contract: withOrgContext() sets app.current_org_id per
-- transaction ('' when acting without an org). FORCE binds non-superuser
-- table owners too; superusers (the postgres migration role) always bypass
-- RLS. App traffic must therefore use the non-superuser app_user role.

-- Strictly org-scoped tables: row visible/writable only in the matching org context.
ALTER TABLE workspace_repos ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_repos FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspace_repos
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chat_sessions
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chat_messages
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE org_llm_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_llm_configs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON org_llm_configs
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications
  USING (org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id = current_setting('app.current_org_id', true));

-- Shared-or-private tables: public rows (org_id IS NULL) readable by anyone;
-- private rows only in the owning org's context. Writes must claim the current
-- org or be public rows written from a no-org (platform) context.
ALTER TABLE wiki_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY shared_or_tenant ON wiki_revisions
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id IS NULL OR org_id = current_setting('app.current_org_id', true));

ALTER TABLE wiki_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_pages FORCE ROW LEVEL SECURITY;
CREATE POLICY shared_or_tenant ON wiki_pages
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id IS NULL OR org_id = current_setting('app.current_org_id', true));

ALTER TABLE revision_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE revision_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY shared_or_tenant ON revision_artifacts
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (org_id IS NULL OR org_id = current_setting('app.current_org_id', true));

-- repos is deliberately global: no RLS (visibility handled at the app layer).

-- The org_key mirror sentinel is '~public' (see schema.ts). Enforce that no
-- real org id can ever take the sentinel value.
ALTER TABLE wiki_revisions ADD CONSTRAINT wiki_revisions_org_id_sentinel_ck CHECK (org_id <> '~public');
ALTER TABLE wiki_pages ADD CONSTRAINT wiki_pages_org_id_sentinel_ck CHECK (org_id <> '~public');
ALTER TABLE revision_artifacts ADD CONSTRAINT revision_artifacts_org_id_sentinel_ck CHECK (org_id <> '~public');
