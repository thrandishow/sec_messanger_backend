//! Message engagement: identity, message ACL and data are read in one snapshot.
use crate::{App, Error, Input, Result, activity_changed, cookie_hash, db, identity};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use postgres::{Client, IsolationLevel, Transaction, error::SqlState};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_BATCH: usize = 100;
const MAX_ID: i64 = 9_007_199_254_740_991; // JSON numbers must round-trip in browsers.
const EMOJI: &[&str] = &[
    "👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "👎", "🔥", "👀", "✅", "🤔",
];
type Pg<T> = std::result::Result<T, postgres::Error>;
type Output = Result<Json<Value>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Batch {
    ids: Vec<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reaction {
    emoji: String,
    active: bool,
}

fn valid_id(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}
impl Batch {
    fn checked(mut self) -> Result<Vec<i64>> {
        if self.ids.is_empty()
            || self.ids.len() > MAX_BATCH
            || !self.ids.iter().copied().all(valid_id)
        {
            return Err(Error::INPUT);
        }
        self.ids.sort_unstable();
        self.ids.dedup();
        Ok(self.ids)
    }
}

/// The same non-disclosing error for nonexistent or unreadable rows; a mixed batch
/// is atomic. Cache a room ACL only inside this transaction, never between requests.
fn authorize(tx: &mut Transaction, user: &db::User, ids: &[i64]) -> Result<()> {
    let rows = tx.query(
        "SELECT sender,recipient,target FROM messages WHERE id=ANY($1)",
        &[&ids],
    )?;
    if rows.len() != ids.len() {
        return Err(Error::MISSING);
    }
    let mut rooms = HashSet::new();
    for r in rows {
        let sender: &str = r.get(0);
        let recipient: Option<&str> = r.get(1);
        let target: &str = r.get(2);
        if let Some(to) = recipient {
            if user.id != sender && user.id != to {
                return Err(Error::MISSING);
            }
        } else if !target.starts_with('#')
            || (!rooms.contains(target) && !db::can_read(tx, user, target)?)
        {
            return Err(Error::MISSING);
        } else {
            rooms.insert(target.to_owned());
        }
    }
    Ok(())
}

/// Replays of concurrent INSERT ... ON CONFLICT / DELETE can get SQLSTATE 40001
/// under repeatable read. Retry the *whole* transaction, including authentication.
fn with_access<T>(
    conn: &mut Client,
    hash: &str,
    ids: &[i64],
    work: impl Fn(&mut Transaction, &db::User) -> Pg<T>,
) -> Result<T> {
    for _ in 0..4 {
        let mut tx = conn
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()?;
        let user = identity(&mut tx, hash)?;
        authorize(&mut tx, &user, ids)?;
        let result = work(&mut tx, &user).and_then(|value| tx.commit().map(|()| value));
        match result {
            Err(ref err) if err.code() == Some(&SqlState::T_R_SERIALIZATION_FAILURE) => continue,
            other => return other.map_err(Into::into),
        }
    }
    Err(Error(503, "DATABASE_UNAVAILABLE"))
}

pub async fn summary(State(app): State<App>, h: HeaderMap, Input(batch): Input<Batch>) -> Output {
    let hash = cookie_hash(&h)?;
    let ids = batch.checked()?;
    app.db.run(move |conn| with_access(conn, &hash, &ids, |tx, user| {
        let rows = tx.query(
            "WITH reads AS (
                SELECT message_id, count(*) AS n, bool_or(user_id=$2) AS mine FROM message_reads
                WHERE message_id=ANY($1) GROUP BY message_id
             ), counts AS (
                SELECT message_id, emoji, count(*) AS n, bool_or(user_id=$2) AS mine FROM message_reactions
                WHERE message_id=ANY($1) GROUP BY message_id, emoji
             ), groups AS (
                SELECT message_id, json_agg(json_build_object('emoji',emoji,'count',n,'mine',mine) ORDER BY emoji) AS reactions
                FROM counts GROUP BY message_id
             ) SELECT id, coalesce(reads.n,0), coalesce(reads.mine,false), coalesce(groups.reactions,'[]'::json)
               FROM unnest($1::bigint[]) AS wanted(id) LEFT JOIN reads ON reads.message_id=id
               LEFT JOIN groups ON groups.message_id=id ORDER BY id", &[&ids, &user.id])?;
        let messages: Vec<_> = rows.iter().map(|r| json!({
            "id":r.get::<_, i64>(0), "readCount":r.get::<_, i64>(1), "readByMe":r.get::<_, bool>(2), "reactions":r.get::<_, Value>(3)
        })).collect();
        Ok(Json(json!({"messages":messages})))
    })).await
}

pub async fn detail(State(app): State<App>, Path(id): Path<i64>, h: HeaderMap) -> Output {
    let hash = cookie_hash(&h)?;
    if !valid_id(id) {
        return Err(Error::INPUT);
    }
    app.db.run(move |conn| with_access(conn, &hash, &[id], |tx, _| {
        let readers: Vec<_> = tx.query(
            "SELECT u.nickname, to_char(r.read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM message_reads r JOIN users u ON u.id=r.user_id WHERE r.message_id=$1 ORDER BY r.read_at,u.nickname", &[&id])?
            .iter().map(|r| json!({"nickname":r.get::<_, &str>(0),"readAt":r.get::<_, &str>(1)})).collect();
        let reactions: Vec<_> = tx.query(
            "SELECT r.emoji, json_agg(json_build_object('nickname',u.nickname) ORDER BY u.nickname)
             FROM message_reactions r JOIN users u ON u.id=r.user_id WHERE r.message_id=$1 GROUP BY r.emoji ORDER BY r.emoji", &[&id])?
            .iter().map(|r| json!({"emoji":r.get::<_, &str>(0),"users":r.get::<_, Value>(1)})).collect();
        Ok(Json(json!({"readers":readers,"reactions":reactions})))
    })).await
}

pub async fn mark_read(
    State(app): State<App>,
    h: HeaderMap,
    Input(batch): Input<Batch>,
) -> Result<StatusCode> {
    let hash = cookie_hash(&h)?;
    let ids = batch.checked()?;
    let changed = app
        .db
        .run(move |conn| {
            with_access(conn, &hash, &ids, |tx, user| {
                Ok(tx
                    .query(
                        "INSERT INTO message_reads(message_id,user_id)
            SELECT id,$2 FROM messages WHERE id=ANY($1) AND sender<>$2 ORDER BY id
            ON CONFLICT DO NOTHING RETURNING message_id",
                        &[&ids, &user.id],
                    )?
                    .iter()
                    .map(|r| r.get(0))
                    .collect::<Vec<i64>>())
            })
        })
        .await?;
    if !changed.is_empty() {
        activity_changed(&app, changed).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn reaction(
    State(app): State<App>,
    Path(id): Path<i64>,
    h: HeaderMap,
    Input(body): Input<Reaction>,
) -> Result<StatusCode> {
    let hash = cookie_hash(&h)?;
    if !valid_id(id) || !EMOJI.contains(&body.emoji.as_str()) {
        return Err(Error::INPUT);
    }
    let changed = app.db.run(move |conn| with_access(conn, &hash, &[id], |tx, user| {
        let sql = if body.active {
            "INSERT INTO message_reactions(message_id,emoji,user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING"
        } else {
            "DELETE FROM message_reactions WHERE message_id=$1 AND emoji=$2 AND user_id=$3"
        };
        tx.execute(sql, &[&id, &body.emoji, &user.id])
    })).await?;
    if changed != 0 {
        activity_changed(&app, vec![id]).await;
    }
    Ok(StatusCode::NO_CONTENT)
}
