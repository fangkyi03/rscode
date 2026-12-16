//! Bounded file tools shared by the terminal client and the editor's stdio worker.
use crate::agent::Agent;
use anyhow::{Context, Result, bail, ensure};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};
use uuid::Uuid;

// This is a best-effort filter for tool output, not a substitute for a permission prompt.
pub fn redact(text: &str) -> String {
    static ESCAPE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[a-zA-Z]").unwrap());
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|AIza[\w-]{25,})")
            .unwrap()
    });
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)((?:authorization|password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s,;"']+"#).unwrap()
    });
    let text = ESCAPE.replace_all(text, "");
    let text = TOKEN.replace_all(&text, "[已隐藏]");
    FIELD.replace_all(&text, "${1}[已隐藏]").into_owned()
}

pub fn skill(agent: &Agent, name: &str) -> Result<String> {
    ensure!(
        !name.is_empty()
            && name.len() <= 100
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')),
        "技能名称无效"
    );
    for base in [".kinoweft/skills", ".agents/skills", ".claude/skills"] {
        let path = format!("{base}/{name}/SKILL.md");
        if agent.policy.root.join(&path).symlink_metadata().is_ok() {
            let text = agent.read(path)?;
            ensure!(text.len() <= 64000, "技能说明超过 64 KB");
            return Ok(text);
        }
    }
    bail!("没有找到技能")
}

fn glob_pattern(pattern: &str) -> Result<Regex> {
    ensure!(
        !pattern.is_empty()
            && pattern.len() <= 256
            && !pattern.contains(['\0', '\\'])
            && !pattern.split('/').any(|part| part == ".."),
        "文件匹配规则无效"
    );
    let mut re = String::from("^");
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' if chars.next_if_eq(&'*').is_some() => {
                if chars.next_if_eq(&'/').is_some() {
                    re.push_str("(?:.*/)?")
                } else {
                    re.push_str(".*")
                }
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            _ => re.push_str(&regex::escape(&c.to_string())),
        }
    }
    re.push('$');
    Ok(Regex::new(&re)?)
}
fn file_search(
    agent: &Agent,
    path: &str,
    args: &Value,
    files_only: bool,
    cancel: &AtomicBool,
) -> Result<String> {
    let pattern = glob_pattern(args["pattern"].as_str().unwrap_or("**"))?;
    let filter = if files_only {
        None
    } else {
        let raw = args["query"].as_str().context("缺少搜索词")?;
        ensure!(!raw.is_empty() && raw.len() <= 512, "搜索词过长或为空");
        let query = if args["regex"] == true {
            raw.to_owned()
        } else {
            regex::escape(raw)
        };
        Some(
            RegexBuilder::new(&query)
                .case_insensitive(args["ignore_case"] == true)
                .size_limit(1024 * 1024)
                .dfa_size_limit(2 * 1024 * 1024)
                .build()
                .context("搜索表达式无效或过于复杂")?,
        )
    };
    let base = agent.policy.contains(Path::new(path))?;
    let paths = if base.is_file() {
        vec![base.strip_prefix(&agent.policy.root)?.to_owned()]
    } else {
        agent.list_cancellable(path, 12, cancel)?
    };
    let mut out = String::new();
    let mut bytes = 0;
    let mut hits = 0;
    'paths: for p in paths {
        ensure!(!cancel.load(Ordering::Acquire), "已停止");
        let name = p.to_string_lossy().replace('\\', "/");
        let abs = agent.policy.root.join(&p);
        let rel = abs
            .strip_prefix(&base)
            .unwrap_or(&p)
            .to_string_lossy()
            .replace('\\', "/");
        if !pattern.is_match(if rel.is_empty() { &name } else { &rel }) || !abs.is_file() {
            continue;
        }
        if let Some(regex) = &filter {
            let Ok(body) = agent.read(&p) else { continue };
            bytes += body.len();
            if bytes > 64 * 1024 * 1024 {
                out.push_str("[已达搜索上限，请缩小目录]\n");
                break;
            }
            for (n, line) in body.lines().enumerate() {
                if n % 256 == 0 {
                    ensure!(!cancel.load(Ordering::Acquire), "已停止");
                }
                if regex.is_match(line) {
                    out.push_str(&format!(
                        "{name}:{}  {}\n",
                        n + 1,
                        line.chars().take(512).collect::<String>()
                    ));
                    hits += 1;
                    if hits >= 120 || out.len() > 61000 {
                        out.push_str("[结果过多，请缩小范围]\n");
                        break 'paths;
                    }
                }
            }
        } else {
            out.push_str(&name);
            out.push('\n');
            hits += 1;
            if hits >= 800 || out.len() > 61000 {
                out.push_str("[结果过多，请缩小范围]\n");
                break;
            }
        }
    }
    Ok(out.trim_end().to_owned())
}
fn notebook(path: &str, body: &str) -> Result<Value> {
    ensure!(
        path.to_ascii_lowercase().ends_with(".ipynb"),
        "请选择 .ipynb 文件"
    );
    let data: Value = serde_json::from_str(body).context("Notebook 文件格式错误")?;
    ensure!(
        data["nbformat"] == 4 && data["metadata"].is_object() && data["cells"].is_array(),
        "需要 nbformat 4 格式"
    );
    Ok(data)
}
fn source(cell: &Value) -> Result<String> {
    match &cell["source"] {
        Value::String(s) => Ok(s.clone()),
        Value::Array(lines) => lines
            .iter()
            .map(|v| v.as_str().context("单元格内容无效"))
            .collect(),
        _ => bail!("单元格内容无效"),
    }
}
fn read_notebook(path: &str, body: &str, a: &Value) -> Result<String> {
    let data = notebook(path, body)?;
    let cells = data["cells"].as_array().unwrap();
    let start = a
        .get("start")
        .map_or(Some(1), Value::as_u64)
        .context("起始单元格无效")?;
    let end = a
        .get("end")
        .map_or(Some(start.saturating_add(49)), Value::as_u64)
        .context("结束单元格无效")?;
    ensure!(
        start > 0 && start <= cells.len().max(1) as u64 && end >= start,
        "单元格范围无效"
    );
    let mut out = format!("{path} · {} 个单元格，输出已省略\n", cells.len());
    for (idx, cell) in cells
        .iter()
        .enumerate()
        .skip(start as usize - 1)
        .take((1 + (end - start).min(99)) as usize)
    {
        out.push_str(&format!(
            "\n[{} · {} · {}]\n{}\n",
            idx + 1,
            cell["cell_type"].as_str().unwrap_or("?"),
            cell["id"].as_str().unwrap_or(""),
            source(cell)?
        ));
        if out.len() > 64000 {
            break;
        }
    }
    Ok(out)
}
fn edit_notebook(path: &str, body: &str, a: &Value) -> Result<String> {
    let mut data = notebook(path, body)?;
    let use_id = data["nbformat_minor"].as_u64().unwrap_or(0) >= 5;
    let cells = data["cells"].as_array_mut().unwrap();
    let idx = a["index"]
        .as_u64()
        .filter(|i| *i > 0 && *i <= cells.len() as u64 + 1)
        .context("单元格编号从 1 开始")? as usize
        - 1;
    let action = a["action"].as_str().context("请选择操作")?;
    if action != "insert" {
        let previous = cells.get(idx).context("单元格不存在")?;
        if let Some(id) = a.get("cell_id") {
            ensure!(
                id.is_string() && previous["id"] == *id,
                "单元格位置已变化，请重新读取"
            )
        }
    }
    if action == "delete" {
        cells.remove(idx);
    } else {
        ensure!(matches!(action, "insert" | "replace"), "不支持此单元格操作");
        let raw = a["source"].as_str().context("缺少单元格内容")?;
        let mut cell = if action == "insert" {
            json!({"metadata":{},"cell_type":"code"})
        } else {
            cells[idx].clone()
        };
        let kind = a
            .get("cell_type")
            .unwrap_or(&cell["cell_type"])
            .as_str()
            .context("单元格类型无效")?
            .to_owned();
        ensure!(
            matches!(kind.as_str(), "code" | "markdown" | "raw"),
            "单元格类型无效"
        );
        if action == "replace" {
            ensure!(
                cell["cell_type"] != kind || source(&cell)? != raw,
                "单元格内容未改变"
            )
        }
        if use_id && action == "insert" {
            cell["id"] = json!(Uuid::new_v4().simple().to_string())
        }
        if kind == "code" {
            cell["execution_count"] = Value::Null;
            cell["outputs"] = json!([]);
            cell.as_object_mut()
                .context("单元格无效")?
                .remove("attachments");
        } else {
            let obj = cell.as_object_mut().context("单元格无效")?;
            obj.remove("outputs");
            obj.remove("execution_count");
        }
        cell["cell_type"] = json!(kind);
        cell["source"] = json!(raw.split_inclusive('\n').collect::<Vec<_>>());
        if action == "insert" {
            cells.insert(idx, cell)
        } else {
            cells[idx] = cell
        }
    }
    Ok(serde_json::to_string_pretty(&data)? + "\n")
}

pub(crate) fn is_read(name: &str) -> bool {
    matches!(
        name,
        "read_file" | "list_files" | "search" | "glob" | "skill" | "read_notebook"
    )
}
pub(crate) fn read_tool(
    agent: &Agent,
    name: &str,
    a: &Value,
    cancel: &AtomicBool,
) -> Result<String> {
    if name == "skill" {
        return skill(agent, a["name"].as_str().context("缺少技能名称")?);
    }
    let path = a["path"].as_str().context("缺少路径")?;
    ensure!(
        !path.is_empty() && path.len() <= 4096 && !Path::new(path).is_absolute(),
        "请使用工作区相对路径"
    );
    let text = match name {
        "read_notebook" => read_notebook(path, &agent.read(path)?, a)?,
        "read_file" => {
            let body = agent.read(path)?;
            let start = a
                .get("start")
                .map_or(Some(1), Value::as_u64)
                .context("起始行无效")?;
            ensure!((1..=2_097_153).contains(&start), "起始行无效");
            let end = a
                .get("end")
                .map_or(Some(start + 399), Value::as_u64)
                .context("结束行无效")?;
            ensure!(end >= start, "行号无效");
            let count = body.split('\n').count() as u64;
            ensure!(start <= count, "起始行超过文件总行数 {count}");
            let last = end.min(start + 999).min(count);
            let lines = body
                .split('\n')
                .skip(start as usize - 1)
                .take((last - start + 1) as usize)
                .collect::<Vec<_>>()
                .join("\n");
            format!("{path} · {start}-{last} / {count}\n{lines}")
        }
        "list_files" => agent
            .list_cancellable(path, 3, cancel)?
            .into_iter()
            .take(800)
            .map(|p| {
                let suffix = if agent.policy.root.join(&p).is_dir() {
                    "/"
                } else {
                    ""
                };
                format!("{}{suffix}", p.display())
            })
            .collect::<Vec<_>>()
            .join("\n"),
        "search" | "glob" => file_search(agent, path, a, name == "glob", cancel)?,
        _ => bail!("未知的只读工具"),
    };
    Ok(if text.is_empty() {
        "无匹配项".into()
    } else {
        text
    })
}
pub(crate) fn edit_tool(
    name: &str,
    path: &str,
    before: Option<&str>,
    a: &Value,
) -> Result<Option<String>> {
    let arg = |key: &str| a[key].as_str().context("工具参数无效");
    Ok(match name {
        "write_file" => Some(arg("content")?.to_owned()),
        "edit_file" => {
            let prev = before.context("文件不存在")?;
            let old = arg("old_text")?;
            ensure!(
                !old.is_empty() && prev.contains(old),
                "原文不存在，请重新读取文件"
            );
            if a["replace_all"] == true {
                let new = arg("new_text")?;
                ensure!(
                    prev.matches(old).count().saturating_mul(new.len()) <= 2 * 1024 * 1024,
                    "替换结果过大"
                );
                Some(prev.replace(old, new))
            } else {
                ensure!(
                    prev.find(old) == prev.rfind(old),
                    "原文没有唯一匹配，请重新读取后定位"
                );
                Some(prev.replacen(old, arg("new_text")?, 1))
            }
        }
        "edit_notebook" => Some(edit_notebook(path, before.context("文件不存在")?, a)?),
        "delete_file" => None,
        _ => bail!("未知的编辑工具"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn patterns_and_replacements() -> Result<()> {
        let pattern = glob_pattern("**/a?.rs")?;
        assert!(pattern.is_match("a1.rs") && pattern.is_match("nested/a1.rs"));
        assert!(!pattern.is_match("a1Xrs"));
        assert!(glob_pattern("../*").is_err());
        let mut a = json!({"old_text":"xyz","new_text":"hi"});
        assert!(edit_tool("edit_file", "x", Some("xyzxyz"), &a).is_err());
        a["replace_all"] = json!(true);
        assert_eq!(
            edit_tool("edit_file", "x", Some("xyzxyz"), &a)?.as_deref(),
            Some("hihi")
        );
        Ok(())
    }
    #[test]
    fn notebook_cells_and_outputs() -> Result<()> {
        let file = "n.ipynb";
        let before=json!({"nbformat":4,"nbformat_minor":5,"metadata":{"kernel":"x"},"cells":[{"cell_type":"code","execution_count":3,"outputs":[{"text":"private"}],"metadata":{},"source":["a\n","b"],"id":"one"}]}).to_string();
        let summary = read_notebook(file, &before, &json!({}))?;
        assert!(!summary.contains("private") && summary.contains("a\nb"));
        assert!(
            edit_notebook(
                file,
                &before,
                &json!({"index":1,"action":"delete","cell_id":"stale"})
            )
            .is_err()
        );
        let changed = edit_notebook(
            file,
            &before,
            &json!({"index":1,"action":"replace","source":"x"}),
        )?;
        let inserted = edit_notebook(
            file,
            &changed,
            &json!({"index":2,"action":"insert","cell_type":"markdown","source":"text"}),
        )?;
        let v = notebook(file, &inserted)?;
        assert_eq!(v["cells"][0]["outputs"], json!([]));
        assert_eq!(v["cells"][0]["id"], "one");
        assert!(v["cells"][1]["id"].is_string());
        let deleted = edit_notebook(file, &inserted, &json!({"index":1,"action":"delete"}))?;
        let v = notebook(file, &deleted)?;
        assert_eq!(v["metadata"]["kernel"], "x");
        assert_eq!(v["cells"].as_array().unwrap().len(), 1);
        Ok(())
    }
    #[test]
    fn redacts_cli_and_json_output() {
        let clean = redact(
            "\x1b[31mAuthorization: Bearer fake-secret\n{\"token\":\"private\"}\napi_key=placeholder\nordinary output",
        );
        assert!(
            !clean.contains("fake-secret")
                && !clean.contains("private")
                && !clean.contains("placeholder")
        );
        assert!(clean.contains("ordinary output"));
    }
}
