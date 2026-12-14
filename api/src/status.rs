use crate::{App, HeaderMap, Json, Result, State, Uri, auth, json, ws};
use std::net::Ipv4Addr;

// Both installers publish Nginx on 8443, not the native API's loopback port.
// A Host/Origin forwarded by the requester must never supply a connection QR.
fn address(origins: &[String]) -> Option<String> {
    let mut candidates = origins.iter().filter_map(|s| {
        let uri = s.parse::<Uri>().ok()?;
        let ip = uri.host()?.parse::<Ipv4Addr>().ok()?;
        (ip.is_private() && s == &format!("https://{ip}:8443")).then_some(ip)
    });
    let ip = candidates.next()?;
    candidates
        .all(|other| other == ip)
        .then(|| format!("https://{ip}:8443"))
}

pub(super) fn expiration(path: Option<&str>) -> Option<String> {
    let bytes = std::fs::read(path?).ok()?;
    let cert = openssl::x509::X509::from_pem(&bytes).ok()?;
    Some(cert.not_after().to_string())
}

pub(super) async fn snapshot(
    State(app): State<App>,
    h: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    let hash = auth::precheck_admin(&app, &h).await?;
    let (broker, postgres) = ws::dependencies(&app).await;
    // Do not disclose a result if the administrator lost access during the probe.
    app.db.run(move |db| auth::admin(db, &hash)).await?;
    Ok(Json(json!({
        "version":env!("CARGO_PKG_VERSION"),
        "uptimeSeconds": app.started.elapsed().as_secs(),
        "address": address(&app.cfg.origins),
        "certificateExpires":app.certificate_expires,
        "services":{"api":true,"postgres":postgres,"broker":broker}
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_unique_configured_private_https_endpoint_can_be_shared() {
        let mut origins = vec![
            "https://127.0.0.1:8443".into(),
            "https://10.1.1.5:3000".into(),
            "https://8.8.8.8:8443".into(),
        ];
        assert_eq!(address(&origins), None);
        origins.push("https://10.1.1.5:8443".into());
        assert_eq!(address(&origins).as_deref(), Some("https://10.1.1.5:8443"));
        origins.push("https://192.168.0.1:8443".into());
        assert_eq!(address(&origins), None);
    }
}
