#[cfg(unix)]
mod agent;
#[cfg(not(unix))]
mod agent {
    pub fn run(_: super::Options) -> Result<(), super::Failure> {
        Err(super::Failure::Agent(
            "sandbox unavailable on this OS".into(),
        ))
    }
}
#[cfg(unix)]
mod log;
#[cfg(unix)]
mod mem;
#[cfg(unix)]
mod provider;
#[cfg(unix)]
mod sandbox;
mod schema;
#[cfg(unix)]
mod temp;
#[cfg(unix)]
mod tools;
use lexopt::prelude::*;
use std::{
    path::PathBuf,
    process::ExitCode,
    time::{Duration, Instant},
};

const HELP: &str = "solveline-agent exec [OPTIONS] <PROMPT | ->
  -C, --cd DIR                       working directory
  -s, --sandbox read-only|workspace-write   [read-only]
  -m, --model MODEL                   [gpt-6.3-astra]
      --effort low|medium|high        [medium]
      --auth api-key|chatgpt          [api-key]
      --base-url URL
      --output-schema FILE
  -o, --output-last-message FILE
      --log FILE
      --timeout DUR                   [25m] (ms, s, m, h)
      --max-turns N                   [200]
      --max-read-bytes N              [65536]
      --max-output-bytes N            [16384] head and tail combined
      --network on|off                [off]
      --external-sandbox              Linux, read-only root filesystem only (containers):
                                      the container confines writes instead of Landlock;
                                      seccomp and rlimits still apply";

struct Options {
    root: PathBuf,
    writable: bool,
    network: bool,
    external: bool,
    model: String,
    effort: String,
    chatgpt: bool,
    base: Option<String>,
    schema: Option<PathBuf>,
    output: Option<PathBuf>,
    log: Option<PathBuf>,
    timeout: Duration,
    turns: usize,
    read_bytes: usize,
    output_bytes: usize,
    prompt: String,
}

fn duration(s: &str) -> Result<Duration, lexopt::Error> {
    let (n, scale) = [("ms", 1), ("s", 1000), ("m", 60000), ("h", 3600000)]
        .into_iter()
        .find_map(|(suffix, scale)| s.strip_suffix(suffix).map(|n| (n, scale)))
        .unwrap_or((s, 1000));
    let millis = n
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .filter(|&n| n != 0)
        .ok_or("invalid timeout")?;
    Ok(Duration::from_millis(millis))
}

fn parse(mut parser: lexopt::Parser) -> Result<Option<Options>, lexopt::Error> {
    match parser.next()? {
        Some(Long("help") | Short('h')) => return Ok(None),
        Some(Value(s)) if s == "exec" => (),
        _ => return Err("expected exec".into()),
    }
    let mut opt = Options {
        root: PathBuf::from("."),
        writable: false,
        network: false,
        external: false,
        model: "gpt-6.3-astra".into(),
        effort: "medium".into(),
        chatgpt: false,
        base: None,
        schema: None,
        output: None,
        log: None,
        timeout: Duration::from_secs(1500),
        turns: 200,
        read_bytes: 65536,
        output_bytes: 16384,
        prompt: String::new(),
    };
    let mut prompt = None;
    while let Some(arg) = parser.next()? {
        match arg {
            Long("help") | Short('h') => return Ok(None),
            Long("cd") | Short('C') => opt.root = parser.value()?.into(),
            Long("model") | Short('m') => opt.model = parser.value()?.string()?,
            Long("effort") => {
                opt.effort = parser.value()?.string()?;
                if !matches!(opt.effort.as_str(), "low" | "medium" | "high") {
                    return Err("invalid effort".into());
                }
            }
            Long("sandbox") | Short('s') => {
                opt.writable = match parser.value()?.string()?.as_str() {
                    "read-only" => false,
                    "workspace-write" => true,
                    _ => return Err("invalid sandbox".into()),
                }
            }
            Long("network") => {
                opt.network = match parser.value()?.string()?.as_str() {
                    "off" => false,
                    "on" => true,
                    _ => return Err("invalid network".into()),
                }
            }
            Long("auth") => {
                opt.chatgpt = match parser.value()?.string()?.as_str() {
                    "api-key" => false,
                    "chatgpt" => true,
                    _ => return Err("invalid auth".into()),
                }
            }
            Long("external-sandbox") => opt.external = true,
            Long("base-url") => opt.base = Some(parser.value()?.string()?),
            Long("output-schema") => opt.schema = Some(parser.value()?.into()),
            Long("output-last-message") | Short('o') => opt.output = Some(parser.value()?.into()),
            Long("log") => opt.log = Some(parser.value()?.into()),
            Long("timeout") => opt.timeout = duration(&parser.value()?.string()?)?,
            Long("max-turns") => opt.turns = parser.value()?.parse()?,
            Long("max-read-bytes") => opt.read_bytes = parser.value()?.parse()?,
            Long("max-output-bytes") => opt.output_bytes = parser.value()?.parse()?,
            Value(v) if prompt.is_none() => prompt = Some(v.string()?),
            _ => return Err(arg.unexpected()),
        }
    }
    opt.prompt = prompt.filter(|s| !s.is_empty()).ok_or("missing prompt")?;
    opt.root = opt.root.canonicalize().map_err(|e| e.to_string())?;
    if let Some(base) = &opt.base {
        let uri = base
            .parse::<ureq::http::Uri>()
            .map_err(|_| "invalid base URL")?;
        if !matches!(uri.scheme_str(), Some("https" | "http"))
            || uri.host().is_none()
            || uri.authority().is_some_and(|a| a.as_str().contains('@'))
            || uri.query().is_some()
            || base.contains('#')
        {
            return Err("invalid base URL".into());
        }
    }
    if !opt.root.is_dir()
        || opt.model.is_empty()
        || opt.turns == 0
        || !(1..=16 * 1024 * 1024).contains(&opt.read_bytes)
        || !(1..=16 * 1024 * 1024).contains(&opt.output_bytes)
        || Instant::now().checked_add(opt.timeout).is_none()
    {
        return Err("invalid working directory, model or limit".into());
    }
    Ok(Some(opt))
}

#[derive(Debug)]
enum Failure {
    Agent(String),
    Provider(String),
    Usage(String),
}
impl Failure {
    fn timeout() -> Self {
        Self::Agent("timeout".into())
    }
}
impl From<std::io::Error> for Failure {
    fn from(e: std::io::Error) -> Self {
        Self::Agent(e.to_string())
    }
}

fn main() -> ExitCode {
    match parse(lexopt::Parser::from_env()) {
        Ok(None) => {
            println!("{HELP}");
            ExitCode::SUCCESS
        }
        Ok(Some(opt)) => match agent::run(opt) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                let (code, message) = match error {
                    Failure::Agent(msg) => (1, msg),
                    Failure::Usage(msg) => (2, msg),
                    Failure::Provider(msg) => (3, msg),
                };
                eprintln!("{message}");
                ExitCode::from(code)
            }
        },
        Err(e) => {
            eprintln!("{e}\n{HELP}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cli() {
        let o = parse(lexopt::Parser::from_args(["exec", "-"]))
            .unwrap()
            .unwrap();
        assert!(!o.writable && !o.network && !o.chatgpt);
        assert_eq!(o.prompt, "-");
        assert_eq!(duration("25m").unwrap(), o.timeout);
        assert_eq!(duration("10ms").unwrap().as_millis(), 10);
        for args in [
            ["exec", "--network", "yes", "x"],
            ["exec", "--timeout", "0", "x"],
            ["exec", "--max-turns", "0", "x"],
            ["exec", "--base-url", "invalid", "x"],
        ] {
            assert!(parse(lexopt::Parser::from_args(args)).is_err());
        }
    }
}
