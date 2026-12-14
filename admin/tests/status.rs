#![cfg(unix)]
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

fn stub(dir: &Path, name: &str, script: &str) {
    let file = dir.join(name);
    fs::write(&file, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
    fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
}

fn fixture() -> (tempfile::TempDir, Command) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let native = root.join(".local/share/shifr-svyaz");
    fs::create_dir_all(&native).unwrap();
    fs::write(native.join("installed"), "").unwrap();
    fs::write(
        native.join(".env"),
        "LAN_IP=192.168.10.5\nOTHER=never-print-this\n",
    )
    .unwrap();
    fs::write(root.join(".env"), "LAN_IP=10.4.3.2\n").unwrap();
    stub(
        root,
        "systemctl",
        r#"case "$*" in
      *'--user show '*) printf 'ActiveState=active\nSubState=running\nActiveEnterTimestampMonotonic=1000000\n';;
      *) exit 99;; esac"#,
    );
    stub(
        root,
        "docker",
        r#"case "$*" in
      'compose ps '*) for s in postgres broker web api; do printf '{"Service":"%s","State":"running","Health":"healthy","Status":"Up 2 hours (healthy)"}\n' "$s"; done;;
      *) exit 99;; esac"#,
    );
    stub(
        root,
        "openssl",
        r#"case "$1" in x509) echo 'notAfter=Jan  1 00:00:00 2030 GMT';; verify) exit 0;; *) exit 99;; esac"#,
    );
    stub(
        root,
        "curl",
        r#"case "$*" in *--cacert*health/*) printf '{"status":"ok","broker":true}\n200';; *) exit 99;; esac"#,
    );
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_shifrctl"));
    cmd.current_dir(root)
        .env("HOME", root)
        .env("PATH", root)
        .arg("status");
    (dir, cmd)
}

#[test]
fn status_uses_explicit_compose_and_reports_all_services() {
    let (_dir, mut cmd) = fixture();
    let result = cmd.arg("--compose").output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let text = String::from_utf8(result.stdout).unwrap();
    for value in [
        "https://10.4.3.2:8443",
        "PostgreSQL",
        "Nginx",
        "API",
        "Broker",
        "2030",
    ] {
        assert!(text.contains(value), "{text}");
    }
}

#[test]
fn installed_native_wins_over_leftover_compose_for_status_only() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (dir, mut cmd) = fixture();
    let result = cmd.output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(text.contains("https://192.168.10.5:8443") && !text.contains("never-print-this"));
    assert!(
        !dir.path()
            .join(".local/share/shifr-svyaz/.install.lock")
            .exists()
    );
}

#[test]
fn failed_probe_does_not_hide_address_or_succeed() {
    let (dir, mut cmd) = fixture();
    stub(dir.path(), "curl", "exit 60");
    let result = cmd.arg("--compose").output().unwrap();
    assert!(!result.status.success());
    assert!(
        String::from_utf8(result.stdout)
            .unwrap()
            .contains("https://10.4.3.2:8443")
    );
}

fn compose_report(rows: &str) -> String {
    let (dir, mut cmd) = fixture();
    stub(dir.path(), "docker", r#"printf '%s' "$COMPOSE_ROWS""#);
    let result = cmd
        .arg("--compose")
        .env("COMPOSE_ROWS", rows)
        .output()
        .unwrap();
    assert!(!result.status.success(), "{rows}");
    String::from_utf8(result.stdout).unwrap()
}

#[test]
fn exited_compose_services_use_exit_codes_in_arrays_and_jsonl() {
    let rows = [
        r#"{"Service":"api","State":"exited","ExitCode":137}"#,
        r#"{"Service":"postgres","State":"exited","ExitCode":0}"#,
        r#"{"Service":"broker","State":"exited"}"#,
        r#"{"Service":"web","State":"exited","ExitCode":"bad"}"#,
    ];
    for input in [format!("[{}]", rows.join(",")), rows.join("\n")] {
        let text = compose_report(&input);
        for (service, label) in [
            ("Rust API", "× Ошибка"),
            ("PostgreSQL", "○ Остановлена"),
            ("Rust Broker", "? Нет данных"),
            ("Nginx", "? Нет данных"),
        ] {
            assert!(
                text.lines()
                    .any(|line| line.contains(service) && line.ends_with(label)),
                "{text}"
            );
        }
        assert!(text.contains("Требуется проверка"), "{text}");
    }
}

#[test]
fn malformed_compose_records_are_not_evidence_of_stopped_services() {
    for input in [
        "[{}]",
        "[null]",
        r#"[{"State":"running"}]"#,
        r#"[{"Service":false,"State":"running"}]"#,
        r#"[{"Service":" ","State":"running"}]"#,
        r#"[{"Service":"api"}]"#,
        r#"[{"Service":"api","State":42}]"#,
        r#"[{"Service":"api","State":""}]"#,
        r#"[{"Service":"api","State":"running","Health":null}]"#,
        r#"[{"Service":"api","State":"running","Health":"bogus"}]"#,
        r#"{"Service":"api","State":"running"}
{"Service":"web","State":"paused","Health":false}"#,
    ] {
        let text = compose_report(input);
        assert_eq!(text.matches("? Нет данных").count(), 4, "{input}: {text}");
        assert!(text.contains("Требуется проверка"), "{input}: {text}");
    }
}

#[test]
fn empty_compose_array_or_stream_means_stopped() {
    for input in ["[]", ""] {
        let text = compose_report(input);
        assert_eq!(text.matches("○ Остановлена").count(), 4, "{text}");
        assert!(text.contains("Остановлено"), "{text}");
    }
}

#[test]
fn no_docker_access_is_not_stopped() {
    let (dir, mut cmd) = fixture();
    stub(dir.path(), "docker", "echo never-print-this >&2; exit 1");
    let result = cmd.arg("--compose").output().unwrap();
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(!result.status.success());
    assert_eq!(text.matches("Нет данных").count(), 4);
    assert!(!String::from_utf8_lossy(&result.stderr).contains("never-print-this"));
}
#[test]
fn ambiguous_write_stays_blocked() {
    let (dir, _) = fixture();
    let result = Command::new(env!("CARGO_BIN_EXE_shifrctl"))
        .current_dir(dir.path())
        .env("HOME", dir.path())
        .arg("renew-cert")
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("Найдены две установки"));
}
