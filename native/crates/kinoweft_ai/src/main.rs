//! Terminal client and stdio worker for the IDE. No upstream credential is accepted.
#![forbid(unsafe_code)]
mod terminal_auth;
use anyhow::{Context, Result, bail, ensure};
use kinoweft_ai::{
    agent::{Agent, WorkspacePolicy},
    api::{Client, Gateway, Model, ORIGIN, SaveCredential, read_credential},
    bridge,
    history::{History, Mode, Thread},
    policy::{ToolPolicy, attach, definition, load_skill, next_input},
    turn::{Turn, Update},
};
use std::{
    fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

const HELP: &str = r#"Usage: kw [options] [command] [prompt]

KinoWeft Code · starts an interactive session by default

命令
  kw login | kw auth login                     浏览器设备授权
  kw logout | kw auth logout                   退出当前设备
  kw models | kw account | kw usage            模型、账户与用量
  kw checkin                                    领取每日积分
  kw history [搜索词]                           搜索当前工作区会话
  kw doctor                                     检查本地 CLI 与登录环境
  kw mcp                                        查看工作区 MCP 配置
  kw serve --stdio --workspace PATH --mode MODE IDE 本地工具桥接

选项
  --model ID  --effort LEVEL  --mode ask|edits|plan|agent  --workspace PATH
  --resume [ID]  --continue  --fork-session  -p, --print
  --output-format text|json|stream-json  --input-format text|stream-json
  --session-id UUID  --name NAME  --agent NAME  --file PATH
  --system-prompt TEXT  --append-system-prompt TEXT
  --no-session-persistence  --tools LIST  --fallback-model ID[,ID...]
  --permission-mode manual|acceptEdits|auto|dontAsk|plan
  --allowedTools LIST  --disallowedTools LIST  --help  --version

交互命令
  /model  /effort  /permissions  /ask  /plan  /agent  /new  /history
  /resume  /continue  /fork  /compact  /undo  /skill  /command  /rules  /file
  /context  /status  /config  /usage  /checkin  /account  /clear  /help  /exit

默认使用手动模式。可读取项目文件，修改和执行命令前需确认。"#;

fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| {
            (!c.is_control() || matches!(c, '\n' | '\t'))
                && !matches!(*c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .collect()
}
fn prompt(msg: &str) -> Result<Option<String>> {
    eprint!("{msg}");
    io::stderr().flush()?;
    let mut buf = String::new();
    Ok((io::stdin().read_line(&mut buf)? > 0).then(|| buf.trim().to_owned()))
}
fn data_dir() -> Result<PathBuf> {
    let home = std::env::home_dir().context("无法找到用户目录")?;
    let dir = home.join(".kinoweft-cli");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if !dir.try_exists()? {
        builder.create(&dir)?;
    }
    let md = dir.symlink_metadata()?;
    ensure!(md.is_dir() && !md.is_symlink(), "CLI 数据目录无效");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            md.permissions().mode() & 0o077 == 0,
            "请将 CLI 数据目录权限设为 0700"
        );
    }
    Ok(dir)
}
fn persist(path: &Path, data: &[u8]) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().context("存储路径无效")?)?;
    file.write_all(data)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}
fn open(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    let cmd = "/usr/bin/open";
    #[cfg(windows)]
    let cmd = "rundll32.exe";
    #[cfg(not(any(target_os = "macos", windows)))]
    let cmd = "xdg-open";
    let mut launcher = std::process::Command::new(cmd);
    #[cfg(windows)]
    launcher.arg("url.dll,FileProtocolHandler");
    ensure!(launcher.arg(url).status()?.success(), "无法打开浏览器");
    Ok(())
}
fn list(models: &[Model]) {
    for m in models {
        println!(
            "{}\t{} · {} · {}{} · 思考 {}",
            clean(&m.id),
            clean(&m.name),
            if m.free {
                "余额优先，可用签到积分"
            } else {
                "仅充值余额"
            },
            m.context,
            if m.tools { " · 工具" } else { "" },
            clean(&m.efforts.join("/"))
        )
    }
}
fn show_history(history: &History, term: &str) -> Result<()> {
    for s in history.search(term, false, 0)? {
        println!("{}  {}  {}", s.id, clean(&s.model), clean(&s.title))
    }
    Ok(())
}
fn known_command(value: &str) -> bool {
    matches!(
        value,
        "chat"
            | "login"
            | "logout"
            | "auth"
            | "models"
            | "account"
            | "checkin"
            | "usage"
            | "history"
            | "doctor"
            | "mcp"
            | "status"
            | "clear"
            | "serve"
            | "auth-bridge"
            | "help"
            | "--help"
            | "-h"
            | "--version"
            | "-v"
    )
}
fn render_shell_header(workspace: &Path, model: &str, effort: &str, mode: Mode) {
    // Claude Code uses a persistent terminal workbench. Keep the same shape
    // without taking a terminal UI dependency into the native bundle.
    print!("\x1b[2J\x1b[H");
    println!("\x1b[1;36m KinoWeft Code \x1b[0m  ·  {mode:?}");
    println!(
        "\x1b[90m {}  ·  {}  ·  {}  ·  Ctrl+C 停止  ·  /help 命令\x1b[0m",
        workspace.display(),
        model,
        effort
    );
    println!("\x1b[2m────────────────────────────────────────────────────────────\x1b[0m");
}
fn render_shell_prompt(model: &str, effort: &str, mode: Mode) -> String {
    format!(
        "\n\x1b[1;36m›\x1b[0m \x1b[1m{model}\x1b[0m · {effort} · {:?}\n\x1b[36m❯\x1b[0m ",
        mode
    )
}
fn tool_token(value: &str) -> bool {
    matches!(
        value,
        "read_file"
            | "list_files"
            | "search"
            | "glob"
            | "read_notebook"
            | "edit_notebook"
            | "write_file"
            | "edit_file"
            | "delete_file"
            | "run_command"
            | "skill"
            | "mcp"
            | "plugin"
            | "Read"
            | "Edit"
            | "Write"
            | "Bash"
            | "Glob"
            | "Grep"
            | "Notebook"
    ) || value.contains('(')
}
fn expand_tool(name: &str) -> Vec<String> {
    match name {
        "Read" => ["read_file", "list_files", "search", "glob", "read_notebook"]
            .into_iter()
            .map(String::from)
            .collect(),
        "Edit" => ["edit_file", "write_file", "edit_notebook"]
            .into_iter()
            .map(String::from)
            .collect(),
        "Write" => vec!["write_file".into()],
        "Bash" => vec!["run_command".into()],
        "Glob" => vec!["glob".into()],
        "Grep" => vec!["search".into()],
        other => vec![other.to_owned()],
    }
}
fn account(client: &Client, command: &str) -> Result<()> {
    match command {
        "checkin" => {
            let c = client.checkin()?;
            println!(
                "今日领取 {} 分 · 连续 {} 天 · 免费余额 {}",
                c.awarded, c.wallet.streak, c.wallet.free
            )
        }
        "account" => {
            let p = client.profile()?;
            println!(
                "{} · 免费 {} 分 · 充值余额 {} 元 · 连续 {} 天",
                clean(&p.user.email),
                p.wallet.free,
                p.wallet.paid,
                p.wallet.streak
            )
        }
        "usage" => {
            for r in client.usage()? {
                println!(
                    "{}  {}  {} / {} tokens  {} {}  {}",
                    r.created_at,
                    clean(&r.model),
                    r.usage.input_tokens,
                    r.usage.output_tokens,
                    r.usage.points,
                    if r.usage.wallet == "paid" {
                        "元"
                    } else {
                        "积分"
                    },
                    clean(&r.status)
                )
            }
        }
        _ => bail!("未知命令"),
    }
    Ok(())
}
fn doctor(workspace: &Path, credential: &Path) -> Result<()> {
    println!("KinoWeft Code doctor");
    println!("  CLI            kw");
    println!("  workspace      {}", workspace.display());
    ensure!(workspace.is_dir(), "工作区不是有效文件夹");
    println!("  workspace      ok");
    if credential.exists() {
        println!("  device login   found");
    } else {
        println!("  device login   missing · run `kw auth login`");
    }
    println!("  local bridge   available");
    Ok(())
}
fn mcp_list(workspace: &Path) -> Result<()> {
    let config = workspace.join(".kinoweft/tools.json");
    if !config.exists() {
        println!("No MCP servers configured in .kinoweft/tools.json");
        return Ok(());
    }
    let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(config)?)?;
    let servers = value
        .get("mcp")
        .or_else(|| value.get("mcpServers"))
        .and_then(|v| v.as_object());
    match servers {
        Some(items) if !items.is_empty() => {
            for (name, item) in items {
                let program = item
                    .get("program")
                    .or_else(|| item.get("command"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("未配置");
                println!("{name}\t{program}");
            }
        }
        _ => println!("No MCP servers configured"),
    }
    Ok(())
}
#[derive(Default)]
struct Options {
    stream_input: bool,
    role: Option<String>,
    files: Vec<String>,
    fork: bool,
    title: Option<String>,
    rules: bool,
    permission_mode: Option<String>,
    no_session_persistence: bool,
    session_id: Option<String>,
    tools: Option<String>,
    fallback_models: Vec<String>,
    permissions: ToolPolicy,
    workspace: PathBuf,
    model: Option<String>,
    mode: Option<String>,
    effort: Option<String>,
    resume: Option<String>,
    one_shot: bool,
    stdio: bool,
    format: String,
    turns: usize,
    points: Option<f64>,
    text: String,
}
impl Options {
    fn parse(args: &[String]) -> Result<Self> {
        let mut o = Self {
            workspace: std::env::current_dir()?,
            format: "text".into(),
            turns: 20,
            ..Self::default()
        };
        let mut words = vec![];
        let mut it = args.iter().peekable();
        while let Some(a) = it.next() {
            let mut value = || it.next().cloned().context("选项缺少参数");
            match a.as_str() {
                "--workspace" => o.workspace = value()?.into(),
                "--model" => o.model = Some(value()?),
                "--mode" => o.mode = Some(value()?),
                "--effort" => o.effort = Some(value()?),
                "--resume" => o.resume = Some(value()?),
                "--continue" | "-c" => o.resume = Some(String::new()),
                "--max-turns" => o.turns = value()?.parse()?,
                "--max-points" => o.points = Some(value()?.parse()?),
                "--input-format" => match value()?.as_str() {
                    "stream-json" => o.stream_input = true,
                    "text" => o.stream_input = false,
                    _ => bail!("输入格式不受支持"),
                },
                "--fork-session" => o.fork = true,
                "--name" => o.title = Some(value()?),
                "--agent" => o.role = Some(value()?),
                "--file" => o.files.push(value()?),
                "--project-rules" => o.rules = true,
                "--permission-mode" => {
                    let mode = value()?;
                    ensure!(
                        matches!(
                            mode.as_str(),
                            "manual" | "acceptEdits" | "auto" | "dontAsk" | "plan"
                        ),
                        "权限模式应为 manual、acceptEdits、auto、dontAsk 或 plan"
                    );
                    o.permission_mode = Some(mode);
                }
                "--append-system-prompt" => {
                    o.permissions.add("Operator instructions", &value()?)?
                }
                "--system-prompt" => {
                    let prompt = value()?;
                    ensure!(prompt.len() <= 100_000, "系统提示词过长");
                    o.permissions.system_prompt = Some(prompt);
                }
                "--no-session-persistence" => o.no_session_persistence = true,
                "--session-id" => {
                    let id = value()?;
                    ensure!(
                        uuid::Uuid::parse_str(&id).is_ok(),
                        "--session-id 需要有效的 UUID"
                    );
                    o.session_id = Some(id);
                }
                "--tools" => {
                    let mut raw = value()?;
                    while it
                        .peek()
                        .is_some_and(|next| !next.starts_with('-') && tool_token(next))
                    {
                        raw.push(' ');
                        raw.push_str(it.next().expect("peeked argument"));
                    }
                    ensure!(
                        raw == "default" || raw.is_empty() || raw.split([',', ' ']).all(tool_token),
                        "--tools 需要 default 或工具名称列表"
                    );
                    o.tools = Some(raw);
                }
                "--fallback-model" => {
                    let raw = value()?;
                    let names = raw
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect::<Vec<_>>();
                    ensure!(!names.is_empty(), "--fallback-model 不能为空");
                    o.fallback_models.extend(names);
                }
                "--allow-read" => o.permissions.read = true,
                "--accept-edits" => o.permissions.edits = true,
                "--hooks" => o.permissions.hooks = true,
                "--allowed-tools" | "--allowedTools" | "--disallowed-tools"
                | "--disallowedTools" => {
                    let mut raw = value()?;
                    while it
                        .peek()
                        .is_some_and(|next| !next.starts_with('-') && tool_token(next))
                    {
                        let next = it.next().expect("peeked argument");
                        raw.push(' ');
                        raw.push_str(next);
                    }
                    let names = raw
                        .split([',', ' '])
                        .filter(|s| !s.is_empty())
                        .flat_map(expand_tool)
                        .collect::<Vec<_>>();
                    ensure!(
                        !names.is_empty()
                            && names
                                .iter()
                                .all(|s| s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')),
                        "工具列表需要使用完整的工具名称"
                    );
                    if a.starts_with("--allow") {
                        o.permissions.allow.extend(names)
                    } else {
                        o.permissions.deny.extend(names)
                    }
                }
                "--output-format" => o.format = value()?,
                "--stdio" => o.stdio = true,
                "-p" | "--print" => o.one_shot = true,
                "--" => {
                    words.extend(it);
                    break;
                }
                v if v.starts_with('-') => bail!("未知参数 {v}"),
                _ => words.push(a),
            }
        }
        ensure!(
            matches!(o.format.as_str(), "text" | "json" | "stream-json"),
            "输出格式不受支持"
        );
        ensure!(
            (1..=80).contains(&o.turns)
                && o.points.is_none_or(|n| (0.000001..=1_000_000.).contains(&n)
                    && (n * 1_000_000.).round() / 1_000_000. == n),
            "调用上限无效"
        );
        o.text = words
            .into_iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        ensure!(
            !o.stream_input || o.format == "stream-json" && o.text.is_empty(),
            "流式输入需要 --output-format stream-json 且不接受额外命令行问题"
        );
        ensure!(
            !o.fork || o.resume.is_some(),
            "--fork-session 需要 --resume 或 --continue"
        );
        ensure!(
            o.session_id.is_none() || o.resume.is_none(),
            "--session-id 不能与 --resume 或 --continue 同时使用"
        );
        Ok(o)
    }
}
fn parse_mode(s: &str) -> Result<Mode> {
    Ok(match s {
        "ask" => Mode::Ask,
        "plan" => Mode::Plan,
        "agent" | "edits" => Mode::Agent,
        _ => bail!("模式应为 ask、edits、plan 或 agent"),
    })
}
fn resolve<'a>(models: &'a [Model], key: &str) -> Result<&'a Model> {
    if let Some(model) = models.iter().find(|m| m.id == key) {
        return Ok(model);
    }
    let alias = key.trim().to_ascii_lowercase();
    ensure!(!alias.is_empty(), "模型不可用，请使用 models 查看列表");
    let matches = |m: &&Model| {
        let id = m.id.to_ascii_lowercase();
        let name = m.name.to_ascii_lowercase();
        match alias.as_str() {
            "sonnet" | "claude" => id.contains("claude") || name.contains("claude"),
            "opus" => id.contains("opus") || name.contains("opus"),
            "haiku" => id.contains("haiku") || name.contains("haiku"),
            "gemini" => id.contains("gemini") || name.contains("gemini"),
            "gpt" => id.starts_with("gpt") || id.contains("/gpt") || name.starts_with("gpt"),
            _ => false,
        }
    };
    models
        .iter()
        .find(matches)
        .context("模型不可用，请使用 models 查看列表")
}
fn level(m: &Model, effort: &str) -> Result<Option<String>> {
    if matches!(effort, "default" | "auto" | "") {
        return Ok(None);
    }
    ensure!(m.efforts.iter().any(|e| e == effort), "该模型不支持此强度");
    Ok(Some(effort.to_owned()))
}
fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("KinoWeft · {}", clean(&e.to_string()));
            std::process::ExitCode::FAILURE
        }
    }
}
fn run() -> Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let help_requested = args
        .iter()
        .any(|x| x == "--help" || x == "-h" || x == "help");
    let version_requested = args.iter().any(|x| x == "--version" || x == "-v");
    // Claude accepts a prompt directly after the executable. Preserve that
    // entry point while retaining explicit KinoWeft account commands.
    let auth_command = args.first().is_some_and(|v| v == "auth");
    let option_entry = args.first().is_some_and(|v| v.starts_with('-'));
    let command = if auth_command {
        args.get(1).map(String::as_str).unwrap_or("auth")
    } else {
        args.first().map(String::as_str).unwrap_or("chat")
    };
    let direct_prompt = !args.is_empty() && !args[0].starts_with('-') && !known_command(command);
    let command = if direct_prompt || option_entry {
        "chat"
    } else {
        command
    };
    if help_requested {
        println!("{HELP}");
        return Ok(());
    }
    if version_requested {
        let version = option_env!("KINOWEFT_RELEASE").unwrap_or(env!("CARGO_PKG_VERSION"));
        println!("kw {version} · KW1 · stdio/1");
        return Ok(());
    }
    let tail = if auth_command {
        args.get(2..).unwrap_or_default()
    } else if direct_prompt || option_entry {
        &args[..]
    } else {
        args.get(1..).unwrap_or_default()
    };
    if command == "auth-bridge" && tail == ["--stdio"] {
        return terminal_auth::run();
    }
    if command == "serve" {
        let o = Options::parse(tail)?;
        ensure!(
            o.stdio && tail.iter().any(|s| s == "--workspace") && o.text.is_empty(),
            "请指定 --stdio 和 --workspace"
        );
        return bridge::serve(&o.workspace, o.mode.as_deref().unwrap_or("ask"));
    }
    let dir = data_dir()?;
    ensure!(command != "gateway", "未知命令");
    let gateway = Gateway::new(ORIGIN)?;
    let key = gateway.vault_key("terminal");
    let slot = dir.join(format!("device-{}.json", kinoweft_ai::api::hash(&key)));
    let path = slot.clone();
    let failed = Arc::new(AtomicBool::new(false));
    let failed2 = failed.clone();
    let save: SaveCredential = Arc::new(move |data| {
        let result = match data {
            Some(bytes) => persist(&path, &bytes),
            None if path.exists() => fs::remove_file(&path).map_err(Into::into),
            None => Ok(()),
        };
        if result.is_err() {
            failed2.store(true, Ordering::Release);
            eprintln!("无法安全保存设备登录信息，请检查用户目录权限")
        }
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let active = Arc::new(Mutex::new(None::<(Client, String)>));
    let stop = cancel.clone();
    let request = active.clone();
    ctrlc::set_handler(move || {
        stop.store(true, Ordering::Release);
        let current = request.lock().unwrap().take();
        if let Some((client, id)) = current {
            let _ = client.cancel(&id);
        }
    })?;
    if command == "doctor" {
        return doctor(&std::env::current_dir()?, &slot);
    }
    if command == "mcp" {
        return mcp_list(&std::env::current_dir()?);
    }
    if command == "login" {
        ensure!(tail.is_empty() || tail == ["--no-open"], "登录参数无效");
        let expected = terminal_auth::identity(&gateway, &slot)?;
        let (tx, rx) = std::sync::mpsc::channel();
        let staged = Arc::new(Mutex::new(None));
        let draft = staged.clone();
        let client = gateway.sign_in_with_code(
            |url, manual| {
                let explicit = tail.iter().any(|x| x == "--no-open");
                let opened = !explicit && open(&url).is_ok();
                if opened {
                    eprintln!("请在浏览器完成设备授权。按 Ctrl+C 取消。")
                }
                if manual.starts_with("https://") && (!opened || io::stdin().is_terminal()) {
                    eprintln!("如未自动返回，请在浏览器打开下方链接并粘贴一次性授权码。\n{manual}");
                    std::thread::spawn(move || {
                        let mut bytes = Vec::new();
                        let _ = std::io::BufRead::read_until(
                            &mut io::BufReader::new(io::stdin().take(128)),
                            b'\n',
                            &mut bytes,
                        );
                        let _ = tx.send(String::from_utf8(bytes).unwrap_or_default());
                    });
                } else if !opened {
                    eprintln!("当前开发环境需要打开浏览器，请在编辑器中登录。");
                    cancel.store(true, Ordering::Release);
                }
            },
            Some(&rx),
            &cancel,
            Arc::new(move |next| *draft.lock().unwrap() = next),
        )?;
        let result = (|| -> Result<()> {
            let profile = client.profile()?;
            ensure!(!cancel.load(Ordering::Acquire), "已取消登录");
            let bytes = staged.lock().unwrap().take().context("未收到登录信息")?;
            terminal_auth::adopt(&gateway, &slot, expected, &bytes)?;
            println!("已登录 {}", profile.user.email);
            Ok(())
        })();
        if result.is_err() {
            let _ = client.logout();
        }
        return result;
    }
    let client = gateway
        .restore(&read_credential(&slot)?, save)?
        .with_shared_file(slot);
    if command == "logout" {
        let login = client.profile();
        let result = client.logout();
        result?;
        if login.is_err() {
            eprintln!("本机凭据已删除，请在账户页面核对服务器会话")
        }
        return Ok(());
    }
    if matches!(command, "account" | "checkin" | "usage") {
        return account(&client, command);
    }
    if command == "models" {
        list(&client.models()?);
        return Ok(());
    }
    let mut o = Options::parse(if matches!(command, "chat" | "history") {
        tail
    } else {
        &args
    })?;
    ensure!(
        !o.no_session_persistence || (o.one_shot && o.resume.is_none() && !o.fork),
        "--no-session-persistence 只适用于新的 --print 会话"
    );
    match o.permission_mode.as_deref() {
        Some("acceptEdits") => o.permissions.edits = true,
        Some("auto") => {
            o.permissions.read = true;
            o.permissions.edits = true;
        }
        Some("dontAsk") => {
            o.permissions.read = false;
            o.permissions.edits = false;
        }
        Some("plan") => o.mode = Some("plan".into()),
        Some("manual") | None => {}
        Some(_) => unreachable!("permission mode validated during parsing"),
    }
    if let Some(raw) = &o.tools {
        if raw == "default" {
            o.permissions.tool_filter = None;
        } else {
            o.permissions.tool_filter = Some(
                raw.split([',', ' '])
                    .filter(|s| !s.is_empty())
                    .flat_map(expand_tool)
                    .collect(),
            );
        }
    }
    if o.mode.as_deref() == Some("edits") {
        o.permissions.edits = true;
        o.mode = Some("agent".into());
    }
    // Interactive sessions read files by default, except Claude's dontAsk mode.
    if io::stdin().is_terminal()
        && !o.one_shot
        && !matches!(o.permission_mode.as_deref(), Some("dontAsk"))
    {
        o.permissions.read = true;
    }
    let mut policy = WorkspacePolicy::ask(&o.workspace)?;
    policy.allow_network = true;
    let user = client.profile()?.user;
    let history_root;
    let _transient_history;
    if o.no_session_persistence {
        let temp = tempfile::tempdir().context("无法创建临时会话目录")?;
        history_root = temp.path().to_path_buf();
        _transient_history = Some(temp);
    } else {
        history_root = dir.clone();
        _transient_history = None;
    }
    let history = History::new(
        &history_root,
        &format!("{}/{}", gateway.origin(), user.id),
        &policy.root.to_string_lossy(),
    );
    if command == "history" {
        return show_history(&history, &o.text);
    }
    let agent = Agent::new(policy);
    let mut models = client.models()?;
    let default = models.first().context("后台尚未启用模型")?.id.clone();
    let mut t = if let Some(id) = o.resume {
        let id = if id.is_empty() {
            history
                .search("", false, 0)?
                .first()
                .context("没有历史会话")?
                .id
                .clone()
        } else {
            id
        };
        history.load(&id)?
    } else {
        let mut thread = Thread::new(&default, Mode::Agent);
        if let Some(id) = &o.session_id {
            thread.id = id.clone();
        }
        thread
    };
    if o.fork {
        t = t.branch(t.entries.len())
    }
    if let Some(name) = o.title {
        ensure!(
            !name.trim().is_empty() && name.chars().count() <= 120,
            "标题应为 1 到 120 个字符"
        );
        t.title = name;
    }
    if o.rules {
        o.permissions.rules(&agent)?
    }
    if let Some(name) = o.role {
        o.permissions.role(&agent, &name)?;
        if o.mode.is_none() {
            t.mode = if name == "implement" {
                Mode::Agent
            } else {
                Mode::Plan
            }
        }
    }
    if let Some(id) = o.model {
        if let Ok(model) = resolve(&models, &id) {
            t.model = model.id.clone();
        } else if let Some(model) = o
            .fallback_models
            .iter()
            .find_map(|fallback| resolve(&models, fallback).ok())
        {
            t.model = model.id.clone();
        } else {
            bail!("模型不可用，请使用 models 查看列表")
        }
    }
    if resolve(&models, &t.model).is_err() {
        for fallback in &o.fallback_models {
            if let Ok(model) = resolve(&models, fallback) {
                t.model = model.id.clone();
                break;
            }
        }
    }
    if let Some(m) = o.mode {
        t.mode = parse_mode(&m)?
    }
    let mut effort = level(
        resolve(&models, &t.model)?,
        o.effort.as_deref().unwrap_or_default(),
    )?;
    let interactive = io::stdin().is_terminal() && !o.stream_input;
    if o.text.is_empty() && !interactive && !o.stream_input {
        io::stdin().take(200001).read_to_string(&mut o.text)?;
    }
    // A positional prompt starts the same persistent workbench as `claude
    // "prompt"`. Only `-p/--print`, piped input, or a machine-readable
    // format should terminate after the first response.
    let single = o.one_shot || !interactive || o.format != "text";
    ensure!(
        o.stream_input || !single || !o.text.trim().is_empty(),
        "请输入问题"
    );
    if !single {
        render_shell_header(
            &agent.policy.root,
            &t.model,
            effort.as_deref().unwrap_or("自动"),
            t.mode,
        );
    }
    let mut input = io::BufReader::new(io::stdin());
    let mut initial_prompt = (!o.text.is_empty()).then(|| std::mem::take(&mut o.text));
    let mut failures = false;
    loop {
        let mut text = if o.stream_input {
            let Some(msg) = next_input(&mut input)? else {
                break;
            };
            if let Some(id) = msg.model {
                let model = resolve(&models, &id)?;
                if model.id != t.model {
                    t.model = model.id.clone();
                    effort = None
                }
            }
            if let Some(e) = msg.effort {
                effort = level(resolve(&models, &t.model)?, &e)?
            }
            msg.text
        } else if let Some(first) = initial_prompt.take() {
            first
        } else if single {
            std::mem::take(&mut o.text)
        } else {
            let Some(s) = prompt(&render_shell_prompt(
                &t.model,
                effort.as_deref().unwrap_or("自动"),
                t.mode,
            ))?
            else {
                break;
            };
            s
        };
        if text.trim().is_empty() {
            continue;
        }
        ensure!(text.len() <= 200000, "输入过长");
        let original = text.clone();
        let (command, arg) = original.split_once(' ').unwrap_or((&original, ""));
        let arg = arg.trim();
        if !single && command == "/command" {
            let (name, params) = arg.split_once(' ').unwrap_or((arg, ""));
            match definition(&agent, "commands", name) {
                Ok(body) => {
                    text = if body.contains("$ARGUMENTS") {
                        body.replace("$ARGUMENTS", params)
                    } else {
                        format!("{body}\n{params}")
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    continue;
                }
            }
        } else if !single && command.starts_with('/') && command != "/undo" {
            match command {
                "/exit" | "/quit" => break,
                "/help" => println!("{HELP}"),
                "/clear" => {
                    t = Thread::new(&t.model, t.mode);
                    effort = None;
                    render_shell_header(&agent.policy.root, &t.model, "自动", t.mode);
                }
                "/permissions" => {
                    println!(
                        "权限模式：{}",
                        o.permission_mode.as_deref().unwrap_or("manual")
                    );
                    println!(
                        "允许工具：{}",
                        if o.permissions.allow.is_empty() {
                            "默认工具集".into()
                        } else {
                            o.permissions.allow.join(", ")
                        }
                    );
                    println!(
                        "拒绝工具：{}",
                        if o.permissions.deny.is_empty() {
                            "无".into()
                        } else {
                            o.permissions.deny.join(", ")
                        }
                    );
                }
                "/model" if arg.is_empty() => {
                    models = client.models()?;
                    list(&models)
                }
                "/model" => {
                    if let Ok(model) = resolve(&models, arg) {
                        t.model = model.id.clone();
                        effort = None
                    } else {
                        eprintln!("未找到此模型")
                    }
                }
                "/effort" if arg.is_empty() => {
                    println!("default {}", resolve(&models, &t.model)?.efforts.join(" "))
                }
                "/effort" => match level(resolve(&models, &t.model)?, arg) {
                    Ok(v) => effort = v,
                    Err(e) => eprintln!("{e}"),
                },
                "/new" => t = Thread::new(&t.model, t.mode),
                "/continue" => {
                    t = history
                        .search("", false, 0)?
                        .first()
                        .context("没有历史会话")
                        .and_then(|summary| history.load(&summary.id))?;
                    effort = None;
                    println!("已继续会话 {}", t.id);
                }
                "/ask" | "/agent" | "/plan" => t.mode = parse_mode(&command[1..])?,
                "/fork" => {
                    t = t.branch(t.entries.len());
                    history.save(&mut t)?
                }
                "/compact" => {
                    t = t.compact()?;
                    history.save(&mut t)?
                }
                "/context" => println!(
                    "{} 条消息 · {} 字节项目指引 · {} 个待发送附件",
                    t.entries.len(),
                    o.permissions.guidance.len(),
                    o.files.len()
                ),
                "/status" => println!(
                    "会话 {}\n工作区 {}\n模型 {}\n思考强度 {}\n模式 {}\n消息 {}",
                    t.id,
                    agent.policy.root.display(),
                    t.model,
                    effort.as_deref().unwrap_or("自动"),
                    t.mode.label(),
                    t.entries.len()
                ),
                "/config" => println!(
                    "权限模式 {}\n工具 {}\n会话持久化 {}\n最大工具轮数 {}\n积分上限 {}",
                    o.permission_mode.as_deref().unwrap_or("manual"),
                    o.tools.as_deref().unwrap_or("default"),
                    if o.no_session_persistence {
                        "关闭"
                    } else {
                        "开启"
                    },
                    o.turns,
                    o.points
                        .map(|n| format!("{n:.6}"))
                        .unwrap_or_else(|| "未设置".into())
                ),
                "/rules" => {
                    let mut next = o.permissions.clone();
                    match next.rules(&agent) {
                        Ok(()) => {
                            o.permissions = next;
                            println!("已加载根目录项目规则")
                        }
                        Err(e) => eprintln!("{e}"),
                    }
                }
                "/file" if !arg.is_empty() => {
                    o.files.push(arg.into());
                    println!("已加入下条消息")
                }
                "/skill" => {
                    match load_skill(&agent, arg).and_then(|body| o.permissions.add(arg, &body)) {
                        Ok(()) => println!("已添加工作区技能"),
                        Err(e) => eprintln!("{e}"),
                    }
                }
                "/history" => show_history(&history, arg)?,
                "/resume" => {
                    let id = if arg.is_empty() {
                        history
                            .search("", false, 0)?
                            .first()
                            .context("没有历史会话")?
                            .id
                            .clone()
                    } else {
                        arg.to_owned()
                    };
                    t = history.load(&id)?;
                    effort = None
                }
                "/usage" | "/checkin" | "/account" => account(&client, &command[1..])?,
                _ => eprintln!("未知命令，请使用 /help"),
            };
            continue;
        }
        cancel.store(false, Ordering::Release);
        let model = resolve(&models, &t.model)?;
        let start = t.entries.len();
        let emit = |event| match event {
            Update::Request(id) => {
                *active.lock().unwrap() = Some((client.clone(), id.clone()));
                if o.format == "stream-json" {
                    println!(
                        "{}",
                        serde_json::json!({"type":"start","id":id,"model":model.id})
                    )
                }
            }
            Update::Delta(delta) => {
                if o.format == "stream-json" {
                    println!("{}", serde_json::json!({"type":"delta","text":delta}))
                } else if o.format == "text" {
                    print!("{}", clean(&delta));
                    let _ = io::stdout().flush();
                }
            }
            Update::Saved(_) => (),
            Update::Approval(preview, tx) => {
                let allow = if matches!(o.permission_mode.as_deref(), Some("dontAsk")) {
                    eprintln!("已拒绝需要交互确认的操作（dontAsk）");
                    false
                } else if interactive {
                    eprintln!("\n{}", clean(&preview));
                    prompt("允许这次操作？[y/N] ")
                        .ok()
                        .flatten()
                        .is_some_and(|s| matches!(s.as_str(), "y" | "yes" | "Y"))
                } else {
                    eprintln!("已拒绝需要交互确认的操作");
                    false
                };
                let _ = tx.send(allow);
            }
        };
        let turn = Turn {
            policy: &o.permissions,
            client: &client,
            history: &history,
            agent: Some(&agent),
            model,
            effort: effort.as_deref(),
            cancel: &cancel,
            emit: &emit,
            max_steps: o.turns,
            max_points: o.points,
        };
        let undo = command == "/undo" && !single;
        let result = if undo {
            turn.undo(&t.id)
        } else {
            let files = std::mem::take(&mut o.files);
            attach(&agent, &text, &files)
                .and_then(|message| turn.send_message(&mut t, message, original, files))
        };
        active.lock().unwrap().take();
        let batch = &t.entries[start..];
        let spent = batch
            .iter()
            .filter_map(|e| e.usage.as_ref())
            .map(|v| v.points)
            .sum::<f64>();
        if let Some(remaining) = &mut o.points {
            // Across interactive and stream-json inputs the budget belongs to the whole process.
            // An interrupted, unmetered response may still settle on the server.
            *remaining = if result.is_err() && !undo {
                0.0
            } else {
                ((*remaining - spent).max(0.0) * 1_000_000.0).round() / 1_000_000.0
            };
        }
        if o.format == "text" {
            println!();
            if single {
                eprintln!("会话 {} · {spent:.6} 分", t.id)
            }
        } else {
            println!(
                "{}",
                serde_json::json!({"type":"result","session_id":t.id,"model":t.model,"points":spent,"ok":result.is_ok(),"text":batch.iter().rev().find(|e|e.message.role=="assistant").map(|e|&e.message.content),"error":result.as_ref().err().map(|e|e.to_string())})
            );
        }
        if single && !o.stream_input {
            return result;
        }
        if let Err(e) = result {
            if o.stream_input {
                failures = true
            } else {
                eprintln!("{}", clean(&e.to_string()))
            }
        }
    }
    ensure!(!failures, "部分消息处理失败");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parses_claude_permission_and_tool_aliases() {
        let options = Options::parse(&args(&[
            "--permission-mode",
            "acceptEdits",
            "--allowed-tools",
            "Read",
            "Edit",
            "--disallowed-tools",
            "Bash",
            "-p",
            "inspect",
        ]))
        .unwrap();
        assert_eq!(options.permission_mode.as_deref(), Some("acceptEdits"));
        assert!(options.permissions.allow.contains(&"read_file".to_owned()));
        assert!(options.permissions.allow.contains(&"edit_file".to_owned()));
        assert!(options.permissions.deny.contains(&"run_command".to_owned()));
        assert!(options.one_shot);
        assert_eq!(options.text, "inspect");
    }

    #[test]
    fn parses_system_prompt_session_and_tools() {
        let id = uuid::Uuid::new_v4().to_string();
        let options = Options::parse(&args(&[
            "--system-prompt",
            "Use concise answers",
            "--no-session-persistence",
            "--session-id",
            &id,
            "--tools",
            "Read",
            "Grep",
            "--fallback-model",
            "gpt-fast,gpt-safe",
            "--print",
            "hello",
        ]))
        .unwrap();
        assert_eq!(
            options.permissions.system_prompt.as_deref(),
            Some("Use concise answers")
        );
        assert!(options.no_session_persistence);
        assert_eq!(options.session_id.as_deref(), Some(id.as_str()));
        assert_eq!(options.tools.as_deref(), Some("Read Grep"));
        assert_eq!(
            options.fallback_models,
            vec!["gpt-fast".to_owned(), "gpt-safe".to_owned()]
        );
    }

    #[test]
    fn model_aliases_resolve_common_claude_names() {
        let models = vec![
            Model {
                id: "claude-3-7-sonnet".into(),
                name: "Claude Sonnet".into(),
                ..Default::default()
            },
            Model {
                id: "gpt-5".into(),
                name: "GPT".into(),
                ..Default::default()
            },
        ];
        assert_eq!(resolve(&models, "sonnet").unwrap().id, "claude-3-7-sonnet");
        assert_eq!(resolve(&models, "gpt").unwrap().id, "gpt-5");
    }
}
