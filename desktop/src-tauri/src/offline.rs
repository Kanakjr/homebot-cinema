//! "On this Mac": files from the server library downloaded to this Mac, to watch without a connection (hotel
//! Wi-Fi, planes).
//!
//! - The web UI asks for a library file by its id (`offline-add` over `shell_ipc`, see shell.rs). It never hands over
//!   a URL or a path. The address is rebuilt on every attempt from the server this app is set up for:
//!   `/api/downloads/stream/lf_<id>/video.mp4/?direct=1` (the original bytes: no MP4 swap, no remux). So a download
//!   started at home over the local address resumes over the public one from a hotel.
//! - Files go to ~/Movies/HomeBot Cinema/ (`Movies/<Title (Year)>/`, `TV/<Title>/Season NN/`), written as
//!   `<name>.part` and renamed once complete. The list lives in the app's data folder (`offline/library.json`),
//!   posters next to it.
//! - Resume: `Range: bytes=<size of the .part>-`. A response is used only when it is a 206 from exactly that offset
//!   with the expected total (or a 200 of the whole file when starting from 0). Redirects are never followed and
//!   HTML is never written: an expired sign-in answers 302 to the Cloudflare login page. Network errors retry with
//!   backoff for as long as the download is not paused, so sleep, captive portals and flaky Wi-Fi only delay it.
//! - Sign-in: the Cloudflare Access cookie is read from the web view before each attempt (never logged). Without a
//!   usable one the download stops as "sign in to continue" and starts again when the web UI next asks for the list.
//! - The bundled page `offline.html` lists and plays the downloads. Its `offline_*` commands are granted to the app's
//!   own pages only (capabilities/default.json), never to the remote web UI.

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Url};

/// Downloads running at the same time (the rest wait their turn).
const MAX_ACTIVE: usize = 2;
/// Never fill the disk: keep this much free after a download.
const KEEP_FREE: u64 = 1 << 30;
const PROGRESS_EVERY: Duration = Duration::from_millis(500);
const SAVE_EVERY: Duration = Duration::from_secs(5);
const MAX_POSTER_BYTES: usize = 4 << 20;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Queued,
    Downloading,
    Paused,
    /// The sign-in is missing or expired: waits for the web UI (which signs in again) to be opened.
    Signin,
    Failed,
    Done,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// "lf_<file id>", the same id the server uses for library streams
    pub id: String,
    pub file_id: u64,
    #[serde(default)]
    pub library_id: Option<u64>,
    /// "movie" or "series"
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub year: Option<i64>,
    #[serde(default)]
    pub season: Option<i64>,
    #[serde(default)]
    pub episode: Option<i64>,
    #[serde(default)]
    pub imdb_id: Option<String>,
    /// The file's name on the server
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub bytes: u64,
    pub state: State,
    #[serde(default)]
    pub error: Option<String>,
    /// Relative to the videos folder
    pub path: String,
    /// File name in the posters folder
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub poster_url: Option<String>,
    #[serde(default)]
    pub resolution: Option<String>,
    #[serde(default)]
    pub codec: Option<String>,
    pub added_at: u64,
    #[serde(default)]
    pub done_at: Option<u64>,
    /// Resume point and length in seconds, kept by the offline player
    #[serde(default)]
    pub position: f64,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub watched: bool,
}

pub struct Offline {
    items: Mutex<Vec<Item>>,
    /// Running downloads and their stop flags. Lock order: `items` before `running`.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
    videos: PathBuf,
    meta: PathBuf,
    last_progress: Mutex<Option<Instant>>,
    caffeinate: Mutex<Option<std::process::Child>>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ---- names and paths ---------------------------------------------------------------------------------------------

/// One path component from text the page sent: no separators, no control characters, no leading dot, bounded.
pub fn safe_component(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches(|c: char| c == '.' || c == ' ');
    let out: String = trimmed.chars().take(max_chars).collect();
    let out = out.trim_end_matches(|c: char| c == '.' || c == ' ');
    if out.is_empty() {
        "Untitled".into()
    } else {
        out.to_string()
    }
}

/// Where a download goes, relative to the videos folder.
pub fn relative_path(kind: &str, title: &str, year: Option<i64>, season: Option<i64>, name: &str) -> String {
    let title = safe_component(title, 100);
    let name = safe_component(name, 180);
    if kind == "series" {
        match season {
            Some(s) => format!("TV/{title}/Season {s:02}/{name}"),
            None => format!("TV/{title}/{name}"),
        }
    } else {
        match year {
            Some(y) => format!("Movies/{title} ({y})/{name}"),
            None => format!("Movies/{title}/{name}"),
        }
    }
}

fn part_path(p: &Path) -> PathBuf {
    let mut s = p.as_os_str().to_os_string();
    s.push(".part");
    PathBuf::from(s)
}

/// Bytes free on the volume holding `dir` (the nearest folder that exists).
fn free_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let existing = dir.ancestors().find(|d| d.exists())?;
    let c = std::ffi::CString::new(existing.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

pub fn human(bytes: u64) -> String {
    let b = bytes as f64;
    if b >= 1e9 {
        format!("{:.1} GB", b / 1e9)
    } else if b >= 1e6 {
        format!("{:.0} MB", b / 1e6)
    } else {
        format!("{:.0} KB", b / 1e3)
    }
}

// ---- what to do with a response (pure, tested) ---------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub enum Decision {
    /// 206 from our offset: append.
    Append,
    /// The whole file from byte 0 (200, or 206 from 0): write from the start.
    FromStart,
    /// The server's copy has another size, or answered from another offset: start over (with this size).
    Restart(u64),
    /// Not signed in (any redirect, 401, 403, or an HTML page).
    Signin,
    /// The file is no longer on the server.
    Gone,
    /// Try again later (server error, odd answer).
    Retry(String),
}

/// `bytes <start>-<end>/<total>` -> (start, total)
pub fn parse_content_range(v: &str) -> Option<(u64, u64)> {
    let rest = v.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, _end) = range.split_once('-')?;
    Some((start.trim().parse().ok()?, total.trim().parse().ok()?))
}

pub fn decide(status: u16, offset: u64, expected: u64, content_range: Option<&str>, content_type: Option<&str>, content_length: Option<u64>) -> Decision {
    if (300..400).contains(&status) || status == 401 || status == 403 {
        return Decision::Signin;
    }
    if content_type.map_or(false, |t| t.to_ascii_lowercase().starts_with("text/html")) {
        return Decision::Signin;
    }
    match status {
        404 => Decision::Gone,
        206 => match content_range.and_then(parse_content_range) {
            Some((_, total)) if total != expected => Decision::Restart(total),
            Some((start, _)) if start == offset => {
                if offset == 0 {
                    Decision::FromStart
                } else {
                    Decision::Append
                }
            }
            Some(_) => Decision::Restart(expected),
            None => Decision::Retry("the server sent a partial answer without a range".into()),
        },
        200 => match content_length {
            Some(len) if len != expected => Decision::Restart(len),
            _ => Decision::FromStart,
        },
        // asked for bytes past the end: the server's copy is shorter now
        416 => match content_range.and_then(|v| v.trim().strip_prefix("bytes */")?.trim().parse::<u64>().ok()) {
            Some(total) => Decision::Restart(total),
            None => Decision::Retry("range not satisfiable".into()),
        },
        s => Decision::Retry(format!("the server answered {s}")),
    }
}

/// Seconds to wait before the n-th retry in a row (1-based): 2, 4, 8 ... up to a minute.
pub fn backoff(n: u32) -> u64 {
    (1u64 << n.min(6)).min(60)
}

// ---- the store -----------------------------------------------------------------------------------------------------

impl Offline {
    pub fn load(app: &AppHandle) -> Offline {
        let meta = match std::env::var("CINEMA_CONFIG_DIR") {
            Ok(d) if !d.is_empty() => PathBuf::from(d).join("offline"),
            _ => app.path().app_data_dir().map(|d| d.join("offline")).unwrap_or_else(|_| std::env::temp_dir().join("cinema-offline")),
        };
        let videos = match std::env::var("CINEMA_OFFLINE_DIR") {
            Ok(d) if !d.is_empty() => PathBuf::from(d),
            _ => app.path().video_dir().map(|d| d.join("HomeBot Cinema")).unwrap_or_else(|_| meta.join("videos")),
        };
        let mut items: Vec<Item> = std::fs::read_to_string(meta.join("library.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        // A download running when the app quit resumes; a finished file removed in Finder leaves the list.
        items.retain(|it| it.state != State::Done || videos.join(&it.path).exists());
        for it in items.iter_mut() {
            if it.state == State::Downloading {
                it.state = State::Queued;
            }
            if it.state != State::Done {
                it.bytes = std::fs::metadata(part_path(&videos.join(&it.path))).map(|m| m.len()).unwrap_or(0);
            }
        }
        eprintln!("[offline] {} download(s) on this Mac", items.len());
        Offline {
            items: Mutex::new(items),
            running: Mutex::new(HashMap::new()),
            videos,
            meta,
            last_progress: Mutex::new(None),
            caffeinate: Mutex::new(None),
        }
    }

    fn save(&self) {
        let items = self.items.lock().unwrap().clone();
        let _ = std::fs::create_dir_all(&self.meta);
        let tmp = self.meta.join("library.json.tmp");
        if let Ok(body) = serde_json::to_vec_pretty(&items) {
            if std::fs::write(&tmp, body).is_ok() {
                let _ = std::fs::rename(&tmp, self.meta.join("library.json"));
            }
        }
    }

    fn update<F: FnOnce(&mut Item)>(&self, id: &str, f: F) -> Option<Item> {
        let mut items = self.items.lock().unwrap();
        let it = items.iter_mut().find(|i| i.id == id)?;
        f(it);
        Some(it.clone())
    }

    fn get(&self, id: &str) -> Option<Item> {
        self.items.lock().unwrap().iter().find(|i| i.id == id).cloned()
    }

    pub fn has_finished(&self) -> bool {
        self.items.lock().unwrap().iter().any(|i| i.state == State::Done)
    }

    fn poster_path(&self, name: &str) -> PathBuf {
        self.meta.join("posters").join(name)
    }
}

fn store(app: &AppHandle) -> tauri::State<'_, Offline> {
    app.state::<Offline>()
}

// ---- pages: state out ----------------------------------------------------------------------------------------------

/// The short form every page gets on each change: id, state, progress.
fn summary(items: &[Item]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|i| json!({ "id": i.id, "state": i.state, "bytes": i.bytes, "size": i.size, "error": i.error }))
            .collect(),
    )
}

/// Tell the page (web UI or offline.html) what changed. Progress alone is sent at most twice a second.
fn emit(app: &AppHandle, progress_only: bool) {
    let off = store(app);
    if progress_only {
        let mut last = off.last_progress.lock().unwrap();
        if last.map_or(false, |t| t.elapsed() < PROGRESS_EVERY) {
            return;
        }
        *last = Some(Instant::now());
    }
    let payload = json!({ "items": summary(&off.items.lock().unwrap()) }).to_string();
    if let Some(w) = app.get_webview_window("main") {
        let lit = serde_json::to_string(&payload).unwrap();
        let _ = w.eval(format!("window.__cinemaOfflineDispatch&&window.__cinemaOfflineDispatch({lit})"));
    }
}

// ---- pages: requests in --------------------------------------------------------------------------------------------

fn str_field(v: &Value, key: &str, max: usize) -> Option<String> {
    let s = v.get(key)?.as_str()?.trim();
    (!s.is_empty() && s.chars().count() <= max).then(|| s.to_string())
}

fn int_field(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_i64)
}

/// A poster address the app may fetch: https only, and not on the local network.
fn poster_url_ok(u: &str) -> bool {
    match Url::parse(u) {
        Ok(p) if p.scheme() == "https" => match p.host_str() {
            Some(h) => {
                let bare = h.trim_start_matches('[').trim_end_matches(']');
                !(h == "localhost" || h.ends_with(".local") || bare.parse::<std::net::IpAddr>().is_ok())
            }
            None => false,
        },
        _ => false,
    }
}

/// One entry from the web UI -> a new item, or why it is refused.
pub fn item_from_page(v: &Value, path_taken: &dyn Fn(&str) -> bool) -> Result<Item, String> {
    let file_id = v.get("fileId").and_then(Value::as_u64).filter(|n| *n > 0).ok_or("fileId must be a positive number")?;
    let size = v.get("size").and_then(Value::as_u64).filter(|n| *n > 0).ok_or("size must be a positive number")?;
    let kind = match v.get("type").and_then(Value::as_str) {
        Some("series") => "series",
        _ => "movie",
    };
    let title = str_field(v, "title", 300).ok_or("title is missing")?;
    let name = str_field(v, "name", 500).ok_or("name is missing")?;
    let season = int_field(v, "season").filter(|n| (0..10_000).contains(n));
    let episode = int_field(v, "episode").filter(|n| (0..100_000).contains(n));
    let year = int_field(v, "year").filter(|n| (1800..3000).contains(n));
    let imdb_id = str_field(v, "imdbId", 20).filter(|s| s.len() > 2 && s.starts_with("tt") && s[2..].chars().all(|c| c.is_ascii_digit()));
    let poster_url = str_field(v, "poster", 2048).filter(|u| poster_url_ok(u));
    let mut path = relative_path(kind, &title, year, season, &name);
    if path_taken(&path) {
        let (dir, file) = path.rsplit_once('/').unwrap_or(("", &path));
        path = format!("{dir}/{file_id} {file}");
    }
    Ok(Item {
        id: format!("lf_{file_id}"),
        file_id,
        library_id: v.get("libraryId").and_then(Value::as_u64),
        kind: kind.into(),
        title,
        year,
        season,
        episode,
        imdb_id,
        name,
        size,
        bytes: 0,
        state: State::Queued,
        error: None,
        path,
        poster: None,
        poster_url,
        resolution: str_field(v, "resolution", 32),
        codec: str_field(v, "codec", 32),
        added_at: now(),
        done_at: None,
        position: 0.0,
        duration: 0.0,
        watched: false,
    })
}

/// shell_ipc `offline-add` { items: [...] } from the web UI.
pub fn add_from_page(app: &AppHandle, arg: Option<&Value>) {
    let entries = arg.and_then(|a| a.get("items")).and_then(Value::as_array).cloned().unwrap_or_default();
    let off = store(app);
    let mut posters = Vec::new();
    {
        let mut items = off.items.lock().unwrap();
        for e in entries.iter().take(500) {
            let id = e.get("fileId").and_then(Value::as_u64).map(|n| format!("lf_{n}"));
            if let Some(existing) = id.as_deref().and_then(|id| items.iter_mut().find(|i| i.id == id)) {
                // asking again retries one that stopped
                if matches!(existing.state, State::Failed | State::Signin | State::Paused) {
                    existing.state = State::Queued;
                    existing.error = None;
                }
                continue;
            }
            let taken = |p: &str| items.iter().any(|i| i.path == p);
            match item_from_page(e, &taken) {
                Ok(it) => {
                    eprintln!("[offline] queued {} ({})", it.id, human(it.size));
                    if let Some(u) = &it.poster_url {
                        posters.push((it.id.clone(), u.clone()));
                    }
                    items.push(it);
                }
                Err(err) => eprintln!("[offline] refused an entry: {err}"),
            }
        }
    }
    off.save();
    emit(app, false);
    pump(app);
    for (id, url) in posters {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { fetch_poster(&app, &id, &url).await });
    }
}

/// shell_ipc `offline-cancel` { id } from the web UI: stops and forgets an unfinished download (never a finished one).
pub fn cancel_from_page(app: &AppHandle, arg: Option<&Value>) {
    let Some(id) = arg.and_then(|a| a.get("id")).and_then(Value::as_str) else { return };
    if store(app).get(id).map_or(false, |i| i.state != State::Done) {
        remove(app, id);
    }
}

/// shell_ipc `offline-sync`: send the list now, and try again the downloads that were waiting for a sign-in (the
/// web UI asking means it is open, so the sign-in is fresh).
pub fn sync_from_page(app: &AppHandle) {
    let off = store(app);
    let mut changed = false;
    for it in off.items.lock().unwrap().iter_mut() {
        if it.state == State::Signin {
            it.state = State::Queued;
            it.error = None;
            changed = true;
        }
    }
    if changed {
        off.save();
        pump(app);
    }
    emit(app, false);
}

// ---- downloading ---------------------------------------------------------------------------------------------------

/// Start queued downloads while fewer than MAX_ACTIVE run.
pub fn pump(app: &AppHandle) {
    let off = store(app);
    let mut start = Vec::new();
    {
        let mut items = off.items.lock().unwrap();
        let mut running = off.running.lock().unwrap();
        for it in items.iter_mut() {
            if running.len() >= MAX_ACTIVE {
                break;
            }
            if it.state == State::Queued && !running.contains_key(&it.id) {
                it.state = State::Downloading;
                it.error = None;
                let flag = Arc::new(AtomicBool::new(false));
                running.insert(it.id.clone(), flag.clone());
                start.push((it.id.clone(), flag));
            }
        }
    }
    keep_awake(app);
    if start.is_empty() {
        return;
    }
    off.save();
    emit(app, false);
    for (id, flag) in start {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            run(&app, &id, &flag).await;
            let off = store(&app);
            off.running.lock().unwrap().remove(&id);
            // stopped by the user mid-way (pause): it must not look like it is still downloading
            off.update(&id, |i| {
                if i.state == State::Downloading {
                    i.state = State::Paused;
                }
            });
            off.save();
            emit(&app, false);
            pump(&app);
        });
    }
}

/// While anything downloads, stop the Mac from idle-sleeping (`caffeinate -i`, tied to this process).
fn keep_awake(app: &AppHandle) {
    let off = store(app);
    let busy = !off.running.lock().unwrap().is_empty();
    let mut child = off.caffeinate.lock().unwrap();
    if busy && child.is_none() {
        *child = std::process::Command::new("/usr/bin/caffeinate")
            .args(["-i", "-w", &std::process::id().to_string()])
            .spawn()
            .ok();
    } else if !busy {
        if let Some(mut c) = child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

enum Stop {
    /// Paused or removed by the user.
    Stopped,
    Signin,
    Fatal(String),
    Retry { msg: String, progressed: bool },
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(60))
            .user_agent(concat!("HomeBotCinema-Desktop/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client")
    })
}

/// Where to download from right now, and the sign-in to send. At home (the window shows the local address) the
/// local server; otherwise the public address. Blocking (reads cookies): never on the main thread.
fn endpoint(app: &AppHandle) -> Option<(Url, Option<String>)> {
    let s = crate::current_server(app)?;
    let public = Url::parse(&s.public).ok()?;
    let local = if s.local.is_empty() { None } else { Url::parse(&s.local).ok() };
    let win = app.get_webview_window("main")?;
    let token = crate::home::access_token(&win, &public, local.as_ref());
    let on_local = match (&local, win.url()) {
        (Some(l), Ok(cur)) => crate::home::same_origin(&cur, l),
        _ => false,
    };
    Some((if on_local { local.unwrap() } else { public }, token))
}

async fn run(app: &AppHandle, id: &str, stop: &AtomicBool) {
    let mut failures = 0u32;
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        match attempt(app, id, stop).await {
            Ok(()) => return,
            Err(Stop::Stopped) => return,
            Err(Stop::Signin) => {
                eprintln!("[offline] {id}: sign-in needed");
                store(app).update(id, |i| {
                    i.state = State::Signin;
                    i.error = Some("A sign-in page answered (hotel Wi-Fi or Cinema): sign in, then open the library and the download continues".into());
                });
                return;
            }
            Err(Stop::Fatal(msg)) => {
                eprintln!("[offline] {id}: failed: {msg}");
                store(app).update(id, |i| {
                    i.state = State::Failed;
                    i.error = Some(msg);
                });
                return;
            }
            Err(Stop::Retry { msg, progressed }) => {
                failures = if progressed { 1 } else { failures + 1 };
                let wait = backoff(failures);
                eprintln!("[offline] {id}: {msg}; retrying in {wait} s");
                store(app).update(id, |i| i.error = Some(format!("{msg}. Retrying…")));
                emit(app, false);
                for _ in 0..wait * 4 {
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                    sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }
}

async fn sleep(d: Duration) {
    // tauri's runtime is tokio; spawn_blocking keeps this free of tokio feature flags
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

/// One try: connect, check the answer, write until the end or an error. Ok(()) = the file is complete.
async fn attempt(app: &AppHandle, id: &str, stop: &AtomicBool) -> Result<(), Stop> {
    let off = store(app);
    let item = off.get(id).ok_or(Stop::Stopped)?;
    let target = off.videos.join(&item.path);
    let part = part_path(&target);
    let dir = target.parent().ok_or_else(|| Stop::Fatal("bad path".into()))?.to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| Stop::Fatal(format!("Cannot create the folder {}: {e}", dir.display())))?;
    let mut offset = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if offset > item.size {
        offset = 0;
        let _ = std::fs::remove_file(&part);
    }
    if offset == item.size {
        return finish(app, id, &part, &target);
    }
    if let Some(free) = free_space(&dir) {
        let need = item.size - offset;
        if free < need + KEEP_FREE {
            return Err(Stop::Fatal(format!("Not enough space on this Mac: needs {}, {} free", human(need), human(free))));
        }
    }

    let app2 = app.clone();
    let ep = tauri::async_runtime::spawn_blocking(move || endpoint(&app2)).await.ok().flatten();
    let Some((origin, token)) = ep else { return Err(Stop::Fatal("No server is set up in this app".into())) };
    let mut url = origin
        .join(&format!("/api/downloads/stream/lf_{}/video.mp4/", item.file_id))
        .map_err(|e| Stop::Fatal(e.to_string()))?;
    url.set_query(Some("direct=1"));
    let mut req = client().get(url).header(reqwest::header::RANGE, format!("bytes={offset}-"));
    if let Some(t) = &token {
        req = req.header(reqwest::header::COOKIE, format!("CF_Authorization={t}"));
    } else if origin.scheme() == "https" {
        return Err(Stop::Signin);
    }
    let resp = req.send().await.map_err(|e| Stop::Retry { msg: net_error(&e), progressed: false })?;
    let h = resp.headers();
    let header = |n: reqwest::header::HeaderName| h.get(n).and_then(|v| v.to_str().ok()).map(String::from);
    let decision = decide(
        resp.status().as_u16(),
        offset,
        item.size,
        header(reqwest::header::CONTENT_RANGE).as_deref(),
        header(reqwest::header::CONTENT_TYPE).as_deref(),
        resp.content_length(),
    );
    let append = match decision {
        Decision::Append => true,
        Decision::FromStart => false,
        Decision::Restart(total) => {
            eprintln!("[offline] {id}: unexpected range or size ({} -> {total}); starting over", item.size);
            let _ = std::fs::remove_file(&part);
            off.update(id, |i| {
                i.size = total;
                i.bytes = 0;
            });
            return Err(Stop::Retry { msg: "The file changed on the server".into(), progressed: true });
        }
        Decision::Signin => return Err(Stop::Signin),
        Decision::Gone => return Err(Stop::Fatal("This file is no longer on the server".into())),
        Decision::Retry(msg) => return Err(Stop::Retry { msg, progressed: false }),
    };
    if !append {
        offset = 0;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&part)
        .map_err(|e| Stop::Fatal(format!("Cannot write {}: {e}", part.display())))?;
    off.update(id, |i| {
        i.bytes = offset;
        i.error = None;
    });
    emit(app, false);

    let mut resp = resp;
    let mut written = offset;
    let mut last_save = Instant::now();
    loop {
        if stop.load(Ordering::SeqCst) {
            let _ = file.flush();
            off.update(id, |i| i.bytes = written);
            return Err(Stop::Stopped);
        }
        match resp.chunk().await {
            Ok(Some(bytes)) => {
                if written + bytes.len() as u64 > item.size {
                    drop(file);
                    let _ = std::fs::remove_file(&part);
                    return Err(Stop::Retry { msg: "The server sent more than expected".into(), progressed: true });
                }
                file.write_all(&bytes).map_err(|e| Stop::Fatal(format!("Writing failed: {e}")))?;
                written += bytes.len() as u64;
                off.update(id, |i| i.bytes = written);
                emit(app, true);
                if last_save.elapsed() >= SAVE_EVERY {
                    off.save();
                    last_save = Instant::now();
                }
            }
            Ok(None) => break,
            Err(e) => {
                let _ = file.flush();
                return Err(Stop::Retry { msg: net_error(&e), progressed: written > offset });
            }
        }
    }
    let _ = file.sync_all();
    drop(file);
    if written == item.size {
        finish(app, id, &part, &target)
    } else {
        Err(Stop::Retry { msg: "The connection closed early".into(), progressed: written > offset })
    }
}

fn finish(app: &AppHandle, id: &str, part: &Path, target: &Path) -> Result<(), Stop> {
    std::fs::rename(part, target).map_err(|e| Stop::Fatal(format!("Could not finish the file: {e}")))?;
    eprintln!("[offline] {id}: done");
    let off = store(app);
    off.update(id, |i| {
        i.state = State::Done;
        i.bytes = i.size;
        i.error = None;
        i.done_at = Some(now());
    });
    off.save();
    emit(app, false);
    Ok(())
}

/// A network error in words, without the URL.
fn net_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "The connection timed out".into()
    } else if e.is_connect() {
        "Cannot reach the server".into()
    } else {
        "The connection dropped".into()
    }
}

async fn fetch_poster(app: &AppHandle, id: &str, url: &str) {
    let off = store(app);
    let Some(item) = off.get(id) else { return };
    let key = item.library_id.map(|l| format!("item-{l}")).unwrap_or_else(|| id.to_string());
    // another episode of the same show already has it
    let prefix = format!("{key}.");
    let existing = off.items.lock().unwrap().iter().find_map(|i| i.poster.clone().filter(|p| p.starts_with(&prefix)));
    if let Some(p) = existing {
        off.update(id, |i| i.poster = Some(p));
        off.save();
        return;
    }
    static POSTERS: OnceLock<reqwest::Client> = OnceLock::new();
    let c = POSTERS.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(3))
            .timeout(Duration::from_secs(20))
            .build()
            .expect("http client")
    });
    let Ok(resp) = c.get(url).send().await else { return };
    let ext = match resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
        Some(t) if t.starts_with("image/png") => "png",
        Some(t) if t.starts_with("image/webp") => "webp",
        Some(t) if t.starts_with("image/jpeg") || t.starts_with("image/jpg") => "jpg",
        _ => return,
    };
    if !resp.status().is_success() || resp.content_length().map_or(false, |n| n as usize > MAX_POSTER_BYTES) {
        return;
    }
    let Ok(bytes) = resp.bytes().await else { return };
    if bytes.len() > MAX_POSTER_BYTES {
        return;
    }
    let name = format!("{key}.{ext}");
    let path = off.poster_path(&name);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&path, &bytes).is_ok() {
        off.update(id, |i| i.poster = Some(name));
        off.save();
    }
}

// ---- managing ------------------------------------------------------------------------------------------------------

fn stop_running(off: &Offline, id: &str) {
    if let Some(flag) = off.running.lock().unwrap().get(id) {
        flag.store(true, Ordering::SeqCst);
    }
}

/// Remove empty folders from `start` up to (not including) the videos folder.
fn prune_dirs(root: &Path, start: Option<&Path>) {
    let mut dir = start.map(Path::to_path_buf);
    while let Some(d) = dir {
        if d == root || !d.starts_with(root) {
            break;
        }
        // a folder holding only Finder's .DS_Store counts as empty
        let _ = std::fs::remove_file(d.join(".DS_Store"));
        if std::fs::remove_dir(&d).is_err() {
            break;
        }
        dir = d.parent().map(Path::to_path_buf);
    }
}

fn remove(app: &AppHandle, id: &str) {
    let off = store(app);
    stop_running(&off, id);
    let removed = {
        let mut items = off.items.lock().unwrap();
        let pos = items.iter().position(|i| i.id == id);
        pos.map(|p| items.remove(p))
    };
    let Some(it) = removed else { return };
    let target = off.videos.join(&it.path);
    let part = part_path(&target);
    // the running download may still write the .part for a moment: try again shortly
    for _ in 0..10 {
        let _ = std::fs::remove_file(&part);
        std::thread::sleep(Duration::from_millis(150));
        if !part.exists() {
            break;
        }
    }
    let _ = std::fs::remove_file(&target);
    prune_dirs(&off.videos, target.parent());
    if let Some(p) = &it.poster {
        let shared = off.items.lock().unwrap().iter().any(|i| i.poster.as_deref() == Some(p));
        if !shared {
            let _ = std::fs::remove_file(off.poster_path(p));
        }
    }
    eprintln!("[offline] {id}: removed");
    off.save();
    emit(app, false);
}

// ---- commands for the app's own pages (offline.html) ---------------------------------------------------------------

#[tauri::command]
pub fn offline_list(app: AppHandle) -> Value {
    let off = store(&app);
    let items = off.items.lock().unwrap().clone();
    json!({
        "items": items,
        "folder": off.videos.to_string_lossy(),
        "free": free_space(&off.videos),
        "server": crate::current_server(&app).map(|s| s.public),
    })
}

#[tauri::command]
pub async fn offline_action(app: AppHandle, id: String, action: String) -> Result<(), String> {
    let off = store(&app);
    let item = off.get(&id).ok_or("no such download")?;
    match action.as_str() {
        "pause" => {
            off.update(&id, |i| {
                if matches!(i.state, State::Queued | State::Downloading) {
                    i.state = State::Paused;
                    i.error = None;
                }
            });
            stop_running(&off, &id);
        }
        "resume" => {
            off.update(&id, |i| {
                if matches!(i.state, State::Paused | State::Failed | State::Signin) {
                    i.state = State::Queued;
                    i.error = None;
                }
            });
        }
        "remove" => {
            remove(&app, &id);
            return Ok(());
        }
        "watched" | "unwatched" => {
            off.update(&id, |i| {
                i.watched = action == "watched";
                if !i.watched {
                    i.position = 0.0;
                }
            });
        }
        "reveal" => {
            let target = off.videos.join(&item.path);
            let shown = if target.exists() { target } else { off.videos.clone() };
            let _ = std::process::Command::new("/usr/bin/open").arg("-R").arg(shown).spawn();
            return Ok(());
        }
        other => return Err(format!("unknown action {other}")),
    }
    off.save();
    emit(&app, false);
    pump(&app);
    Ok(())
}

#[tauri::command]
pub fn offline_open_folder(app: AppHandle) {
    let off = store(&app);
    let _ = std::fs::create_dir_all(&off.videos);
    let _ = std::process::Command::new("/usr/bin/open").arg(&off.videos).spawn();
}

/// Where to start a finished download: the saved spot, unless it was finished or barely begun.
pub fn resume_at(position: f64, duration: f64, watched: bool) -> u64 {
    if watched || position < 30.0 || (duration > 0.0 && position > duration - 60.0) {
        0
    } else {
        position as u64
    }
}

/// Play a finished download in mpv (the path never comes from the page). `async`: libmpv calls stay off the main
/// thread, which renders video.
#[tauri::command]
pub async fn offline_play(app: AppHandle, id: String) -> Result<Value, String> {
    let off = store(&app);
    let item = off.get(&id).ok_or("no such download")?;
    if item.state != State::Done {
        return Err("This download has not finished yet".into());
    }
    let path = off.videos.join(&item.path);
    if !path.exists() {
        return Err("The file is no longer on this Mac".into());
    }
    let m = app.state::<crate::Player>().0.lock().unwrap().clone().ok_or("The player is still starting")?;
    // a local file needs no sign-in: make sure no earlier stream's header is kept
    let _ = m.set_property("http-header-fields", "");
    let start = resume_at(item.position, item.duration, item.watched);
    let mut cmd = vec!["loadfile".to_string(), path.to_string_lossy().into_owned(), "replace".into()];
    if start > 0 {
        cmd.push("-1".into());
        cmd.push(format!("start=+{start}"));
    }
    m.command(&cmd)?;
    eprintln!("[offline] {id}: playing{}", if start > 0 { format!(" from {start} s") } else { String::new() });
    Ok(json!({ "start": start }))
}

/// The offline player reports where it is (every few seconds and on close).
#[tauri::command]
pub fn offline_progress(app: AppHandle, id: String, position: f64, duration: f64) {
    if !position.is_finite() || !duration.is_finite() || position < 0.0 {
        return;
    }
    let off = store(&app);
    off.update(&id, |i| {
        i.position = position;
        if duration > 0.0 {
            i.duration = duration;
            if position / duration > 0.92 {
                i.watched = true;
            }
        }
    });
    off.save();
}

/// A poster as a data: URL (the page has no file access).
#[tauri::command]
pub fn offline_poster(app: AppHandle, id: String) -> Option<String> {
    let off = store(&app);
    let name = off.get(&id)?.poster?;
    let bytes = std::fs::read(off.poster_path(&name)).ok()?;
    let mime = match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe() {
        assert_eq!(safe_component("../../etc/passwd", 100), "etc passwd");
        assert_eq!(safe_component("  .hidden  ", 100), "hidden");
        assert_eq!(safe_component("A: B / C?", 100), "A B C");
        assert_eq!(safe_component("", 100), "Untitled");
        assert_eq!(safe_component("...", 100), "Untitled");
        assert_eq!(safe_component("x\u{0}y\nz", 100), "x y z");
        assert_eq!(safe_component("abcdef", 3), "abc");
    }

    #[test]
    fn paths() {
        assert_eq!(relative_path("movie", "Inception", Some(2010), None, "Inception.2010.mkv"), "Movies/Inception (2010)/Inception.2010.mkv");
        assert_eq!(relative_path("movie", "Up", None, None, "up.mp4"), "Movies/Up/up.mp4");
        assert_eq!(relative_path("series", "Dark", Some(2017), Some(1), "Dark.S01E01.mkv"), "TV/Dark/Season 01/Dark.S01E01.mkv");
        assert_eq!(relative_path("series", "Dark", None, None, "extra.mkv"), "TV/Dark/extra.mkv");
        assert_eq!(relative_path("movie", "../x", None, None, "../../y.mkv"), "Movies/x/y.mkv");
    }

    #[test]
    fn page_entries_are_checked() {
        let none = |_: &str| false;
        let ok = json!({ "fileId": 42, "size": 1000, "type": "series", "title": "Dark", "name": "Dark.S01E02.mkv", "season": 1, "episode": 2,
                         "imdbId": "tt5753856", "poster": "https://images.example.org/p.jpg", "libraryId": 7 });
        let it = item_from_page(&ok, &none).unwrap();
        assert_eq!(it.id, "lf_42");
        assert_eq!(it.path, "TV/Dark/Season 01/Dark.S01E02.mkv");
        assert_eq!(it.state, State::Queued);
        assert_eq!(it.imdb_id.as_deref(), Some("tt5753856"));
        assert_eq!(it.poster_url.as_deref(), Some("https://images.example.org/p.jpg"));
        assert!(item_from_page(&json!({ "fileId": "lf_42", "size": 1, "title": "x", "name": "y" }), &none).is_err());
        assert!(item_from_page(&json!({ "fileId": 0, "size": 1, "title": "x", "name": "y" }), &none).is_err());
        assert!(item_from_page(&json!({ "fileId": 1, "size": 0, "title": "x", "name": "y" }), &none).is_err());
        assert!(item_from_page(&json!({ "fileId": 1, "size": 1, "name": "y" }), &none).is_err());
        let odd = item_from_page(&json!({ "fileId": 1, "size": 1, "title": "x", "name": "y", "imdbId": "javascript:", "poster": "http://192.168.1.1/a.jpg" }), &none).unwrap();
        assert_eq!(odd.imdb_id, None);
        assert_eq!(odd.poster_url, None);
        // two files with the same name for one title do not overwrite each other
        let taken = |p: &str| p == "Movies/x/y";
        assert_eq!(item_from_page(&json!({ "fileId": 9, "size": 1, "title": "x", "name": "y" }), &taken).unwrap().path, "Movies/x/9 y");
    }

    #[test]
    fn posters_only_from_the_internet() {
        assert!(poster_url_ok("https://image.tmdb.org/t/p/w500/a.jpg"));
        assert!(!poster_url_ok("http://image.tmdb.org/a.jpg"));
        assert!(!poster_url_ok("https://localhost/a.jpg"));
        assert!(!poster_url_ok("https://10.0.0.1/a.jpg"));
        assert!(!poster_url_ok("https://[::1]/a.jpg"));
        assert!(!poster_url_ok("file:///etc/passwd"));
    }

    #[test]
    fn content_range() {
        assert_eq!(parse_content_range("bytes 100-199/1000"), Some((100, 1000)));
        assert_eq!(parse_content_range("bytes */1000"), None);
        assert_eq!(parse_content_range("garbage"), None);
    }

    #[test]
    fn accepting_answers() {
        // resume: 206 from exactly our offset with the expected total
        assert_eq!(decide(206, 500, 1000, Some("bytes 500-999/1000"), Some("video/x-matroska"), Some(500)), Decision::Append);
        assert_eq!(decide(206, 0, 1000, Some("bytes 0-999/1000"), Some("video/mp4"), Some(1000)), Decision::FromStart);
        // a server that ignores Range: only the whole file, from the start
        assert_eq!(decide(200, 500, 1000, None, Some("video/mp4"), Some(1000)), Decision::FromStart);
        // the file was replaced on the server
        assert_eq!(decide(206, 500, 1000, Some("bytes 500-1199/1200"), None, None), Decision::Restart(1200));
        assert_eq!(decide(200, 0, 1000, None, None, Some(900)), Decision::Restart(900));
        assert_eq!(decide(416, 1000, 1000, Some("bytes */900"), None, None), Decision::Restart(900));
        // a range from another offset is never appended
        assert_eq!(decide(206, 500, 1000, Some("bytes 0-999/1000"), None, None), Decision::Restart(1000));
        // sign-in expired: Cloudflare redirects to its login page; never write HTML into a video
        assert_eq!(decide(302, 0, 1000, None, None, None), Decision::Signin);
        assert_eq!(decide(401, 0, 1000, None, None, None), Decision::Signin);
        assert_eq!(decide(403, 0, 1000, None, None, None), Decision::Signin);
        assert_eq!(decide(200, 0, 1000, None, Some("text/html; charset=utf-8"), Some(1000)), Decision::Signin);
        assert_eq!(decide(404, 0, 1000, None, Some("application/json"), None), Decision::Gone);
        assert!(matches!(decide(502, 0, 1000, None, None, None), Decision::Retry(_)));
        assert!(matches!(decide(206, 0, 1000, None, None, None), Decision::Retry(_)));
    }

    #[test]
    fn backoff_grows_and_caps() {
        assert_eq!(backoff(1), 2);
        assert_eq!(backoff(2), 4);
        assert_eq!(backoff(5), 32);
        assert_eq!(backoff(6), 60);
        assert_eq!(backoff(40), 60);
    }

    #[test]
    fn resume_points() {
        assert_eq!(resume_at(0.0, 3600.0, false), 0);
        assert_eq!(resume_at(10.0, 3600.0, false), 0);
        assert_eq!(resume_at(1200.5, 3600.0, false), 1200);
        assert_eq!(resume_at(3590.0, 3600.0, false), 0);
        assert_eq!(resume_at(1200.0, 3600.0, true), 0);
    }
}
