//! Native host. The view sees a fixed command list, never the session or vault key.
use security_framework::{
    passwords::{get_generic_password, set_generic_password},
    random::SecRandom,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, RunEvent, WindowEvent,
};
use tokio::sync::oneshot;
const SERVICE: &str = "local.lipa.drive";
const ACCOUNT: &str = "settings-v1";
const LOST: &str = "Сервис диска недоступен. Перезапустите Lipa Drive.";
const LOCKED: &str = "Проверьте доступ к Связке ключей macOS.";
type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;
struct Drive {
    input: Mutex<ChildStdin>,
    pending: Pending,
    next: AtomicU64,
    new_key: Mutex<Option<Vec<u8>>>,
    exiting: AtomicBool,
    done: AtomicBool,
    _lock: File,
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}
fn reveal(target: &str) -> Reply {
    if !Command::new("/usr/bin/open")
        .arg(target)
        .status()
        .is_ok_and(|s| s.success())
    {
        return Err("Не удалось открыть выбранный объект.".into());
    }
    Ok(Value::Null)
}
impl Drive {
    fn launch(
        app: &AppHandle,
        folder: &Path,
        resources: &Path,
        status: MenuItem<tauri::Wry>,
    ) -> Result<Self, String> {
        fs::create_dir_all(folder).map_err(|_| "Не удалось создать папку приложения.")?;
        let lock = File::create(folder.join("instance")).map_err(|_| LOST)?;
        lock.try_lock().map_err(|_| "Lipa Drive уже запущен.")?;
        let fresh = !folder.join("settings.json").exists();
        let key = if fresh {
            let mut k = vec![0; 32];
            SecRandom::default()
                .copy_bytes(&mut k)
                .map_err(|_| LOCKED)?;
            k
        } else {
            get_generic_password(SERVICE, ACCOUNT).map_err(|_| LOCKED)?
        };
        if key.len() != 32 {
            return Err(LOCKED.into());
        }
        let mut child = Command::new(resources.join("node"))
            .arg(resources.join("service/worker.js"))
            .current_dir(resources)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_EXTRA_CA_CERTS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| LOST)?;
        let mut input = child.stdin.take().ok_or(LOST)?;
        writeln!(input, "{}", json!({"init":{"path":folder,"key":key}})).map_err(|_| LOST)?;
        let reader = BufReader::new(child.stdout.take().ok_or(LOST)?);
        let pending: Pending = Default::default();
        let replies = pending.clone();
        let handle = app.clone();
        std::thread::spawn(move || {
            let mut menu_text = String::new();
            for line in reader.lines().map_while(Result::ok) {
                let Ok(mut msg) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if msg["event"] == "state" {
                    if let Some(label) = msg["data"]["menu"].as_str() {
                        if label != menu_text {
                            let _ = status.set_text(label);
                            menu_text = label.to_owned();
                        }
                    }
                    let _ = handle.emit_to("main", "drive-state", msg["data"].take());
                } else if let Some(id) = msg["id"].as_u64() {
                    if let Some(tx) = replies.lock().unwrap().remove(&id) {
                        let result = if let Some(e) = msg["error"].as_str() {
                            Err(e.to_owned())
                        } else {
                            Ok(msg["data"].take())
                        };
                        let _ = tx.send(result);
                    }
                }
            }
            let _ = child.wait();
            replies.lock().unwrap().clear();
            let _ = status.set_text("Сервис недоступен");
            let _ = handle.emit_to("main", "drive-error", LOST);
        });
        Ok(Self {
            input: Mutex::new(input),
            pending,
            next: AtomicU64::new(1),
            new_key: Mutex::new(fresh.then_some(key)),
            exiting: AtomicBool::new(false),
            done: AtomicBool::new(false),
            _lock: lock,
        })
    }
    fn persist_key(&self) -> Result<(), String> {
        let mut key = self.new_key.lock().unwrap();
        if let Some(ref k) = *key {
            set_generic_password(SERVICE, ACCOUNT, k).map_err(|_| LOCKED)?;
            *key = None;
        }
        Ok(())
    }
    async fn request(&self, action: &str, arg: Value) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if writeln!(
            self.input.lock().unwrap(),
            "{}",
            json!({"action":action,"id":id,"arg":arg})
        )
        .is_err()
        {
            self.pending.lock().unwrap().remove(&id);
            return Err(LOST.into());
        }
        let wait = if action == "shutdown" { 25 } else { 70 };
        match tokio::time::timeout(Duration::from_secs(wait), rx).await {
            Ok(Ok(reply)) => reply,
            _ => {
                self.pending.lock().unwrap().remove(&id);
                Err("Сервис не ответил вовремя. Проверьте подключение.".into())
            }
        }
    }
}
#[tauri::command]
async fn drive(app: AppHandle, action: String, mut arg: Value) -> Reply {
    let worker = app.try_state::<Drive>().ok_or(LOST)?;
    match action.as_str() {
        "developer" => return reveal("https://my.telegram.org/apps"),
        "cache" => {
            if arg == false {
                let Some(dir) = rfd::AsyncFileDialog::new()
                    .set_title("Кэш Lipa Drive")
                    .pick_folder()
                    .await
                else {
                    return Ok(Value::Null);
                };
                arg = json!(dir.path());
            } else {
                arg = Value::Null;
            }
            worker.persist_key()?;
        }
        "autoMount" | "saveNetwork" | "key" => worker.persist_key()?,
        "state" | "probe" | "qr" | "phone" | "code" | "password" | "resetLogin" | "mount"
        | "unmount" | "sync" | "openMessage" | "revealFile" | "clearHistory" | "retry"
        | "labelLegacy" | "encryption" | "logout" | "openDrive" => {}
        _ => return Err("Команда недоступна.".into()),
    }
    let reply = worker.request(&action, arg).await?;
    if action == "openMessage" {
        // The webview supplies only an opaque receipt ID. The service resolves it
        // against the current account's catalog. Never accept an arbitrary URL.
        let invalid = "Сообщение недоступно.";
        let channel = reply["channel"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|id| *id > 0)
            .ok_or(invalid)?;
        let post = reply["post"].as_u64().filter(|id| *id > 0).ok_or(invalid)?;
        return reveal(&format!("tg://privatepost?channel={channel}&post={post}")).map_err(|_| {
            "Не удалось открыть сообщение. Проверьте, установлен ли Telegram на Mac.".into()
        });
    }
    if action == "revealFile" {
        let invalid = "Файл недоступен на диске.";
        let relative = reply.as_str().ok_or(invalid)?;
        if relative
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(invalid.into());
        }
        let item = app
            .path()
            .home_dir()
            .map_err(|_| LOST)?
            .join("Lipa Drive")
            .join(relative);
        // -R selects the item without opening or executing its contents.
        if !Command::new("/usr/bin/open")
            .arg("-R")
            .arg(item)
            .status()
            .is_ok_and(|s| s.success())
        {
            return Err(invalid.into());
        }
        return Ok(Value::Null);
    }
    if action == "openDrive" {
        let folder = app.path().home_dir().map_err(|_| LOST)?.join("Lipa Drive");
        if reply.as_str() != folder.to_str() {
            return Err("Диск не подключён.".into());
        }
        return reveal(folder.to_str().ok_or(LOST)?);
    }
    Ok(reply)
}

fn quit(app: &AppHandle) {
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        let w = h.state::<Drive>();
        if w.exiting.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Err(message) = w.request("shutdown", json!(false)).await {
            show(&h);
            use rfd::{MessageButtons, MessageDialogResult, MessageLevel};
            let force = "Всё равно выйти".to_owned();
            let answer = rfd::AsyncMessageDialog::new()
                .set_title("Lipa Drive")
                .set_description(format!(
                    "{message}\nПри выходе возможна потеря незавершённых изменений."
                ))
                .set_level(MessageLevel::Warning)
                .set_buttons(MessageButtons::OkCancelCustom(
                    "Остаться".into(),
                    force.clone(),
                ))
                .show()
                .await;
            if answer != MessageDialogResult::Custom(force) {
                w.exiting.store(false, Ordering::SeqCst);
                return;
            }
            let _ = w.request("shutdown", json!(true)).await;
        }
        w.done.store(true, Ordering::SeqCst);
        h.exit(0);
    });
}
fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let folder = app.path().app_data_dir()?;
            let resources = app.path().resource_dir()?;
            let status =
                MenuItem::with_id(app, "status", "Запускаем Lipa Drive…", false, None::<&str>)?;
            let drive = match Drive::launch(app.handle(), &folder, &resources, status.clone()) {
                Ok(d) => d,
                Err(msg) => {
                    rfd::MessageDialog::new()
                        .set_title("Lipa Drive")
                        .set_description(msg)
                        .show();
                    std::process::exit(1);
                }
            };
            app.manage(drive);
            let open = MenuItem::with_id(app, "open", "Открыть Lipa Drive", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "exit", "Завершить Lipa Drive", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&status, &open, &exit])?;
            TrayIconBuilder::new()
                .icon_templated(tauri::image::Image::from_bytes(include_bytes!(
                    "../../art/tray.png"
                ))?)
                .tooltip("Lipa Drive")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show(app),
                    "exit" => quit(app),
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![drive])
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Could not start Lipa Drive");
    app.run(|handle, event| match event {
        RunEvent::Reopen { .. } => show(handle),
        RunEvent::ExitRequested { api, .. } => {
            if !handle.state::<Drive>().done.load(Ordering::SeqCst) {
                api.prevent_exit();
                quit(handle);
            }
        }
        _ => {}
    });
}
