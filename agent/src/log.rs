use crate::{mem, tools};
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::Path,
    time::Instant,
};

pub struct Log {
    file: Option<File>,
    pub turns: usize,
}

impl Log {
    pub fn open(path: Option<&Path>) -> io::Result<Self> {
        let file = path
            .map(|p| OpenOptions::new().append(true).create(true).open(p))
            .transpose()?;
        Ok(Self { file, turns: 0 })
    }
    fn event(&mut self, value: Value) -> io::Result<()> {
        if let Some(f) = &mut self.file {
            serde_json::to_writer(&mut *f, &value)?;
            f.write_all(b"\n")?;
        }
        Ok(())
    }
    pub fn turn(&mut self, start: Instant, input: u64, output: u64) -> io::Result<()> {
        self.event(
            json!({"t":"turn","n":self.turns,"input_tokens":input,"output_tokens":output,
            "ms":start.elapsed().as_millis(),"rss_kb":mem::sample().rss}),
        )
    }
    pub fn tool(&mut self, start: Instant, name: &str, out: &tools::Output) -> io::Result<()> {
        let name = if tools::NAMES.contains(&name) {
            name
        } else {
            "unknown"
        };
        self.event(
            json!({"t":"tool","name":name,"ms":start.elapsed().as_millis(),
            "exit":out.exit,"out_bytes":out.bytes,"peak_rss_kb":mem::sample().peak}),
        )
    }
    pub fn end(&mut self, ok: bool) -> io::Result<()> {
        self.event(json!({"t":"end","status":if ok {"ok"} else {"error"},
            "turns":self.turns,"peak_rss_kb":mem::sample().peak}))
    }
}
