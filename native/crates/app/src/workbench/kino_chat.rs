//! Native chat in the secondary side bar. Only the active profile and first local
//! folder are in scope. HTTP, process I/O and SQLite always run on workers.
use super::{
    Workbench,
    input_box_view::{InputId, InputLook, InputView},
    layout::Part,
    markdown_view::MarkdownStyle,
};
use crate::{
    commands::Outcome,
    input_box::InputBox,
    markdown::{Block, Inline},
};
use futures::{
    StreamExt,
    channel::mpsc::{UnboundedSender, unbounded},
};
use gpui::{Context, Div, FocusHandle, ScrollHandle, Window, div, prelude::*, px};
use kinoweft_ai::{
    agent::{Agent, WorkspacePolicy},
    api::{Client, Gateway, Model, Profile, SaveCredential},
    history::{History, Mode, Summary, Thread},
    turn::{Turn, Update},
};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};

#[derive(Clone)]
enum Action {
    Earlier,
    Login,
    Logout,
    Checkin,
    Account,
    Pricing,
    Usage,
    New,
    History,
    Load(String),
    Model,
    Mode,
    Send,
    Stop,
    Allow(bool),
    Undo,
    Close,
    Copy,
}
enum Notice {
    Open(String),
    Signed(Client, Profile, Vec<Model>, History),
    Wallet(Profile),
    List(Vec<Summary>),
    Turn(Update),
    Finish(String),
}
type Sink = UnboundedSender<Notice>;
pub(super) struct Chat {
    pub open: bool,
    pub input: InputBox,
    pub view: InputView,
    pub focus: FocusHandle,
    shown: usize,
    busy: bool,
    initialized: bool,
    client: Option<Client>,
    profile: Option<Profile>,
    models: Vec<Model>,
    history: Option<History>,
    thread: Thread,
    recent: Vec<Summary>,
    status: String,
    stream: String,
    request: String,
    cancel: Arc<AtomicBool>,
    pending: Option<(String, mpsc::Sender<bool>)>,
    scroll: ScrollHandle,
    gateway: Option<Gateway>,
    vault: Option<SaveCredential>,
    events: Option<Sink>,
    root: Option<PathBuf>,
    folder: PathBuf,
}
impl Drop for Chat {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}
impl Chat {
    pub(super) fn new(cx: &mut Context<Workbench>) -> Self {
        Self {
            open: false,
            input: InputBox::new(String::new()),
            view: InputView::default(),
            focus: cx.focus_handle(),
            shown: 24,
            busy: false,
            initialized: false,
            client: None,
            profile: None,
            models: vec![],
            history: None,
            thread: Thread::new("", Mode::Ask),
            recent: vec![],
            status: String::new(),
            stream: String::new(),
            request: String::new(),
            cancel: Arc::default(),
            pending: None,
            scroll: ScrollHandle::new(),
            gateway: None,
            vault: None,
            events: None,
            root: None,
            folder: PathBuf::new(),
        }
    }
    fn start(&mut self) -> Sink {
        self.busy = true;
        self.status.clear();
        self.cancel = Arc::default();
        self.recent.clear();
        self.events.as_ref().unwrap().clone()
    }
    fn receive(&mut self, event: Notice, cx: &mut Context<Workbench>) {
        match event {
            Notice::Open(url) => cx.open_url(&url),
            Notice::Signed(client, profile, models, history) => {
                self.client = Some(client);
                self.profile = Some(profile);
                self.thread = Thread::new(models.first().map_or("", |m| &m.id), Mode::Ask);
                self.models = models;
                self.history = Some(history);
            }
            Notice::Wallet(p) => self.profile = Some(p),
            Notice::List(items) => self.recent = items,
            Notice::Turn(Update::Request(id)) => self.request = id,
            Notice::Turn(Update::Saved(t)) => {
                if t.id != self.thread.id {
                    self.shown = 24;
                }
                self.thread = t;
                self.stream.clear();
                self.scroll.scroll_to_bottom();
            }
            Notice::Turn(Update::Delta(text)) => {
                self.stream.push_str(&text);
                self.scroll.scroll_to_bottom();
            }
            Notice::Turn(Update::Approval(text, reply)) => {
                self.pending = Some((text, reply));
                self.scroll.set_offset(gpui::point(px(0.), px(0.)));
            }
            Notice::Finish(status) => {
                self.status = status;
                self.busy = false;
                self.request.clear();
                self.pending = None;
            }
        }
    }
    fn login(&mut self, stored: Option<Vec<u8>>) {
        let Some(gateway) = self.gateway.clone() else { return };
        let save = self.vault.clone().unwrap();
        let tx = self.start();
        let cancel = self.cancel.clone();
        let folder = self.folder.clone();
        let root = self.root.clone();
        worker(tx, move |tx| {
            let client = if let Some(bytes) = stored {
                gateway.restore(&bytes, save)?
            } else {
                gateway.sign_in(
                    |url| {
                        let _ = tx.unbounded_send(Notice::Open(url));
                    },
                    &cancel,
                    save,
                )?
            };
            let profile = client.profile()?;
            let models = client.models()?;
            let history = History::new(
                &folder,
                &profile.user.id,
                &root.as_deref().unwrap_or(std::path::Path::new("")).to_string_lossy(),
            );
            let _ = tx.unbounded_send(Notice::Signed(client, profile, models, history));
            Ok(String::new())
        });
    }
}
fn worker(tx: Sink, run: impl FnOnce(&Sink) -> anyhow::Result<String> + Send + 'static) {
    std::thread::spawn(move || {
        let status = run(&tx).unwrap_or_else(|e| e.to_string());
        let _ = tx.unbounded_send(Notice::Finish(status));
    });
}
impl Workbench {
    pub(super) fn register_kino_chat(&mut self) {
        self.commands.register("kinoweft.toggleChat", |w, _, window, cx| {
            let close = w.kino.open && w.is_part_visible(Part::AuxiliaryBar);
            w.kino.open = !close;
            w.set_part_hidden(Part::AuxiliaryBar, close, cx);
            if close {
                if w.kino.focus.is_focused(window) {
                    window.blur(cx);
                }
            } else {
                if !w.kino.initialized {
                    w.init_kino(cx);
                }
                window.focus(&w.kino.focus, cx);
                w.blink_caret(InputId::KinoChat, window, cx);
            }
            cx.notify();
            Outcome::done()
        });
    }
    fn init_kino(&mut self, cx: &mut Context<Self>) {
        let Some(profile) = self.user_data_profiles.state.as_ref() else {
            self.kino.status = "用户配置尚未就绪".into();
            return;
        };
        self.kino.folder = profile.current.location.clone();
        self.kino.root = self.workspace().and_then(|w| w.folders.first()?.local_path().map(PathBuf::from));
        let gateway = match Gateway::configured() {
            Ok(g) => g,
            Err(e) => {
                self.kino.status = e.to_string();
                return;
            }
        };
        let key = gateway.vault_key(&self.kino.folder.to_string_lossy());
        let load = cx.read_credentials(&key);
        let (vault, mut writes) = unbounded::<Option<Vec<u8>>>();
        self.kino.vault = Some(Arc::new(move |bytes| {
            let _ = vault.unbounded_send(bytes);
        }));
        cx.spawn(async move |_, cx| {
            while let Some(value) = writes.next().await {
                let task = cx.update(|cx| match value {
                    Some(bytes) => cx.write_credentials(&key, "KinoWeft", &bytes),
                    None => cx.delete_credentials(&key),
                });
                let _ = task.await;
            }
        })
        .detach();
        self.kino.gateway = Some(gateway);
        self.kino.initialized = true;
        self.kino.busy = true;
        let (tx, mut rx) = unbounded();
        self.kino.events = Some(tx);
        cx.spawn(async move |w, cx| {
            let stored = load.await.ok().flatten().map(|(_, v)| v);
            let _ = w.update(cx, |w, cx| {
                w.kino.busy = false;
                if stored.is_some() {
                    w.kino.login(stored);
                }
                cx.notify();
            });
            while let Some(event) = rx.next().await {
                if w.update(cx, |w, cx| {
                    w.kino.receive(event, cx);
                    if let Some(view) = w.part_views.get(&super::part_view::CachedPart::Grid(Part::AuxiliaryBar)) {
                        gpui::App::notify(cx, view.entity_id());
                    } else {
                        cx.notify();
                    }
                })
                .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }
    pub(super) fn kino_send(&mut self, cx: &mut Context<Self>) {
        self.kino_action(Action::Send, cx);
    }
    fn kino_action(&mut self, action: Action, cx: &mut Context<Self>) {
        cx.notify();
        let trusted = self.workspace_trust.is_trusted();
        let root = self.workspace().and_then(|w| w.folders.first()?.local_path().map(PathBuf::from));
        let k = &mut self.kino;
        if matches!(action, Action::Stop) {
            k.cancel.store(true, Ordering::Release);
            k.pending = None;
            if let Some(c) = k.client.clone().filter(|_| !k.request.is_empty()) {
                let id = k.request.clone();
                std::thread::spawn(move || {
                    let _ = c.cancel(&id);
                });
            }
            return;
        }
        if let Action::Allow(mut yes) = action {
            if !trusted || root != k.root {
                yes = false;
            }
            if let Some((_, reply)) = k.pending.take() {
                let _ = reply.send(yes);
            }
            return;
        }
        if k.busy {
            return;
        }
        if matches!(action, Action::Login) {
            k.login(None);
            return;
        }
        let Some(client) = k.client.clone() else { return };
        let history = k.history.clone().unwrap();
        match action {
            Action::Account => cx.open_url(&k.gateway.as_ref().unwrap().dashboard()),
            Action::Pricing => cx.open_url(&k.gateway.as_ref().unwrap().pricing()),
            Action::Logout => {
                k.client = None;
                k.profile = None;
                k.history = None;
                k.models.clear();
                k.thread = Thread::new("", Mode::Ask);
                k.input = InputBox::new(String::new());
                k.stream.clear();
                worker(k.start(), move |_| {
                    client.logout()?;
                    Ok(String::new())
                });
            }
            Action::Checkin => worker(k.start(), move |tx| {
                let result = client.checkin()?;
                let _ = tx.unbounded_send(Notice::Wallet(client.profile()?));
                Ok(format!("签到成功 · +{}", result.awarded))
            }),
            Action::Usage => worker(k.start(), move |_| {
                let items = client.usage()?;
                Ok(items
                    .iter()
                    .take(20)
                    .map(|r| format!("{} · {} 分 · {}", r.model, r.usage.points, r.status))
                    .collect::<Vec<_>>()
                    .join("\n"))
            }),
            Action::Earlier => {
                k.shown += 24;
            }
            Action::New => {
                k.shown = 24;
                k.thread = Thread::new(&k.thread.model, k.thread.mode);
                k.recent.clear();
                k.status.clear();
                k.stream.clear();
            }
            Action::History => worker(k.start(), move |tx| {
                let items = history.search("", false, 0)?;
                let empty = items.is_empty();
                let _ = tx.unbounded_send(Notice::List(items));
                Ok(if empty { "暂无本地会话".into() } else { String::new() })
            }),
            Action::Load(id) => worker(k.start(), move |tx| {
                let _ = tx.unbounded_send(Notice::Turn(Update::Saved(history.load(&id)?)));
                Ok(String::new())
            }),
            Action::Mode => {
                k.thread.mode = match k.thread.mode {
                    Mode::Ask => Mode::Plan,
                    Mode::Plan => Mode::Agent,
                    Mode::Agent => Mode::Ask,
                }
            }
            Action::Model => {
                if !k.models.is_empty() {
                    let next = k
                        .models
                        .iter()
                        .position(|m| m.id == k.thread.model)
                        .map_or(0, |i| (i + 1) % k.models.len());
                    k.thread.model.clone_from(&k.models[next].id);
                }
            }
            Action::Copy => {
                if let Some(e) = k.thread.entries.last() {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(e.visible_text().into()));
                }
            }
            Action::Send | Action::Undo => {
                let undo = matches!(action, Action::Undo);
                let prompt = k.input.value.trim().to_string();
                if !undo && prompt.is_empty() {
                    return;
                }
                let Some(model) = k.models.iter().find(|m| m.id == k.thread.model).cloned() else {
                    k.status = "请选择可用模型".into();
                    return;
                };
                if root != k.root {
                    k.status = "工作区已变化，请重新加载窗口".into();
                    return;
                }
                if undo || k.thread.mode == Mode::Agent {
                    if !trusted || root.is_none() {
                        k.status = "请打开受信任的本地文件夹".into();
                        return;
                    }
                    if !undo && !model.tools {
                        k.status = "请选择支持工具的模型".into();
                        return;
                    }
                }
                if !undo {
                    k.input.set_value(String::new());
                }
                let mut thread = k.thread.clone();
                let tx = k.start();
                let cancel = k.cancel.clone();
                worker(tx, move |tx| {
                    let agent = if undo || thread.mode == Mode::Agent {
                        Some(Agent::new(WorkspacePolicy::ask(root.unwrap())?))
                    } else {
                        None
                    };
                    let turn = Turn {
                        client: &client,
                        agent: agent.as_ref(),
                        history: &history,
                        model: &model,
                        cancel: &cancel,
                        emit: &|u| {
                            let _ = tx.unbounded_send(Notice::Turn(u));
                        },
                    };
                    if undo {
                        turn.undo(&thread.id)?;
                        return Ok("已撤销".into());
                    }
                    turn.send(&mut thread, prompt)?;
                    if let Ok(p) = client.profile() {
                        let _ = tx.unbounded_send(Notice::Wallet(p));
                    }
                    Ok(String::new())
                });
            }
            _ => (),
        }
    }
    pub(super) fn kino_panel(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let k = &self.kino;
        let button = |label: &str, action: Action| {
            let key = if let Action::Load(id) = &action { id.as_str() } else { label };
            let primary = matches!(action, Action::Send | Action::Login | Action::Allow(true));
            div()
                .id(gpui::SharedString::from(format!("kino-{key}")))
                .role(gpui::Role::Button)
                .aria_label(label.to_string())
                .cursor_pointer()
                .rounded(px(4.))
                .px(px(7.))
                .py(px(3.))
                .text_size(px(12.))
                .line_height(px(18.))
                .bg(self.color(if primary { "button.background" } else { "button.secondaryBackground" }))
                .text_color(self.foreground_or(if primary { "button.foreground" } else { "button.secondaryForeground" }))
                .hover(|d| d.bg(self.color("button.hoverBackground")))
                .on_click(cx.listener(move |w, _, window, cx| {
                    if matches!(action, Action::Close) {
                        w.execute_command("kinoweft.toggleChat", vec![], window, cx);
                    } else {
                        w.kino_action(action.clone(), cx);
                    }
                }))
                .child(label.to_owned())
        };
        let row = || div().flex().flex_wrap().items_center().gap(px(5.)).flex_shrink_0();
        let mut panel = div()
            .size_full()
            .overflow_hidden()
            .flex()
            .flex_col()
            .p(px(10.))
            .gap(px(9.))
            .bg(self.color("sideBar.background"))
            .text_color(self.foreground_or("sideBar.foreground"))
            .text_size(px(13.))
            .line_height(px(20.));
        let mut header = row().child(div().flex_1().child("KinoWeft"));
        if k.client.is_some() && !k.busy {
            header = header.child(button("新建", Action::New)).child(button("历史", Action::History));
        }
        panel = panel.child(header.child(button("×", Action::Close)));
        if let Some(p) = &k.profile {
            panel = panel.child(
                div()
                    .text_size(px(12.))
                    .child(format!("{}  ·  免费 {}  /  付费 {}", p.user.email, p.wallet.free, p.wallet.paid)),
            );
            if !k.busy {
                let mut account = row()
                    .child(button("账户", Action::Account))
                    .child(button("充值", Action::Pricing))
                    .child(button("明细", Action::Usage))
                    .child(button("退出", Action::Logout));
                if !p.wallet.checked_in {
                    account = account.child(button("签到", Action::Checkin));
                }
                panel = panel.child(account);
            }
        } else if !k.busy {
            panel = panel.child(
                div()
                    .mt(px(22.))
                    .child("登录后开始对话。会话记录保存在本机，只有当前对话与获准的工具结果会发送给模型。"),
            );
            if k.initialized {
                panel = panel.child(row().child(button("使用 Google 登录", Action::Login)));
            }
        }
        let mut body = div()
            .id("kino-transcript")
            .track_scroll(&k.scroll)
            .overflow_y_scroll()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(8.));
        for item in &k.recent {
            body = body.child(button(&item.title, Action::Load(item.id.clone())).flex_shrink_0());
        }
        let mut blocks = vec![];
        let plain = |s: String| {
            Block::Paragraph(Inline {
                text: s,
                ..Default::default()
            })
        };
        if k.recent.is_empty() {
            if k.thread.entries.len() > k.shown && !k.busy {
                body = body.child(button("显示更早消息", Action::Earlier));
            }
            for e in k.thread.entries.iter().rev().take(k.shown).rev() {
                let role = match e.message.role.as_str() {
                    "user" => "你",
                    "tool" => e.message.name.as_deref().unwrap_or("工具"),
                    _ => &e.model,
                };
                let cost = e.usage.as_ref().map(|u| format!("  ·  {} 分", u.points)).unwrap_or_default();
                blocks.push(Block::Heading(
                    5,
                    Inline {
                        text: format!("{role}{cost}"),
                        ..Default::default()
                    },
                ));
                let text = e.visible_text();
                if e.message.role == "assistant" {
                    blocks.extend(crate::markdown::parse(&crate::markdown::MarkdownString {
                        value: text,
                        is_trusted: &serde_json::Value::Null,
                        support_theme_icons: false,
                    }));
                } else {
                    blocks.push(plain(text.chars().take(4000).collect()));
                }
            }
        }
        if !k.stream.is_empty() {
            blocks.push(plain(k.stream.clone()));
        }
        if !k.status.is_empty() {
            blocks.push(plain(k.status.clone()));
        }
        if let Some((preview, _)) = &k.pending {
            blocks.clear();
            blocks.push(plain(preview.clone()));
        }
        let mut footer = div().flex().flex_col().gap(px(7.)).flex_shrink_0();
        if k.pending.is_some() {
            footer = footer.child(
                row()
                    .child(button("允许一次", Action::Allow(true)))
                    .child(button("拒绝", Action::Allow(false))),
            );
        }
        if k.busy {
            footer = footer.child(
                row()
                    .child(if k.pending.is_some() { "等待确认" } else { "处理中…" })
                    .child(button("停止", Action::Stop)),
            );
        } else if k.client.is_some() {
            let model = k.models.iter().find(|m| m.id == k.thread.model).map_or("选择模型", |m| &m.name);
            if let Some(m) = k.models.iter().find(|m| m.id == k.thread.model) {
                footer = footer.child(div().text_size(px(11.)).child(format!(
                    "{} · 输入 {} / 输出 {} 分每百万 token",
                    if m.free { "免费" } else { "付费" },
                    m.input_price,
                    m.output_price
                )));
            }
            let mut options = row()
                .child(button(model, Action::Model))
                .child(button(k.thread.mode.label(), Action::Mode));
            if !k.thread.entries.is_empty() {
                options = options.child(button("复制", Action::Copy)).child(button("撤销编辑", Action::Undo));
            }
            let send = button("发送", Action::Send);
            let focused = k.focus.is_focused(window);
            footer = footer.child(options).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h(px(32.))
                            .px(px(6.))
                            .bg(self.color("input.background"))
                            .border_1()
                            .border_color(self.color(if focused { "focusBorder" } else { "input.border" }))
                            .child(self.input_text(
                                InputId::KinoChat,
                                InputLook {
                                    password: false,
                                    placeholder: Some("输入问题…".into()),
                                    focused,
                                },
                                cx,
                            )),
                    )
                    .child(send),
            );
        }
        let style = MarkdownStyle {
            font_size: 13.,
            line_height: 20.,
            foreground: self.color("foreground"),
            link_foreground: self.color("textLink.foreground"),
            action_handler: Some(|_, url, _, cx| {
                if url.starts_with("https://") {
                    cx.open_url(url);
                }
            }),
            code_foreground: None,
            code_background: None,
            selectable: true,
            code_font: None,
        };
        let transcript = self.selectable_markdown_blocks("kino-messages", &blocks, style, cx).flex_shrink_0();
        panel.child(body.child(transcript)).child(footer)
    }
}

#[cfg(test)]
#[gpui::test]
fn kino_chat_toggles_the_native_sidebar_and_preserves_input(cx: &mut gpui::TestAppContext) {
    use crate::{host_sync::HostSync, languages::Languages, theme::load_theme};
    let root = PathBuf::from(env!("VSCODE_SRC"));
    let theme = load_theme(
        &[exthost::scan::scan_extension(&root.join("extensions/theme-defaults"), true).unwrap()],
        "Dark Modern",
    )
    .unwrap();
    let (view, cx) = cx.add_window_view(|_, cx| {
        Workbench::new(
            theme,
            root,
            None,
            Languages::new(&[]),
            crate::default_settings(),
            HostSync::new(mpsc::channel().0),
            cx,
        )
    });
    cx.run_until_parked();
    view.update_in(cx, |w, win, cx| {
        w.execute_command("kinoweft.toggleChat", vec![], win, cx);
        assert!(w.kino.open && w.is_part_visible(Part::AuxiliaryBar));
        w.edit_input_box(InputId::KinoChat, win, cx, |i| i.insert(None, "你好"));
    });
    cx.run_until_parked();
    cx.update(|win, cx| drop(win.draw(cx)));
    view.update_in(cx, |w, win, cx| {
        w.execute_command("kinoweft.toggleChat", vec![], win, cx);
        assert!(!w.kino.open && !w.is_part_visible(Part::AuxiliaryBar));
        assert_eq!(w.kino.input.value, "你好");
    });
}
