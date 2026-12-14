use super::Attempt;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{BufRead, Read},
    time::Instant,
};

const MAX_EVENT: usize = 2 * 1024 * 1024;

#[derive(Default, Debug)]
pub struct Turn {
    pub items: Vec<Value>,
    pub input: u64,
    pub output: u64,
}

#[derive(Default)]
struct Stream {
    items: BTreeMap<usize, Value>,
    text: String,
    retained: usize,
}

impl Stream {
    fn event(&mut self, event: &str, data: &[u8]) -> Result<Option<Turn>, Attempt> {
        let mut v: Value = serde_json::from_slice(data).map_err(|_| Attempt::Invalid)?;
        if !v.is_object() {
            return Err(Attempt::Invalid);
        }
        let kind = v["type"].as_str().unwrap_or(event);
        let idx = v["output_index"]
            .as_u64()
            .unwrap_or(self.items.len() as u64) as usize;
        match kind {
            "response.completed" => {
                let r = &mut v["response"];
                if !r.is_null() && !r.is_object() {
                    return Err(Attempt::Invalid);
                }
                if matches!(
                    r["status"].as_str(),
                    Some("failed" | "incomplete" | "cancelled")
                ) {
                    return Err(Attempt::Invalid);
                }
                let mut items = match r["output"].take() {
                    Value::Array(items) if !items.is_empty() => items,
                    _ => std::mem::take(&mut self.items).into_values().collect(),
                };
                if !self.text.is_empty() && !items.iter().any(|x| x["type"] == "message") {
                    items.push(json!({"type":"message","role":"assistant",
                        "content":[{"type":"output_text","text":self.text}]}));
                }
                let usage = &r["usage"];
                return Ok(Some(Turn {
                    items,
                    input: usage["input_tokens"].as_u64().unwrap_or(0),
                    output: usage["output_tokens"].as_u64().unwrap_or(0),
                }));
            }
            "response.failed" | "response.incomplete" | "error" => return Err(Attempt::Invalid),
            "response.output_item.done" => {
                if !v["item"].is_object() {
                    return Err(Attempt::Invalid);
                }
                self.items.insert(idx, v["item"].take());
            }
            "response.output_item.added" if v["item"]["type"] == "function_call" => {
                self.items.insert(idx, v["item"].take());
            }
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                if let Some(item) = self.items.get_mut(&idx) {
                    if let Some(arguments) = v["arguments"].as_str() {
                        item["arguments"] = Value::String(arguments.to_owned());
                    } else if let Some(delta) = v["delta"].as_str() {
                        if item["arguments"].is_null() {
                            item["arguments"] = Value::String(String::new())
                        }
                        if let Value::String(s) = &mut item["arguments"] {
                            s.push_str(delta)
                        }
                    }
                }
            }
            "response.output_text.delta" => self
                .text
                .push_str(v["delta"].as_str().ok_or(Attempt::Invalid)?),
            "response.output_text.done" => {
                self.text = v["text"].as_str().ok_or(Attempt::Invalid)?.into()
            }
            _ => return Ok(None),
        }
        self.retained += data.len();
        if self.retained > 4 * MAX_EVENT {
            return Err(Attempt::Invalid);
        }
        Ok(None)
    }
}

pub(super) fn read(mut reader: impl BufRead, end: Instant) -> Result<Turn, Attempt> {
    let mut stream = Stream::default();
    let mut line = String::new();
    let mut data = Vec::new();
    let mut name = String::new();
    loop {
        if Instant::now() >= end {
            return Err(Attempt::Timeout);
        }
        line.clear();
        let n = reader
            .by_ref()
            .take((MAX_EVENT + 1) as u64)
            .read_line(&mut line)
            .map_err(Attempt::io)?;
        if n > MAX_EVENT {
            return Err(Attempt::Invalid);
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            if !data.is_empty() {
                if data == b"[DONE]" {
                    return Err(Attempt::Disconnected);
                }
                match stream.event(&name, &data) {
                    Ok(Some(turn)) => return Ok(turn),
                    Ok(None) => (),
                    Err(Attempt::Invalid) if n == 0 => return Err(Attempt::Disconnected),
                    Err(e) => return Err(e),
                }
            }
            if n == 0 {
                return Err(Attempt::Disconnected);
            }
            name.clear();
            data.clear();
        } else if let Some(s) = line.strip_prefix("event:") {
            name.clear();
            name.push_str(s.trim());
        } else if let Some(s) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push(b'\n')
            }
            if data.len() + s.len() > MAX_EVENT {
                return Err(Attempt::Invalid);
            }
            data.extend_from_slice(s.strip_prefix(' ').unwrap_or(s).as_bytes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::BufReader, time::Duration};
    fn parse(raw: &str) -> Result<Turn, Attempt> {
        read(
            BufReader::with_capacity(1, raw.as_bytes()),
            Instant::now() + Duration::from_secs(2),
        )
    }
    #[test]
    fn fragmented_multiline() {
        let raw = concat!(
            ": comment\r\n\r\nevent: response.output_text.delta\r\n",
            "data: {\r\ndata: \"delta\":\"안녕\"}\r\n\r\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":7}}}\n\n"
        );
        let t = parse(raw).unwrap();
        assert_eq!(t.items[0]["content"][0]["text"], "안녕");
        assert_eq!(t.input, 7);
        assert!(matches!(parse(": eof\n"), Err(Attempt::Disconnected)));
        assert!(matches!(
            parse("data: {\"type\":"),
            Err(Attempt::Disconnected)
        ));
        assert!(matches!(parse("data: bad\n\n"), Err(Attempt::Invalid)));
    }
    #[test]
    fn arguments() {
        let t=parse(concat!(
            "event: response.output_item.added\ndata: {\"output_index\":0,\"item\":{\"type\":\"function_call\"}}\n\n",
            "event: response.function_call_arguments.delta\ndata: {\"output_index\":0,\"delta\":\"{\"}\n\n",
            "event: response.function_call_arguments.delta\ndata: {\"output_index\":0,\"delta\":\"}\"}\n\n",
            "event: response.completed\ndata: {\"response\":{}}\n\n")).unwrap();
        assert_eq!(t.items[0]["arguments"], "{}");
    }
}
