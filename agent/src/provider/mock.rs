// Exercise the HTTP codec even in runners that forbid binding loopback sockets.
use super::{Provider, common::*};
use crate::{Failure, Options, agent, log::Log, mem, tools};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs,
    io::Read,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use ureq::{
    Agent, Error,
    unversioned::{
        resolver::DefaultResolver,
        transport::{Buffers, ConnectionDetails, Connector, LazyBuffers, NextTimeout, Transport},
    },
};

#[derive(Debug, Default)]
struct Server {
    replies: VecDeque<String>,
    requests: Vec<Vec<u8>>,
}
#[derive(Debug, Clone)]
struct Mock(Arc<Mutex<Server>>);
#[derive(Debug)]
struct Wire {
    server: Mock,
    buf: LazyBuffers,
    reply: std::io::Cursor<String>,
}
impl Connector for Mock {
    type Out = Wire;
    fn connect(&self, _: &ConnectionDetails, _: Option<()>) -> Result<Option<Wire>, Error> {
        let mut s = self.0.lock().unwrap();
        s.requests.push(Vec::new());
        Ok(Some(Wire {
            server: self.clone(),
            buf: LazyBuffers::new(8192, 8192),
            reply: std::io::Cursor::new(s.replies.pop_front().expect("unexpected request")),
        }))
    }
}
impl Transport for Wire {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buf
    }
    fn transmit_output(&mut self, n: usize, _: NextTimeout) -> Result<(), Error> {
        self.server
            .0
            .lock()
            .unwrap()
            .requests
            .last_mut()
            .unwrap()
            .extend_from_slice(&self.buf.output()[..n]);
        Ok(())
    }
    fn await_input(&mut self, _: NextTimeout) -> Result<bool, Error> {
        let n = self.reply.read(self.buf.input_append_buf())?;
        self.buf.input_appended(n);
        Ok(n > 0)
    }
    fn is_open(&mut self) -> bool {
        true
    }
}

struct Scenario {
    work: Workspace,
    server: Mock,
    provider: Provider,
    opt: Options,
}

impl Scenario {
    fn new(replies: Vec<String>) -> Self {
        let work = Workspace::new();
        let mut opt = crate::parse(lexopt::Parser::from_args([
            "exec",
            "-s",
            "workspace-write",
            "--effort",
            "high",
            "check",
        ]))
        .unwrap()
        .unwrap();
        opt.root = work.0.clone();
        let server = Mock(Arc::new(Mutex::new(Server {
            replies: replies.into(),
            ..Server::default()
        })));
        let client = Agent::with_parts(
            Agent::config_builder().proxy(None).max_redirects(0).build(),
            server.clone(),
            DefaultResolver::default(),
        );
        let provider = Provider {
            url: "http://127.0.0.1/v1/responses".into(),
            key: "mock-key".into(),
            account: None,
            client,
        };
        Self {
            work,
            server,
            provider,
            opt,
        }
    }
    fn solve(&mut self, schema: Option<&Value>) -> Result<String, Failure> {
        let mut log = Log::open(Some(&self.work.0.join("events"))).unwrap();
        let end = Instant::now() + self.opt.timeout;
        let result = agent::solve(
            &mut self.opt,
            &self.provider,
            &mut log,
            schema,
            end,
            tools::execute,
        );
        log.end(result.is_ok()).unwrap();
        result
    }
    fn body(&self, n: usize) -> Value {
        let state = self.server.0.lock().unwrap();
        check_body(std::str::from_utf8(&state.requests[n]).unwrap())
    }
}

#[test]
fn tool_replay_and_edit_recovery() {
    let mut s = Scenario::new(vec![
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
        answer("done"),
    ]);
    s.opt.prompt = "a".repeat(20000);
    fs::write(s.work.0.join("file"), "aa").unwrap();
    assert_eq!(s.solve(None).unwrap(), "done");
    let request = s.body(1);
    assert_eq!(request["reasoning"]["effort"], "high");
    assert_eq!(request["input"][1]["encrypted_content"], "opaque");
    assert_eq!(
        request["input"][3],
        json!({"type":"function_call_output","call_id":"a","output":"1: aa\n"})
    );
    assert!(
        s.body(2)["input"][6]["output"]
            .as_str()
            .unwrap()
            .contains("multiple")
    );
    assert_eq!(s.body(3)["input"][9]["output"], "edited");
    assert_eq!(fs::read_to_string(s.work.0.join("file")).unwrap(), "x");
    let log = fs::read_to_string(s.work.0.join("events")).unwrap();
    for secret in ["mock-key", "Authorization", "opaque", "OPENAI_API_KEY"] {
        assert!(!log.contains(secret))
    }
    let rows: Vec<Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(rows[0]["input_tokens"], 12);
    assert_eq!(rows[3]["exit"], 1);
    assert_eq!(rows.last().unwrap()["status"], "ok");
}
#[test]
fn schema_corrected_once() {
    let schema = json!({"type":"object","required":["ok"]});
    for (response, ok) in [(r#"{"ok":true}"#, true), ("{}", false)] {
        let mut s = Scenario::new(vec![answer("{}"), answer(response)]);
        let result = s.solve(Some(&schema));
        if ok {
            assert_eq!(result.unwrap(), response)
        } else {
            assert!(matches!(result, Err(Failure::Agent(_))))
        }
        let v = s.body(1);
        assert_eq!(v["text"]["format"]["schema"], schema);
        assert_eq!(v["text"]["format"]["strict"], true);
        assert!(
            v["input"][2]["content"]
                .as_str()
                .unwrap()
                .contains("missing ok")
        );
    }
}
#[test]
fn retry_only_transient_errors() {
    let mut s = Scenario::new(vec![
        http(429, ""),
        http(503, ""),
        http(200, ": eof\n\n"),
        answer("ok"),
    ]);
    assert_eq!(s.solve(None).unwrap(), "ok");
    assert_eq!(s.body(0), s.body(3));
    let mut s = Scenario::new(vec![http(401, "")]);
    s.provider.account = Some("mock-account".into());
    assert!(matches!(s.solve(None),Err(Failure::Provider(e)) if e==super::LOGIN));
    let state = s.server.0.lock().unwrap();
    let request = std::str::from_utf8(&state.requests[0])
        .unwrap()
        .to_lowercase();
    assert!(request.contains("chatgpt-account-id: mock-account"));
}
#[test]
fn limits() {
    let mut s = Scenario::new(vec![call("read", "a", json!({"path":"AGENTS.md"}))]);
    s.opt.turns = 1;
    assert!(matches!(s.solve(None),Err(Failure::Agent(e)) if e.contains("turn limit")));
    let mut s = Scenario::new(vec![http(500, "")]);
    s.opt.timeout = Duration::from_millis(100);
    assert!(matches!(s.solve(None),Err(Failure::Agent(e)) if e=="timeout"));
}

#[test]
fn volume_memory() {
    let mut s = Scenario::new(vec![
        call("bash", "a", json!({"command":VOLUME})),
        answer("done"),
    ]);
    let mut log = Log::open(Some(&s.work.0.join("events"))).unwrap();
    let end = Instant::now() + Duration::from_secs(120);
    let mut measurement = None;
    let answer = agent::solve(
        &mut s.opt,
        &s.provider,
        &mut log,
        None,
        end,
        |opt, name, args, end| {
            assert_eq!(name, "bash");
            assert_eq!(
                serde_json::from_str::<Value>(args).unwrap()["command"],
                VOLUME
            );
            // Only this fixed test fixture uses a plain shell. The CLI always uses sandbox::shell.
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.args(["-c", VOLUME]);
            let before = mem::sample();
            let out = tools::bash::capture(cmd, end, opt.output_bytes).unwrap();
            let after = mem::sample();
            measurement = Some((before, after));
            assert_eq!((out.exit, out.bytes), (0, 1_000_000_000));
            assert!(out.text.contains("[truncated]") && out.text.len() < 16500);
            out
        },
    )
    .unwrap();
    log.end(true).unwrap();
    assert_eq!(answer, "done");
    let peak = mem::sample().peak;
    let (before, after) = measurement.unwrap();
    let growth = after
        .peak
        .saturating_sub(before.peak)
        .max(after.rss.saturating_sub(before.rss));
    assert!(
        s.body(1)["input"][3]["output"]
            .as_str()
            .unwrap()
            .contains("bytes=1000000000")
    );
    println!(
        "in-process HTTP mock, fixed shell capture: idle_rss_kb={} peak_rss_kb={peak} command_growth_kb={growth}",
        before.rss
    );
    assert!(growth <= 2048, "growth={growth} KiB");
}
