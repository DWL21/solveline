mod session;
mod sse;
use crate::{Failure, Options};
use serde::Deserialize;
pub use session::Session;
use std::{
    env,
    fs::File,
    io::{self, BufReader, Read, Seek},
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

const LOGIN: &str = "codex login으로 다시 로그인";

#[derive(Deserialize)]
struct Login {
    tokens: Tokens,
}
#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    account_id: String,
}

pub struct Provider {
    client: ureq::Agent,
    url: String,
    key: String,
    account: Option<String>,
}

#[derive(Debug)]
enum Attempt {
    Timeout,
    Disconnected,
    Status(u16),
    Invalid,
}

impl Attempt {
    fn io(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::TimedOut => Self::Timeout,
            io::ErrorKind::InvalidData => Self::Invalid,
            _ => Self::Disconnected,
        }
    }
    fn http(e: ureq::Error) -> Self {
        match e {
            ureq::Error::StatusCode(n) => Self::Status(n),
            ureq::Error::Timeout(_) => Self::Timeout,
            ureq::Error::Io(e) => Self::io(e),
            ureq::Error::ConnectionFailed => Self::Disconnected,
            _ => Self::Invalid,
        }
    }
}

impl Provider {
    pub fn new(opt: &Options) -> Result<Self, Failure> {
        let (key, account, base) = if opt.chatgpt {
            let home = env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".codex")))
                .ok_or_else(|| Failure::Provider(LOGIN.into()))?;
            let f =
                File::open(home.join("auth.json")).map_err(|_| Failure::Provider(LOGIN.into()))?;
            let login: Login = serde_json::from_reader(BufReader::new(f.take(1024 * 1024)))
                .map_err(|_| Failure::Provider(LOGIN.into()))?;
            let Tokens {
                access_token,
                account_id,
            } = login.tokens;
            if access_token.is_empty() || account_id.is_empty() {
                return Err(Failure::Provider(LOGIN.into()));
            }
            (
                access_token,
                Some(account_id),
                "https://chatgpt.com/backend-api/codex",
            )
        } else {
            let key = env::var("OPENAI_API_KEY")
                .ok()
                .filter(|k| !k.is_empty())
                .ok_or_else(|| Failure::Provider("missing OPENAI_API_KEY".into()))?;
            (key, None, "https://api.openai.com/v1")
        };
        let base = opt.base.as_deref().unwrap_or(base).trim_end_matches('/');
        let client = ureq::Agent::config_builder()
            .max_redirects(0)
            .proxy(None)
            .build()
            .into();
        Ok(Self {
            client,
            url: format!("{base}/responses"),
            key,
            account,
        })
    }

    fn attempt(&self, body: &File, end: Instant) -> Result<sse::Turn, Attempt> {
        let remaining = end
            .checked_duration_since(Instant::now())
            .ok_or(Attempt::Timeout)?;
        let mut req = self
            .client
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream")
            .header("Authorization", format!("Bearer {}", self.key))
            .config()
            .timeout_global(Some(remaining))
            .build();
        if let Some(id) = &self.account {
            req = req
                .header("ChatGPT-Account-Id", id.as_str())
                .header("OpenAI-Beta", "responses=experimental");
        }
        let mut res = req.send(body).map_err(Attempt::http)?;
        if !res.status().is_success() {
            return Err(Attempt::Status(res.status().as_u16()));
        }
        sse::read(BufReader::new(res.body_mut().as_reader()), end)
    }

    pub fn respond(&self, mut body: File, end: Instant) -> Result<sse::Turn, Failure> {
        for retry in 0..=3 {
            body.rewind()?;
            let failure = match self.attempt(&body, end) {
                Ok(t) => return Ok(t),
                Err(e) => e,
            };
            if Instant::now() >= end || matches!(failure, Attempt::Timeout) {
                return Err(Failure::timeout());
            }
            if retry < 3
                && matches!(
                    failure,
                    Attempt::Disconnected | Attempt::Status(429 | 500..=599)
                )
            {
                let delay = Duration::from_millis(250 << retry);
                if Instant::now() + delay >= end {
                    return Err(Failure::timeout());
                }
                thread::sleep(delay);
                continue;
            }
            return Err(Failure::Provider(match failure {
                Attempt::Status(401 | 403) if self.account.is_some() => LOGIN.into(),
                Attempt::Status(n) => format!("HTTP {n}"),
                Attempt::Disconnected => "connection interrupted".into(),
                _ => "invalid provider request or response".into(),
            }));
        }
        unreachable!()
    }
}

#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod common;
#[cfg(test)]
mod mock;
