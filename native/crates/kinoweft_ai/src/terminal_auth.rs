//! Credential operations for the bundled editor extension. JSON is exchanged via
//! private process pipes, never command-line arguments or the workspace.
use super::{data_dir, persist};
use anyhow::{Result, ensure};
use kinoweft_ai::api::{Gateway, credential_lock, hash, read_credential};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, IsTerminal, Read},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

pub(super) fn run() -> Result<()> {
    ensure!(
        !io::stdin().is_terminal() && !io::stdout().is_terminal(),
        "授权服务仅支持进程管道"
    );
    let mut bytes = Vec::new();
    io::stdin().take(32_769).read_to_end(&mut bytes)?;
    let response = handle(&bytes).unwrap_or_else(|_| json!({"error":"credential_unavailable"}));
    println!("{response}");
    Ok(())
}

fn handle(bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= 32_768, "输入超出限制");
    let request: Value = serde_json::from_slice(bytes)?;
    let gateway = Gateway::new(request["origin"].as_str().unwrap_or_default())?;
    #[cfg(not(all(debug_assertions, feature = "test-transport")))]
    ensure!(
        gateway.origin() == kinoweft_ai::api::ORIGIN,
        "无效的登录请求"
    );
    let dir = data_dir()?;
    let path = dir.join(format!(
        "device-{}.json",
        hash(gateway.vault_key("terminal"))
    ));
    let lock = credential_lock(&path)?;
    let old = if path.try_exists()? {
        Some(read_credential(&path)?)
    } else {
        None
    };
    let fingerprint = old
        .as_deref()
        .map(|b| {
            gateway
                .restore(b, Arc::new(|_| {}))
                .map(|c| c.fingerprint())
        })
        .transpose()?;
    let action = request["op"].as_str().unwrap_or_default();
    if action == "status" {
        return Ok(json!({"device":fingerprint}));
    }
    if request.get("expected") != Some(&json!(fingerprint)) {
        return Ok(json!({"error":"account_changed"}));
    }
    match action {
        "adopt" => {
            let credential = &request["credential"];
            let bytes = serde_json::to_vec(credential)?;
            let identity = gateway.restore(&bytes, Arc::new(|_| {}))?.fingerprint();
            persist(&path, &bytes)?;
            Ok(json!({"device":identity}))
        }
        "remove" => {
            if old.is_some() {
                fs::remove_file(path)?
            }
            Ok(json!({"device":null}))
        }
        "sign" => {
            let method = request["method"].as_str().unwrap_or_default();
            let route = request["path"].as_str().unwrap_or_default();
            let digest = request["digest"].as_str().unwrap_or_default();
            if !matches!(
                (method, route),
                (
                    "GET",
                    "/api/v1/me" | "/api/v1/models" | "/api/v1/usage" | "/v1/models"
                ) | (
                    "POST",
                    "/api/v1/chat" | "/api/v1/chat/cancel" | "/api/v1/checkin" | "/auth/logout"
                )
            ) || digest.len() != 43
                || !digest
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                || (method == "GET" && digest != hash([]))
            {
                return Ok(json!({"error":"invalid_request"}));
            }
            let Some(old) = old else {
                return Ok(json!({"error":"account_changed"}));
            };
            let failed = Arc::new(AtomicBool::new(false));
            let error = failed.clone();
            let target = path.clone();
            let client = gateway
                .restore(
                    &old,
                    Arc::new(move |data| {
                        if let Some(data) = data
                            && persist(&target, &data).is_err()
                        {
                            error.store(true, Ordering::Release)
                        }
                    }),
                )?
                .with_shared_file(path);
            // Client::access acquires this same lock and re-checks the account after reacquiring it.
            drop(lock);
            match client.signed_request(method, route, digest) {
                Ok(headers) if !failed.load(Ordering::Acquire) => Ok(json!({"headers":headers})),
                Err(e)
                    if e.to_string().contains("已变化") || e.to_string().contains("请先运行") =>
                {
                    Ok(json!({"error":"account_changed"}))
                }
                Err(e) if e.to_string().contains("重新登录") || e.to_string().contains("停用") => {
                    Ok(json!({"error":"invalid_refresh"}))
                }
                Err(e) if e.to_string().contains("无法连接 KinoWeft") => {
                    Ok(json!({"error":"gateway_unavailable"}))
                }
                _ => Ok(json!({"error":"credential_unavailable"})),
            }
        }
        _ => Ok(json!({"error":"invalid_request"})),
    }
}

// A refresh may rotate tokens between opening the browser and getting a callback.
// Only a change in device identity cancels the login transaction.
fn current(gateway: &Gateway, path: &std::path::Path) -> Result<Option<String>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    Ok(Some(
        gateway
            .restore(&read_credential(path)?, Arc::new(|_| {}))?
            .fingerprint(),
    ))
}
pub(super) fn identity(gateway: &Gateway, path: &std::path::Path) -> Result<Option<String>> {
    let _lock = credential_lock(path)?;
    current(gateway, path)
}
pub(super) fn adopt(
    gateway: &Gateway,
    path: &std::path::Path,
    expected: Option<String>,
    bytes: &[u8],
) -> Result<()> {
    let _lock = credential_lock(path)?;
    ensure!(
        current(gateway, path)? == expected,
        "其他窗口已切换账号，请重试"
    );
    gateway.restore(bytes, Arc::new(|_| {}))?;
    persist(path, bytes)
}
