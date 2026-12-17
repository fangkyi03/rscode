use super::*;
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use std::{collections::HashMap, thread};

#[test]
fn gateway_is_an_origin_and_only_loopback_allows_plain_http() {
    for bad in [
        "http://example.com",
        "https://x:y@example.com",
        "https://example.com/path",
        "https://example.com?next=/",
        "file:///a",
        "http://localhost.example.com",
    ] {
        assert!(Gateway::new(bad).is_err());
    }
    for good in [
        "https://example.com",
        "http://127.0.0.1:9000",
        "http://[::1]:3000/",
    ] {
        assert!(Gateway::new(good).is_ok());
    }
}

#[test]
fn interrupted_or_misrouted_streams_cannot_become_successful_turns() {
    let start = "data: {\"type\":\"start\",\"request_id\":\"r\",\"model\":\"m\"}\n";
    let done = "data: {\"type\":\"done\",\"reason\":\"stop\"}\n";
    for data in [
        start.to_owned(),
        done.to_owned(),
        format!("{start}{start}{done}"),
        format!("{}{done}", start.replace("\"m\"", "\"other\"")),
        format!("{start}data: broken\n{done}"),
    ] {
        assert!(decode(data.as_bytes(), "r", "m", |_| Ok(())).is_err());
    }
    let message =
        "data: {\"type\":\"error\",\"code\":\"insufficient_points\",\"message\":\"no\"}\n";
    assert!(
        decode(message.as_bytes(), "r", "m", |_| Ok(()))
            .unwrap_err()
            .to_string()
            .contains("积分不足")
    );
}

fn send_callback(port: u16, path: &str) -> String {
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
    )
    .unwrap();
    let mut result = String::new();
    stream.read_to_string(&mut result).unwrap();
    result
}

struct Input {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    raw: Vec<u8>,
}

fn read_http(stream: &mut TcpStream) -> Input {
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    let mut r = BufReader::new(stream);
    let mut line = String::new();
    r.read_line(&mut line).unwrap();
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap().to_owned();
    let path = parts.next().unwrap().to_owned();
    let mut headers = HashMap::new();
    loop {
        line.clear();
        r.read_line(&mut line).unwrap();
        if line.trim().is_empty() {
            break;
        }
        let (k, v) = line.split_once(':').unwrap();
        headers.insert(k.to_ascii_lowercase(), v.trim().to_owned());
    }
    let mut raw = vec![
        0;
        headers
            .get("content-length")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0)
    ];
    r.read_exact(&mut raw).unwrap();
    Input {
        method,
        path,
        headers,
        raw,
    }
}

fn check_signature(input: &Input, key: &[u8], token: &str) {
    let h = &input.headers;
    assert_eq!(h["authorization"], format!("Bearer {token}"));
    assert_eq!(B64.decode(&h["x-kw-nonce"]).unwrap().len(), 32);
    assert!(now().abs_diff(h["x-kw-time"].parse().unwrap()) < 12);
    let canonical = format!(
        "KW1\n{}\n{}\n{}\n{}\n{}\n{}",
        input.method,
        input.path,
        h["x-kw-time"],
        h["x-kw-nonce"],
        hash(&input.raw),
        hash(token)
    );
    let signature = B64.decode(&h["x-kw-signature"]).unwrap();
    assert_eq!(signature.len(), 64);
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
        .verify(canonical.as_bytes(), &signature)
        .unwrap();
}

#[test]
fn loopback_pkce_exchange_signed_stream_cancel_restore_rotation_and_logout() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let gateway = Gateway::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let store = Arc::new(Mutex::new(None));
    let state = store.clone();
    let save: SaveCredential = Arc::new(move |next| *state.lock().unwrap() = next);
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let worker = thread::spawn(move || {
        let login = Url::parse(&rx.recv().unwrap()).unwrap();
        let params: HashMap<_, _> = login.query_pairs().collect();
        assert_eq!(login.path(), "/auth/google/start");
        let port = params["port"].parse().unwrap();
        let key = B64.decode(params["device"].as_bytes()).unwrap();
        assert_eq!(key.len(), 65);
        assert!(
            send_callback(port, "/callback?code=ignore&state=wrong").contains("400 Bad Request")
        );
        assert!(
            send_callback(
                port,
                &format!("/callback?code=one&state={}", params["state"])
            )
            .contains("200 OK")
        );
        for endpoint in [
            "/auth/device/exchange",
            CHAT_PATH,
            "/api/v1/chat/cancel",
            "/auth/device/refresh",
            "/api/v1/me",
            "/auth/logout",
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            let input = read_http(&mut stream);
            assert_eq!(input.path, endpoint);
            let body = serde_json::from_slice::<Value>(&input.raw).unwrap_or(Value::Null);
            let mut content_type = "application/json";
            let response = match endpoint {
                "/auth/device/exchange" => {
                    assert_eq!(body["code"], "one");
                    assert_eq!(
                        hash(body["verifier"].as_str().unwrap()),
                        params["challenge"]
                    );
                    json!({"access_token":"a","refresh_token":"r","expires_in":600}).to_string()
                }
                CHAT_PATH => {
                    check_signature(&input, &key, "a");
                    content_type = "text/event-stream; charset=utf-8";
                    assert_eq!(body["messages"][0]["content"], "你好");
                    assert!(body.get("tools").is_none());
                    [
                        json!({"type":"start","request_id":"req","model":"m"}),
                        json!({"type":"delta","text":"你好！"}),
                        json!({"type":"tool_call","id":"1","name":"read_file","arguments":{"path":"a.rs"},"signature":"x"}),
                        json!({"type":"usage","input_tokens":2,"output_tokens":4,"points":0.25,"wallet":"free"}),
                        json!({"type":"done","reason":"tools"}),
                    ]
                    .into_iter()
                    .map(|e| format!(": heartbeat\r\ndata: {e}\r\n\r\n"))
                    .collect()
                }
                "/api/v1/chat/cancel" => {
                    check_signature(&input, &key, "a");
                    assert_eq!(body["request_id"], "req");
                    "{}".into()
                }
                "/auth/device/refresh" => {
                    check_signature(&input, &key, "r");
                    assert_eq!(body["refresh_token"], "r");
                    json!({"access_token":"next","refresh_token":"rotated","expires_in":600})
                        .to_string()
                }
                "/api/v1/me" => {
                    check_signature(&input, &key, "next");
                    assert!(input.raw.is_empty());
                    json!({"user":{"id":"u", "email":"u@example.test", "role":"user"},"wallet":{"paid":3,"free":4.5,"checked_in":false,"streak":0}}).to_string()
                }
                _ => {
                    check_signature(&input, &key, "next");
                    "{}".into()
                }
            };
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}",
                response.len()
            )
            .unwrap();
        }
    });
    let client = gateway
        .sign_in(
            |url| tx.send(url).unwrap(),
            &AtomicBool::new(false),
            save.clone(),
        )
        .unwrap();
    let req = Request {
        version: 1,
        request_id: "req",
        model: "m",
        messages: &[Message::text("user", "你好")],
        tools: &[],
        max_output_tokens: 1024,
        effort: None,
        max_points: Some(0.5),
    };
    assert_eq!(serde_json::to_value(&req).unwrap()["max_points"], 0.5);
    let mut events = vec![];
    client
        .chat(&req, |e| {
            events.push(e);
            Ok(())
        })
        .unwrap();
    assert_eq!(events.len(), 5);
    assert!(matches!(&events[1],Event::Delta{text} if text=="你好！"));
    assert!(matches!(&events[2],Event::ToolCall(call) if call.signature.as_deref() == Some("x")));
    assert!(matches!(&events[3],Event::Usage(u) if u.points == 0.25));
    client.cancel("req").unwrap();
    let restore = store.lock().unwrap().clone().unwrap();
    let client = gateway.restore(&restore, save).unwrap();
    assert_eq!(client.profile().unwrap().wallet.free, 4.5);
    let stored: Value = serde_json::from_slice(store.lock().unwrap().as_ref().unwrap()).unwrap();
    assert_eq!(stored["refresh_token"], "rotated");
    assert!(stored.get("access_token").is_none());
    client.logout().unwrap();
    assert!(client.profile().is_err());
    assert!(store.lock().unwrap().is_none());
    worker.join().unwrap();
}

#[test]
fn approved_edit_continues_with_fresh_request_then_rolls_back_from_sqlite() {
    use crate::{
        agent::{Agent, WorkspacePolicy},
        history::{History, Mode, Thread},
        turn::{Turn, Update},
    };
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let gateway = Gateway::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let document = EcdsaKeyPair::generate_pkcs8(&ALGO, &SystemRandom::new()).unwrap();
    let client = Client::new(
        gateway,
        device(document.as_ref()).unwrap(),
        B64.encode(document),
        Arc::new(|_| {}),
    );
    client
        .set_tokens(Tokens {
            access_token: "test".into(),
            refresh_token: "dummy".into(),
            expires_in: 600,
        })
        .unwrap();
    let server = thread::spawn(move || {
        let mut previous = String::new();
        for step in 0..2 {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_http(&mut socket);
            assert_eq!(request.path, CHAT_PATH);
            let body: Value = serde_json::from_slice(&request.raw).unwrap();
            let id = body["request_id"].as_str().unwrap();
            assert_ne!(previous, id);
            previous = id.into();
            let mut events = vec![json!({"type":"start","model":"mock","request_id":id})];
            if step == 0 {
                events.push(json!({"type":"tool_call","name":"write_file","id":"call-1","arguments":{"path":"example.txt","content":"sample"}}));
            } else {
                let last = body["messages"].as_array().unwrap().last().unwrap();
                assert_eq!(last["name"], "write_file");
                assert_eq!(last["tool_call_id"], "call-1");
                events.push(json!({"type":"delta","text":"done"}));
            }
            events.push(json!({"type":"done","reason":if step==0{"tools"}else{"stop"}}));
            let data: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{data}",
                data.len()
            )
            .unwrap();
        }
    });
    let tmp = tempfile::tempdir().unwrap();
    let history = History::new(tmp.path(), "test", "workspace");
    let agent = Agent::new(WorkspacePolicy::ask(tmp.path()).unwrap());
    let file = tmp.path().join("example.txt");
    let model = Model {
        id: "mock".into(),
        tools: true,
        max_output: 1024,
        ..Default::default()
    };
    let mut session = Thread::new("mock", Mode::Agent);
    let turn = Turn {
        policy: &Default::default(),
        max_steps: 12,
        max_points: None,
        effort: None,
        client: &client,
        history: &history,
        agent: Some(&agent),
        model: &model,
        cancel: &AtomicBool::new(false),
        emit: &|e| {
            if let Update::Approval(preview, reply) = e {
                assert!(preview.contains("sample"));
                if !preview.contains("撤销") {
                    assert!(!file.exists());
                }
                reply.send(true).unwrap();
            }
        },
    };
    turn.send(&mut session, "create".into()).unwrap();
    server.join().unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "sample");
    let loaded = history.load(&session.id).unwrap();
    assert_eq!(loaded.entries.last().unwrap().visible_text(), "done");
    turn.undo(&loaded.id).unwrap();
    assert!(!file.exists());
    assert!(turn.undo(&loaded.id).is_err());
}

#[cfg(unix)]
#[test]
fn local_integrations_require_approval_and_exchange_stdio_json() {
    use crate::{
        agent::{Agent, WorkspacePolicy},
        history::History,
        turn::{Turn, Update},
    };
    let gateway = Gateway::new("http://127.0.0.1:1").unwrap();
    let doc = EcdsaKeyPair::generate_pkcs8(&ALGO, &SystemRandom::new()).unwrap();
    let client = Client::new(
        gateway,
        device(doc.as_ref()).unwrap(),
        B64.encode(doc),
        Arc::new(|_| {}),
    );
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let history = History::new(root, "test", "workspace");
    let agent = Agent::new(WorkspacePolicy::ask(root).unwrap());
    std::fs::create_dir_all(root.join(".agents/skills/demo")).unwrap();
    std::fs::write(root.join(".agents/skills/demo/SKILL.md"), "test skill").unwrap();
    std::fs::create_dir_all(root.join(".kinoweft")).unwrap();
    let script = r#"read init; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; read ready; read call; echo '{"jsonrpc":"2.0","id":2,"result":{"ok":true}}'"#;
    std::fs::write(
        root.join(".kinoweft/tools.json"),
        json!({"mcp":{"demo":{"program":"sh","args":["-c",script]}},"plugin":{"demo":{"program":"printf","args":["%s"]}}}).to_string(),
    )
    .unwrap();
    let allow = AtomicBool::new(false);
    let turn = Turn {
        policy: &Default::default(),
        max_steps: 12,
        max_points: None,
        effort: None,
        client: &client,
        history: &history,
        agent: Some(&agent),
        model: &Model::default(),
        cancel: &AtomicBool::new(false),
        emit: &|e| {
            if let Update::Approval(_, tx) = e {
                tx.send(allow.load(Ordering::Acquire)).unwrap();
            }
        },
    };
    for (name, args, expected) in [
        ("skill", json!({"name":"demo"}), "test skill"),
        (
            "plugin",
            json!({"server":"demo","input":{"sample":true}}),
            "sample",
        ),
        (
            "mcp",
            json!({"server":"demo","tool":"test","input":{}}),
            "\"ok\":true",
        ),
    ] {
        let request = Call {
            id: "1".into(),
            name: name.into(),
            arguments: args,
            signature: None,
        };
        allow.store(false, Ordering::Release);
        assert!(turn.tool(&request, "session").is_err());
        allow.store(true, Ordering::Release);
        assert!(turn.tool(&request, "session").unwrap().contains(expected));
    }
}

#[test]
fn rejected_browser_callback_returns_promptly_only_for_bound_state() {
    let gateway = Gateway::new("https://example.com").unwrap();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let cancelled = Arc::new(AtomicBool::new(false));
    let timeout = cancelled.clone();
    let browser = thread::spawn(move || {
        let login = Url::parse(&rx.recv().unwrap()).unwrap();
        let params: HashMap<_, _> = login.query_pairs().collect();
        let port = params["port"].parse().unwrap();
        for bad in [
            "error=access_denied&state=wrong".to_string(),
            format!("state={}&error=access_denied&code=bad", params["state"]),
            format!(
                "state={}&state={}&error=access_denied",
                params["state"], params["state"]
            ),
        ] {
            assert!(send_callback(port, &format!("/callback?{bad}")).contains("400 Bad Request"));
        }
        let reply = send_callback(
            port,
            &format!("/callback?error=access_denied&state={}", params["state"]),
        );
        timeout.store(true, Ordering::Release);
        assert!(reply.contains("200 OK"));
        assert!(reply.contains("Content-Type: text/html"));
        assert!(reply.contains("<h1>已取消登录</h1>"));
        assert!(!reply.contains(params["state"].as_ref()));
    });
    let result = gateway.sign_in(
        |url| tx.send(url).unwrap(),
        &cancelled,
        Arc::new(|_| panic!("rejected authorization must not mutate the device")),
    );
    browser.join().unwrap();
    assert!(result.err().unwrap().to_string().contains("已取消"));
}

#[test]
fn manual_sign_in_url_has_no_callback_or_verifier_and_rejects_invalid_codes() {
    let gateway = Gateway::new("https://example.com").unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let result = gateway.sign_in_with_code(
        |automatic, manual| {
            let a = Url::parse(&automatic).unwrap();
            let m = Url::parse(&manual).unwrap();
            let params: HashMap<_, _> = m.query_pairs().collect();
            let normal: HashMap<_, _> = a.query_pairs().collect();
            assert!(!params.contains_key("port") && !params.contains_key("verifier"));
            assert_eq!(params["flow"], "manual");
            for key in ["device", "state", "challenge"] {
                assert_eq!(params[key], normal[key])
            }
            tx.send("wrong".into()).unwrap();
        },
        Some(&rx),
        &AtomicBool::new(false),
        Arc::new(|_| panic!("must not persist")),
    );
    assert!(result.err().unwrap().to_string().contains("授权码格式"));
}
