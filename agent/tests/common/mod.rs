use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

pub struct Workspace(pub PathBuf);
impl Workspace {
    pub fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "solveline-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        fs::write(path.join("AGENTS.md"), "Project QA rules").unwrap();
        Self(path)
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn http(code: u16, body: &str) -> String {
    format!(
        "HTTP/1.1 {code} Mock\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn events(items: Vec<Value>) -> String {
    let mut s = String::new();
    for (i, item) in items.into_iter().enumerate() {
        let event = json!({"type":"response.output_item.done","output_index":i,"item":item});
        s.push_str(&format!("data: {event}\n\n"));
    }
    let done = json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":4}}});
    s.push_str(&format!("data: {done}\n\n"));
    http(200, &s)
}

pub fn answer(text: &str) -> String {
    events(vec![
        json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}),
    ])
}

pub fn call(name: &str, id: &str, args: Value) -> String {
    events(vec![
        json!({"type":"reasoning","id":format!("r_{id}"),"encrypted_content":"opaque","summary":[]}),
        json!({"type":"function_call","name":name,"call_id":id,"arguments":args.to_string()}),
    ])
}

pub const VOLUME: &str = "yes | head -c 1000000000";

pub fn check_body(request: &str) -> Value {
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with("POST /v1/responses HTTP/1.1"));
    assert!(
        head.to_lowercase()
            .contains("authorization: bearer mock-key")
    );
    let v: Value = serde_json::from_str(body).unwrap();
    assert_eq!(v["store"], false);
    assert_eq!(v["stream"], true);
    assert_eq!(v["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(v["tools"].as_array().unwrap().len(), 4);
    assert!(
        v["instructions"]
            .as_str()
            .unwrap()
            .contains("Project QA rules")
    );
    v
}
