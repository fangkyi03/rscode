//! Explicit local coding tools. Every effect is represented as a proposal and
//! stays unapplied until the caller approves it. The workspace root is fixed per
//! Agent instance. Reads are bounded, symlinks are rejected, and shell strings are
//! never interpreted by a shell.

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

const MAX_READ: usize = 2 * 1024 * 1024;
const MAX_PATCH: usize = 8 * 1024 * 1024;
const MAX_OUTPUT: usize = 512 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspacePolicy {
    pub root: PathBuf,
    pub allow_network: bool,
}

impl WorkspacePolicy {
    pub fn ask(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        let root = fs::canonicalize(root).context("工作区路径无效")?;
        ensure!(root.is_dir(), "工作区不是文件夹");
        Ok(Self {
            root,
            allow_network: false,
        })
    }
    pub fn contains(&self, path: &Path) -> Result<PathBuf> {
        ensure!(
            !path
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir)),
            "不能使用上级目录"
        );
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.root.join(path)
        };
        let normalized = normalize(&candidate);
        ensure!(normalized.starts_with(&self.root), "路径超出当前工作区");
        let relative = normalized.strip_prefix(&self.root)?;
        ensure!(
            !relative
                .components()
                .any(|part| excluded(&part.as_os_str().to_string_lossy())),
            "已排除敏感文件或生成目录"
        );
        for ancestor in normalized
            .ancestors()
            .take_while(|p| p.starts_with(&self.root))
        {
            match fs::symlink_metadata(ancestor) {
                Ok(m) => {
                    ensure!(
                        !m.file_type().is_symlink() && (m.is_dir() || m.is_file()),
                        "不支持符号链接或特殊文件"
                    );
                    let resolved = ancestor.canonicalize()?;
                    ensure!(
                        resolved == ancestor && resolved.starts_with(&self.root),
                        "路径含链接或大小写不符"
                    );
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        ensure!(m.is_dir() || m.nlink() == 1, "不支持硬链接");
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(normalized)
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum EditKind {
    Replace,
    Create,
    Delete,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Edit {
    pub path: PathBuf,
    pub kind: EditKind,
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Patch {
    pub id: String,
    pub reason: String,
    pub edits: Vec<Edit>,
    #[serde(default)]
    pub(crate) modes: Vec<Option<u32>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Checkpoint {
    pub id: String,
    pub patch: Patch,
    pub applied: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommandProposal {
    pub id: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommandResult {
    pub id: String,
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[derive(Clone)]
pub struct Agent {
    pub policy: WorkspacePolicy,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

impl Agent {
    pub fn new(policy: WorkspacePolicy) -> Self {
        Self {
            policy,
            next_id: Arc::new(std::sync::atomic::AtomicU64::new(1)),
        }
    }
    fn id(&self, prefix: &str) -> String {
        format!(
            "{prefix}-{}",
            self.next_id
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        )
    }

    pub fn read(&self, path: impl AsRef<Path>) -> Result<String> {
        let bytes = self.bytes(path, MAX_READ)?;
        ensure!(!bytes.contains(&0), "不支持二进制文件");
        String::from_utf8(bytes).context("文件不是 UTF-8 文本")
    }
    pub(crate) fn bytes(&self, path: impl AsRef<Path>, limit: usize) -> Result<Vec<u8>> {
        let path = self.policy.contains(path.as_ref())?;
        let mut bytes = Vec::new();
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(
                rustix::fs::OFlags::NOFOLLOW.bits() as i32
                    | rustix::fs::OFlags::NONBLOCK.bits() as i32,
            );
        }
        let file = opts.open(&path)?;
        let metadata = file.metadata()?;
        ensure!(metadata.is_file(), "仅支持普通文件");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(metadata.nlink() == 1, "不支持硬链接");
        }
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= limit, "文件超出读取上限");
        Ok(bytes)
    }

    pub fn list(&self, path: impl AsRef<Path>, depth: usize) -> Result<Vec<PathBuf>> {
        self.list_cancellable(path, depth, &Default::default())
    }
    pub(crate) fn list_cancellable(
        &self,
        path: impl AsRef<Path>,
        depth: usize,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<PathBuf>> {
        let root = self.policy.contains(path.as_ref())?;
        ensure!(depth <= 12, "目录深度过大");
        let mut result = vec![];
        let mut stack = vec![(root, 0)];
        while let Some((dir, level)) = stack.pop() {
            if level > depth {
                continue;
            }
            let mut entries = Vec::new();
            for item in fs::read_dir(self.policy.contains(&dir)?)? {
                ensure!(!cancel.load(std::sync::atomic::Ordering::Acquire), "已停止");
                ensure!(entries.len() < 25000, "目录包含太多项目，请缩小范围");
                entries.push(item?);
            }
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let path = entry.path();
                if entry.file_type()?.is_symlink()
                    || generated(&path)
                    || self.policy.contains(&path).is_err()
                {
                    continue;
                }
                result.push(
                    path.strip_prefix(&self.policy.root)
                        .unwrap_or(&path)
                        .to_owned(),
                );
                if entry.file_type()?.is_dir() {
                    stack.push((path, level + 1));
                }
                ensure!(result.len() < 25_000, "目录包含太多项目，请缩小范围");
            }
        }
        Ok(result)
    }

    pub fn search(
        &self,
        query: &str,
        path: impl AsRef<Path>,
    ) -> Result<Vec<(PathBuf, usize, String)>> {
        self.search_cancellable(query, path, &Default::default())
    }
    pub(crate) fn search_cancellable(
        &self,
        query: &str,
        path: impl AsRef<Path>,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<(PathBuf, usize, String)>> {
        ensure!(!query.is_empty() && query.len() <= 256, "搜索词无效");
        let root = self.policy.contains(path.as_ref())?;
        let mut results = Vec::new();
        let mut pending = vec![root];
        let mut visited = 0;
        let mut bytes = 0;
        while let Some(dir) = pending.pop() {
            for entry in fs::read_dir(self.policy.contains(&dir)?)? {
                ensure!(!cancel.load(std::sync::atomic::Ordering::Acquire), "已停止");
                let entry = entry?;
                visited += 1;
                ensure!(
                    visited <= 25_000 && bytes <= 64 * 1024 * 1024,
                    "搜索范围过大，请缩小目录"
                );
                let path = entry.path();
                let kind = entry.file_type()?;
                if kind.is_symlink() {
                    continue;
                }
                if kind.is_dir() {
                    if !generated(&path) {
                        pending.push(path);
                    }
                    continue;
                }
                let Ok(text) = self.read(&path) else { continue };
                bytes += text.len();
                if text.len() > MAX_READ {
                    continue;
                }
                for (line, content) in text.lines().enumerate() {
                    if content.contains(query) {
                        results.push((
                            path.strip_prefix(&self.policy.root)
                                .unwrap_or(&path)
                                .to_owned(),
                            line + 1,
                            content.chars().take(512).collect(),
                        ));
                        ensure!(results.len() < 2_000, "结果过多，请缩小搜索");
                    }
                }
            }
        }
        Ok(results)
    }

    pub fn propose_edit(&self, edits: Vec<Edit>, reason: impl Into<String>) -> Result<Patch> {
        ensure!(!edits.is_empty() && edits.len() <= 500, "编辑数量无效");
        let mut paths = BTreeSet::new();
        for edit in &edits {
            let path = self.policy.contains(&edit.path)?;
            ensure!(paths.insert(path.clone()), "同一个文件只能有一个编辑");
            match (&edit.kind, &edit.before, &edit.after) {
                (EditKind::Create, None, Some(after)) => {
                    ensure!(after.len() <= MAX_READ, "新文件过大")
                }
                (EditKind::Delete, Some(before), None) => {
                    ensure!(before.len() <= MAX_READ, "删除文件过大")
                }
                (EditKind::Replace, Some(before), Some(after)) => ensure!(
                    before.len() <= MAX_READ && after.len() <= MAX_READ,
                    "编辑过大"
                ),
                _ => bail!("编辑载荷不完整"),
            }
            let actual = self.snapshot(&path)?;
            ensure!(
                actual == edit.before,
                "{} 在生成 diff 后已发生变化",
                path.display()
            );
        }
        let patch = Patch {
            id: self.id("edit"),
            reason: reason.into(),
            modes: edits
                .iter()
                .map(|edit| self.mode(&edit.path))
                .collect::<Result<_>>()?,
            edits,
        };
        ensure!(
            serde_json::to_vec(&patch)?.len() <= MAX_PATCH,
            "编辑提案过大"
        );
        Ok(patch)
    }

    pub fn snapshot(&self, path: &Path) -> Result<Option<String>> {
        let path = self.policy.contains(path)?;
        if path.try_exists()? {
            Ok(Some(self.read(path)?))
        } else {
            Ok(None)
        }
    }
    pub(crate) fn mode(&self, path: &Path) -> Result<Option<u32>> {
        let path = self.policy.contains(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if path.try_exists()? {
                return Ok(Some(fs::metadata(path)?.permissions().mode() & 0o777));
            }
        }
        #[cfg(not(unix))]
        let _ = path;
        Ok(None)
    }
    pub(crate) fn matches_patch(&self, patch: &Patch, after: bool) -> Result<bool> {
        ensure!(!patch.edits.is_empty(), "检查点无效");
        for (i, e) in patch.edits.iter().enumerate() {
            let expected = if after { &e.after } else { &e.before };
            if &self.snapshot(&e.path)? != expected {
                return Ok(false);
            }
            if expected.is_some()
                && let Some(Some(mode)) = patch.modes.get(i)
                && self.mode(&e.path)? != Some(*mode)
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn write(&self, edit: &Edit, reverse: bool, mode: Option<u32>) -> Result<()> {
        let path = self.policy.contains(&edit.path)?;
        let (expected, value) = if reverse {
            (&edit.after, &edit.before)
        } else {
            (&edit.before, &edit.after)
        };
        ensure!(&self.snapshot(&path)? == expected, "文件已变化，已停止");
        if expected.is_some() && mode.is_some() {
            ensure!(self.mode(&path)? == mode, "文件权限已变化，已停止");
        }
        if let Some(text) = value {
            let parent = path.parent().context("路径无效")?;
            fs::create_dir_all(parent)?;
            self.policy.contains(parent)?;
            let mut file = tempfile::NamedTempFile::new_in(parent)?;
            file.write_all(text.as_bytes())?;
            file.as_file().sync_all()?;
            ensure!(&self.snapshot(&path)? == expected, "文件已变化，已停止");
            if expected.is_some() {
                file.as_file()
                    .set_permissions(fs::metadata(&path)?.permissions())?;
                file.persist(path)?;
            } else {
                #[cfg(unix)]
                if let Some(mode) = mode {
                    use std::os::unix::fs::PermissionsExt;
                    file.as_file()
                        .set_permissions(fs::Permissions::from_mode(mode & 0o777))?;
                }
                file.persist_noclobber(path)?;
            }
        } else {
            fs::remove_file(path)?;
        }
        Ok(())
    }
    fn change(&self, patch: &Patch, reverse: bool) -> Result<()> {
        ensure!(
            self.matches_patch(patch, reverse)?,
            "文件内容或权限已变化，已停止"
        );
        let mode = |i: usize| patch.modes.get(i).copied().flatten();
        for (i, e) in patch.edits.iter().enumerate() {
            if let Err(err) = self.write(e, reverse, mode(i)) {
                for (j, old) in patch.edits[..i].iter().enumerate().rev() {
                    self.write(old, !reverse, mode(j))
                        .context("部分文件未能恢复")?;
                }
                return Err(err);
            }
        }
        Ok(())
    }
    pub fn apply(&self, patch: &Patch, approved: bool) -> Result<Checkpoint> {
        ensure!(approved, "编辑需要审批");
        self.propose_edit(patch.edits.clone(), &patch.reason)?;
        self.change(patch, false)?;
        Ok(Checkpoint {
            id: self.id("checkpoint"),
            patch: patch.clone(),
            applied: true,
        })
    }
    pub fn rollback(&self, checkpoint: &Checkpoint, approved: bool) -> Result<()> {
        ensure!(approved && checkpoint.applied, "回滚需要审批及有效检查点");
        self.change(&checkpoint.patch, true)
    }

    pub fn propose_command(
        &self,
        program: impl Into<String>,
        args: Vec<String>,
        reason: impl Into<String>,
    ) -> Result<CommandProposal> {
        let program = program.into();
        ensure!(
            !program.trim().is_empty()
                && !program.chars().any(char::is_control)
                && program.len() <= 1024
                && (Path::new(&program).is_absolute() || !program.contains(['/', '\\'])),
            "请选择 PATH 中的命令或绝对路径"
        );
        ensure!(
            args.len() <= 128
                && args
                    .iter()
                    .all(|arg| arg.len() <= 65_536 && !arg.contains('\0')),
            "命令参数无效"
        );
        ensure!(
            ![
                "sudo", "su", "doas", "curl", "wget", "ssh", "scp", "git", "security", "openssl",
                "nc", "netcat"
            ]
            .contains(&program.as_str())
                || (program == "git" && git_read_only(&args))
                || self.policy.allow_network,
            "该命令需要工作区网络授权"
        );
        Ok(CommandProposal {
            id: self.id("command"),
            program,
            args,
            cwd: self.policy.root.clone(),
            reason: reason.into(),
        })
    }

    pub fn run(
        &self,
        proposal: &CommandProposal,
        approved: bool,
        timeout: Duration,
    ) -> Result<CommandResult> {
        self.run_cancellable(
            proposal,
            approved,
            timeout,
            &std::sync::atomic::AtomicBool::new(false),
        )
    }
    pub fn run_cancellable(
        &self,
        proposal: &CommandProposal,
        approved: bool,
        timeout: Duration,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<CommandResult> {
        ensure!(approved, "命令需要审批");
        ensure!(
            proposal.cwd == self.policy.root,
            "命令工作目录不在当前工作区"
        );
        self.propose_command(&proposal.program, proposal.args.clone(), &proposal.reason)?;
        ensure!(!cancel.load(std::sync::atomic::Ordering::Acquire), "已停止");
        let mut command = self.command(proposal);
        let mut child = command
            .spawn()
            .with_context(|| format!("无法启动 {}", proposal.program))?;
        let stdout = drain(child.stdout.take().unwrap());
        let stderr = drain(child.stderr.take().unwrap());
        let started = std::time::Instant::now();
        let mut timed_out = false;
        while child.try_wait()?.is_none() {
            if cancel.load(std::sync::atomic::Ordering::Acquire) || started.elapsed() >= timeout {
                timed_out = true;
                terminate(&mut child);
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let status = child.wait()?.code();
        let collect = |r: std::sync::mpsc::Receiver<String>| {
            r.recv_timeout(Duration::from_millis(100))
                .unwrap_or_default()
        };
        Ok(CommandResult {
            id: proposal.id.clone(),
            status,
            stdout: collect(stdout),
            stderr: collect(stderr),
            timed_out,
        })
    }
    pub(crate) fn command(&self, p: &CommandProposal) -> Command {
        let mut cmd = Command::new(&p.program);
        if p.program == "git" && git_read_only(&p.args) {
            cmd.args([
                "--no-pager",
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.untrackedCache=false",
                &p.args[0],
            ]);
            if p.args[0] != "status" {
                cmd.args(["--no-ext-diff", "--no-textconv"]);
            }
            cmd.args(&p.args[1..]);
        } else {
            cmd.args(&p.args);
        }
        cmd.current_dir(&self.policy.root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env(
                "HOME",
                std::env::var_os("HOME")
                    .unwrap_or_else(|| self.policy.root.clone().into_os_string()),
            )
            .env("LANG", "C.UTF-8");
        for key in [
            "USER",
            "SHELL",
            "TEMP",
            "TMP",
            "TMPDIR",
            "USERPROFILE",
            "SystemRoot",
            "WINDIR",
            "PATHEXT",
            "APPDATA",
            "LOCALAPPDATA",
        ] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd
    }
}

fn generated(path: &Path) -> bool {
    path.file_name()
        .is_none_or(|s| excluded(&s.to_string_lossy()))
}
fn excluded(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.chars().any(char::is_control)
        || name.contains([':', '\\'])
        || name.ends_with([' ', '.'])
        || matches!(
            name.as_str(),
            ".git"
                | ".hg"
                | ".svn"
                | "node_modules"
                | ".pnpm"
                | "target"
                | "dist"
                | "build"
                | ".next"
                | ".cache"
                | "__pycache__"
                | ".venv"
                | "coverage"
                | ".idea"
                | "vendor"
                | ".ds_store"
                | ".env"
                | ".netrc"
                | ".npmrc"
                | ".pypirc"
                | ".ssh"
                | ".aws"
                | ".gnupg"
                | ".docker"
                | ".kube"
                | ".dev.vars"
                | "credentials"
                | "credentials.json"
                | ".wrangler"
                | ".kinoweft-cli"
        )
        || [".env.", ".dev.vars.", "id_rsa", "id_ed25519", "id_ecdsa"]
            .iter()
            .any(|s| name.starts_with(s))
        || [".p12", ".pfx", ".key", ".pem", ".jks", ".keystore"]
            .iter()
            .any(|s| name.ends_with(s))
}
fn git_read_only(args: &[String]) -> bool {
    matches!(
        args.first().map(String::as_str),
        Some("status" | "diff" | "log")
    ) && args[1..].iter().all(|arg| {
        matches!(
            arg.as_str(),
            "--short"
                | "-s"
                | "--branch"
                | "-b"
                | "--porcelain"
                | "--cached"
                | "--staged"
                | "--stat"
                | "--name-only"
                | "--name-status"
                | "--oneline"
                | "--no-color"
                | "--decorate"
                | "HEAD"
                | "--"
                | "-n"
        ) || arg.trim_start_matches('-').parse::<u16>().is_ok()
    })
}

pub(crate) fn terminate(child: &mut std::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = rustix::process::Pid::from_raw(child.id() as i32) {
        let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}
fn drain(mut stream: impl Read + Send + 'static) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stream
            .by_ref()
            .take(MAX_OUTPUT as u64)
            .read_to_end(&mut buf);
        let _ = std::io::copy(&mut stream, &mut std::io::sink());
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
    });
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edits_are_approved_and_rollback_is_safe() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().canonicalize().unwrap().join("a.txt");
        fs::write(&path, "old").unwrap();
        let agent = Agent::new(WorkspacePolicy::ask(temp.path()).unwrap());
        let patch = agent
            .propose_edit(
                vec![Edit {
                    path: path.clone(),
                    kind: EditKind::Replace,
                    before: Some("old".into()),
                    after: Some("new".into()),
                }],
                "test",
            )
            .unwrap();
        assert!(agent.apply(&patch, false).is_err());
        let checkpoint = agent.apply(&patch, true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        fs::write(&path, "changed").unwrap();
        assert!(agent.rollback(&checkpoint, true).is_err());
        fs::write(&path, "new").unwrap();
        agent.rollback(&checkpoint, true).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "old");
    }
    #[test]
    #[cfg(unix)]
    fn command_environment_and_network_guard() {
        let temp = tempfile::tempdir().unwrap();
        let agent = Agent::new(WorkspacePolicy::ask(temp.path()).unwrap());
        assert!(agent.propose_command("curl", vec![], "net").is_err());
        let p = agent
            .propose_command("printf", vec!["$OPENAI_API_KEY".into()], "test")
            .unwrap();
        let out = agent.run(&p, true, Duration::from_secs(2)).unwrap();
        assert_eq!(out.stdout, "$OPENAI_API_KEY");
    }

    #[test]
    #[cfg(unix)]
    fn timeout_approval_and_containment() {
        let t = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let a = Agent::new(WorkspacePolicy::ask(t.path()).unwrap());
        std::os::unix::fs::symlink(outside.path(), t.path().join("link")).unwrap();
        assert!(a.snapshot(Path::new("link/new")).is_err());
        assert!(a.snapshot(Path::new("../new")).is_err());
        let p = a
            .propose_command("sleep", vec!["20".into()], "test")
            .unwrap();
        assert!(a.run(&p, false, Duration::ZERO).is_err());
        let start = std::time::Instant::now();
        assert!(
            a.run(&p, true, Duration::from_millis(50))
                .unwrap()
                .timed_out
        );
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
