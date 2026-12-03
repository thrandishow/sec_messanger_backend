-- The folder is the sole audience. Never promote a deleted department to global.
CREATE TABLE IF NOT EXISTS resource_folders (
    id text PRIMARY KEY, name text NOT NULL,
    department text REFERENCES departments(channel) ON UPDATE CASCADE ON DELETE RESTRICT,
    position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000000),
    legacy_default boolean NOT NULL DEFAULT false
);
ALTER TABLE resource_folders ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0);
CREATE UNIQUE INDEX IF NOT EXISTS resource_default_per_scope ON resource_folders
    (coalesce(department, '')) WHERE legacy_default;
CREATE INDEX IF NOT EXISTS resource_folders_scope ON resource_folders(department, position, id);
CREATE TABLE IF NOT EXISTS resource_items (
    id text PRIMARY KEY, folder_id text NOT NULL REFERENCES resource_folders ON DELETE RESTRICT,
    title text NOT NULL, description text NOT NULL DEFAULT '', tags text[] NOT NULL DEFAULT '{}',
    type text NOT NULL, url text, file_id text UNIQUE REFERENCES files ON DELETE CASCADE,
    position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000000), created_at bigint NOT NULL,
    CHECK (num_nonnulls(url, file_id) = 1)
);
ALTER TABLE resource_items ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0);
CREATE INDEX IF NOT EXISTS resource_items_in_folder ON resource_items(folder_id, position, id);
CREATE INDEX IF NOT EXISTS resource_drafts_expiry ON files(created_at) WHERE scope='resource-draft';

-- Preserve the v1 view's expanded i.* column order for CREATE OR REPLACE; new
-- columns may only be appended. This projection never includes binary content.
CREATE OR REPLACE VIEW resource_item_metadata AS
    SELECT i.id,i.folder_id,i.title,i.description,i.tags,i.type,i.url,i.file_id,i.position,i.created_at,
        f.name AS filename, f.created_at AS file_created_at,
        json_build_object('id',i.id,'folderId',i.folder_id,'title',i.title,'description',i.description,
            'tags',i.tags,'type',i.type,'position',i.position,'url',i.url,'created_at',i.created_at,'revision',i.revision,
            'kind', CASE WHEN i.url IS NULL THEN 'file' ELSE 'link' END,
            'file', CASE WHEN f.id IS NOT NULL THEN json_build_object('id',f.id,'name',f.name,'size',f.size) END) AS metadata,
        i.revision
    FROM resource_items i LEFT JOIN files f ON f.id=i.file_id AND f.scope='resource'
    WHERE i.file_id IS NULL OR f.id IS NOT NULL;

CREATE OR REPLACE FUNCTION resource_scope_visible(p_actor text, p_department text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM users u WHERE u.id=p_actor AND u.active=1
        AND (p_department IS NULL OR u.role='admin' OR EXISTS
            (SELECT 1 FROM user_departments m WHERE m.user_id=u.id AND m.department=p_department)))
$$;

-- Run after SQLite import and membership backfill, in the same migration transaction.
-- Unknown historical targets remain stored but unlisted and undownloadable. Do not
-- reinterpret them when a new department later happens to acquire the same channel.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM storage_migrations WHERE name='resources-v1') THEN
        INSERT INTO resource_folders(id,name,department,legacy_default)
        SELECT DISTINCT 'legacy:' || coalesce(d.channel, 'global'), 'Документы', d.channel, true
        FROM files f LEFT JOIN departments d ON d.channel=f.target
        WHERE f.scope='resource' AND f.target<>'#announcements' AND (f.target IN ('', '#general') OR d.channel IS NOT NULL)
        ON CONFLICT DO NOTHING;
        INSERT INTO resource_items(id,folder_id,title,type,file_id,created_at)
        SELECT f.id, r.id, coalesce(nullif(btrim(f.name), ''), 'Документ'), 'Файл', f.id, f.created_at
        FROM files f JOIN resource_folders r ON r.legacy_default
            AND (r.department=f.target OR (r.department IS NULL AND f.target IN ('', '#general')))
        WHERE f.scope='resource' AND f.target<>'#announcements' ON CONFLICT DO NOTHING;
        -- An empty installation may still import a legacy snapshot on a later startup.
        INSERT INTO storage_migrations(name) SELECT 'resources-v1' WHERE EXISTS (SELECT 1 FROM users);
    END IF;

    -- #announcements was a global built-in, not a department. Repair that one
    -- target on fresh imports and on v1 stores; never rerun the department backfill.
    IF EXISTS (SELECT FROM storage_migrations WHERE name='resources-v1') AND
       NOT EXISTS (SELECT FROM storage_migrations WHERE name='resources-announcements-v1') THEN
        -- A previous global default may now be private (even if it is named legacy:global).
        INSERT INTO resource_folders(id,name,department,legacy_default)
        SELECT gen_random_uuid()::text, 'Документы', NULL, true
        WHERE EXISTS (SELECT FROM files f WHERE f.scope='resource' AND f.target='#announcements'
            AND NOT EXISTS (SELECT FROM resource_items i WHERE i.id=f.id OR i.file_id=f.id))
        ON CONFLICT DO NOTHING;
        -- Both item id and file_id are unique. Never replace an edited item or rebind
        -- a file whose actual folder already determines its audience; don't touch bytes.
        INSERT INTO resource_items(id,folder_id,title,type,file_id,created_at)
        SELECT f.id,r.id,coalesce(nullif(btrim(f.name), ''), 'Документ'),'Файл',f.id,f.created_at
        FROM files f CROSS JOIN resource_folders r
        WHERE f.scope='resource' AND f.target='#announcements' AND r.legacy_default AND r.department IS NULL
        ON CONFLICT DO NOTHING;
        INSERT INTO storage_migrations(name) VALUES ('resources-announcements-v1');
    END IF;
END $$;
