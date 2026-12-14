pub(crate) mod bash;
pub mod files;

pub struct Output {
    pub text: String,
    pub exit: i32,
    pub bytes: u64,
}

impl Output {
    fn ok(text: String) -> Self {
        Self {
            exit: 0,
            bytes: text.len() as u64,
            text,
        }
    }
}

use crate::Options;
use serde_json::{Value, json};
use std::{io, time::Instant};

pub const NAMES: [&str; 4] = ["read", "write", "edit", "bash"];

pub fn definitions() -> Value {
    let string = json!({"type":"string"});
    let number = json!({"type":"integer","minimum":1});
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "type":"function","name":name,"description":description,"strict":false,
            "parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}
        })
    };
    Value::Array(vec![
        tool(
            "read",
            "Read numbered lines. offset starts at 1, limit defaults to 2000.",
            json!({"path":string,"offset":number,"limit":number}),
            &["path"],
        ),
        tool(
            "write",
            "Create or overwrite a file in an existing directory.",
            json!({"path":string,"content":string}),
            &["path", "content"],
        ),
        tool(
            "edit",
            "Replace exactly one occurrence of old_text.",
            json!({"path":string,"old_text":string,"new_text":string}),
            &["path", "old_text", "new_text"],
        ),
        tool(
            "bash",
            "Execute /bin/sh -c. timeout in seconds (default 120, maximum 600).",
            json!({"command":string,"timeout":{"type":"integer","minimum":1,"maximum":600}}),
            &["command"],
        ),
    ])
}

pub fn execute(opt: &Options, name: &str, args: &str, deadline: Instant) -> Output {
    let run = || -> io::Result<Output> {
        let v: Value = serde_json::from_str(args)?;
        let string = |k: &str| {
            v[k].as_str()
                .ok_or_else(|| io::Error::other(format!("expected string: {k}")))
        };
        let number = |k: &str, default: usize| match v.get(k) {
            None => Ok(default),
            Some(val) => val
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or_else(|| io::Error::other(format!("expected unsigned integer: {k}"))),
        };
        match name {
            "read" => files::read(
                opt,
                string("path")?,
                number("offset", 1)?,
                number("limit", 2000)?,
                deadline,
            ),
            "write" => files::write(opt, string("path")?, string("content")?),
            "edit" => files::edit(
                opt,
                string("path")?,
                string("old_text")?,
                string("new_text")?,
            ),
            "bash" => bash::run(
                opt,
                string("command")?,
                number("timeout", 120)? as u64,
                deadline,
            ),
            _ => Err(io::Error::other("unknown tool")),
        }
    };
    run().unwrap_or_else(|e| {
        let text = format!("error: {e}");
        Output {
            exit: 1,
            bytes: text.len() as u64,
            text,
        }
    })
}
