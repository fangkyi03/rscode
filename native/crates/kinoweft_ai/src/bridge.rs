//! One isolated CLI subprocess per invocation. The extension owns the account and model transport.
//! A random challenge links a host decision to the immutable local proposal, never to the model's ID.
use crate::coding::{edit_tool, is_read, read_tool, redact};
use crate::{
    agent::{Agent, CommandProposal, Edit, EditKind, WorkspacePolicy, terminate},
    turn::mcp,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use uuid::Uuid;
const LIMIT: u64 = 12_000_000;

fn send(value: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    Ok(out.flush()?)
}
fn frame(input: &mut impl BufRead) -> Result<Value> {
    let mut line = Vec::new();
    let len = input.take(LIMIT + 1).read_until(b'\n', &mut line)?;
    ensure!(
        (1..=LIMIT as usize).contains(&len) && line.last() == Some(&b'\n'),
        "本地请求已断开或过长"
    );
    let v: Value = serde_json::from_slice(&line).context("本地请求格式错误")?;
    ensure!(v["v"] == 1, "不兼容的本地协议版本");
    Ok(v)
}
struct Channel {
    id: String,
    responses: mpsc::Receiver<Value>,
    cancel: Arc<AtomicBool>,
}
impl Channel {
    fn live(&self) -> Result<()> {
        ensure!(!self.cancel.load(Ordering::Acquire), "本地操作已取消");
        Ok(())
    }
    fn confirm(&self, proposal: Value) -> Result<Value> {
        self.live()?;
        let ticket = Uuid::new_v4().to_string();
        send(json!({"v":1,"type":"approval","id":self.id,"ticket":ticket,"proposal":proposal}))?;
        let deadline = Instant::now() + Duration::from_secs(900);
        loop {
            self.live()?;
            ensure!(Instant::now() < deadline, "审批超时，请重试");
            match self.responses.recv_timeout(Duration::from_millis(100)) {
                Ok(v) => {
                    ensure!(
                        v["type"] == "decision" && v["id"] == self.id && v["ticket"] == ticket,
                        "审批与当前请求不匹配"
                    );
                    ensure!(v["approved"] == true, "已拒绝执行");
                    self.live()?;
                    return Ok(v);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(_) => bail!("编辑器已断开"),
            }
        }
    }
    fn run(&self, agent: &Agent, mode: &str, req: &Value) -> Result<Value> {
        let name = req["name"].as_str().context("缺少工具名")?;
        let a = &req["arguments"];
        ensure!(a.is_object(), "工具参数无效");
        let arg = |k: &str| a[k].as_str().context("工具参数无效");
        let reading = is_read(name);
        ensure!(
            matches!(mode, "agent" | "edits") || mode == "plan" && reading,
            "当前模式不允许此工具"
        );
        let path = || -> Result<&str> {
            let path = arg("path")?;
            ensure!(
                !path.is_empty() && path.len() <= 4096 && !Path::new(path).is_absolute(),
                "请使用工作区相对路径"
            );
            agent.policy.contains(Path::new(path))?;
            Ok(path)
        };
        if reading {
            self.confirm(json!({"kind":"read"}))?;
            let text = read_tool(agent, name, a, &self.cancel)?;
            self.live()?;
            return Ok(json!({"result":redact(&truncate(&text,64000))}));
        }
        match name {
            "write_file" | "edit_file" | "edit_notebook" | "delete_file" | "restore" => {
                let path = path()?;
                let file = Path::new(path);
                let before = agent.snapshot(file)?;
                let mut after = match name {
                    "restore" => {
                        ensure!(
                            req["type"] == "restore"
                                && a.get("expected").is_some()
                                && json!(before) == a["expected"],
                            "文件内容已变化，无法撤销"
                        );
                        serde_json::from_value::<Option<String>>(
                            a.get("value").context("缺少还原内容")?.clone(),
                        )?
                    }
                    _ => edit_tool(name, path, before.as_deref(), a)?,
                };
                ensure!(before != after, "文件不存在或内容未变化");
                let kind = if before.is_none() {
                    EditKind::Create
                } else if after.is_none() {
                    EditKind::Delete
                } else {
                    EditKind::Replace
                };
                let edit = Edit {
                    path: file.into(),
                    before: before.clone(),
                    after: after.clone(),
                    kind,
                };
                let mut patch = agent.propose_edit(vec![edit], name)?;
                let original_mode = patch.modes[0];
                if name == "restore"
                    && let Some(mode) = a["mode"].as_u64()
                {
                    ensure!(
                        mode <= 0o777 && (before.is_none() || original_mode == Some(mode as u32)),
                        "文件权限已变化，无法撤销"
                    );
                    patch.modes[0] = Some(mode as u32);
                }
                let reply=self.confirm(json!({"kind":if name=="restore"{"restore"}else{"edit"},"path":path,"before":before,"after":after,"mode":original_mode}))?;
                // Only the host may supply a partially accepted diff. Retain the original base snapshot and mode.
                if let Some(partial) = reply.get("partial").and_then(Value::as_str) {
                    ensure!(
                        before.is_some()
                            && after.is_some()
                            && !matches!(name, "restore" | "edit_notebook")
                            && Some(partial) != before.as_deref(),
                        "部分审批内容无效"
                    );
                    after = Some(partial.to_owned());
                    patch.edits[0].after = after;
                }
                self.live()?;
                agent.apply(&patch, true)?;
                Ok(json!({"result":format!("已更新 {path}")}))
            }
            "run_command" | "mcp" | "plugin" => {
                let mut config = if name == "run_command" {
                    a.clone()
                } else {
                    let server = arg("server")?;
                    let cfg: Value = serde_json::from_str(&agent.read(".kinoweft/tools.json")?)?;
                    ensure!(a["input"].is_object(), "外部工具输入必须为对象");
                    if name == "mcp" && cfg.get("mcp").is_none() {
                        cfg["mcpServers"][server].clone()
                    } else {
                        cfg[name][server].clone()
                    }
                };
                let mut args = if let Some(argv) = config.get_mut("args") {
                    serde_json::from_value::<Vec<String>>(argv.take())?
                } else {
                    vec![]
                };
                if name == "plugin" {
                    args.push(a["input"].to_string())
                }
                let program = config["program"]
                    .as_str()
                    .or_else(|| config["command"].as_str())
                    .context("请先配置有效的工具")?;
                let p = agent.propose_command(program, args, name)?;
                let background = name == "run_command" && a["background"] == true;
                self.confirm(json!({"kind":"command","program":p.program,"args":p.args,"background":background}))?;
                if name == "mcp" {
                    let result = mcp(agent, &p, arg("tool")?, &a["input"], &self.cancel)?;
                    // Keep the list valid JSON even for servers with large input schemas.
                    if arg("tool")? == "tools/list" {
                        return Ok(json!({"result":redact(&result)}));
                    }
                    return Ok(json!({"result":redact(&truncate(&result,64000))}));
                }
                self.process(agent, &p, background)
            }
            _ => bail!("本地 CLI 未声明此工具"),
        }
    }
    fn process(
        &self,
        agent: &Agent,
        proposal: &CommandProposal,
        background: bool,
    ) -> Result<Value> {
        self.live()?;
        let mut child = agent
            .command(proposal)
            .spawn()
            .context("无法启动本地命令")?;
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(16);
        for mut stream in [
            Box::new(child.stdout.take().unwrap()) as Box<dyn Read + Send>,
            Box::new(child.stderr.take().unwrap()),
        ] {
            let tx = tx.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let result = (|| -> Result<Value> {
            send(json!({"v":1,"type":"started","id":self.id}))?;
            let mut timeout = Duration::from_secs(if background { 1800 } else { 120 });
            let start = Instant::now();
            let mut output = Vec::new();
            let mut total_bytes = 0_u64;
            let mut changed = false;
            let mut last_emit = start;
            let mut status = None;
            loop {
                self.live()?;
                if let Ok(message) = self.responses.try_recv() {
                    ensure!(
                        message["type"] == "background" && message["id"] == self.id,
                        "本地命令消息无效"
                    );
                    timeout = Duration::from_secs(1800);
                }
                ensure!(start.elapsed() < timeout, "本地命令已超时");
                if status.is_none() {
                    status = child.try_wait()?.map(|code| (code, Instant::now()))
                }
                let mut drained = false;
                match rx.recv_timeout(Duration::from_millis(35)) {
                    Ok(chunk) => {
                        total_bytes += chunk.len() as u64;
                        output.extend(chunk);
                        if output.len() > 65536 {
                            output.drain(..output.len() - 65536);
                        }
                        changed = true;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        drained = true;
                        if status.is_none() {
                            std::thread::sleep(Duration::from_millis(20));
                        }
                    }
                    Err(_) => (),
                }
                if changed && last_emit.elapsed() >= Duration::from_millis(130) {
                    let tail = &output[output.len().saturating_sub(16000)..];
                    send(
                        json!({"v":1,"type":"output","id":self.id,"totalBytes":total_bytes,"truncated":total_bytes > tail.len() as u64,"tail":redact(&String::from_utf8_lossy(tail))}),
                    )?;
                    changed = false;
                    last_emit = Instant::now();
                }
                if let Some((code, time)) = status
                    && (drained || time.elapsed() > Duration::from_millis(400))
                {
                    return Ok(
                        json!({"totalBytes":total_bytes,"truncated":total_bytes > output.len() as u64,"result":redact(&String::from_utf8_lossy(&output)),"exit":code.code(),"success":code.success()}),
                    );
                }
            }
        })();
        terminate(&mut child);
        result
    }
}
fn truncate(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    format!(
        "{}\n[结果过长，请缩小范围]",
        &text[..text.floor_char_boundary(limit)]
    )
}

pub fn serve(root: &Path, mode: &str) -> Result<()> {
    let mut policy = WorkspacePolicy::ask(root)?;
    // A process is never a sandbox. Its exact argv is confirmed by the user, including for network tools.
    policy.allow_network = true;
    let agent = Agent::new(policy);
    let req = frame(&mut io::stdin().lock())?;
    ensure!(
        req["type"] == "invoke" || req["type"] == "restore",
        "缺少调用请求"
    );
    let id = req["id"].as_str().context("缺少请求 ID")?.to_owned();
    ensure!(!id.is_empty() && id.len() <= 128, "请求 ID 无效");
    let cancel = Arc::new(AtomicBool::new(false));
    let stop = cancel.clone();
    ctrlc::set_handler(move || stop.store(true, Ordering::Release))?;
    let (tx, responses) = mpsc::sync_channel(1);
    let stop = cancel.clone();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        while let Ok(msg) = frame(&mut stdin) {
            if msg["type"] == "cancel" || tx.try_send(msg).is_err() {
                break;
            }
        }
        stop.store(true, Ordering::Release);
    });
    let channel = Channel {
        id: id.clone(),
        responses,
        cancel,
    };
    match channel.run(&agent, mode, &req) {
        Ok(result) => send(json!({"v":1,"type":"result","id":id,"data":result})),
        Err(e) => send(json!({"v":1,"type":"error","id":id,"message":e.to_string()})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_missing_terminator_and_unknown_versions() {
        for invalid in ["", "{}\n", "{\"v\":1}", "{\"v\":0}\n"] {
            assert!(frame(&mut invalid.as_bytes()).is_err());
        }
        let mut messages = b"{\"v\":1,\"id\":1}\n{\"v\":1,\"id\":2}\n".as_slice();
        assert_eq!(frame(&mut messages).unwrap()["id"], 1);
        assert_eq!(frame(&mut messages).unwrap()["id"], 2);
    }
    #[test]
    fn cancelled_channel_and_plan_never_reach_edit_approval() {
        let tmp = tempfile::tempdir().unwrap();
        let agent = Agent::new(WorkspacePolicy::ask(tmp.path()).unwrap());
        let (_tx, rx) = mpsc::channel();
        let ch = Channel {
            id: "test".into(),
            cancel: Arc::new(AtomicBool::new(false)),
            responses: rx,
        };
        let req = json!({"name":"write_file","arguments":{"path":"example","content":"blocked"}});
        assert!(ch.run(&agent, "plan", &req).is_err());
        ch.cancel.store(true, Ordering::Release);
        assert!(ch.run(&agent, "agent", &req).is_err());
        assert!(!tmp.path().join("example").exists());
        assert!(truncate("文档", 4).starts_with("文\n"));
    }
}
