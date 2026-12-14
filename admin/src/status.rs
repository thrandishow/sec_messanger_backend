use super::{
    Mode, field, lan_ip, output,
    pki::{CA, CERT},
    services,
};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{fs, process::Command};

const UNITS: [(&str, &str); 4] = [
    ("postgres", "PostgreSQL"),
    ("broker", "Rust Broker"),
    ("api", "Rust API"),
    ("web", "Nginx"),
];
#[derive(Clone, Copy, PartialEq)]
enum State {
    Active,
    Stopped,
    Failed,
    Changing,
    Unknown,
}
impl State {
    fn label(self) -> &'static str {
        match self {
            Self::Active => "● Active",
            Self::Stopped => "○ Остановлена",
            Self::Failed => "× Ошибка",
            Self::Changing => "… Переход",
            Self::Unknown => "? Нет данных",
        }
    }
}
struct Snapshot {
    states: [State; 4],
    uptime: Option<String>,
}

fn age(entered: u64) -> Option<String> {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if entered == 0 || unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) } != 0 {
        return None;
    }
    let s = (now.tv_sec as u64).checked_sub(entered / 1_000_000)?;
    Some(format!(
        "{} дн. {:02}:{:02}:{:02}",
        s / 86400,
        s / 3600 % 24,
        s / 60 % 60,
        s % 60
    ))
}
fn native() -> Snapshot {
    let mut uptime = None;
    let states = UNITS.map(|(unit, _)| {
        let Ok(raw) = output(Command::new("systemctl").args([
            "--user",
            "show",
            "--no-pager",
            "-p",
            "LoadState,ActiveState,SubState,ActiveEnterTimestampMonotonic",
            &format!("shifr-{unit}.service"),
        ])) else {
            return State::Unknown;
        };
        let text = String::from_utf8_lossy(&raw);
        if field(&text, "LoadState").ok() == Some("not-found") {
            return State::Unknown;
        }
        match field(&text, "ActiveState").ok() {
            Some("active") if field(&text, "SubState").ok() == Some("running") => {
                if unit == "api" {
                    uptime = field(&text, "ActiveEnterTimestampMonotonic")
                        .ok()
                        .and_then(|v| v.parse().ok())
                        .and_then(age);
                }
                State::Active
            }
            Some("inactive") => State::Stopped,
            Some("failed") => State::Failed,
            Some("activating" | "deactivating" | "reloading") => State::Changing,
            _ => State::Unknown,
        }
    });
    Snapshot { states, uptime }
}
fn compose_rows(raw: &[u8]) -> Option<Snapshot> {
    // Compose v2 emits either an array or a stream of JSON objects.
    let mut rows = Vec::new();
    for item in serde_json::Deserializer::from_slice(raw).into_iter::<Value>() {
        match item.ok()? {
            Value::Array(v) => rows.extend(v),
            v if v.is_object() => rows.push(v),
            _ => return None,
        }
    }
    // Only a valid snapshot can establish that a service is absent.
    for row in &rows {
        let service = row.get("Service")?.as_str()?;
        let state = row.get("State")?.as_str()?;
        if service.is_empty() || service.contains(char::is_whitespace) || state.trim().is_empty() {
            return None;
        }
        if let Some(health) = row.get("Health")
            && !matches!(health.as_str()?, "" | "healthy" | "starting" | "unhealthy")
        {
            return None;
        }
    }
    let mut uptime = None;
    let states = UNITS.map(|(unit, _)| {
        let mut found = rows.iter().filter(|v| v["Service"] == unit);
        let Some(row) = found.next() else {
            return State::Stopped;
        };
        if found.next().is_some() {
            return State::Unknown;
        }
        match row["State"].as_str() {
            Some("running") => match row["Health"].as_str().unwrap_or("") {
                "" | "healthy" => {
                    if unit == "api" {
                        uptime = row["Status"]
                            .as_str()
                            .and_then(|s| s.strip_prefix("Up "))
                            .and_then(|s| s.split(" (").next())
                            .filter(|s| {
                                s.len() <= 64
                                    && s.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ')
                            })
                            .map(str::to_owned);
                    }
                    State::Active
                }
                "starting" => State::Changing,
                _ => State::Failed,
            },
            Some("exited") => {
                let code = &row["ExitCode"];
                match code.as_i64().or_else(|| code.as_str()?.parse().ok()) {
                    Some(0) => State::Stopped,
                    Some(_) => State::Failed,
                    None => State::Unknown,
                }
            }
            Some("created" | "paused") => State::Stopped,
            Some("dead") => State::Failed,
            Some("restarting" | "removing") => State::Changing,
            _ => State::Unknown,
        }
    });
    Some(Snapshot { states, uptime })
}
fn compose() -> Snapshot {
    output(services::compose().args([
        "ps", "--all", "--format", "json", "postgres", "broker", "api", "web",
    ]))
    .ok()
    .and_then(|bytes| compose_rows(&bytes))
    .unwrap_or(Snapshot {
        states: [State::Unknown; 4],
        uptime: None,
    })
}
fn verdict(ok: bool) -> &'static str {
    if ok { "OK" } else { "не пройдена" }
}

pub fn report(mode: Mode) -> Result<()> {
    let config = fs::read_to_string(".env")
        .context("Нет доступа к .env. Проверьте установку и режим --native / --compose.")?;
    let ip = lan_ip(field(&config, "LAN_IP")?)?;
    let (kind, info) = match mode {
        Mode::Native => ("systemd --user", native()),
        Mode::Compose => ("Docker Compose", compose()),
    };
    let end = output(Command::new("openssl").args(["x509", "-in", CERT, "-noout", "-enddate"]))
        .ok()
        .and_then(|v| String::from_utf8(v).ok())
        .and_then(|s| s.trim().strip_prefix("notAfter=").map(str::to_owned));
    let valid = output(Command::new("openssl").args([
        "verify",
        "-purpose",
        "sslserver",
        "-verify_ip",
        &ip.to_string(),
        "-CAfile",
        CA,
        CERT,
    ]))
    .is_ok();
    let frontend = services::check(ip, "frontend").unwrap_or(false);
    let ready = services::check(ip, "ready").unwrap_or(false);
    let ok = frontend && ready && valid && info.states.iter().all(|s| *s == State::Active);
    let summary = if ok {
        "Работает"
    } else if info.states.iter().all(|s| *s == State::Stopped) {
        "Остановлено"
    } else {
        "Требуется проверка"
    };
    println!(
        "Шифр-связь · {kind}\nСостояние:       {summary}\nIP-адрес:        {ip}\nПорт:            8443\nВеб-интерфейс:   https://{ip}:8443\n\nСлужбы:"
    );
    for ((_, name), state) in UNITS.iter().zip(info.states) {
        println!("  {name:<15}{}", state.label());
    }
    println!(
        "\nHTTPS (веб):     {}\nГотовность API:  {}",
        verdict(frontend),
        verdict(ready)
    );
    println!(
        "Сертификат:      {}\nСрок действия:   {}\nВремя работы API: {}",
        if valid {
            "Действителен"
        } else {
            "Не прошёл проверку"
        },
        end.as_deref().unwrap_or("нет данных"),
        info.uptime.as_deref().unwrap_or("нет данных")
    );
    ensure!(
        ok,
        "Не все проверки пройдены. Проверьте состояние служб, права и HTTPS."
    );
    Ok(())
}
