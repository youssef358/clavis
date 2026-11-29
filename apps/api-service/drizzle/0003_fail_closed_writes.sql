-- Platform context sentinel is now '~platform' (withOrgContext sets it for
-- orgId=null). Shared-table writes must come from an explicit context: a
-- connection that never called withOrgContext has NULL/'' here and is
-- rejected, so a forgotten wrapper cannot silently publish public rows.
ALTER POLICY shared_or_tenant ON wiki_revisions
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (
    COALESCE(current_setting('app.current_org_id', true), '') <> ''
    AND (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  );
ALTER POLICY shared_or_tenant ON wiki_pages
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (
    COALESCE(current_setting('app.current_org_id', true), '') <> ''
    AND (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  );
ALTER POLICY shared_or_tenant ON revision_artifacts
  USING (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  WITH CHECK (
    COALESCE(current_setting('app.current_org_id', true), '') <> ''
    AND (org_id IS NULL OR org_id = current_setting('app.current_org_id', true))
  );

-- No real org id may take the platform sentinel value (mirrors the existing
-- '~public' checks). Applies to every org_id-bearing table.
ALTER TABLE workspace_repos ADD CONSTRAINT workspace_repos_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE org_llm_configs ADD CONSTRAINT org_llm_configs_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE notifications ADD CONSTRAINT notifications_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE wiki_revisions ADD CONSTRAINT wiki_revisions_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE wiki_pages ADD CONSTRAINT wiki_pages_org_id_platform_ck CHECK (org_id <> '~platform');
ALTER TABLE revision_artifacts ADD CONSTRAINT revision_artifacts_org_id_platform_ck CHECK (org_id <> '~platform');
