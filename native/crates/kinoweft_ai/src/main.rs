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

const HELP: &str = r#"KinoWeft CLI · 织序
  kinoweft-cli login [--no-open] | logout         浏览器设备授权或退出
  kinoweft-cli models | account | checkin | usage 模型、账户与用量
  kinoweft-cli history [搜索词]                    搜索当前工作区的会话
  kinoweft-cli chat [选项] [问题]                   交互式会话或单次提问
  kinoweft-cli serve --stdio --workspace PATH --mode MODE

选项  --model ID  --effort LEVEL  --mode ask|plan|agent  --workspace PATH
      --resume ID  --continue  -p, --print  --output-format text|json|stream-json
      --max-turns N   --max-points N   --help   --version
      --input-format stream-json    --fork-session   --name 标题
      --agent NAME   --project-rules   --append-system-prompt TEXT   --file PATH
      --allowed-tools LIST   --disallowed-tools LIST   --allow-read   --accept-edits   --hooks

命令  /model  /effort  /ask  /plan  /agent  /new  /history  /resume  /fork  /compact
      /undo  /skill  /command  /rules  /file  /context  /usage  /checkin  /account  /help  /exit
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
#[derive(Default)]
struct Options {
    stream_input: bool,
    role: Option<String>,
    files: Vec<String>,
    fork: bool,
    title: Option<String>,
    rules: bool,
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
        let mut it = args.iter();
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
                "--append-system-prompt" => {
                    o.permissions.add("Operator instructions", &value()?)?
                }
                "--allow-read" => o.permissions.read = true,
                "--accept-edits" => o.permissions.edits = true,
                "--hooks" => o.permissions.hooks = true,
                "--allowed-tools" | "--allowedTools" | "--disallowed-tools"
                | "--disallowedTools" => {
                    let raw = value()?;
                    let names = raw
                        .split([',', ' '])
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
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
        Ok(o)
    }
}
fn parse_mode(s: &str) -> Result<Mode> {
    Ok(match s {
        "ask" => Mode::Ask,
        "plan" => Mode::Plan,
        "agent" => Mode::Agent,
        _ => bail!("模式应为 ask、plan 或 agent"),
    })
}
fn resolve<'a>(models: &'a [Model], key: &str) -> Result<&'a Model> {
    models
        .iter()
        .find(|m| m.id == key)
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
    let command = args.first().map(String::as_str).unwrap_or("chat");
    if matches!(command, "help" | "--help" | "-h")
        || args.get(1).is_some_and(|x| x == "--help" || x == "-h")
    {
        println!("{HELP}");
        return Ok(());
    }
    if matches!(command, "--version" | "-v") {
        let version = option_env!("KINOWEFT_RELEASE").unwrap_or(env!("CARGO_PKG_VERSION"));
        println!("kinoweft-cli {version} · KW1 · stdio/1");
        return Ok(());
    }
    let tail = args.get(1..).unwrap_or_default();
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
    // Non-interactive scripts still explicitly opt in to unattended reads.
    if io::stdin().is_terminal() && !o.one_shot {
        o.permissions.read = true;
    }
    let mut policy = WorkspacePolicy::ask(&o.workspace)?;
    policy.allow_network = true;
    let user = client.profile()?.user;
    let history = History::new(
        &dir,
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
        Thread::new(&default, Mode::Agent)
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
        t.model = id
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
    let single = o.one_shot || !interactive || !o.text.is_empty() || o.format != "text";
    ensure!(
        o.stream_input || !single || !o.text.trim().is_empty(),
        "请输入问题"
    );
    if !single {
        eprintln!(
            "KinoWeft · {} · 输入 /help 查看命令",
            agent.policy.root.display()
        )
    }
    let mut input = io::BufReader::new(io::stdin());
    let mut failures = false;
    loop {
        let mut text = if o.stream_input {
            let Some(msg) = next_input(&mut input)? else {
                break;
            };
            if let Some(id) = msg.model {
                resolve(&models, &id)?;
                if id != t.model {
                    t.model = id;
                    effort = None
                }
            }
            if let Some(e) = msg.effort {
                effort = level(resolve(&models, &t.model)?, &e)?
            }
            msg.text
        } else if single {
            std::mem::take(&mut o.text)
        } else {
            let Some(s) = prompt(&format!(
                "\n{} · {} · {} › ",
                clean(&t.model),
                effort.as_deref().unwrap_or("自动"),
                t.mode.label()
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
                "/model" if arg.is_empty() => {
                    models = client.models()?;
                    list(&models)
                }
                "/model" => {
                    if resolve(&models, arg).is_ok() {
                        t.model = arg.into();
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
                    t = history.load(arg)?;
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
                let allow = if interactive {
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
