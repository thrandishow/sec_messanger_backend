-- Executed in initialize's advisory-locked transaction, after the optional SQLite import.
CREATE TABLE IF NOT EXISTS user_departments (
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    department text NOT NULL REFERENCES departments(channel) ON DELETE CASCADE,
    PRIMARY KEY (user_id, department)
);
CREATE INDEX IF NOT EXISTS user_departments_by_department ON user_departments(department, user_id);
-- Set equality: order and duplicate selections are immaterial. A missing
-- precondition is distinct from an explicitly expected empty roster.
CREATE OR REPLACE FUNCTION space_membership_matches(actual text[], expected text[])
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT expected IS NULL OR (actual @> expected AND actual <@ expected)
$$;
CREATE OR REPLACE VIEW space_users AS
    SELECT u.id,u.nickname,u.role,u.active,
           ARRAY(SELECT ud.department FROM user_departments ud WHERE ud.user_id=u.id
                 ORDER BY ud.department) AS departments
    FROM users u;
CREATE TABLE IF NOT EXISTS rooms (
    channel text PRIMARY KEY,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('chat', 'channel')),
    department text REFERENCES departments(channel) ON DELETE CASCADE,
    creator text REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS rooms_by_department ON rooms(department);
CREATE INDEX IF NOT EXISTS chat_files_by_target ON files(target) WHERE scope='chat';
-- Directory, history, file upload/download and both WS send checks consult the
-- same scope and publisher policy. Creator privileges never widen read scope.
CREATE OR REPLACE VIEW room_permissions AS
    SELECT u.id AS user_id, r.channel, r.name, r.kind, r.department, r.creator,
           (r.kind='chat' OR (r.kind='channel' AND
            (u.role IN ('admin','moderator') OR r.creator IS NOT DISTINCT FROM u.id))) AS can_write
    FROM users u CROSS JOIN rooms r
    WHERE u.active=1 AND u.role IN ('admin','moderator','member')
      AND r.kind IN ('chat','channel')
      AND (r.department IS NULL OR u.role='admin' OR EXISTS
           (SELECT FROM user_departments ud WHERE ud.user_id=u.id AND ud.department=r.department));
INSERT INTO rooms(channel,name,kind) VALUES
    ('#general','Общий чат','chat'), ('#announcements','Объявления','channel')
ON CONFLICT (channel) DO NOTHING;

DO $$
BEGIN
    -- An empty target can still receive a legacy SQLite import on a later startup.
    -- Once we have migrated actual data, never consult users.department again.
    IF NOT EXISTS (SELECT FROM storage_migrations WHERE name='spaces-v1') AND
        (EXISTS (SELECT FROM users) OR EXISTS (SELECT FROM departments) OR
         EXISTS (SELECT FROM storage_migrations WHERE name='sqlite-v1')) THEN
        INSERT INTO rooms(channel,name,kind,department)
            SELECT d.channel,d.name,'chat',d.channel FROM departments d
            WHERE NOT EXISTS (SELECT FROM rooms r WHERE r.channel=d.channel
                              AND r.department=d.channel AND r.kind='chat');
        INSERT INTO user_departments(user_id,department)
            SELECT id,department FROM users WHERE department IS NOT NULL
            ON CONFLICT DO NOTHING;
        INSERT INTO storage_migrations(name) VALUES ('spaces-v1');
    END IF;
END $$;
