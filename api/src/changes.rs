//! Post-commit invalidation for the single API process. No chat text or user lists on the wire.
use crate::{Result, Service, identity};
use postgres::GenericClient;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub(crate) enum Change {
    Directory,
    Activity(Arc<Vec<Hint>>),
    Resync,
}

/// Routing hints never authorize access. Keep unrelated sockets off the DB pool.
#[derive(Debug)]
pub(crate) struct Hint {
    id: i64,
    room: String,
    sender: String,
    recipient: Option<String>,
}
impl Hint {
    pub(crate) fn candidate(&self, user: &str, joined: &HashSet<String>) -> Option<i64> {
        let relevant = match &self.recipient {
            Some(recipient) => recipient == user || self.sender == user,
            None => joined.contains(&self.room),
        };
        relevant.then_some(self.id)
    }
}

pub(crate) fn catalog_changed(app: &Service) {
    // The catalog itself is fetched using the receiving user's fresh session and ACL.
    let _ = app.changes.send(Change::Directory);
}

pub(crate) async fn activity_changed(app: &Service, ids: Vec<i64>) {
    if ids.is_empty() || app.changes.receiver_count() == 0 {
        return;
    }
    let hints = app
        .db
        .run(move |conn| {
            Ok(conn
                .query(
                    "SELECT id,target,sender,recipient FROM messages WHERE id=ANY($1) ORDER BY id",
                    &[&ids],
                )?
                .into_iter()
                .map(|r| Hint {
                    id: r.get(0),
                    room: r.get(1),
                    sender: r.get(2),
                    recipient: r.get(3),
                })
                .collect::<Vec<_>>())
        })
        .await;
    // If metadata cannot be loaded after commit, send no IDs. Clients may recover from SQL later.
    let notice = hints.map_or(Change::Resync, |v| Change::Activity(Arc::new(v)));
    let _ = app.changes.send(notice);
}

pub(crate) fn visible_activity(
    db: &mut impl GenericClient,
    hash: &str,
    ids: &[i64],
) -> Result<Vec<i64>> {
    let user = identity(db, hash)?;
    // Re-check the actual message and its current ACL. Admins cannot inspect other people's DMs.
    let rows = db.query(
        "SELECT m.id FROM messages m WHERE m.id=ANY($1) AND (\
         (m.recipient IS NOT NULL AND (m.sender=$2 OR m.recipient=$2)) OR \
         (m.recipient IS NULL AND EXISTS (SELECT FROM room_permissions p WHERE p.user_id=$2 AND p.channel=m.target))) ORDER BY m.id",
        &[&ids, &user.id],
    )?;
    Ok(rows.iter().map(|r| r.get(0)).collect())
}
