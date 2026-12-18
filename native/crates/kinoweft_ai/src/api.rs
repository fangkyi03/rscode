//! The KinoWeft device flow, signed gateway requests and SSE decoder. All blocking
//! calls here run on workers. A Client represents one login, including after refresh.

use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING as ALGO, EcdsaKeyPair, KeyPair},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use url::{Host, Url};

#[cfg(not(feature = "local-service"))]
pub const ORIGIN: &str = "https://ide.kinocanvas.com";
#[cfg(feature = "local-service")]
pub const ORIGIN: &str = "http://127.0.0.1:18994";
const CHAT_PATH: &str = "/api/v1/chat";
pub const MAX_BODY: usize = 12_000_000;

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn hash(data: impl AsRef<[u8]>) -> String {
    B64.encode(digest::digest(&digest::SHA256, data.as_ref()))
}

/// The per-origin credential slot used by the standalone CLI and the TUI bridge.
///
/// Keeping this path in the shared client library lets the presentation layer
/// check login state without depending on the legacy Claude credential store.
pub fn credential_path_for_origin(origin: &str) -> Result<PathBuf> {
    let gateway = Gateway::new(origin)?;
    let home = std::env::home_dir().context("无法找到用户目录")?;
    let dir = home.join(".kinoweft-cli");
    Ok(dir.join(format!("device-{}.json", hash(gateway.vault_key("terminal")))))
}

pub fn default_credential_path() -> Result<PathBuf> {
    credential_path_for_origin(ORIGIN)
}

pub fn has_default_credential() -> bool {
    default_credential_path()
        .ok()
        .and_then(|path| fs::metadata(path).ok())
        .is_some_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

fn random() -> Result<String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow!("无法生成设备随机数"))?;
    Ok(B64.encode(bytes))
}

#[derive(Clone, Deserialize, Debug, Default)]
pub struct User {
    pub id: String,
    pub email: String,
    #[serde(default)]
    pub name: Option<String>,
    pub role: String,
}

#[derive(Clone, Deserialize, Debug, Default)]
pub struct Wallet {
    pub free: f64,
    pub paid: f64,
    pub checked_in: bool,
    pub streak: u32,
}

#[derive(Clone, Deserialize, Debug, Default)]
pub struct Profile {
    pub user: User,
    pub wallet: Wallet,
}

#[derive(Clone, Deserialize)]
pub struct Checkin {
    pub wallet: Wallet,
    pub awarded: f64,
}

#[derive(Clone, Deserialize, Debug, Default)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub free: bool,
    pub tools: bool,
    pub vision: bool,
    pub context: u64,
    pub max_output: u64,
    #[serde(default)]
    pub efforts: Vec<String>,
    pub input_price: f64,
    pub output_price: f64,
    pub cache_price: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
pub struct Usage {
    #[serde(default)]
    pub reasoning_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub points: f64,
    pub wallet: String,
}

#[derive(Clone, Deserialize, Debug)]
pub struct Receipt {
    pub id: String,
    pub model: String,
    pub status: String,
    pub created_at: i64,
    #[serde(flatten)]
    pub usage: Usage,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Message {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<Arc<str>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<Call>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl Message {
    pub fn text(role: &str, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            ..Default::default()
        }
    }
}

#[derive(Serialize)]
pub struct Request<'a> {
    pub version: u8,
    pub model: &'a str,
    pub request_id: &'a str,
    pub messages: &'a [Message],
    #[serde(skip_serializing_if = "<[Value]>::is_empty")]
    pub tools: &'a [Value],
    pub max_output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_points: Option<f64>,
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Start {
        request_id: String,
        model: String,
    },
    Delta {
        text: String,
    },
    ToolCall(Call),
    Usage(Usage),
    Done {
        reason: String,
    },
    Error {
        code: String,
        message: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone)]
pub struct Gateway {
    origin: String,
    http: ureq::Agent,
}

impl Gateway {
    pub fn origin(&self) -> &str {
        &self.origin
    }
    pub fn new(origin: &str) -> Result<Self> {
        let url = Url::parse(origin).context("KinoWeft 服务地址无效")?;
        let local = match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain(name)) => name == "localhost",
            _ => false,
        };
        ensure!(
            url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && (url.scheme() == "https" || url.scheme() == "http" && local)
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none(),
            "KinoWeft 服务地址必须使用 HTTPS 或本机回环地址"
        );
        let http = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(12))
            .timeout_read(Duration::from_secs(310))
            .timeout_write(Duration::from_secs(25))
            .user_agent("KinoWeft/1")
            .build();
        Ok(Self {
            origin: url.origin().ascii_serialization(),
            http,
        })
    }

    pub fn dashboard(&self) -> String {
        format!("{}/dashboard", self.origin)
    }
    pub fn pricing(&self) -> String {
        format!("{}/pricing", self.origin)
    }

    // Different origins and profiles must never share a device identity.
    pub fn vault_key(&self, profile: &str) -> String {
        format!("{}/auth/device/{}", self.origin, hash(profile))
    }

    pub fn sign_in(
        &self,
        open: impl FnOnce(String),
        cancel: &AtomicBool,
        save: SaveCredential,
    ) -> Result<Client> {
        self.sign_in_with_code(|url, _| open(url), None, cancel, save)
    }

    /// Both browser flows use the same device identity and PKCE challenge. The
    /// manual URL never discloses the local callback port or secret verifier.
    pub fn sign_in_with_code(
        &self,
        open: impl FnOnce(String, String),
        manual: Option<&std::sync::mpsc::Receiver<String>>,
        cancel: &AtomicBool,
        save: SaveCredential,
    ) -> Result<Client> {
        let listener =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).context("无法打开登录回调端口")?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let state = random()?;
        let verifier = random()?;
        let document = EcdsaKeyPair::generate_pkcs8(&ALGO, &SystemRandom::new())
            .map_err(|_| anyhow!("无法创建设备密钥"))?;
        let device = device(document.as_ref())?;
        let mut url = Url::parse(&format!("{}/auth/google/start", self.origin))?;
        url.query_pairs_mut()
            .append_pair("challenge", &hash(&verifier))
            .append_pair("state", &state)
            .append_pair("device", &B64.encode(device.public_key()));
        let mut manual_url = url.clone();
        manual_url.query_pairs_mut().append_pair("flow", "manual");
        url.query_pairs_mut().append_pair("port", &port.to_string());
        open(url.into(), manual_url.into());
        let deadline = Instant::now() + Duration::from_secs(300);
        let code = loop {
            ensure!(!cancel.load(Ordering::Acquire), "已取消登录");
            ensure!(Instant::now() < deadline, "登录已超时，请重新登录");
            if let Some(rx) = manual
                && let Ok(s) = rx.try_recv()
            {
                let s = s.trim();
                ensure!(
                    s.len() == 43
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
                    "授权码格式无效或已取消"
                );
                break s.to_owned();
            }
            match listener.accept() {
                Ok((mut stream, peer)) if peer.ip().is_loopback() => {
                    let result = callback(&mut stream, port, &state).ok().flatten();
                    let (status, kind, title, message, symbol) = match &result {
                        Some(BrowserReply::Denied) => (
                            "200 OK",
                            "cancelled",
                            "已取消登录",
                            "如需继续，请在 KinoWeft 中重新登录。",
                            "M135 22l9 9m0-9-9 9",
                        ),
                        Some(BrowserReply::Code(_)) => (
                            "200 OK",
                            "success",
                            "已收到授权",
                            "请返回 KinoWeft 查看登录结果。",
                            "M133 26l4 4 8-8",
                        ),
                        None => (
                            "400 Bad Request",
                            "invalid",
                            "授权链接无效",
                            "请返回 KinoWeft，重新发起登录。",
                            "M139 21v6m0 4v.2",
                        ),
                    };
                    let nonce = random()?;
                    let text = include_str!("callback.html")
                        .replace("{{nonce}}", &nonce)
                        .replace("{{status}}", kind)
                        .replace("{{title}}", title)
                        .replace("{{message}}", message)
                        .replace("{{symbol}}", symbol);
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}",
                        text.len()
                    );
                    match result {
                        Some(BrowserReply::Code(code)) => break code,
                        Some(BrowserReply::Denied) => bail!("已取消登录"),
                        None => continue,
                    }
                }
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(e) => return Err(e.into()),
            }
        };
        drop(listener);
        ensure!(!cancel.load(Ordering::Acquire), "已取消登录");
        let body = serde_json::to_vec(&json!({"code": code, "verifier": verifier}))?;
        let tokens = read_json(self.send("POST", "/auth/device/exchange", &body, None)?)?;
        let auth = Client::new(self.clone(), device, B64.encode(document), save);
        if cancel.load(Ordering::Acquire) {
            let Tokens { access_token, .. } = tokens;
            let _ = self.send(
                "POST",
                "/auth/logout",
                b"{}",
                Some((&auth.inner.key, &access_token)),
            );
            bail!("已取消登录");
        }
        auth.set_tokens(tokens)?;
        Ok(auth)
    }

    pub fn restore(&self, bytes: &[u8], save: SaveCredential) -> Result<Client> {
        let stored: Stored = serde_json::from_slice(bytes).context("设备信息已损坏，请重新登录")?;
        ensure!(
            stored.origin == self.origin && !stored.refresh_token.is_empty(),
            "登录环境已更改，请重新登录"
        );
        let key = device(
            &B64.decode(&stored.key)
                .context("设备信息已损坏，请重新登录")?,
        )?;
        let client = Client::new(self.clone(), key, stored.key, save);
        client.inner.tokens.lock().unwrap().refresh = stored.refresh_token;
        Ok(client)
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        body: &[u8],
        auth: Option<(&EcdsaKeyPair, &str)>,
    ) -> Result<ureq::Response> {
        let mut req = self.http.request(method, &format!("{}{path}", self.origin));
        if path == CHAT_PATH {
            req = req.set("Accept", "text/event-stream");
        } else {
            req = req
                .set("Accept", "application/json")
                .timeout(Duration::from_secs(25));
        }
        if let Some((key, token)) = auth {
            for (header, value) in proof(key, token, method, path, &hash(body))? {
                req = req.set(header, &value);
            }
        }
        let response = if method == "POST" {
            req.set("Content-Type", "application/json").send_bytes(body)
        } else {
            req.call()
        };
        match response {
            Ok(response) if (200..300).contains(&response.status()) => Ok(response),
            Ok(_) => bail!("KinoWeft 返回了意外的跳转，请稍后重试"),
            Err(ureq::Error::Status(status, response)) => {
                let value =
                    serde_json::from_reader::<_, Value>(response.into_reader().take(32_768))
                        .unwrap_or_default();
                Err(error(
                    status,
                    value["error"]["code"].as_str().unwrap_or_default(),
                    value["error"]["message"].as_str().unwrap_or_default(),
                ))
            }
            // Avoid logging a request, proxy configuration or any auth headers.
            Err(ureq::Error::Transport(_)) => bail!("无法连接 KinoWeft，请检查网络后重试"),
        }
    }
}

fn proof(
    key: &EcdsaKeyPair,
    token: &str,
    method: &str,
    path: &str,
    digest: &str,
) -> Result<[(&'static str, String); 4]> {
    let nonce = random()?;
    let time = now().to_string();
    let canonical = ["KW1", method, path, &time, &nonce, digest, &hash(token)].join("\n");
    let signature = key
        .sign(&SystemRandom::new(), canonical.as_bytes())
        .map_err(|_| anyhow!("无法签署请求"))?;
    Ok([
        ("Authorization", format!("Bearer {token}")),
        ("X-KW-Time", time),
        ("X-KW-Nonce", nonce),
        ("X-KW-Signature", B64.encode(signature)),
    ])
}

enum BrowserReply {
    Code(String),
    Denied,
}
fn callback(stream: &mut TcpStream, port: u16, state: &str) -> Result<Option<BrowserReply>> {
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    let mut input = BufReader::new(stream.take(8192));
    let mut line = String::new();
    input.read_line(&mut line)?;
    let Some(target) = line
        .strip_prefix("GET ")
        .and_then(|s| s.split_once(' '))
        .map(|p| p.0)
    else {
        return Ok(None);
    };
    ensure!(target.starts_with("/callback?"), "无效回调");
    let expected_host = format!("127.0.0.1:{port}");
    let url = Url::parse(&format!("http://{expected_host}{target}"))?;
    let mut host_ok = false;
    loop {
        line.clear();
        ensure!(input.read_line(&mut line)? > 0, "无效回调");
        if line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("host")
        {
            ensure!(!host_ok && value.trim() == expected_host, "无效回调");
            host_ok = true;
        }
    }
    let mut codes = url.query_pairs().filter(|(k, _)| k == "code");
    let mut states = url.query_pairs().filter(|(k, _)| k == "state");
    let mut errors = url.query_pairs().filter(|(k, _)| k == "error");
    ensure!(
        host_ok
            && states.next().is_some_and(|(_, v)| v == state)
            && states.next().is_none()
            && url.fragment().is_none(),
        "登录校验失败"
    );
    match (codes.next(), errors.next()) {
        (Some((_, code)), None)
            if !code.is_empty() && code.len() <= 512 && codes.next().is_none() =>
        {
            Ok(Some(BrowserReply::Code(code.into_owned())))
        }
        (None, Some((_, err))) if err == "access_denied" && errors.next().is_none() => {
            Ok(Some(BrowserReply::Denied))
        }
        _ => Ok(None),
    }
}

fn device(raw: &[u8]) -> Result<EcdsaKeyPair> {
    EcdsaKeyPair::from_pkcs8(&ALGO, raw, &SystemRandom::new())
        .map_err(|_| anyhow!("设备密钥无效，请重新登录"))
}

fn read_json<T: DeserializeOwned>(res: ureq::Response) -> Result<T> {
    serde_json::from_reader(res.into_reader().take(4_000_000))
        .context("无法解析 KinoWeft 返回的数据")
}

fn error(status: u16, code: &str, message: &str) -> anyhow::Error {
    let text = match code {
        "unauthenticated" | "unauthorized" | "invalid_refresh" => "登录已失效，请重新登录",
        "forbidden" => "当前账号没有使用权限",
        "invalid_signature" => "设备签名无效，请检查本机时间后重新登录",
        "insufficient_points" => "积分不足，请签到、充值或切换到其他可用模型",
        "model_unavailable" | "unknown_model" | "model_unsupported" => {
            "该模型暂不可用，请切换模型后重试"
        }
        "point_budget" => "本次预算不足，请减少上下文或提高积分上限",
        "pricing_missing" => "该模型尚未配置费率",
        "pending_review" => "用量正在等待核对，请查看用量明细",
        "effort_unsupported" => "此模型不支持所选思考强度",
        "provider_overloaded" => "上游繁忙，请稍后重试",
        "wallet_busy" => "账户已有请求在处理",
        "duplicate_request" => "请求已处理，请查看用量记录",
        "rate_limited" | "rate_limit" => "请求太频繁，请稍后重试",
        "cancelled" => "已停止",
        "upstream_error" => "模型暂时无法响应，请稍后重试",
        "not_configured" => "服务尚未配置完成",
        _ if !message.is_empty() => {
            return anyhow!("{}", message.chars().take(320).collect::<String>());
        }
        _ => return anyhow!("KinoWeft 请求失败（{status}）"),
    };
    anyhow!("{text}")
}

#[derive(Serialize, Deserialize)]
struct Stored {
    origin: String,
    key: String,
    refresh_token: String,
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
}

#[derive(Default)]
struct Authentication {
    access: String,
    refresh: String,
    expires_at: u64,
}

pub fn credential_lock(path: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))?;
    lock.lock().context("无法锁定设备登录信息")?;
    Ok(lock)
}
pub fn read_credential(path: &Path) -> Result<Vec<u8>> {
    let md = path.symlink_metadata().context("请先运行 kw login")?;
    ensure!(md.is_file() && md.len() < 32768, "设备文件无效");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            md.mode() & 0o077 == 0 && md.nlink() == 1,
            "设备文件应为仅本人可读写的普通文件"
        );
    }
    Ok(fs::read(path)?)
}

/// Submit to the OS keychain writer in order. The writer may outlive the window
/// which initiated a request. Neither tokens nor keys are sent to local history.
pub type SaveCredential = Arc<dyn Fn(Option<Vec<u8>>) + Send + Sync>;

struct Login {
    gateway: Gateway,
    key: EcdsaKeyPair,
    encoded: String,
    save: SaveCredential,
    // One refresh at a time, shared by concurrent chats. Never locked by the UI.
    tokens: Mutex<Authentication>,
    revoked: AtomicBool,
}

#[derive(Clone)]
pub struct Client {
    inner: Arc<Login>,
    shared: Option<PathBuf>,
}

impl Client {
    fn new(gateway: Gateway, key: EcdsaKeyPair, encoded: String, save: SaveCredential) -> Self {
        Self {
            shared: None,
            inner: Arc::new(Login {
                gateway,
                key,
                encoded,
                save,
                tokens: Mutex::default(),
                revoked: AtomicBool::new(false),
            }),
        }
    }

    /// CLI processes serialize credential rotation only, leaving terminals free to run concurrently.
    pub fn with_shared_file(mut self, path: PathBuf) -> Self {
        self.shared = Some(path);
        self
    }
    fn reload_shared(&self, auth: &mut Authentication) -> Result<Option<File>> {
        let Some(path) = &self.shared else {
            return Ok(None);
        };
        let lock = credential_lock(path)?;
        let bytes = read_credential(path)?;
        let stored: Stored = serde_json::from_slice(&bytes)?;
        ensure!(
            stored.origin == self.inner.gateway.origin
                && stored.key == self.inner.encoded
                && !stored.refresh_token.is_empty(),
            "登录账户已变化，请重启当前会话"
        );
        if auth.refresh != stored.refresh_token || auth.access.is_empty() {
            let json: Value = serde_json::from_slice(&bytes)?;
            auth.refresh = stored.refresh_token;
            auth.access = json["access_token"].as_str().unwrap_or_default().to_owned();
            auth.expires_at = json["expires_at"].as_u64().unwrap_or_default();
        }
        Ok(Some(lock))
    }
    fn set_tokens(&self, tokens: Tokens) -> Result<()> {
        self.replace(&mut self.inner.tokens.lock().unwrap(), tokens)
    }

    fn replace(&self, current: &mut Authentication, tokens: Tokens) -> Result<()> {
        ensure!(
            !tokens.access_token.is_empty()
                && !tokens.refresh_token.is_empty()
                && tokens.expires_in > 0,
            "登录信息不完整"
        );
        let data = Stored {
            origin: self.inner.gateway.origin.clone(),
            key: self.inner.encoded.clone(),
            refresh_token: tokens.refresh_token,
        };
        current.access = tokens.access_token;
        current.refresh.clone_from(&data.refresh_token);
        current.expires_at = now().saturating_add(tokens.expires_in);
        let mut value = serde_json::to_value(data)?;
        if self.shared.is_some() {
            value["access_token"] = json!(current.access);
            value["expires_at"] = json!(current.expires_at);
        }
        (self.inner.save)(Some(serde_json::to_vec(&value)?));
        Ok(())
    }

    fn access(&self) -> Result<String> {
        let mut auth = self.inner.tokens.lock().unwrap();
        ensure!(!self.is_revoked() && !auth.refresh.is_empty(), "请重新登录");
        let _file = self.reload_shared(&mut auth)?;
        if auth.access.is_empty() || auth.expires_at <= now() + 20 {
            let body = serde_json::to_vec(&json!({"refresh_token": auth.refresh}))?;
            let res = self.inner.gateway.send(
                "POST",
                "/auth/device/refresh",
                &body,
                Some((&self.inner.key, &auth.refresh)),
            )?;
            self.replace(&mut auth, read_json(res)?)?;
        }
        Ok(auth.access.clone())
    }

    fn request(&self, method: &str, path: &str, body: &[u8]) -> Result<ureq::Response> {
        ensure!(
            body.len() <= MAX_BODY,
            "请求超过 12 MB，请移除附件或压缩会话"
        );
        let token = self.access()?;
        ensure!(!self.is_revoked(), "请重新登录");
        self.inner
            .gateway
            .send(method, path, body, Some((&self.inner.key, &token)))
    }

    pub fn fingerprint(&self) -> String {
        hash(self.inner.key.public_key())
    }

    /// A one-request signature for the local editor. The device key and rotating refresh token stay in the CLI.
    pub fn signed_request(&self, method: &str, path: &str, digest: &str) -> Result<Value> {
        let token = self.access()?;
        let headers = proof(&self.inner.key, &token, method, path, digest)?;
        Ok(Value::Object(
            headers
                .into_iter()
                .map(|(name, value)| (name.to_owned(), Value::String(value)))
                .collect(),
        ))
    }

    pub fn profile(&self) -> Result<Profile> {
        read_json(self.request("GET", "/api/v1/me", &[])?)
    }

    pub fn models(&self) -> Result<Vec<Model>> {
        #[derive(Deserialize)]
        struct List {
            models: Vec<Model>,
        }
        Ok(read_json::<List>(self.request("GET", "/api/v1/models", &[])?)?.models)
    }

    pub fn checkin(&self) -> Result<Checkin> {
        read_json(self.request("POST", "/api/v1/checkin", b"{}")?)
    }

    pub fn usage(&self) -> Result<Vec<Receipt>> {
        #[derive(Deserialize)]
        struct List {
            items: Vec<Receipt>,
        }
        Ok(read_json::<List>(self.request("GET", "/api/v1/usage", &[])?)?.items)
    }

    pub fn logout(&self) -> Result<()> {
        if self.inner.revoked.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let mut auth = std::mem::take(&mut *self.inner.tokens.lock().unwrap());
        let _file = self.reload_shared(&mut auth)?;
        (self.inner.save)(None);
        if !auth.access.is_empty() {
            self.inner.gateway.send(
                "POST",
                "/auth/logout",
                b"{}",
                Some((&self.inner.key, &auth.access)),
            )?;
        }
        Ok(())
    }

    pub fn is_revoked(&self) -> bool {
        self.inner.revoked.load(Ordering::Acquire)
    }

    pub fn cancel(&self, id: &str) -> Result<()> {
        self.request(
            "POST",
            "/api/v1/chat/cancel",
            &serde_json::to_vec(&json!({"request_id":id}))?,
        )?;
        Ok(())
    }

    pub fn chat(&self, req: &Request<'_>, on_event: impl FnMut(Event) -> Result<()>) -> Result<()> {
        let response = self.request("POST", CHAT_PATH, &serde_json::to_vec(req)?)?;
        ensure!(
            response.content_type() == "text/event-stream",
            "服务未返回流式数据"
        );
        decode(
            BufReader::new(response.into_reader()),
            req.request_id,
            req.model,
            on_event,
        )
    }
}

fn decode(
    mut input: impl BufRead,
    expected_id: &str,
    expected_model: &str,
    mut on_event: impl FnMut(Event) -> Result<()>,
) -> Result<()> {
    let mut total = 0;
    let mut line = String::new();
    let mut started = false;
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(2_000_001)
            .read_line(&mut line)
            .context("回复连接中断")?;
        ensure!(n != 0, "回复提前中断，请重试");
        total += n;
        ensure!(n <= 2_000_000 && total <= MAX_BODY, "模型回复过长");
        let Some(data) = line.trim_start_matches('\u{feff}').strip_prefix("data:") else {
            continue;
        };
        let event: Event = serde_json::from_str(data.trim()).context("无法解析流式回复")?;
        match &event {
            Event::Start { request_id, model } => {
                ensure!(
                    !started && request_id == expected_id && model == expected_model,
                    "回复与请求不匹配"
                );
                started = true;
            }
            Event::Error { code, message } => return Err(error(0, code, message)),
            Event::Other => continue,
            _ => ensure!(started, "缺少回复标识"),
        }
        let done = matches!(event, Event::Done { .. });
        on_event(event)?;
        if done {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests;
