use crate::{auth, db, *};
use axum::{
    Extension,
    body::Bytes,
    extract::{Path, Query},
};

use serde::Deserialize;
use serde_json::Value;
type Output = Result<Json<Value>>;
pub const FILE_LIMIT: usize = 10 * 1024 * 1024;
const USERS: &str = "SELECT id,nickname,role,departments[1] AS department,departments,active
                     FROM space_users ORDER BY nickname";
const DEPARTMENTS: &str = "SELECT channel,name FROM departments ORDER BY name";
#[derive(Deserialize)]
pub struct Page {
    before: Option<i64>,
}
#[derive(Deserialize)]
pub struct History {
    target: String,
    before: Option<i64>,
}
fn cursor(v: Option<i64>) -> Result<i64> {
    const MAX: i64 = 9007199254740991;
    v.or(Some(MAX))
        .filter(|n| (1..=MAX).contains(n))
        .ok_or(Error::INPUT)
}
pub async fn directory(State(app): State<App>, h: HeaderMap) -> Output {
    let hash = cookie_hash(&h)?;
    app.db.run(move |db| {
        let mut tx = db.transaction()?;
        let u = identity(&mut tx, &hash)?;
        let channels = db::rows(&mut tx, "SELECT channel,name,kind,department,creator,can_write AS \"canWrite\"
             FROM room_permissions WHERE user_id=$1 ORDER BY CASE channel WHEN '#general' THEN 0
             WHEN '#announcements' THEN 1 ELSE 2 END,name,channel", &[&u.id])?;
        let departments = db::rows(&mut tx, "SELECT d.channel,d.name FROM departments d
             JOIN room_permissions r ON r.channel=d.channel AND r.department=d.channel
             WHERE r.user_id=$1 ORDER BY d.name,d.channel", &[&u.id])?;
        let users = db::rows(&mut tx, "SELECT nickname FROM users WHERE active=1 ORDER BY nickname", &[])?;
        let result = tx.query("SELECT DISTINCT nickname FROM messages m JOIN users u ON u.id=CASE WHEN m.sender=$1
             THEN m.recipient ELSE m.sender END WHERE m.recipient IS NOT NULL AND (m.sender=$1 OR
             m.recipient=$1) LIMIT 200", &[&u.id])?;
        let conversations: Vec<String> = result.iter().map(|r| r.get(0)).collect();
        tx.commit()?;
        Ok(Json(json!({"channels":channels,"departments":departments,"users":users,"conversations":conversations})))
    }).await
}
pub async fn history(State(app): State<App>, h: HeaderMap, Query(q): Query<History>) -> Output {
    let hash = cookie_hash(&h)?;
    let t = target(&q.target)?;
    let n = cursor(q.before)?;
    app.db
        .run(move |db| {
            let mut tx = db.transaction()?;
            let u = identity(&mut tx, &hash)?;
            let messages = db::history(&mut tx, &u, &t, n)?;
            tx.commit()?;
            let next = (messages.len() == 50).then(|| messages[0]["id"].clone());
            Ok(Json(json!({"messages":messages,"nextBefore":next})))
        })
        .await
}
pub async fn users(State(app): State<App>, h: HeaderMap) -> Output {
    let hash = cookie_hash(&h)?;
    app.db
        .run(move |db| {
            let mut tx = db.transaction()?;
            auth::admin(&mut tx, &hash)?;
            let users = db::rows(&mut tx, USERS, &[])?;
            let departments = db::rows(&mut tx, DEPARTMENTS, &[])?;
            tx.commit()?;
            Ok(Json(json!({"users":users,"departments":departments})))
        })
        .await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Department {
    channel: String,
    name: String,
    #[serde(default)]
    members: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DepartmentEdit {
    name: String,
    #[serde(default, deserialize_with = "spaces::present")]
    members: Option<Vec<String>>,
    #[serde(
        default,
        rename = "expectedMembers",
        deserialize_with = "spaces::present"
    )]
    expected_members: Option<Vec<String>>,
}
pub async fn department(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    h: HeaderMap,
    Input(b): Input<Department>,
) -> Result<(StatusCode, Json<Value>)> {
    let edit = DepartmentEdit {
        name: b.name,
        members: Some(b.members),
        expected_members: None,
    };
    let hash = auth::precheck_admin(&app, &h).await?;
    let result = save_department(app, hash, ip, b.channel, edit, true).await?;
    Ok((StatusCode::CREATED, result))
}
pub async fn update_department(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(channel): Path<String>,
    h: HeaderMap,
    Input(b): Input<DepartmentEdit>,
) -> Output {
    let hash = auth::precheck_admin(&app, &h).await?;
    save_department(app, hash, ip, channel, b, false).await
}
async fn save_department(
    app: App,
    hash: String,
    ip: ClientIp,
    channel: String,
    edit: DepartmentEdit,
    create: bool,
) -> Output {
    app.db
        .clone()
        .run(move |db| {
            let mut tx = db.transaction()?;
            spaces::lock_memberships(&mut tx)?;
            let actor = auth::admin(&mut tx, &hash)?;
            if !shifr_broker::valid_room(&channel)
                || matches!(channel.as_str(), "#general" | "#announcements")
            {
                return Err(Error::INPUT);
            }
            let name = spaces::label(&edit.name)?;
            let previous = if create {
                Vec::new()
            } else {
                spaces::department_members(&mut tx, &channel, edit.expected_members.as_deref())?
            };
            if create {
                if tx.execute(
                    "INSERT INTO departments(channel,name) VALUES($1,$2) ON CONFLICT DO NOTHING",
                    db::params![channel, name],
                )? == 0
                {
                    return Err(Error(409, "ALREADY_EXISTS"));
                }
                spaces::insert_room(&mut tx, &channel, name, "chat", Some(&channel), &actor.id)?;
            } else {
                if tx.execute(
                    "UPDATE departments SET name=$2 WHERE channel=$1",
                    db::params![channel, name],
                )? == 0
                {
                    return Err(Error::MISSING);
                }
                if tx.execute(
                    "UPDATE rooms SET name=$2 WHERE channel=$1 AND department=$1 AND kind='chat'",
                    db::params![channel, name],
                )? != 1
                {
                    return Err(Error::INTERNAL);
                }
            }
            let (members, changed) = if let Some(mut members) = edit.members {
                members.sort();
                members.dedup();
                let changed =
                    spaces::set_department_members(&mut tx, &channel, &previous, &members)?;
                (members, changed)
            } else {
                (previous, Vec::new())
            };
            let action = if create {
                "department.create"
            } else {
                "department.update"
            };
            db::audit(&mut tx, Some(&actor.id), action, &channel, &ip.0)?;
            let disconnect = spaces::disconnect_after_commit(&app, &changed);
            tx.commit()?;
            // Run inside the DB job: disconnecting the HTTP client must not suppress
            // socket revocations or invalidation after its transaction has committed.
            disconnect();
            crate::catalog_changed(&app);
            Ok(Json(
                json!({"channel":channel,"name":name,"members":members}),
            ))
        })
        .await
}
pub async fn audit(State(app): State<App>, h: HeaderMap, Query(q): Query<Page>) -> Output {
    let hash = cookie_hash(&h)?;
    let n = cursor(q.before)?;
    app.db
        .run(move |db| {
            auth::admin(db, &hash)?;
            let entries = db::rows(
                db,
                "SELECT a.*,u.nickname FROM audit a LEFT JOIN users u ON u.id=a.actor WHERE a.id<$1
             ORDER BY a.id DESC LIMIT 100",
                &[&n],
            )?;
            let next = (entries.len() == 100).then(|| entries[99]["id"].clone());
            Ok(Json(json!({"entries":entries,"nextBefore":next})))
        })
        .await
}
#[derive(Deserialize)]
pub struct Upload {
    scope: String,
    name: String,
    target: Option<String>,
}
fn upload_allowed(
    db: &mut impl postgres::GenericClient,
    u: &db::User,
    scope: &str,
    dest: &str,
) -> Result<()> {
    match scope {
        "resource" | "resource-draft" => crate::resources::check_upload(db, u, scope, dest),
        "chat" if db::can_write(db, u, dest)? => Ok(()),
        "chat" => Err(Error::DENIED),
        _ => Err(Error::INPUT),
    }
}
pub async fn upload(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Query(q): Query<Upload>,
    req: Request,
) -> Result<(StatusCode, Json<Value>)> {
    let hash = cookie_hash(req.headers())?;
    if req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        != Some("application/octet-stream")
        || !(1..=180).contains(&q.name.encode_utf16().count())
        || q.name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
    {
        return Err(Error::INPUT);
    }
    let dest = q
        .target
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(target)
        .transpose()?
        .unwrap_or_default();
    // Reject disallowed uploads before buffering any bytes, then recheck on commit.
    let (check, scope, target) = (hash.clone(), q.scope.clone(), dest.clone());
    app.db
        .run(move |db| {
            let u = identity(db, &check)?;
            upload_allowed(db, &u, &scope, &target)
        })
        .await?;
    let bytes = tokio::time::timeout(
        Duration::from_secs(10),
        axum::body::to_bytes(req.into_body(), FILE_LIMIT),
    )
    .await
    .map_err(|_| Error(408, "INVALID_REQUEST"))?
    .map_err(|_| Error(413, "INVALID_REQUEST"))?;
    if bytes.is_empty() {
        return Err(Error::INPUT);
    }
    app.db
        .run(move |db| {
            let mut tx = db.transaction()?;
            if q.scope == "resource" {
                crate::resources::lock_library(&mut tx)?;
            }
            let u = identity(&mut tx, &hash)?;
            upload_allowed(&mut tx, &u, &q.scope, &dest)?;
            tx.batch_execute("LOCK TABLE files IN SHARE ROW EXCLUSIVE MODE")?;
            tx.execute(
                "DELETE FROM files WHERE created_at<$1 AND (scope='resource-draft' OR
                 (scope='chat' AND NOT EXISTS(SELECT 1 FROM messages WHERE file_id=files.id)))",
                db::params![db::now() - crate::resources::DRAFT_TTL_MS],
            )?;
            let size: i64 = tx
                .query_one("SELECT coalesce(sum(size),0)::bigint FROM files", &[])?
                .get(0);
            if size + bytes.len() as i64 > 1024 * 1024 * 1024 {
                return Err(Error(507, "STORAGE_FULL"));
            }
            let id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO files(id,owner,scope,target,name,size,content,created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
                db::params![
                    id,
                    u.id,
                    q.scope,
                    dest,
                    q.name,
                    bytes.len() as i64,
                    bytes.as_ref(),
                    db::now()
                ],
            )?;
            if q.scope == "resource" {
                crate::resources::publish_legacy(&mut tx, &id, &q.name, &dest)?;
            }
            db::audit(&mut tx, Some(&u.id), "file.upload", &id, &ip.0)?;
            tx.commit()?;
            Ok((
                StatusCode::CREATED,
                Json(json!({"file":{"id":id,"name":q.name,"size":bytes.len()}})),
            ))
        })
        .await
}
pub async fn download(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Result<Response> {
    let hash = cookie_hash(&h)?;
    let (name, content) = app
        .db
        .run(move |db| {
            let mut tx = db.transaction()?;
            let user = identity(&mut tx, &hash)?;
            let row = tx
                .query_opt(
                    "SELECT f.name,f.scope,f.owner,f.target,m.sender,m.recipient,f.created_at
                FROM files f LEFT JOIN messages m ON m.file_id=f.id WHERE f.id=$1 FOR SHARE OF f",
                    &[&id],
                )?
                .ok_or(Error::MISSING)?;
            let name: String = row.get(0);
            let scope: &str = row.get(1);
            let content: Vec<u8> = if scope == "resource" {
                crate::resources::download_resource(&mut tx, &user.id, &id)?
            } else {
                let owner: &str = row.get(2);
                let target: &str = row.get(3);
                let allowed = match scope {
                    "resource-draft" => {
                        owner == user.id
                            && row.get::<_, i64>(6) >= db::now() - crate::resources::DRAFT_TTL_MS
                    }
                    "chat" => {
                        match (row.get::<_, Option<&str>>(4), row.get::<_, Option<&str>>(5)) {
                            (Some(from), Some(to)) => from == user.id || to == user.id,
                            (Some(_), None) => db::can_read(&mut tx, &user, target)?,
                            _ => owner == user.id && db::can_read(&mut tx, &user, target)?,
                        }
                    }
                    _ => false,
                };
                if !allowed {
                    return Err(Error::MISSING);
                }
                tx.query_one("SELECT content FROM files WHERE id=$1", &[&id])?
                    .get(0)
            };
            db::audit(&mut tx, Some(&user.id), "file.download", &id, &ip.0)?;
            tx.commit()?;
            Ok((name, content))
        })
        .await?;
    let disposition = format!(
        "attachment; filename=\"document\"; filename*=UTF-8''{}",
        percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC)
    );
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", &disposition),
            ("content-security-policy", "sandbox; default-src 'none'"),
        ],
        Bytes::from(content),
    )
        .into_response())
}
