//! Two-level resource library. A folder's `department` is explicitly `null` (global) or a
//! department channel. Only admins and moderators may write, and both endpoints of a move
//! must be in the writer's readable scopes. Moving a folder changes all its items' audience.
//!
//! `GET /api/resources` → `{folders,items,files}`. Optional query: `scope=global|%23dept`,
//! `q` (literal substring), `tag`, `type` (case-insensitive exact), `kind=file|link`,
//! `sort=position|title|newest`. `files` is the backwards-compatible authorized file list.
//! POST `folders[/{id}]` with `{name,department,position}`; POST `items[/{id}]` with
//! `{folderId,expectedFolderRevision,title,description,tags,type,position,url OR fileId}` (full replacement).
//! Folder and item edits also require the original row's `expectedRevision`. A missing or
//! outdated required revision returns 409 `STALE_RESOURCE` without modifying metadata or files.
//! `type` is a human label, independent of file vs link. Return `{folder}` / `{item}`,
//! 201 on create, 200 on edit. POST `folders/{id}/delete` or `items/{id}/delete` → 204;
//! nonempty folder deletion returns 409. All these suffixes are under `/api/resources/`.
//!
//! New file: POST raw bytes as `application/octet-stream` to
//! `/api/files?scope=resource-draft&name=…`; send the returned `file.id` as `fileId`.
//! Unpublished drafts are owner-only for 24 hours; discard them via POST `drafts/{id}/delete`.
//! Publication, replacement, and access changes commit together. The old `scope=resource`
//! upload still publishes directly in the target scope's default folder, and the old
//! `POST /api/resources/{fileId}/delete` remains available for visible published payloads.
use crate::{App, ClientIp, Error, Input, Result, cookie_hash, db, identity};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use postgres::GenericClient;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

type Output = Result<Json<Value>>;

pub fn routes() -> Router<crate::App> {
    Router::new()
        .route("/api/resources", get(catalog))
        .route("/api/resources/folders", post(save_folder))
        .route("/api/resources/folders/{id}", post(save_folder))
        .route("/api/resources/folders/{id}/delete", post(delete_folder))
        .route("/api/resources/items", post(save_item))
        .route("/api/resources/items/{id}", post(save_item))
        .route("/api/resources/items/{id}/delete", post(delete_item))
        .route("/api/resources/drafts/{id}/delete", post(discard_draft))
        .route("/api/resources/{id}/delete", post(delete_legacy_file))
}

#[derive(Default, Deserialize)]
struct Filters {
    q: Option<String>,
    scope: Option<String>,
    kind: Option<String>,
    #[serde(rename = "type")]
    resource_type: Option<String>,
    tag: Option<String>,
    sort: Option<String>,
}

const CATALOG: &str = "SELECT d.id,
    json_build_object('id',d.id,'name',d.name,'department',d.department,'position',d.position,'revision',d.revision),
    i.metadata, i.file_created_at
    FROM resource_folders d LEFT JOIN resource_item_metadata i ON i.folder_id=d.id
    WHERE resource_scope_visible($1,d.department) AND ($2::text IS NULL OR coalesce(d.department,'global')=$2)
        AND ($3::text IS NULL OR strpos(lower(concat_ws(' ',d.name,i.title,i.description,i.type,i.url,i.filename,array_to_string(i.tags,' '))),lower($3))>0)
        AND ($4::text IS NULL OR ($4='link' AND i.url IS NOT NULL) OR ($4='file' AND i.file_id IS NOT NULL))
        AND ($5::text IS NULL OR lower(i.type)=lower($5))
        AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM unnest(i.tags) t WHERE lower(t)=lower($6)))
    ORDER BY d.position, lower(d.name), d.id,
        CASE WHEN $7='position' THEN i.position END,
        CASE WHEN $7='newest' THEN i.created_at END DESC, lower(i.title), i.id";

fn text_filter(v: Option<String>, max: usize) -> Result<Option<String>> {
    v.map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.encode_utf16().count() > max || s.chars().any(char::is_control) {
                Err(Error::INPUT)
            } else {
                Ok(s)
            }
        })
        .transpose()
}

async fn catalog(State(app): State<App>, h: HeaderMap, Query(filters): Query<Filters>) -> Output {
    let hash = cookie_hash(&h)?;
    let q = text_filter(filters.q, 256)?;
    let scope = text_filter(filters.scope, 64)?;
    let kind = text_filter(filters.kind, 16)?;
    let ty = text_filter(filters.resource_type, 60)?;
    let tag = text_filter(filters.tag, 40)?;
    let sort = filters.sort.unwrap_or_else(|| "position".into());
    if !matches!(sort.as_str(), "position" | "title" | "newest")
        || kind
            .as_deref()
            .is_some_and(|k| !matches!(k, "file" | "link"))
        || scope
            .as_deref()
            .is_some_and(|s| s != "global" && !shifr_broker::valid_room(s))
    {
        return Err(Error::INPUT);
    }
    app.db
        .run(move |db| {
            // Hold identity's user/session share locks until the authorized selection finishes.
            let mut tx = db.transaction()?;
            let u = identity(&mut tx, &hash)?;
            let rows = tx.query(CATALOG, db::params![u.id, scope, q, kind, ty, tag, sort])?;
            tx.commit()?;
            let (mut folders, mut items, mut files) = (Vec::new(), Vec::new(), Vec::new());
            let mut previous = None;
            for row in rows {
                let id: String = row.get(0);
                if previous.as_ref() != Some(&id) {
                    folders.push(row.get::<_, Value>(1));
                    previous = Some(id);
                }
                if let Some(item) = row.get::<_, Option<Value>>(2) {
                    if let Some(created) = row.get::<_, Option<i64>>(3) {
                        let mut file = item["file"].clone();
                        file["created_at"] = json!(created);
                        files.push(file);
                    }
                    items.push(item);
                }
            }
            files.sort_by(|a, b| {
                b["created_at"]
                    .as_i64()
                    .cmp(&a["created_at"].as_i64())
                    .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
            });
            Ok(Json(
                json!({"folders": folders, "items": items, "files": files}),
            ))
        })
        .await
}

// Check the *current* scope and fetch the payload in one SQL snapshot. An unmapped
// historical file never falls through to the chat ACL, even for its former owner.
pub(crate) fn download_resource(
    db: &mut impl GenericClient,
    actor: &str,
    id: &str,
) -> Result<Vec<u8>> {
    Ok(db
        .query_opt(
            "SELECT f.content FROM files f JOIN resource_items i ON i.file_id=f.id
        JOIN resource_folders d ON d.id=i.folder_id WHERE f.id=$1 AND f.scope='resource'
        AND resource_scope_visible($2,d.department)",
            &[&id, &actor],
        )?
        .ok_or(Error::MISSING)?
        .get(0))
}

pub(crate) const DRAFT_TTL_MS: i64 = 86_400_000;

pub(crate) fn require_editor(u: &db::User) -> Result<()> {
    if matches!(u.role.as_str(), "admin" | "moderator") {
        Ok(())
    } else {
        Err(Error::DENIED)
    }
}

// Folder moves can touch two audiences and multiple file rows. Serialize infrequent
// catalog writes in one lock order; readers and private staging do not take this lock.
pub(crate) fn lock_library(tx: &mut postgres::Transaction<'_>) -> Result<()> {
    tx.batch_execute("SELECT pg_advisory_xact_lock(1936214374, 2)")?;
    Ok(())
}

async fn mutate<T: Send + 'static>(
    app: App,
    h: HeaderMap,
    ip: ClientIp,
    op: impl FnOnce(&mut postgres::Transaction<'_>, &db::User) -> Result<(T, &'static str, String)>
    + Send
    + 'static,
) -> Result<T> {
    let hash = cookie_hash(&h)?;
    app.db
        .run(move |db| {
            let mut tx = db.transaction()?;
            lock_library(&mut tx)?;
            let u = identity(&mut tx, &hash)?;
            require_editor(&u)?;
            let (response, action, id) = op(&mut tx, &u)?;
            db::audit(&mut tx, Some(&u.id), action, &id, &ip.0)?;
            tx.commit()?;
            Ok(response)
        })
        .await
}

fn scope_allowed(
    db: &mut impl GenericClient,
    user: &db::User,
    department: Option<&str>,
) -> Result<()> {
    if let Some(dept) = department {
        if !shifr_broker::valid_room(dept) {
            return Err(Error::INPUT);
        }
        if !db::exists(
            db,
            "SELECT 1 FROM departments WHERE channel=$1 AND resource_scope_visible($2,channel) FOR KEY SHARE",
            &[&dept, &user.id],
        )? {
            return Err(Error::MISSING);
        }
    }
    Ok(())
}

struct LockedFolder {
    department: Option<String>,
    revision: i64,
}

fn locked_folder(
    tx: &mut postgres::Transaction<'_>,
    user: &db::User,
    id: &str,
) -> Result<LockedFolder> {
    let row = tx
        .query_opt(
            "SELECT department,revision FROM resource_folders
             WHERE id=$1 AND resource_scope_visible($2,department) FOR UPDATE",
            &[&id, &user.id],
        )?
        .ok_or(Error::MISSING)?;
    Ok(LockedFolder {
        department: row.get(0),
        revision: row.get(1),
    })
}

fn require_revision(expected: Option<i64>, actual: i64) -> Result<()> {
    if expected == Some(actual) {
        Ok(())
    } else {
        Err(Error(409, "STALE_RESOURCE"))
    }
}

fn clean(s: String, max: usize, multiline: bool, required: bool) -> Result<String> {
    let value = s.trim();
    if (required && value.is_empty())
        || value.encode_utf16().count() > max
        || value
            .chars()
            .any(|c| c.is_control() && !(multiline && matches!(c, '\n' | '\r' | '\t')))
    {
        return Err(Error::INPUT);
    }
    Ok(value.to_owned())
}

fn position(n: i32) -> Result<i32> {
    if (0..=1_000_000).contains(&n) {
        Ok(n)
    } else {
        Err(Error::INPUT)
    }
}

fn required_scope<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FolderInput {
    name: String,
    // Missing is not null: omitting the audience must never implicitly publish globally.
    #[serde(deserialize_with = "required_scope")]
    department: Option<String>,
    #[serde(default)]
    position: i32,
    expected_revision: Option<i64>,
}

async fn save_folder(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    path: Option<Path<String>>,
    h: HeaderMap,
    Input(b): Input<FolderInput>,
) -> Result<(StatusCode, Json<Value>)> {
    let name = clean(b.name, 120, false, true)?;
    let pos = position(b.position)?;
    mutate(app, h, ip, move |tx, u| {
        let dept = b.department;
        scope_allowed(tx, u, dept.as_deref())?;
        let (id, revision, status, action) = if let Some(Path(id)) = path {
            let old = locked_folder(tx, u, &id)?;
            require_revision(b.expected_revision, old.revision)?;
            let row = tx.query_one(
                "UPDATE resource_folders SET name=$2,position=$3,department=$4,revision=revision+1,
                 legacy_default=legacy_default AND (department IS NOT DISTINCT FROM $4) WHERE id=$1 RETURNING revision",
                db::params![id, name, pos, dept],
            )?;
            if old.department != dept {
                // An item's audience is inherited. Edits and moves from the previous
                // audience must conflict even when their destination hasn't changed.
                tx.execute("UPDATE resource_items SET revision=revision+1 WHERE folder_id=$1", &[&id])?;
                tx.execute(
                    "UPDATE files SET target=$2 FROM resource_items i
                     WHERE i.folder_id=$1 AND i.file_id=files.id AND files.scope='resource'",
                    db::params![id, dept.as_deref().unwrap_or("")],
                )?;
            }
            (id, row.get::<_, i64>(0), StatusCode::OK, "resource.folder.update")
        } else {
            let id = Uuid::new_v4().to_string();
            let row = tx.query_one(
                "INSERT INTO resource_folders(id,name,department,position) VALUES($1,$2,$3,$4) RETURNING revision",
                db::params![id, name, dept, pos],
            )?;
            (id, row.get::<_, i64>(0), StatusCode::CREATED, "resource.folder.create")
        };
        let folder = json!({"id":id,"name":name,"department":dept,"position":pos,"revision":revision});
        Ok(((status, Json(json!({"folder":folder}))), action, id))
    }).await
}

async fn delete_folder(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Result<StatusCode> {
    mutate(app, h, ip, move |tx, u| {
        locked_folder(tx, u, &id)?;
        if db::exists(
            tx,
            "SELECT 1 FROM resource_items WHERE folder_id=$1 LIMIT 1",
            &[&id],
        )? {
            return Err(Error(409, "FOLDER_NOT_EMPTY"));
        }
        tx.execute("DELETE FROM resource_folders WHERE id=$1", &[&id])?;
        Ok((StatusCode::NO_CONTENT, "resource.folder.delete", id))
    })
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ItemInput {
    folder_id: String,
    expected_folder_revision: Option<i64>,
    expected_revision: Option<i64>,
    title: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(rename = "type")]
    resource_type: Option<String>,
    url: Option<String>,
    file_id: Option<String>,
    #[serde(default)]
    position: i32,
}

fn web_url(s: String) -> Result<String> {
    let url = clean(s, 2048, false, true)?;
    let (scheme, rest) = url.split_once("://").ok_or(Error::INPUT)?;
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || url.chars().any(|c| c.is_whitespace() || c == '\\')
    {
        return Err(Error::INPUT);
    }
    let host_port = rest.split(['/', '?', '#']).next().ok_or(Error::INPUT)?;
    let authority = host_port
        .parse::<axum::http::uri::Authority>()
        .map_err(|_| Error::INPUT)?;
    if host_port.contains(['@', '%'])
        || authority.host().is_empty()
        || (authority.host() != host_port && authority.port_u16().is_none())
    {
        return Err(Error::INPUT);
    }
    Ok(url)
}

impl ItemInput {
    fn validate(&mut self) -> Result<()> {
        self.title = clean(std::mem::take(&mut self.title), 180, false, true)?;
        self.description = clean(std::mem::take(&mut self.description), 2000, true, false)?;
        self.folder_id = clean(std::mem::take(&mut self.folder_id), 180, false, true)?;
        position(self.position)?;
        self.url = self.url.take().map(web_url).transpose()?;
        self.file_id = self
            .file_id
            .take()
            .map(|s| clean(s, 180, false, true))
            .transpose()?;
        if self.url.is_some() == self.file_id.is_some() || self.tags.len() > 12 {
            return Err(Error::INPUT);
        }
        self.resource_type = Some(match self.resource_type.take() {
            Some(s) => clean(s, 60, false, true)?,
            None => if self.file_id.is_some() {
                "Файл"
            } else {
                "Ссылка"
            }
            .into(),
        });
        let mut seen = std::collections::HashSet::new();
        let mut tags = Vec::new();
        for raw in std::mem::take(&mut self.tags) {
            let tag = clean(raw, 40, false, true)?;
            if seen.insert(tag.to_lowercase()) {
                tags.push(tag);
            }
        }
        self.tags = tags;
        Ok(())
    }
}

struct ExistingItem {
    id: String,
    file_id: Option<String>,
    revision: i64,
}

fn existing_item(
    tx: &mut postgres::Transaction<'_>,
    u: &db::User,
    id: &str,
    by_file: bool,
) -> Result<ExistingItem> {
    let r = tx.query_opt("SELECT i.id,i.file_id,i.revision FROM resource_items i JOIN resource_folders d ON d.id=i.folder_id
        WHERE (CASE WHEN $3 THEN i.file_id ELSE i.id END)=$1 AND resource_scope_visible($2,d.department)
        FOR UPDATE OF d,i",db::params![id,u.id,by_file])?.ok_or(Error::MISSING)?;
    Ok(ExistingItem {
        id: r.get(0),
        file_id: r.get(1),
        revision: r.get(2),
    })
}

async fn save_item(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    path: Option<Path<String>>,
    h: HeaderMap,
    Input(mut b): Input<ItemInput>,
) -> Result<(StatusCode, Json<Value>)> {
    b.validate()?;
    mutate(app,h,ip,move |tx,u| {
        let old = path.map(|Path(id)| existing_item(tx,u,&id,false)).transpose()?;
        let folder = locked_folder(tx,u,&b.folder_id)?;
        // Check both visible, locked rows before claiming a draft or changing a published file.
        if let Some(item) = &old {
            require_revision(b.expected_revision, item.revision)?;
        }
        require_revision(b.expected_folder_revision, folder.revision)?;
        let target = folder.department.as_deref().unwrap_or("");
        let old_file = old.as_ref().and_then(|i| i.file_id.as_deref());
        if let Some(file_id) = &b.file_id {
            if old_file == Some(file_id.as_str()) {
                tx.execute("UPDATE files SET target=$2 WHERE id=$1 AND scope='resource' AND target<>$2", &[&file_id,&target])?;
            } else if tx.execute("UPDATE files SET scope='resource',target=$3 WHERE id=$1 AND owner=$2
                AND scope='resource-draft' AND created_at >= $4", db::params![file_id,u.id,target,db::now()-DRAFT_TTL_MS])? != 1 {
                return Err(Error::MISSING);
            }
        }
        let (id,status,action,sql) = if let Some(i) = &old {
            (i.id.clone(),StatusCode::OK,"resource.item.update", "UPDATE resource_items SET folder_id=$2,title=$3,
                description=$4,tags=$5,type=$6,url=$7,file_id=$8,position=$9,revision=revision+1 WHERE id=$1")
        } else {
            (Uuid::new_v4().to_string(),StatusCode::CREATED,"resource.item.create", "INSERT INTO resource_items
                (id,folder_id,title,description,tags,type,url,file_id,position,created_at)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,(extract(epoch FROM clock_timestamp())*1000)::bigint)")
        };
        tx.execute(sql,db::params![id,b.folder_id,b.title,b.description,b.tags,b.resource_type,b.url,b.file_id,b.position])?;
        if let Some(file) = old_file && Some(file) != b.file_id.as_deref() {
            tx.execute("DELETE FROM files WHERE id=$1 AND scope='resource'", &[&file])?;
        }
        let item: Value = tx.query_one("SELECT metadata FROM resource_item_metadata WHERE id=$1", &[&id])?.get(0);
        Ok(((status, Json(json!({"item":item}))),action,id))
    }).await
}

async fn delete_entry(
    app: App,
    ip: ClientIp,
    id: String,
    h: HeaderMap,
    by_file: bool,
) -> Result<StatusCode> {
    mutate(app, h, ip, move |tx, u| {
        let item = existing_item(tx, u, &id, by_file)?;
        tx.execute("DELETE FROM resource_items WHERE id=$1", &[&item.id])?;
        if let Some(file) = item.file_id {
            tx.execute(
                "DELETE FROM files WHERE id=$1 AND scope='resource'",
                &[&file],
            )?;
        }
        Ok((StatusCode::NO_CONTENT, "resource.delete", id))
    })
    .await
}

async fn delete_item(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Result<StatusCode> {
    delete_entry(app, ip, id, h, false).await
}
async fn delete_legacy_file(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Result<StatusCode> {
    delete_entry(app, ip, id, h, true).await
}
async fn discard_draft(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Result<StatusCode> {
    mutate(app, h, ip, move |tx, u| {
        if tx.execute(
            "DELETE FROM files WHERE id=$1 AND owner=$2 AND scope='resource-draft'",
            &[&id, &u.id],
        )? != 1
        {
            return Err(Error::MISSING);
        }
        Ok((StatusCode::NO_CONTENT, "resource.draft.discard", id))
    })
    .await
}

fn legacy_department(target: &str) -> Option<&str> {
    if matches!(target, "" | "#general" | "#announcements") {
        None
    } else {
        Some(target)
    }
}

pub(crate) fn check_upload(
    db: &mut impl GenericClient,
    u: &db::User,
    scope: &str,
    target: &str,
) -> Result<()> {
    require_editor(u)?;
    if scope == "resource-draft" {
        if target.is_empty() {
            Ok(())
        } else {
            Err(Error::INPUT)
        }
    } else {
        scope_allowed(db, u, legacy_department(target))
    }
}

// Called in the same transaction that inserted the binary. No unassigned/public interval.
pub(crate) fn publish_legacy(
    tx: &mut postgres::Transaction<'_>,
    id: &str,
    name: &str,
    target: &str,
) -> Result<()> {
    let dept = legacy_department(target);
    tx.execute("INSERT INTO resource_folders(id,name,department,legacy_default) VALUES($1,'Документы',$2,true)
        ON CONFLICT DO NOTHING", db::params![Uuid::new_v4().to_string(),dept])?;
    let inserted = tx.execute(
        "INSERT INTO resource_items(id,folder_id,title,type,file_id,created_at)
        SELECT $1,d.id,$2,'Файл',f.id,f.created_at FROM resource_folders d, files f
        WHERE f.id=$1 AND d.legacy_default AND d.department IS NOT DISTINCT FROM $3",
        db::params![id, name, dept],
    )?;
    if inserted != 1 {
        return Err(Error::INTERNAL);
    }
    Ok(())
}
