//! Native NDJSON bridge for the Claude Code Rust TUI.
//!
//! The upstream TUI is deliberately kept as the presentation layer. This
//! process owns the KinoWeft gateway session so the terminal never needs an
//! Anthropic credential or an installed `claude` command.

use anyhow::{bail, ensure, Context, Result};
use claude_code_rust::agent::{
    model::{AvailableModel, CurrentModel, EffortLevel, FastModeState},
    types::{
        AgentCapabilities, AuthMethod, ContentBlock, InitializeResult, ModeInfo, ModeState,
        SessionUpdate, TerminalReason, ToolCall, ToolCallContent, ToolCallUpdate,
        ToolCallUpdateFields, UserMessageStartSource,
    },
    wire::{BridgeCommand, BridgeEvent, CommandEnvelope, EventEnvelope},
};
use kinoweft_ai::{
    agent::{Agent, WorkspacePolicy},
    api::{
        hash, read_credential, Client, Event as GatewayEvent, Gateway, Message, Request,
        SaveCredential, ORIGIN,
    },
};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, Write},
    path::PathBuf,
    sync::Arc,
};

#[derive(Default)]
struct Session {
    cwd: String,
    model: String,
    mode: String,
    effort: Option<String>,
    messages: Vec<Message>,
}

fn mode_state(mode: &str) -> ModeState {
    let modes = [
        ("ask", "Ask", "回答问题，不调用本地工具。"),
        ("plan", "Plan", "只使用读取工具制定计划。"),
        ("agent", "Agent", "允许读取工具协助完成任务。"),
    ];
    ModeState {
        current_mode_id: mode.to_owned(),
        current_mode_name: modes
            .iter()
            .find(|(id, _, _)| *id == mode)
            .map_or_else(|| "Ask".to_owned(), |(_, name, _)| (*name).to_owned()),
        available_modes: modes
            .into_iter()
            .map(|(id, name, description)| ModeInfo {
                id: id.to_owned(),
                name: name.to_owned(),
                description: Some(description.to_owned()),
            })
            .collect(),
    }
}

fn tool_schemas() -> Vec<Value> {
    vec![
        serde_json::json!({
            "name": "read_file",
            "description": "Read a UTF-8 text file from the current workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "start": {"type": "integer", "minimum": 1},
                    "end": {"type": "integer", "minimum": 1}
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
        serde_json::json!({
            "name": "list_files",
            "description": "List files and directories below a workspace path.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "depth": {"type": "integer", "minimum": 0, "maximum": 8}
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
        serde_json::json!({
            "name": "search",
            "description": "Search literal text in workspace files.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "path": {"type": "string"}
                },
                "required": ["query"],
                "additionalProperties": false
            }
        }),
    ]
}

fn tool_call_view(call: &kinoweft_ai::api::Call, status: &str) -> ToolCall {
    ToolCall {
        tool_call_id: call.id.clone(),
        title: call.name.clone(),
        kind: call.name.clone(),
        status: status.to_owned(),
        source_message_uuid: None,
        content: Vec::new(),
        raw_input: Some(call.arguments.clone()),
        raw_output: None,
        output_metadata: None,
        task_metadata: None,
        locations: Vec::new(),
        meta: None,
    }
}

fn execute_read_tool(agent: &Agent, call: &kinoweft_ai::api::Call) -> Result<String> {
    let args = &call.arguments;
    match call.name.as_str() {
        "read_file" => {
            let path = args["path"].as_str().context("工具参数缺少 path")?;
            let body = agent.read(path)?;
            let start = args["start"].as_u64().unwrap_or(1).max(1) as usize;
            let end = args["end"].as_u64().unwrap_or(u64::MAX) as usize;
            Ok(body
                .lines()
                .enumerate()
                .filter(|(index, _)| {
                    let line = index + 1;
                    line >= start && line <= end
                })
                .map(|(index, line)| format!("{:>6}\t{}", index + 1, line))
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "list_files" => {
            let path = args["path"].as_str().unwrap_or(".");
            let depth = args["depth"].as_u64().unwrap_or(2).min(8) as usize;
            let files = agent.list(path, depth)?;
            Ok(files
                .into_iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "search" => {
            let query = args["query"].as_str().context("工具参数缺少 query")?;
            let path = args["path"].as_str().unwrap_or(".");
            let matches = agent.search(query, path)?;
            Ok(matches
                .into_iter()
                .map(|(path, line, text)| format!("{}:{}:{}", path.display(), line, text))
                .collect::<Vec<_>>()
                .join("\n"))
        }
        _ => bail!("当前只允许读取类工具"),
    }
}

fn emit(event: BridgeEvent) -> Result<()> {
    let envelope = EventEnvelope {
        request_id: None,
        event,
    };
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &envelope)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn text_from_chunks(chunks: &[Value]) -> String {
    chunks
        .iter()
        .filter_map(|chunk| {
            let kind = chunk
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if kind != "text" {
                return None;
            }
            let value = chunk.get("value")?;
            value
                .as_str()
                .or_else(|| value.get("text").and_then(Value::as_str))
        })
        .collect::<Vec<_>>()
        .join("")
}

fn data_dir() -> Result<PathBuf> {
    let home = std::env::home_dir().context("无法找到用户目录")?;
    let dir = home.join(".kinoweft-cli");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn restore_client() -> Result<Client> {
    let origin = std::env::var("KINOWEFT_ORIGIN").unwrap_or_else(|_| ORIGIN.to_owned());
    let gateway = Gateway::new(&origin)?;
    let key = gateway.vault_key("terminal");
    let slot = data_dir()?.join(format!("device-{}.json", hash(&key)));
    let bytes = read_credential(&slot)?;
    let save_path = slot.clone();
    let save: SaveCredential = Arc::new(move |value| {
        if let Some(bytes) = value {
            let _ = fs::write(&save_path, bytes);
        } else {
            let _ = fs::remove_file(&save_path);
        }
    });
    Ok(gateway.restore(&bytes, save)?.with_shared_file(slot))
}

fn current_model(models: &[kinoweft_ai::api::Model], selected: &str) -> CurrentModel {
    let model = models
        .iter()
        .find(|model| model.id == selected)
        .or_else(|| models.first());
    let id = model.map_or_else(|| selected.to_owned(), |model| model.id.clone());
    let name = model
        .map(|model| model.name.clone())
        .unwrap_or_else(|| id.clone());
    let efforts = model
        .map(|model| {
            model
                .efforts
                .iter()
                .filter_map(|effort| EffortLevel::from_stored(effort))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut result = CurrentModel::new(id.clone(), name.clone(), name);
    if !efforts.is_empty() {
        result.supports_effort = true;
        result.supported_effort_levels = efforts;
    }
    result
}

fn available_models(models: &[kinoweft_ai::api::Model]) -> Vec<AvailableModel> {
    models
        .iter()
        .map(|model| {
            let efforts = model
                .efforts
                .iter()
                .filter_map(|effort| EffortLevel::from_stored(effort))
                .collect::<Vec<_>>();
            AvailableModel::new(&model.id, &model.name)
                .supports_effort(!efforts.is_empty())
                .supported_effort_levels(efforts)
        })
        .collect()
}

fn connected(session_id: &str, cwd: &str, models: &[kinoweft_ai::api::Model]) -> BridgeEvent {
    let selected = models
        .first()
        .map(|model| model.id.as_str())
        .unwrap_or("default");
    BridgeEvent::Connected {
        resume_source_id: None,
        session_id: session_id.to_owned(),
        cwd: cwd.to_owned(),
        current_model: current_model(models, selected),
        available_models: available_models(models),
        mode: Some(mode_state("ask")),
        fast_mode_state: FastModeState::Off,
        fast_mode_disabled_reason: None,
        ultracode: None,
        history_updates: Some(Vec::new()),
    }
}

fn handle_lifecycle(
    command: &BridgeCommand,
    sessions: &mut HashMap<String, Session>,
    client: &Option<Client>,
) -> Result<bool> {
    match command {
        BridgeCommand::Initialize { .. } => {
            // The TUI waits for this event before it sends the first session
            // command. Keep the handshake local and fast. Model discovery is
            // intentionally deferred to create_session so a slow or
            // unavailable gateway cannot make the bridge look dead.
            emit(BridgeEvent::Initialized {
                result: InitializeResult {
                    agent_name: "KinoWeft Code".into(),
                    agent_version: env!("CARGO_PKG_VERSION").into(),
                    auth_methods: vec![AuthMethod {
                        id: "device".into(),
                        name: "KinoWeft device authorization".into(),
                        description: "Use the local KinoWeft device session.".into(),
                    }],
                    capabilities: AgentCapabilities {
                        prompt_image: false,
                        prompt_embedded_context: false,
                        supports_session_listing: false,
                        supports_resume_session: true,
                    },
                },
            })?;
            Ok(true)
        }
        BridgeCommand::CreateSession {
            cwd,
            launch_settings,
            ..
        } => {
            let session_id = uuid::Uuid::new_v4().to_string();
            let models = match client {
                Some(client) => match client.models() {
                    Ok(models) => models,
                    Err(error) => {
                        emit(BridgeEvent::ConnectionFailed {
                            message: format!("KinoWeft 后台暂时不可用：{error:#}"),
                            startup_failure: None,
                        })?;
                        return Ok(true);
                    }
                },
                None => {
                    emit(BridgeEvent::AuthRequired {
                        method_name: "kw auth login".into(),
                        method_description: "请先运行 kw auth login 完成本机授权".into(),
                    })?;
                    return Ok(true);
                }
            };
            let model = launch_settings
                .model
                .clone()
                .or_else(|| models.first().map(|model| model.id.clone()))
                .unwrap_or_else(|| "default".into());
            sessions.insert(
                session_id.clone(),
                Session {
                    cwd: cwd.clone(),
                    model,
                    mode: "ask".into(),
                    effort: launch_settings
                        .effort
                        .map(|effort| effort.as_stored().to_owned()),
                    messages: Vec::new(),
                },
            );
            emit(connected(&session_id, cwd, &models))?;
            Ok(true)
        }
        BridgeCommand::ResumeSession {
            session_id,
            launch_settings,
            ..
        } => {
            let models = match client {
                Some(client) => match client.models() {
                    Ok(models) => models,
                    Err(error) => {
                        emit(BridgeEvent::ConnectionFailed {
                            message: format!("KinoWeft 后台暂时不可用：{error:#}"),
                            startup_failure: None,
                        })?;
                        return Ok(true);
                    }
                },
                None => {
                    emit(BridgeEvent::AuthRequired {
                        method_name: "kw auth login".into(),
                        method_description: "请先运行 kw auth login 完成本机授权".into(),
                    })?;
                    return Ok(true);
                }
            };
            let model = launch_settings
                .model
                .clone()
                .or_else(|| models.first().map(|model| model.id.clone()))
                .unwrap_or_else(|| "default".into());
            sessions.insert(
                session_id.clone(),
                Session {
                    cwd: std::env::current_dir()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    model,
                    mode: "ask".into(),
                    effort: launch_settings
                        .effort
                        .map(|effort| effort.as_stored().to_owned()),
                    messages: Vec::new(),
                },
            );
            emit(connected(session_id, &sessions[session_id].cwd, &models))?;
            Ok(true)
        }
        BridgeCommand::Shutdown => Ok(false),
        _ => Ok(true),
    }
}

fn handle_control(
    command: &BridgeCommand,
    sessions: &mut HashMap<String, Session>,
    client: &Client,
) -> Result<bool> {
    match command {
        BridgeCommand::SetModel { session_id, model } => {
            let session = sessions.get_mut(session_id).context("会话不存在")?;
            let models = client.models()?;
            ensure_model(&models, model)?;
            session.model.clone_from(model);
            emit(BridgeEvent::SessionUpdate {
                session_id: session_id.clone(),
                update: SessionUpdate::CurrentModelUpdate {
                    current_model: current_model(&models, model),
                },
            })?;
        }
        BridgeCommand::SetEffort { session_id, effort } => {
            let session = sessions.get_mut(session_id).context("会话不存在")?;
            if let Some(value) = effort {
                let models = client.models()?;
                let model = models
                    .iter()
                    .find(|model| model.id == session.model)
                    .context("当前模型不存在")?;
                ensure!(
                    model.efforts.iter().any(|candidate| candidate == value),
                    "模型不支持该思考强度"
                );
            }
            session.effort.clone_from(effort);
        }
        BridgeCommand::SetMode { session_id, mode } => {
            let session = sessions.get_mut(session_id).context("会话不存在")?;
            ensure!(
                matches!(mode.as_str(), "ask" | "plan" | "agent"),
                "模式不可用"
            );
            session.mode.clone_from(mode);
            emit(BridgeEvent::SessionUpdate {
                session_id: session_id.clone(),
                update: SessionUpdate::ModeStateUpdate {
                    mode: mode_state(mode),
                },
            })?;
        }
        BridgeCommand::CancelTurn { session_id, .. } => {
            emit(BridgeEvent::TurnInterruptReceipt {
                session_id: session_id.clone(),
                still_queued: Some(Vec::new()),
                error: Some("当前请求已经在网关中完成，下一轮请求已取消".into()),
                withdrawn: None,
            })?;
        }
        _ => {}
    }
    Ok(true)
}

fn ensure_model(models: &[kinoweft_ai::api::Model], requested: &str) -> Result<()> {
    ensure!(
        models.iter().any(|model| model.id == requested),
        "模型不可用或已被后台隐藏"
    );
    Ok(())
}

fn prompt(
    session_id: &str,
    message_uuid: &str,
    chunks: &[Value],
    sessions: &mut HashMap<String, Session>,
    client: &Client,
) -> Result<()> {
    let session = sessions.get_mut(session_id).context("会话不存在")?;
    let text = text_from_chunks(chunks);
    if text.trim().is_empty() {
        bail!("消息不能为空");
    }
    session.messages.push(Message::text("user", &text));
    emit(BridgeEvent::UserMessageStarted {
        session_id: session_id.to_owned(),
        message_uuid: message_uuid.to_owned(),
        source: UserMessageStartSource::CommandLifecycle,
    })?;
    emit(BridgeEvent::SessionUpdate {
        session_id: session_id.to_owned(),
        update: SessionUpdate::AgentResponseStarted,
    })?;
    let agent = WorkspacePolicy::ask(&session.cwd).ok().map(Agent::new);
    let models = client.models()?;
    let model = models
        .iter()
        .find(|model| model.id == session.model)
        .context("模型不可用或已被后台隐藏")?;
    let tools = if model.tools && session.mode != "ask" {
        tool_schemas()
    } else {
        Vec::new()
    };
    for _step in 0..8 {
        let request_id = uuid::Uuid::new_v4().to_string();
        let request = Request {
            version: 1,
            model: &session.model,
            request_id: &request_id,
            messages: &session.messages,
            tools: &tools,
            max_output_tokens: model.max_output.min(8192).max(1),
            effort: session.effort.as_deref(),
            max_points: None,
        };
        let mut answer = String::new();
        let mut calls = Vec::new();
        client.chat(&request, |event| {
            match event {
                GatewayEvent::Delta { text } => {
                    answer.push_str(&text);
                    emit(BridgeEvent::SessionUpdate {
                        session_id: session_id.to_owned(),
                        update: SessionUpdate::AgentMessageChunk {
                            content: ContentBlock::Text { text },
                            source_message_uuid: Some(message_uuid.to_owned()),
                        },
                    })?;
                }
                GatewayEvent::ToolCall(call) => calls.push(call),
                GatewayEvent::Done { .. } => {}
                GatewayEvent::Usage(_) | GatewayEvent::Start { .. } | GatewayEvent::Other => {}
                GatewayEvent::Error { code, message } => {
                    bail!("{code}: {message}");
                }
            }
            Ok(())
        })?;
        if calls.is_empty() {
            session.messages.push(Message::text("assistant", answer));
            emit(BridgeEvent::TurnComplete {
                session_id: session_id.to_owned(),
                queued_turn_count: Some(0),
                terminal_reason: Some(TerminalReason::Completed),
            })?;
            return Ok(());
        }

        let mut assistant = Message::text("assistant", answer);
        assistant.tool_calls = calls.clone();
        session.messages.push(assistant);
        for call in calls {
            let view = tool_call_view(&call, "running");
            emit(BridgeEvent::SessionUpdate {
                session_id: session_id.to_owned(),
                update: SessionUpdate::ToolCall {
                    tool_call: view.clone(),
                },
            })?;
            let result = match agent.as_ref() {
                Some(agent) => execute_read_tool(agent, &call),
                None => Err(anyhow::anyhow!("当前工作区不可访问")),
            };
            let text = match result {
                Ok(text) => text,
                Err(error) => format!("工具执行失败：{error:#}"),
            };
            emit(BridgeEvent::SessionUpdate {
                session_id: session_id.to_owned(),
                update: SessionUpdate::ToolCallUpdate {
                    tool_call_update: ToolCallUpdate {
                        tool_call_id: call.id.clone(),
                        source_message_uuid: Some(message_uuid.to_owned()),
                        fields: ToolCallUpdateFields {
                            status: Some("completed".into()),
                            content: Some(vec![ToolCallContent::Content {
                                content: ContentBlock::Text { text: text.clone() },
                            }]),
                            raw_output: Some(text.clone()),
                            ..Default::default()
                        },
                    },
                },
            })?;
            let mut tool = Message::text("tool", text);
            tool.name = Some(call.name);
            tool.tool_call_id = Some(call.id);
            session.messages.push(tool);
        }
    }
    bail!("工具调用轮次超过限制")
}

fn run() -> Result<()> {
    // The TUI starts this process before the workspace trust prompt. The
    // account can be authorized later from `/login`, so refresh the local
    // credential before every command instead of freezing the initial state.
    let mut client = restore_client().ok();
    let mut sessions = HashMap::<String, Session>::new();
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        client = restore_client().ok();
        let envelope: CommandEnvelope = serde_json::from_str(&line)?;
        let keep_running = match &envelope.command {
            BridgeCommand::Prompt {
                session_id,
                message_uuid,
                chunks,
                ..
            } => {
                if client.is_none() {
                    emit(BridgeEvent::AuthRequired {
                        method_name: "kw auth login".into(),
                        method_description: "请先运行 kw auth login 完成本机授权".into(),
                    })?;
                } else if let Some(client) = client.as_ref() {
                    let values = chunks
                        .iter()
                        .map(|chunk| serde_json::to_value(chunk))
                        .collect::<std::result::Result<Vec<_>, _>>()?;
                    if let Err(error) =
                        prompt(session_id, message_uuid, &values, &mut sessions, client)
                    {
                        emit(BridgeEvent::TurnError {
                            session_id: session_id.clone(),
                            message: error.to_string(),
                            queued_turn_count: Some(0),
                            error_kind: Some("gateway_error".into()),
                            sdk_result_subtype: None,
                            assistant_error: None,
                            api_error_status: None,
                            terminal_reason: Some(TerminalReason::ApiError),
                        })?;
                    }
                }
                true
            }
            command @ (BridgeCommand::SetModel { .. }
            | BridgeCommand::SetEffort { .. }
            | BridgeCommand::SetMode { .. }
            | BridgeCommand::CancelTurn { .. }) => {
                if let Some(client) = client.as_ref() {
                    handle_control(command, &mut sessions, client)?
                } else {
                    emit(BridgeEvent::AuthRequired {
                        method_name: "kw auth login".into(),
                        method_description: "请先运行 kw auth login 完成本机授权".into(),
                    })?;
                    true
                }
            }
            command => handle_lifecycle(command, &mut sessions, &client)?,
        };
        if !keep_running {
            break;
        }
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("KinoWeft bridge: {error:#}");
        std::process::exit(1);
    }
}
