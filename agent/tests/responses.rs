mod common;
use common::*;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

fn command(work: &Workspace) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_solveline-agent"));
    cmd.arg("exec")
        .arg("-C")
        .arg(&work.0)
        .env("OPENAI_API_KEY", "mock-key")
        .env("CODEX_HOME", &work.0)
        .arg("--log")
        .arg("events");
    cmd
}

#[test]
fn cli_failures() {
    let work = Workspace::new();
    let run = |args: &[&str]| {
        command(&work)
            .env_remove("OPENAI_API_KEY")
            .args(args)
            .output()
            .unwrap()
    };
    assert_eq!(run(&["--sandbox", "invalid", "x"]).status.code(), Some(2));
    let out = run(&["--auth", "api-key", "--base-url", "http://127.0.0.1:1", "x"]);
    assert_eq!(out.status.code(), Some(3));
    assert!(out.stdout.is_empty());
    let out = run(&["--auth", "chatgpt", "--base-url", "http://127.0.0.1:1", "x"]);
    assert_eq!(out.status.code(), Some(3));
    assert!(String::from_utf8_lossy(&out.stderr).contains("codex login으로 다시 로그인"));
}

#[test]
fn timeout_waiting_for_prompt() {
    let work = Workspace::new();
    let mut child = command(&work)
        .args(["--timeout", "50ms", "--base-url", "http://127.0.0.1:1", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _writer = child.stdin.take().unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("timeout"));
    assert_eq!(events(&work)[0]["status"], "error");
}

fn listener() -> Option<TcpListener> {
    match TcpListener::bind("127.0.0.1:0") {
        Ok(s) => {
            s.set_nonblocking(true).unwrap();
            Some(s)
        }
        Err(e)
            if e.kind() == io::ErrorKind::PermissionDenied
                && std::env::var_os("SOLVELINE_REQUIRE_TCP").is_none() =>
        {
            // Show the skipped scenario even with libtest output capture.
            #[allow(clippy::explicit_write)]
            writeln!(
                io::stderr(),
                "SKIP TCP mock (loopback bind denied: {e}). In-process HTTP tests are separate."
            )
            .unwrap();
            None
        }
        Err(e) => panic!("mock listener: {e}"),
    }
}

fn request(stream: &mut TcpStream) -> Value {
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut r = BufReader::new(stream);
    let mut raw = String::new();
    loop {
        let n = r.read_line(&mut raw).unwrap();
        assert!(n > 0);
        if raw.ends_with("\r\n\r\n") {
            break;
        }
    }
    let size: u64 = raw
        .to_ascii_lowercase()
        .lines()
        .find_map(|line| line.strip_prefix("content-length: "))
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(r.take(size).read_to_string(&mut raw).unwrap() as u64, size);
    check_body(&raw)
}

fn scenario(
    socket: &TcpListener,
    work: &Workspace,
    args: &[&str],
    replies: Vec<String>,
) -> (Output, Vec<Value>) {
    let mut child = command(work)
        .arg("--base-url")
        .arg(format!("http://{}/v1", socket.local_addr().unwrap()))
        .args(args)
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"test prompt")
        .unwrap();
    let end = Instant::now() + Duration::from_secs(135);
    let mut requests = Vec::new();
    let mut replies = replies.into_iter();
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= end {
            let _ = child.kill();
            panic!("agent did not finish")
        }
        match socket.accept() {
            Ok((mut stream, _)) => {
                requests.push(request(&mut stream));
                let reply = replies.next().expect("unexpected extra request");
                if reply.is_empty() {
                    thread::sleep(Duration::from_millis(800));
                } else {
                    stream.write_all(reply.as_bytes()).unwrap();
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5))
            }
            Err(e) => panic!("mock accept: {e}"),
        }
    }
    let result = child.wait_with_output().unwrap();
    assert_eq!(
        replies.len(),
        0,
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    (result, requests)
}
fn events(work: &Workspace) -> Vec<Value> {
    let events = fs::read_to_string(work.0.join("events")).unwrap();
    assert!(!events.contains("mock-key"));
    events
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn tcp_responses() {
    let Some(socket) = listener() else { return };
    let work = Workspace::new();
    fs::write(work.0.join("file"), "aa").unwrap();
    fs::write(work.0.join("schema"),r#"{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}},"additionalProperties":false}"#).unwrap();
    let (out, req) = scenario(
        &socket,
        &work,
        &[
            "-s",
            "workspace-write",
            "--output-schema",
            "schema",
            "-o",
            "answer",
        ],
        vec![
            call("read", "a", json!({"path":"file"})),
            call(
                "edit",
                "b",
                json!({"path":"file","old_text":"a","new_text":"x"}),
            ),
            call(
                "edit",
                "c",
                json!({"path":"file","old_text":"aa","new_text":"x"}),
            ),
            answer("{}"),
            answer(r#"{"ok":true}"#),
        ],
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.stdout, b"{\"ok\":true}\n");
    assert_eq!(
        fs::read_to_string(work.0.join("answer")).unwrap(),
        r#"{"ok":true}"#
    );
    assert_eq!(fs::read_to_string(work.0.join("file")).unwrap(), "x");
    assert_eq!(req[0]["input"][0]["content"], "test prompt");
    assert_eq!(req[1]["input"][1]["encrypted_content"], "opaque");
    assert_eq!(req[1]["input"][3]["output"], "1: aa\n");
    assert!(
        req[2]["input"][6]["output"]
            .as_str()
            .unwrap()
            .contains("multiple")
    );
    assert_eq!(req[4]["text"]["format"]["strict"], true);
    assert!(
        req[4]["input"][11]["content"]
            .as_str()
            .unwrap()
            .contains("missing ok")
    );
    assert_eq!(events(&work).last().unwrap()["turns"], 5);

    let (out, _) = scenario(&socket, &work, &["--timeout", "500ms"], vec![String::new()]);
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
}

#[test]
fn tcp_volume_memory() {
    let Some(socket) = listener() else { return };
    let work = Workspace::new();
    let (out, req) = scenario(
        &socket,
        &work,
        &[],
        vec![call("bash", "a", json!({"command":VOLUME})), answer("done")],
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let rows = events(&work);
    let tool_out = req[1]["input"][3]["output"].as_str().unwrap_or_default();
    // Landlock이 없는 Linux 커널(예: Docker Desktop)에서는 셸이 거부된다(의도된 동작).
    // SOLVELINE_REQUIRE_LANDLOCK=1(운영 서버 검증)이면 건너뛰지 않고 실패시킨다.
    if cfg!(target_os = "linux")
        && rows[1]["exit"] != 0
        && tool_out.contains("access-rights")
        && std::env::var_os("SOLVELINE_REQUIRE_LANDLOCK").is_none()
    {
        eprintln!("SKIP 1GB capture: Landlock unavailable, shell refused");
        return;
    }
    assert_eq!(rows[1]["exit"], 0, "{}", req[1]["input"][3]["output"]);
    assert_eq!(rows[1]["out_bytes"], 1_000_000_000);
    let preview = req[1]["input"][3]["output"].as_str().unwrap();
    assert!(preview.contains("[truncated]") && preview.len() < 16500);
    let idle = rows[0]["rss_kb"].as_u64().unwrap();
    let peak = rows.last().unwrap()["peak_rss_kb"].as_u64().unwrap();
    let growth = rows[1]["peak_rss_kb"]
        .as_u64()
        .unwrap()
        .saturating_sub(idle);
    println!(
        "TCP mock, agent process: idle_rss_kb={idle} peak_rss_kb={peak} command_growth_kb={growth}"
    );
    assert!(idle > 0 && peak > 0 && growth <= 2048);
    if !cfg!(debug_assertions) {
        assert!(idle <= 8192 && peak <= 20480)
    }
}
