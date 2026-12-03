//! Department IDs are `departments.channel` strings (e.g. `#design`). Room
//! requests accept `department_id` as an alias for `department` (explicit null
//! is global); account writes accept `department_ids` for `departments`.
//! If both spellings are present, their scopes/sets must agree. Responses use
//! only the canonical names. Legacy singular account edits are handled below.
//! An update may supply `expectedDepartments` (account) or `expectedMembers`
//! (department). A stale snapshot returns 409 `STALE_MEMBERSHIP` without any
//! changes. Omit `members` on department updates to change only the name.
use crate::{App, ClientIp, Error, Input, Result, Service, cookie_hash, db, identity};
use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use postgres::Transaction;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(crate) const STALE: Error = Error(409, "STALE_MEMBERSHIP");

/// Both directions edit the same rows. This self-exclusive transaction lock
/// serializes their read/compare/write and the existing last-admin check.
pub(crate) fn lock_memberships(tx: &mut Transaction<'_>) -> Result<()> {
    tx.batch_execute("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE")?;
    Ok(())
}

// SQLite imports retain their text primary keys. Do not normalize these IDs or
// require UUID syntax: exact comparison against stored rows is authoritative.
fn validate_member_ids(ids: &[String]) -> Result<()> {
    // A NUL cannot be stored in PostgreSQL text. Other UTF-8 is opaque;
    // the HTTP body limit bounds size and the user FK validates additions.
    if ids.iter().any(|id| id.contains('\0')) {
        return Err(Error::INPUT);
    }
    Ok(())
}

pub(crate) fn department_members(
    tx: &mut Transaction<'_>,
    channel: &str,
    expected: Option<&[String]>,
) -> Result<Vec<String>> {
    if let Some(ids) = expected {
        validate_member_ids(ids)?;
    }
    let row = tx.query_opt("SELECT members,space_membership_matches(members,$2) FROM (
            SELECT ARRAY(SELECT m.user_id FROM user_departments m WHERE m.department=d.channel
                         ORDER BY m.user_id) AS members FROM departments d WHERE d.channel=$1) AS roster",
            db::params![channel,expected])?.ok_or(Error::MISSING)?;
    if !row.get::<_, bool>(1) {
        return Err(STALE);
    }
    Ok(row.get(0))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Room {
    channel: String,
    name: String,
    kind: String,
    // Omitting a scope must not accidentally create a global room.
    #[serde(default, deserialize_with = "present")]
    department: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    department_id: Option<Option<String>>,
}

/// Distinguish an omitted key from explicit null. In particular a null array
/// is not a request to discard all memberships: use an explicit empty array.
pub(crate) fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn aliases<T: PartialEq>(canonical: Option<T>, alias: Option<T>) -> Result<Option<T>> {
    match (canonical, alias) {
        (Some(a), Some(b)) if a != b => Err(Error::INPUT),
        (Some(a), _) | (_, Some(a)) => Ok(Some(a)),
        (None, None) => Ok(None),
    }
}

pub(crate) fn label(raw: &str) -> Result<&str> {
    let name = raw.trim();
    if !(1..=80).contains(&name.encode_utf16().count()) || name.chars().any(char::is_control) {
        return Err(Error::INPUT);
    }
    Ok(name)
}

pub(crate) fn insert_room(
    tx: &mut Transaction<'_>,
    channel: &str,
    name: &str,
    kind: &str,
    department: Option<&str>,
    creator: &str,
) -> Result<()> {
    // A legacy target with no room record has no known audience. Reserving its
    // address prevents a new room/department from exposing the previous history.
    if tx.execute(
        "INSERT INTO rooms(channel,name,kind,department,creator)
                   SELECT $1,$2,$3,$4,$5
                   WHERE NOT EXISTS (SELECT FROM messages WHERE target=$1 AND recipient IS NULL)
                     AND NOT EXISTS (SELECT FROM files WHERE target=$1 AND scope='chat')
                   ON CONFLICT (channel) DO NOTHING",
        db::params![channel, name, kind, department, creator],
    )? == 0
    {
        return Err(Error(409, "ALREADY_EXISTS"));
    }
    Ok(())
}

pub async fn create_room(
    State(app): State<App>,
    Extension(ip): Extension<ClientIp>,
    h: HeaderMap,
    Input(b): Input<Room>,
) -> Result<(StatusCode, Json<Value>)> {
    let hash = cookie_hash(&h)?;
    let room = app.db.clone().run(move |db| {
        let mut tx = db.transaction()?;
        let u = identity(&mut tx, &hash)?;
        if !matches!(u.role.as_str(), "admin" | "moderator") { return Err(Error::DENIED); }
        if !shifr_broker::valid_room(&b.channel) || !matches!(b.kind.as_str(), "chat" | "channel") {
            return Err(Error::INPUT);
        }
        let name = label(&b.name)?;
        let department = aliases(b.department, b.department_id)?.ok_or(Error::INPUT)?;
        if let Some(dept) = &department {
            if u.role != "admin" && !u.departments.contains(dept) { return Err(Error::DENIED); }
            if !db::exists(&mut tx, "SELECT FROM departments WHERE channel=$1", &[dept])? { return Err(Error::INPUT); }
        }
        insert_room(&mut tx, &b.channel, name, &b.kind, department.as_deref(), &u.id)?;
        db::audit(&mut tx, Some(&u.id), "room.create", &b.channel, &ip.0)?;
        tx.commit()?;
        crate::catalog_changed(&app);
        Ok(json!({"channel":b.channel,"name":name,"kind":b.kind,"department":department,"creator":u.id,"canWrite":true}))
    }).await?;
    Ok((StatusCode::CREATED, Json(room)))
}

/// Membership edits in both directions take the users writer lock. Lock changed
/// user rows before revoking sessions, so a concurrent login cannot mint a
/// session using pre-change memberships while this transaction commits.
pub(crate) fn set_department_members(
    tx: &mut Transaction<'_>,
    department: &str,
    before: &[String],
    members: &[String],
) -> Result<Vec<String>> {
    validate_member_ids(members)?;
    let old: BTreeSet<_> = before.iter().map(String::as_str).collect();
    let new: BTreeSet<_> = members.iter().map(String::as_str).collect();
    let changed: Vec<String> = old
        .symmetric_difference(&new)
        .map(|&id| id.to_owned())
        .collect();
    if !changed.is_empty() {
        // Existing memberships have a user FK. Checking all changed IDs also
        // validates every addition without scanning unrelated accounts.
        let locked = tx.query(
            "SELECT id FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
            &[&changed],
        )?;
        if locked.len() != changed.len() {
            return Err(Error::INPUT);
        }
        tx.execute(
            "DELETE FROM user_departments WHERE department=$1 AND NOT (user_id=ANY($2::text[]))",
            &[&department, &members],
        )?;
        tx.execute("INSERT INTO user_departments(user_id,department) SELECT id,$1 FROM unnest($2::text[]) AS id
                    ON CONFLICT DO NOTHING", &[&department, &members])?;
        tx.execute(
            "DELETE FROM sessions WHERE user_id=ANY($1::text[])",
            &[&changed],
        )?;
    }
    Ok(changed)
}

/// The array is the replacement contract. A one-department legacy editor can
/// still move/remove a single membership, but cannot discard a multi-member's
/// other grants when changing a password, role or department.
pub(crate) fn requested_departments(
    current: &[String],
    departments: Option<Vec<String>>,
    department_ids: Option<Vec<String>>,
    legacy: Option<Option<String>>,
) -> Result<Vec<String>> {
    fn sorted_set(mut list: Vec<String>) -> Vec<String> {
        list.sort();
        list.dedup();
        list
    }
    let departments = aliases(departments.map(sorted_set), department_ids.map(sorted_set))?;
    Ok(match (departments, legacy) {
        (Some(list), _) => list,
        (None, None) => current.to_vec(),
        (None, Some(one)) if current.len() <= 1 => one.into_iter().collect(),
        (None, Some(one)) => sorted_set(current.iter().cloned().chain(one).collect()),
    })
}

/// Caller serializes membership edits and owns the transaction (including
/// session revocation). No write is made until every requested scope exists.
pub(crate) fn set_user_departments(
    tx: &mut Transaction<'_>,
    id: &str,
    list: &[String],
) -> Result<()> {
    if db::exists(tx, "SELECT FROM unnest($1::text[]) AS requested(channel)
                       WHERE NOT EXISTS (SELECT FROM departments d WHERE d.channel=requested.channel)
                       LIMIT 1", &[&list])? {
        return Err(Error::INPUT);
    }
    tx.execute(
        "DELETE FROM user_departments WHERE user_id=$1 AND NOT (department=ANY($2::text[]))",
        &[&id, &list],
    )?;
    tx.execute(
        "INSERT INTO user_departments(user_id,department)
                SELECT $1,d FROM unnest($2::text[]) AS d ON CONFLICT DO NOTHING",
        &[&id, &list],
    )?;
    Ok(())
}

/// Capture the old sockets while the affected user rows are still locked. A
/// fresh login after commit must not have its new socket closed by this edit.
/// Dropping the callback on rollback leaves every connection undisturbed.
pub(crate) fn disconnect_after_commit(app: &Service, ids: &[String]) -> impl FnOnce() + use<> {
    let stops: Vec<_> = {
        let active = app.active.lock().unwrap();
        ids.iter()
            .filter_map(|id| active.get(id).map(|c| c.stop.clone()))
            .collect()
    };
    move || {
        for stop in stops {
            stop.send_replace(true);
        }
    }
}
