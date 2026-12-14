use crate::{Options, temp, tools};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, BufRead, BufReader, BufWriter, Seek, Write},
};

pub struct Session(File);

impl Session {
    pub fn new() -> io::Result<Self> {
        Ok(Self(temp::file()?))
    }

    pub fn append(&mut self, item: &Value) -> io::Result<()> {
        let mut w = BufWriter::new(&mut self.0);
        serde_json::to_writer(&mut w, item)?;
        w.write_all(b"\n")?;
        w.flush()
    }

    pub fn body(
        &mut self,
        opt: &Options,
        instructions: &str,
        schema: Option<&Value>,
    ) -> io::Result<File> {
        let mut file = temp::file()?;
        {
            let mut w = BufWriter::new(&mut file);
            w.write_all(br#"{"stream":true,"store":false,"include":["reasoning.encrypted_content"],"model":"#)?;
            serde_json::to_writer(&mut w, &opt.model)?;
            w.write_all(br#","instructions":"#)?;
            serde_json::to_writer(&mut w, instructions)?;
            w.write_all(br#","reasoning":"#)?;
            serde_json::to_writer(&mut w, &json!({"effort":opt.effort}))?;
            w.write_all(br#","tools":"#)?;
            serde_json::to_writer(&mut w, &tools::definitions())?;
            if let Some(s) = schema {
                w.write_all(br#","text":{"format":{"type":"json_schema","strict":true,"name":"solveline","schema":"#)?;
                serde_json::to_writer(&mut w, s)?;
                w.write_all(b"}}")?;
            }
            w.write_all(br#","input":["#)?;
            self.0.rewind()?;
            // Copy JSONL records without deserializing or buffering a whole turn.
            let mut r = BufReader::new(&mut self.0);
            let mut separator = false;
            loop {
                let buf = r.fill_buf()?;
                if buf.is_empty() {
                    break;
                }
                for part in buf.split_inclusive(|&b| b == b'\n') {
                    if separator {
                        w.write_all(b",")?;
                    }
                    separator = part.ends_with(b"\n");
                    w.write_all(part.strip_suffix(b"\n").unwrap_or(part))?;
                }
                let n = buf.len();
                r.consume(n);
            }
            w.write_all(b"]}")?;
            w.flush()?;
        }
        file.rewind()?;
        Ok(file)
    }
}
