//! Account + workspace history. Branching copies only the chosen transcript prefix.
//! A checkpoint stays with the branch that changed the disk. Credentials, profiles
//! and wallet balances do not belong in the database or in a model request.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::api::{Message, Model, Usage, hash, now};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub enum Mode {
    Ask,
    Plan,
    #[default]
    Agent,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Ask => "问答",
            Self::Plan => "计划",
            Self::Agent => "Agent",
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Entry {
    pub message: Message,
    /// The model at this turn, independent of subsequent picker changes.
    pub model: String,
    pub request_id: String,
    pub created_at: u64,
    pub usage: Option<Usage>,
    #[serde(default)]
    pub labels: Vec<String>,
    /// An interrupted response is readable in history but never replayed as a tool request.
    #[serde(default)]
    pub partial: bool,
    #[serde(default)]
    pub original_prompt: Option<String>,
}

impl Entry {
    pub fn new(message: Message, model: &str, request_id: &str) -> Self {
        Self {
            message,
            model: model.to_owned(),
            request_id: request_id.to_owned(),
            created_at: now(),
            usage: None,
            labels: vec![],
            partial: false,
            original_prompt: None,
        }
    }
    pub fn visible_text(&self) -> &str {
        self.original_prompt
            .as_deref()
            .unwrap_or(&self.message.content)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Thread {
    pub id: String,
    pub parent: Option<String>,
    pub title: String,
    pub model: String,
    pub mode: Mode,
    pub entries: Vec<Arc<Entry>>,
    #[serde(default)]
    revision: i64,
}

impl Thread {
    pub fn new(model: &str, mode: Mode) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            parent: None,
            title: String::new(),
            model: model.into(),
            mode,
            entries: vec![],
            revision: 0,
        }
    }

    pub fn push(&mut self, entry: Entry) {
        if self.title.is_empty() && entry.message.role == "user" {
            let title: String = entry
                .visible_text()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(52)
                .collect();
            self.title = if title.is_empty() {
                "图片对话".into()
            } else {
                title
            };
        }
        self.entries.push(Arc::new(entry));
    }

    pub fn branch(&self, until: usize) -> Self {
        let mut next = Self::new(&self.model, self.mode);
        next.parent = Some(self.id.clone());
        next.entries = self.entries[..until.min(self.entries.len())].to_owned();
        next.title = format!("分支 · {}", self.title.trim_start_matches("分支 · "));
        next
    }

    pub fn retry(&self) -> Result<Self> {
        let last = self
            .entries
            .iter()
            .rposition(|e| e.message.role == "user")
            .context("还没有可重试的提问")?;
        Ok(self.branch(last + 1))
    }

    /// Deterministic, offline compression. Older attachments and tool payloads stay
    /// on the parent. Keep the most recent complete interaction without cutting a
    /// tool call from its result, or just the outline for one very large turn.
    pub fn compact(&self) -> Result<Self> {
        let recent = self
            .entries
            .iter()
            .rposition(|e| e.message.role == "user")
            .context("没有可压缩的对话")?;
        let first = if recent > 0
            && self.entries[recent..]
                .iter()
                .map(|e| e.message.content.len())
                .sum::<usize>()
                < 24_000
        {
            recent
        } else {
            self.entries.len()
        };
        let mut summaries = Vec::new();
        let mut remaining = 3600usize;
        for entry in self.entries[..first].iter().rev() {
            let who = match entry.message.role.as_str() {
                "user" => "用户",
                "assistant" => "助手",
                _ => continue,
            };
            let text = entry.visible_text().trim();
            if text.is_empty() || entry.partial {
                continue;
            }
            let mut outline: String = text.chars().take(remaining.min(420)).collect();
            remaining = remaining.saturating_sub(outline.chars().count());
            if outline.len() < text.len() {
                outline.push('…');
            }
            summaries.push(format!("{who} · {outline}"));
            if remaining == 0 {
                break;
            }
        }
        summaries.reverse();
        let mut next = self.branch(0);
        next.title = format!("精简 · {}", self.title.trim_start_matches("精简 · "));
        let summary = format!("此前对话摘录（本地压缩）\n{}", summaries.join("\n"));
        next.push(Entry::new(Message::text("user", summary), &self.model, ""));
        next.push(Entry::new(
            Message::text("assistant", "已保留上述上下文。"),
            &self.model,
            "",
        ));
        next.entries.extend_from_slice(&self.entries[first..]);
        Ok(next)
    }

    /// Produce exactly one branch. Provider-specific signatures stay on the model
    /// that generated them. A model without tools receives prior tool text as
    /// ordinary context. No dangling tool call can escape a cancelled turn.
    pub fn messages(&self, model: &Model, system: String, tools: bool) -> Result<Vec<Message>> {
        let mut messages = vec![Message::text("system", system)];
        let mut expected = std::collections::BTreeMap::new();
        let mut start = 0;
        let latest = self.entries.iter().rposition(|e| e.message.role == "user");
        for (i, entry) in self.entries.iter().enumerate() {
            if entry.partial {
                continue;
            }
            let mut m = entry.message.clone();
            if !matches!(m.role.as_str(), "tool" | "assistant" | "user")
                || (m.role != "user" && !m.images.is_empty())
                || (m.role != "assistant" && !m.tool_calls.is_empty())
                || (m.role != "tool" && (m.name.is_some() || m.tool_call_id.is_some()))
            {
                continue;
            }
            if m.role != "tool"
                && m.content.is_empty()
                && m.images.is_empty()
                && m.tool_calls.is_empty()
            {
                continue;
            }
            if !model.vision && !m.images.is_empty() {
                ensure!(
                    Some(i) != latest,
                    "当前模型不支持图片，请选择视觉模型或移除图片"
                );
                m.images.clear();
                m.content.push_str("\n[此前的图片已省略]");
            }
            if m.role == "tool" {
                let Some(id) = m.tool_call_id.as_ref() else {
                    continue;
                };
                let Some(name) = expected.get(id) else {
                    continue;
                };
                if m.name.as_ref().is_some_and(|n| n != name) {
                    continue;
                }
                m.name = expected.remove(id);
                if !tools {
                    m = Message::text("user", format!("历史工具结果（仅作资料）\n{}", m.content));
                }
            } else {
                if !expected.is_empty() {
                    messages.truncate(start);
                    expected.clear();
                }
                if !m.tool_calls.is_empty() {
                    start = messages.len();
                    if m.tool_calls.iter().any(|call| {
                        !valid_call(call)
                            || expected
                                .insert(call.id.clone(), call.name.clone())
                                .is_some()
                    }) {
                        expected.clear();
                        continue;
                    }

                    if model.id != entry.model {
                        for call in &mut m.tool_calls {
                            call.signature = None;
                        }
                    }
                    if !tools {
                        let names = m
                            .tool_calls
                            .iter()
                            .map(|c| c.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", ");
                        m.content.push_str(&format!("\n[此前调用 {names}]"));
                        m.tool_calls.clear();
                    }
                }
            }
            messages.push(m);
        }
        if !expected.is_empty() {
            messages.truncate(start);
        }
        Ok(messages)
    }
}

pub(crate) fn valid_call(c: &crate::api::Call) -> bool {
    !c.id.trim().is_empty()
        && c.id.len() <= 512
        && (1..=64).contains(&c.name.len())
        && c.name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && c.arguments.is_object()
        && c.signature
            .as_ref()
            .is_none_or(|s| !s.trim().is_empty() && s.len() <= 1_000_000)
}

#[derive(Clone, Debug, Default)]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub model: String,
    pub updated: i64,
    pub archived: bool,
    pub parent: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CheckpointInfo {
    pub id: String,
    pub created: i64,
    pub label: String,
    pub state: String,
}

/// Cheap, cloneable scope. Each worker opens SQLite itself. Only selected sessions
/// load message bodies. A stale second window cannot overwrite a newer revision.
#[derive(Clone)]
pub struct History {
    path: PathBuf,
    scope: String,
}

impl History {
    pub fn new(folder: &Path, account: &str, workspace: &str) -> Self {
        Self {
            path: folder.join("kinoweft").join("history.sqlite3"),
            scope: hash(format!("{account}\0{workspace}")),
        }
    }

    fn connection(&self) -> Result<Connection> {
        let dir = self.path.parent().expect("history has a parent");
        let mut options = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            options.mode(0o700);
        }
        options.recursive(true).create(dir)?;
        let conn = Connection::open(&self.path).context("无法打开本地会话数据库")?;
        conn.busy_timeout(Duration::from_secs(4))?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS threads(
            scope TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, title TEXT NOT NULL,
            model TEXT NOT NULL, mode TEXT NOT NULL, updated INTEGER NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL,
            PRIMARY KEY(scope, id));
        CREATE INDEX IF NOT EXISTS recent ON threads(scope,archived,updated DESC);
        CREATE TABLE IF NOT EXISTS messages(
            scope TEXT NOT NULL, thread TEXT NOT NULL, ordinal INTEGER NOT NULL,
            text TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(scope,thread,ordinal),
            FOREIGN KEY(scope,thread) REFERENCES threads(scope,id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS checkpoints(
            scope TEXT NOT NULL, thread TEXT NOT NULL, id TEXT NOT NULL, created INTEGER NOT NULL,
            label TEXT NOT NULL, state TEXT NOT NULL, payload BLOB NOT NULL,
            PRIMARY KEY(scope,thread,id),
            FOREIGN KEY(scope,thread) REFERENCES threads(scope,id) ON DELETE CASCADE);",
        )?;
        Ok(conn)
    }

    /// Append-only entries. Streaming deltas live in the workbench until the
    /// response ends or is cancelled. Branches always start at revision zero.
    pub fn save(&self, thread: &mut Thread) -> Result<()> {
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let revision = thread.revision + 1;
        let mode = serde_json::to_string(&thread.mode)?;
        let count = if thread.revision == 0 {
            tx.execute(
                "INSERT INTO threads(scope,id,parent,title,model,mode,updated,revision) VALUES(?,?,?,?,?,?,?,?)",
                params![
                    self.scope,
                    thread.id,
                    thread.parent,
                    thread.title,
                    thread.model,
                    mode,
                    now() as i64,
                    revision
                ],
            )?;
            0
        } else {
            let rows = tx.execute(
                "UPDATE threads SET title=?,model=?,mode=?,updated=?,revision=? WHERE scope=? AND id=? AND revision=?",
                params![
                    thread.title,
                    thread.model,
                    mode,
                    now() as i64,
                    revision,
                    self.scope,
                    thread.id,
                    thread.revision
                ],
            )?;
            ensure!(rows == 1, "会话已在其他窗口更改，请重新打开或创建分支");
            tx.query_row(
                "SELECT COUNT(*) FROM messages WHERE scope=? AND thread=?",
                params![self.scope, thread.id],
                |r| r.get::<_, i64>(0),
            )? as usize
        };
        ensure!(
            count <= thread.entries.len(),
            "不能覆盖已有历史，请从该条消息创建分支"
        );
        for (i, entry) in thread.entries.iter().enumerate().skip(count) {
            tx.execute(
                "INSERT INTO messages(scope,thread,ordinal,text,payload) VALUES(?,?,?,?,?)",
                params![
                    self.scope,
                    thread.id,
                    i as i64,
                    entry.visible_text(),
                    serde_json::to_vec(entry)?
                ],
            )?;
        }
        tx.commit()?;
        thread.revision = revision;
        Ok(())
    }

    pub fn load(&self, id: &str) -> Result<Thread> {
        let conn = self.connection()?;
        let (parent, title, model, mode, revision): (Option<String>, String, String, String, i64) =
            conn.query_row(
                "SELECT parent,title,model,mode,revision FROM threads WHERE scope=? AND id=?",
                params![self.scope, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .context("未找到该会话")?;
        let mut stmt = conn
            .prepare("SELECT payload FROM messages WHERE scope=? AND thread=? ORDER BY ordinal")?;
        let rows = stmt.query_map(params![self.scope, id], |r| r.get::<_, Vec<u8>>(0))?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(Arc::new(serde_json::from_slice(&row?)?));
        }
        Ok(Thread {
            id: id.into(),
            parent,
            title,
            model,
            mode: serde_json::from_str(&mode)?,
            revision,
            entries,
        })
    }

    pub fn search(&self, term: &str, archived: bool, offset: usize) -> Result<Vec<Summary>> {
        let conn = self.connection()?;
        let mut stmt = conn.prepare(
            "SELECT id,title,model,updated,archived,parent FROM threads AS t
            WHERE scope=?1 AND archived=?2 AND (?3='' OR instr(lower(title),lower(?3)) > 0 OR EXISTS
            (SELECT 1 FROM messages WHERE scope=?1 AND thread=t.id AND instr(lower(text),lower(?3))>0))
            ORDER BY updated DESC,rowid DESC LIMIT 100 OFFSET ?4",
        )?;
        let rows = stmt.query_map(
            params![self.scope, archived, term.trim(), offset as i64],
            |r| {
                Ok(Summary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    model: r.get(2)?,
                    updated: r.get(3)?,
                    archived: r.get(4)?,
                    parent: r.get(5)?,
                })
            },
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn archive(&self, id: &str, value: bool) -> Result<()> {
        let conn = self.connection()?;
        let n = conn.execute(
            "UPDATE threads SET archived=? WHERE scope=? AND id=?",
            params![value, self.scope, id],
        )?;
        ensure!(n == 1, "会话不存在");
        Ok(())
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let n = self.connection()?.execute(
            "DELETE FROM threads WHERE scope=? AND id=?",
            params![self.scope, id],
        )?;
        ensure!(n == 1, "会话不存在");
        Ok(())
    }

    pub fn checkpoints(&self, thread: &str) -> Result<Vec<CheckpointInfo>> {
        let conn = self.connection()?;
        let mut stmt = conn.prepare("SELECT id,created,label,state FROM checkpoints WHERE scope=? AND thread=? ORDER BY rowid DESC")?;
        let rows = stmt.query_map(params![self.scope, thread], |r| {
            Ok(CheckpointInfo {
                id: r.get(0)?,
                created: r.get(1)?,
                label: r.get(2)?,
                state: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn prepare(&self, thread: &str, label: &str, bytes: &[u8]) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        self.connection()?.execute(
            "INSERT INTO checkpoints(scope,thread,id,created,label,state,payload) VALUES(?,?,?,?,?,'pending',?)",
            params![self.scope, thread, id, now() as i64, label, bytes],
        )?;
        Ok(id)
    }

    pub(crate) fn checkpoint(&self, thread: &str, id: &str) -> Result<(String, Vec<u8>)> {
        Ok(self.connection()?.query_row(
            "SELECT state,payload FROM checkpoints WHERE scope=? AND thread=? AND id=?",
            params![self.scope, thread, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub(crate) fn mark(&self, thread: &str, id: &str, state: &str) -> Result<()> {
        let n = self.connection()?.execute(
            "UPDATE checkpoints SET state=? WHERE scope=? AND thread=? AND id=?",
            params![state, self.scope, thread, id],
        )?;
        ensure!(n == 1, "检查点不存在");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Call;

    fn conversation() -> Thread {
        let mut t = Thread::new("a", Mode::Agent);
        for (role, msg) in [
            ("user", "解释代码"),
            ("assistant", "Some Example"),
            ("user", "继续"),
        ] {
            t.push(Entry::new(Message::text(role, msg), "a", ""));
        }
        t
    }

    #[test]
    fn isolated_history_search_resume_archive_and_revision_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let db = History::new(dir.path(), "a", "ws");
        let mut t = conversation();
        db.save(&mut t).unwrap();
        let mut stale = db.load(&t.id).unwrap();
        assert_eq!(stale.entries.len(), 3);
        let another = History::new(dir.path(), "a", "different");
        assert!(another.search("", false, 0).unwrap().is_empty());
        assert!(History::new(dir.path(), "b", "ws").load(&t.id).is_err());
        assert_eq!(db.search("eXam", false, 0).unwrap()[0].title, "解释代码");
        t.model = "b".into();
        t.push(Entry::new(Message::text("assistant", "完成"), "b", "next"));
        db.save(&mut t).unwrap();
        assert!(db.save(&mut stale).is_err());
        assert_eq!(db.load(&t.id).unwrap().entries[3].model, "b");
        db.archive(&t.id, true).unwrap();
        assert!(db.search("", false, 0).unwrap().is_empty());
        assert_eq!(db.search("代码", true, 0).unwrap().len(), 1);
        let mut branch = t.branch(2);
        db.save(&mut branch).unwrap();
        db.delete(&t.id).unwrap();
        assert_eq!(db.load(&branch.id).unwrap().entries.len(), 2);
        assert!(db.load(&t.id).is_err());
    }

    #[test]
    fn retry_forks_before_the_answer_and_compact_keeps_latest_exchange() {
        let mut t = conversation();
        t.push(Entry::new(Message::text("assistant", "done"), "a", "1"));
        let retry = t.retry().unwrap();
        assert_eq!(retry.entries.len(), 3);
        let compact = t.compact().unwrap();
        assert_ne!(compact.id, t.id);
        assert_eq!(compact.parent.as_ref(), Some(&t.id));
        assert!(compact.entries[0].visible_text().contains("解释代码"));
        assert_eq!(compact.entries.last().unwrap().visible_text(), "done");
    }

    #[test]
    fn model_switch_clears_foreign_signatures_without_mutating_local_history() {
        let mut t = conversation();
        let call = Call {
            id: "id".into(),
            name: "search".into(),
            arguments: serde_json::json!({}),
            signature: Some("sig".into()),
        };
        let mut msg = Message::text("assistant", "");
        msg.tool_calls.push(call);
        t.push(Entry::new(msg, "a", "1"));
        let model = Model {
            id: "b".to_owned(),
            ..Default::default()
        };
        let req = t.messages(&model, "s".into(), true).unwrap();
        assert_eq!(req.len(), 4, "cancelled tool call is not replayed");
        let mut result = Message::text("tool", "found");
        result.tool_call_id = Some("id".into());
        t.push(Entry::new(result, "a", "1"));
        let req = t.messages(&model, "s".into(), true).unwrap();
        assert!(req[4].tool_calls[0].signature.is_none());
        assert!(t.entries[3].message.tool_calls[0].signature.is_some());
        assert!(
            t.messages(&model, "s".into(), false)
                .unwrap()
                .iter()
                .all(|m| m.role != "tool" && m.tool_calls.is_empty())
        );
    }
}
