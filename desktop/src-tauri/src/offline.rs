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
//! - Titles not on the server yet: the title page asks the server to get them (`POST /api/offline/fetch`, plugin
//!   `offline`) and hands the app a "waiting" entry by video id (`tt123` or `tt123:1:2`). While any wait, the app asks
//!   `GET /api/offline/videos?ids=` every minute ("On the server · 42%") and downloads each once it is in the library.
//!   A server without that route (404) just keeps them waiting. Removing a waiting title only forgets it on this Mac.
//! - Subtitles: when a download starts (and again once it finishes, if that failed), the app saves what
//!   `/api/offline/subtitles/<file id>` offers beside the video as `<name>.<lang>.<ext>`, which mpv loads by itself.
//!   A subtitle that fails never fails the video.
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
/// How often the app asks the server about titles it is still getting.
const POLL_EVERY: Duration = Duration::from_secs(60);
/// Never ask more often than this, even when poked (every web UI page load pokes).
const POLL_GAP: Duration = Duration::from_secs(5);
/// A waiting title the server has not heard of for this long fails (removed there, or its search was lost).
const GONE_AFTER: u64 = 10 * 60;
const MAX_SUB_BYTES: usize = 5 << 20;
const MAX_SUBS: usize = 8;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// Not in the server's library yet: the server is getting it. The app checks every minute, then downloads it.
    Waiting,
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
    /// "lf_<file id>", the same id the server uses for library streams ("wv_<video id>" while waiting)
    pub id: String,
    /// 0 while waiting for the server
    #[serde(default)]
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
    #[serde(default)]
    pub name: String,
    /// While waiting: the size of the release the server is getting, when known
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub bytes: u64,
    pub state: State,
    #[serde(default)]
    pub error: Option<String>,
    /// Relative to the videos folder ("" while waiting)
    #[serde(default)]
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
    /// "tt123" (movie) or "tt123:1:2" (episode): how title pages name it
    #[serde(default)]
    pub video_id: Option<String>,
    /// Where a waiting title is ("On the server · 42%")
    #[serde(default)]
    pub note: Option<String>,
    /// When the server last said it had never heard of this waiting title
    #[serde(default)]
    pub missing_since: Option<u64>,
    /// Subtitle languages to save (3-letter codes)
    #[serde(default)]
    pub sub_langs: Vec<String>,
    /// Subtitles when playing: a language to turn on, "off", or none (mpv's own choice)
    #[serde(default)]
    pub sub_pick: Option<String>,
    /// Saved subtitle files, relative to the videos folder
    #[serde(default)]
    pub subs: Vec<String>,
    #[serde(default)]
    pub subs_done: bool,
}

pub struct Offline {
    items: Mutex<Vec<Item>>,
    /// Running downloads and their stop flags. Lock order: `items` before `running`.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
    videos: PathBuf,
    meta: PathBuf,
    last_progress: Mutex<Option<Instant>>,
    caffeinate: Mutex<Option<std::process::Child>>,
    /// The waiting-titles poller runs / was asked to check now.
    polling: AtomicBool,
    poke: AtomicBool,
    /// Downloads whose subtitles are being fetched right now.
    subs_busy: Mutex<std::collections::HashSet<String>>,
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
        let file = meta.join("library.json");
        let mut items: Vec<Item> = match std::fs::read_to_string(&file) {
            Ok(t) => serde_json::from_str(&t).unwrap_or_else(|e| {
                // never overwrite a list this build cannot read (a newer build wrote it): keep it aside
                let aside = meta.join(format!("library.unreadable-{}.json", now()));
                eprintln!("[offline] library.json unreadable ({e}); kept as {}", aside.display());
                let _ = std::fs::rename(&file, &aside);
                Vec::new()
            }),
            Err(_) => Vec::new(),
        };
        // A download running when the app quit resumes; a finished file removed in Finder leaves the list.
        items.retain(|it| it.state != State::Done || videos.join(&it.path).exists());
        for it in items.iter_mut() {
            if it.state == State::Downloading {
                it.state = State::Queued;
            }
            if it.video_id.is_none() {
                it.video_id = video_id_of(it.imdb_id.as_deref(), &it.kind, it.season, it.episode);
            }
            if it.state != State::Done && it.file_id != 0 {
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
            polling: AtomicBool::new(false),
            poke: AtomicBool::new(false),
            subs_busy: Mutex::new(Default::default()),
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
            .map(|i| {
                json!({ "id": i.id, "state": i.state, "bytes": i.bytes, "size": i.size, "error": i.error,
                        "fileId": i.file_id, "videoId": i.video_id, "note": i.note })
            })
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

/// "tt123" (movie) or "tt123:1:2" (episode).
pub fn video_id_ok(s: &str) -> bool {
    let digits = |p: &str, max: usize| !p.is_empty() && p.len() <= max && p.chars().all(|c| c.is_ascii_digit());
    let parts: Vec<&str> = s.split(':').collect();
    let imdb = parts[0];
    imdb.len() > 2
        && imdb.starts_with("tt")
        && digits(&imdb[2..], 10)
        && (parts.len() == 1 || (parts.len() == 3 && digits(parts[1], 4) && digits(parts[2], 5)))
}

/// The video id of a library file, from its IMDb id and episode.
pub fn video_id_of(imdb: Option<&str>, kind: &str, season: Option<i64>, episode: Option<i64>) -> Option<String> {
    let imdb = imdb?;
    if kind == "series" {
        Some(format!("{imdb}:{}:{}", season?, episode?))
    } else {
        Some(imdb.to_string())
    }
}

fn lang_ok(s: &str) -> bool {
    (2..=3).contains(&s.len()) && s.chars().all(|c| c.is_ascii_lowercase())
}

/// `subLangs` (at most 4 language codes, no repeats) and `subPick` (a code or "off") from the page.
pub fn subs_from_page(v: &Value) -> (Vec<String>, Option<String>) {
    let mut langs: Vec<String> = Vec::new();
    for l in v.get("subLangs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        let Some(code) = l.as_str().map(|s| s.trim().to_ascii_lowercase()) else { continue };
        if lang_ok(&code) && !langs.contains(&code) && langs.len() < 4 {
            langs.push(code);
        }
    }
    let pick = v.get("subPick").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()).filter(|s| s == "off" || lang_ok(s));
    (langs, pick)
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
    let video_id = str_field(v, "videoId", 40).filter(|s| video_id_ok(s)).or_else(|| video_id_of(imdb_id.as_deref(), kind, season, episode));
    let (sub_langs, sub_pick) = subs_from_page(v);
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
        video_id,
        note: None,
        missing_since: None,
        sub_langs,
        sub_pick,
        subs: Vec::new(),
        subs_done: false,
    })
}

/// A title the server is getting first (`server: true`): it waits under its video id until it is in the library.
pub fn waiting_from_page(v: &Value) -> Result<Item, String> {
    let video_id = str_field(v, "videoId", 40).filter(|s| video_id_ok(s)).ok_or("videoId must look like tt123 or tt123:1:2")?;
    let parts: Vec<&str> = video_id.split(':').collect();
    let season = parts.get(1).and_then(|s| s.parse::<i64>().ok());
    let episode = parts.get(2).and_then(|s| s.parse::<i64>().ok());
    let title = str_field(v, "title", 300).ok_or("title is missing")?;
    let (sub_langs, sub_pick) = subs_from_page(v);
    Ok(Item {
        id: format!("wv_{}", video_id.replace(':', "_")),
        file_id: 0,
        library_id: None,
        kind: if season.is_some() { "series" } else { "movie" }.into(),
        title,
        year: int_field(v, "year").filter(|n| (1800..3000).contains(n)),
        season,
        episode,
        imdb_id: Some(parts[0].to_string()),
        name: String::new(),
        size: v.get("size").and_then(Value::as_u64).unwrap_or(0),
        bytes: 0,
        state: State::Waiting,
        error: None,
        path: String::new(),
        poster: None,
        poster_url: str_field(v, "poster", 2048).filter(|u| poster_url_ok(u)),
        resolution: None,
        codec: None,
        added_at: now(),
        done_at: None,
        position: 0.0,
        duration: 0.0,
        watched: false,
        video_id: Some(video_id),
        note: Some("Asking the server…".into()),
        missing_since: None,
        sub_langs,
        sub_pick,
        subs: Vec::new(),
        subs_done: false,
    })
}

/// Put a library item in the list, in place of the same video waiting for the server (keeping its place, poster and
/// subtitle choice). false = that file is on the list already (a waiting twin is dropped).
pub fn place(items: &mut Vec<Item>, it: Item) -> bool {
    let waiting = it.video_id.as_ref().and_then(|v| items.iter().position(|i| i.file_id == 0 && i.video_id.as_ref() == Some(v)));
    if items.iter().any(|i| i.id == it.id) {
        if let Some(p) = waiting {
            items.remove(p);
        }
        return false;
    }
    match waiting {
        Some(p) => {
            let old = std::mem::replace(&mut items[p], it);
            let new = &mut items[p];
            if new.sub_langs.is_empty() {
                new.sub_langs = old.sub_langs;
            }
            if new.sub_pick.is_none() {
                new.sub_pick = old.sub_pick;
            }
            if new.poster.is_none() {
                new.poster = old.poster;
            }
            if new.poster_url.is_none() {
                new.poster_url = old.poster_url;
            }
            new.added_at = old.added_at;
        }
        None => items.push(it),
    }
    true
}

/// Asking again retries one that stopped.
fn retry(it: &mut Item) {
    if matches!(it.state, State::Failed | State::Signin | State::Paused) {
        it.state = if it.file_id == 0 { State::Waiting } else { State::Queued };
        it.error = None;
        it.missing_since = None;
    }
}

/// shell_ipc `offline-add` { items: [...] } from the web UI.
pub fn add_from_page(app: &AppHandle, arg: Option<&Value>) {
    let entries = arg.and_then(|a| a.get("items")).and_then(Value::as_array).cloned().unwrap_or_default();
    let off = store(app);
    let mut posters = Vec::new();
    {
        let mut items = off.items.lock().unwrap();
        for e in entries.iter().take(500) {
            if e.get("server").and_then(Value::as_bool) == Some(true) {
                let vid = str_field(e, "videoId", 40);
                if let Some(existing) = vid.as_deref().and_then(|v| items.iter_mut().find(|i| i.video_id.as_deref() == Some(v))) {
                    retry(existing);
                    continue;
                }
                match waiting_from_page(e) {
                    Ok(it) => {
                        eprintln!("[offline] waiting for the server: {}", it.id);
                        if let Some(u) = &it.poster_url {
                            posters.push((it.id.clone(), u.clone()));
                        }
                        items.push(it);
                    }
                    Err(err) => eprintln!("[offline] refused an entry: {err}"),
                }
                continue;
            }
            let id = e.get("fileId").and_then(Value::as_u64).map(|n| format!("lf_{n}"));
            if let Some(existing) = id.as_deref().and_then(|id| items.iter_mut().find(|i| i.id == id)) {
                retry(existing);
                continue;
            }
            let taken = |p: &str| items.iter().any(|i| i.path == p);
            match item_from_page(e, &taken) {
                Ok(it) => {
                    eprintln!("[offline] queued {} ({})", it.id, human(it.size));
                    let (id, url) = (it.id.clone(), it.poster_url.clone());
                    place(&mut items, it);
                    if let Some(u) = url.filter(|_| items.iter().any(|i| i.id == id && i.poster.is_none())) {
                        posters.push((id, u));
                    }
                }
                Err(err) => eprintln!("[offline] refused an entry: {err}"),
            }
        }
    }
    off.save();
    emit(app, false);
    pump(app);
    poll_soon(app);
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
    poll_soon(app);
    // subtitles that could not be fetched before (or downloads from before the app saved any)
    let finished: Vec<String> = off.items.lock().unwrap().iter().filter(|i| i.state == State::Done && !i.subs_done).map(|i| i.id.clone()).collect();
    if !finished.is_empty() {
        spawn_subs_for(app, finished);
    }
}

// ---- titles the server is still getting ----------------------------------------------------------------------------

const SIGNIN_NOTE: &str = "Waiting for a sign-in: open Cinema in this app";

/// What an answer to `/api/offline/videos` means.
#[derive(Debug, PartialEq)]
pub enum Poll {
    Read,
    Signin,
    /// No such route (an older server, or the plugin is off there): keep waiting.
    Unsupported,
    Retry(String),
}

pub fn poll_verdict(status: u16, content_type: Option<&str>) -> Poll {
    let html = content_type.map_or(false, |t| t.to_ascii_lowercase().starts_with("text/html"));
    let json = content_type.map_or(false, |t| t.to_ascii_lowercase().starts_with("application/json"));
    match status {
        300..=399 | 401 | 403 => Poll::Signin,
        404 => Poll::Unsupported,
        _ if html => Poll::Signin,
        200 if json => Poll::Read,
        200 => Poll::Retry("The server sent an odd answer".into()),
        s => Poll::Retry(format!("The server answered {s}")),
    }
}

/// Bring waiting items up to date with the server's answer (`{ "<video id>": { state, ... } }`). Returns the ids of
/// the downloads that replaced waiting items (in the library now).
pub fn apply_poll(items: &mut Vec<Item>, videos: &Value, at: u64) -> Vec<String> {
    let mut queued = Vec::new();
    let waiting: Vec<(String, String)> = items
        .iter()
        .filter(|i| i.state == State::Waiting && i.file_id == 0)
        .filter_map(|i| Some((i.id.clone(), i.video_id.clone()?)))
        .collect();
    for (id, vid) in waiting {
        let st = videos.get(&vid).cloned().unwrap_or(Value::Null);
        let state = st.get("state").and_then(Value::as_str).unwrap_or("none");
        if let (true, Some(entry)) = (state == "library", st.get("entry").filter(|e| e.is_object())) {
            let mut e = entry.clone();
            e["videoId"] = json!(vid);
            let built = {
                let taken = |p: &str| items.iter().any(|i| i.path == p);
                item_from_page(&e, &taken)
            };
            match built {
                Ok(it) => {
                    let new_id = it.id.clone();
                    if place(items, it) {
                        queued.push(new_id);
                    }
                }
                Err(err) => {
                    if let Some(it) = items.iter_mut().find(|i| i.id == id) {
                        it.state = State::Failed;
                        it.note = None;
                        it.error = Some(format!("The server's answer could not be used: {err}"));
                    }
                }
            }
            continue;
        }
        let Some(it) = items.iter_mut().find(|i| i.id == id) else { continue };
        match state {
            "server" => {
                it.missing_since = None;
                let progress = st.get("progress").and_then(Value::as_f64).unwrap_or(0.0).clamp(0.0, 1.0);
                it.note = Some(match st.get("status").and_then(Value::as_str).unwrap_or("") {
                    "paused" => "On the server · paused there".into(),
                    "importing" => "On the server · adding it to the library".into(),
                    _ => format!("On the server · {}%", (progress * 100.0).floor() as u32),
                });
                if let Some(size) = st.get("size").and_then(Value::as_u64).filter(|n| *n > 0) {
                    it.size = size;
                }
            }
            "searching" => {
                it.missing_since = None;
                it.note = Some("The server is looking for a release".into());
            }
            "failed" => {
                it.state = State::Failed;
                it.note = None;
                it.error = Some(
                    st.get("error")
                        .and_then(Value::as_str)
                        .map(|s| s.chars().take(300).collect())
                        .unwrap_or_else(|| "The server could not get this".into()),
                );
            }
            _ => {
                it.note = Some("Waiting for the server".into());
                let since = *it.missing_since.get_or_insert(at);
                if at.saturating_sub(since) > GONE_AFTER {
                    it.state = State::Failed;
                    it.note = None;
                    it.missing_since = None;
                    it.error = Some("The server no longer has this: download it again from the title's page".into());
                }
            }
        }
    }
    queued
}

fn any_waiting(off: &Offline) -> bool {
    off.items.lock().unwrap().iter().any(|i| i.state == State::Waiting)
}

/// Check the waiting titles now, then every minute while any wait (one poller at a time).
pub fn poll_soon(app: &AppHandle) {
    let off = store(app);
    off.poke.store(true, Ordering::SeqCst);
    if !any_waiting(&off) || off.polling.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let off = store(&app);
        loop {
            off.poke.store(false, Ordering::SeqCst);
            poll_once(&app).await;
            // a minute, or less when poked (but never right away again)
            let mut waited = Duration::ZERO;
            while any_waiting(&off) && waited < POLL_EVERY && (waited < POLL_GAP || !off.poke.load(Ordering::SeqCst)) {
                sleep(Duration::from_secs(1)).await;
                waited += Duration::from_secs(1);
            }
            if !any_waiting(&off) {
                off.polling.store(false, Ordering::SeqCst);
                // one added meanwhile, and no other poller took it: go on
                if any_waiting(&off) && !off.polling.swap(true, Ordering::SeqCst) {
                    continue;
                }
                return;
            }
        }
    });
}

/// `{ "<video id>": state }` from the server, or the note to show on the waiting items.
async fn ask_videos(origin: &Url, token: Option<&str>, ids: &[String]) -> Result<Value, String> {
    let mut url = origin.join("/api/offline/videos").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("ids", &ids.join(","));
    let mut req = client().get(url).header(reqwest::header::ACCEPT, "application/json");
    if let Some(t) = token {
        req = req.header(reqwest::header::COOKIE, format!("CF_Authorization={t}"));
    } else if origin.scheme() == "https" {
        return Err(SIGNIN_NOTE.into());
    }
    let again = |msg: &str| format!("{msg}: checking again in a minute");
    let resp = req.send().await.map_err(|e| again(&net_error(&e)))?;
    let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(String::from);
    match poll_verdict(resp.status().as_u16(), ct.as_deref()) {
        Poll::Read => {}
        Poll::Signin => return Err(SIGNIN_NOTE.into()),
        Poll::Unsupported => return Err("Waiting: the server needs an update for this".into()),
        Poll::Retry(msg) => return Err(again(&msg)),
    }
    if resp.content_length().map_or(false, |n| n > 1 << 20) {
        return Err(again("The server sent an odd answer"));
    }
    let body = resp.bytes().await.map_err(|e| again(&net_error(&e)))?;
    let v: Value = serde_json::from_slice(&body).map_err(|_| again("The server sent an odd answer"))?;
    Ok(v.get("videos").cloned().unwrap_or(Value::Null))
}

async fn poll_once(app: &AppHandle) {
    let off = store(app);
    let mut ids: Vec<String> = off.items.lock().unwrap().iter().filter(|i| i.state == State::Waiting).filter_map(|i| i.video_id.clone()).collect();
    ids.sort();
    ids.dedup();
    ids.truncate(200);
    if ids.is_empty() {
        return;
    }
    let app2 = app.clone();
    let ep = tauri::async_runtime::spawn_blocking(move || endpoint(&app2)).await.ok().flatten();
    let answer = match &ep {
        None => Err("No server is set up in this app".to_string()),
        Some((origin, token)) => ask_videos(origin, token.as_deref(), &ids).await,
    };
    let mut posters = Vec::new();
    {
        let mut items = off.items.lock().unwrap();
        match answer {
            Ok(videos) => {
                for id in apply_poll(&mut items, &videos, now()) {
                    eprintln!("[offline] {id}: in the server's library now");
                    if let Some(it) = items.iter().find(|i| i.id == id && i.poster.is_none()) {
                        if let Some(u) = &it.poster_url {
                            posters.push((id.clone(), u.clone()));
                        }
                    }
                }
            }
            Err(note) => {
                for it in items.iter_mut().filter(|i| i.state == State::Waiting) {
                    it.note = Some(note.clone());
                }
            }
        }
    }
    off.save();
    emit(app, false);
    pump(app);
    for (id, url) in posters {
        fetch_poster(app, &id, &url).await;
    }
}

// ---- subtitles -----------------------------------------------------------------------------------------------------

/// The extension a subtitle file needs, from its first bytes; None for what is not one (an HTML page, nothing).
pub fn sub_ext(bytes: &[u8]) -> Option<&'static str> {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    let t = head.trim_start_matches('\u{feff}').trim_start();
    let lower = t.to_ascii_lowercase();
    if t.is_empty() || lower.starts_with("<!doctype") || lower.starts_with("<html") {
        None
    } else if t.starts_with("WEBVTT") {
        Some("vtt")
    } else if lower.contains("[script info]") {
        Some("ass")
    } else {
        Some("srt")
    }
}

/// A subtitle's file name beside the video `video_name`: "Name.eng.srt" ("Name.srt" without a language), none of `taken`.
pub fn sub_name(video_name: &str, lang: Option<&str>, ext: &str, taken: &[String]) -> String {
    let stem = video_name.rsplit_once('.').map_or(video_name, |(s, _)| s);
    let base = match lang {
        Some(l) => format!("{stem}.{l}"),
        None => stem.to_string(),
    };
    let mut name = format!("{base}.{ext}");
    let mut n = 2;
    while taken.contains(&name) {
        name = format!("{base}.{n}.{ext}");
        n += 1;
    }
    name
}

/// Save a download's subtitles in the background, unless done already or under way.
fn spawn_subs(app: &AppHandle, id: &str) {
    spawn_subs_for(app, vec![id.to_string()]);
}

/// The same for several downloads, one after the other (the server asks the subtitle addons for each).
fn spawn_subs_for(app: &AppHandle, ids: Vec<String>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for id in ids {
            let off = store(&app);
            if !off.get(&id).map_or(false, |i| !i.subs_done && i.file_id != 0) || !off.subs_busy.lock().unwrap().insert(id.clone()) {
                continue;
            }
            save_subs(&app, &id).await;
            off.subs_busy.lock().unwrap().remove(&id);
        }
    });
}

/// Fetch the subtitles the server offers for a download and save them beside it. Never fails the download: what
/// could not be fetched is tried again later (`subs_done` stays false).
async fn save_subs(app: &AppHandle, id: &str) {
    let off = store(app);
    let Some(item) = off.get(id) else { return };
    let app2 = app.clone();
    let Some((origin, token)) = tauri::async_runtime::spawn_blocking(move || endpoint(&app2)).await.ok().flatten() else { return };
    if token.is_none() && origin.scheme() == "https" {
        return;
    }
    let langs = if item.sub_langs.is_empty() { "eng".to_string() } else { item.sub_langs.join(",") };
    let request = |path: String| {
        let mut url = origin.join(&path).ok()?;
        url.query_pairs_mut().append_pair("langs", &langs);
        let mut req = client().get(url);
        if let Some(t) = &token {
            req = req.header(reqwest::header::COOKIE, format!("CF_Authorization={t}"));
        }
        Some(req)
    };
    let fetch = |path: String, max: usize| {
        let req = request(path);
        async move {
            let resp = req?.send().await.ok()?;
            let ok = resp.status().as_u16() == 200 && resp.content_length().map_or(true, |n| n as usize <= max);
            let is_html = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map_or(false, |t| t.starts_with("text/html"));
            if !ok || is_html {
                return None;
            }
            let bytes = resp.bytes().await.ok()?;
            (bytes.len() <= max).then_some(bytes)
        }
    };
    let Some(body) = fetch(format!("/api/offline/subtitles/{}", item.file_id), 1 << 20).await else { return };
    let Ok(list) = serde_json::from_slice::<Value>(&body) else { return };
    let wanted: Vec<(String, Option<String>)> = list
        .get("subtitles")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|s| {
            let key = s.get("key")?.as_str()?;
            let key_ok = key.len() == 24 && key.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
            key_ok.then(|| (key.to_string(), s.get("lang").and_then(Value::as_str).filter(|l| lang_ok(l)).map(String::from)))
        })
        .take(MAX_SUBS)
        .collect();
    // start again from nothing: what an earlier, incomplete try saved is fetched anew
    for p in &item.subs {
        let _ = std::fs::remove_file(off.videos.join(p));
    }
    let (rel_dir, video_name) = item.path.rsplit_once('/').unwrap_or(("", &item.path));
    let dir = off.videos.join(rel_dir);
    let mut saved: Vec<String> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut complete = true;
    if !wanted.is_empty() && std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    for (key, lang) in wanted {
        let Some(bytes) = fetch(format!("/api/offline/subtitles/{}/{key}", item.file_id), MAX_SUB_BYTES).await else {
            complete = false;
            continue;
        };
        let Some(ext) = sub_ext(&bytes) else { continue };
        let name = sub_name(video_name, lang.as_deref(), ext, &names);
        let tmp = dir.join(format!(".{name}.tmp"));
        if std::fs::write(&tmp, &bytes).is_err() || std::fs::rename(&tmp, dir.join(&name)).is_err() {
            let _ = std::fs::remove_file(&tmp);
            complete = false;
            continue;
        }
        saved.push(if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") });
        names.push(name);
    }
    let kept = off.update(id, |i| {
        i.subs = saved.clone();
        i.subs_done = complete;
    });
    if kept.is_none() {
        // removed meanwhile
        for p in &saved {
            let _ = std::fs::remove_file(off.videos.join(p));
        }
        prune_dirs(&off.videos, Some(&dir));
        return;
    }
    eprintln!("[offline] {id}: {} subtitle file(s) saved{}", saved.len(), if complete { "" } else { ", some failed" });
    off.save();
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
    // the subtitles first (small, and saved even if the connection drops later)
    spawn_subs(app, id);
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        match attempt(app, id, stop).await {
            Ok(()) => {
                spawn_subs(app, id);
                return;
            }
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
    if item.file_id == 0 || item.path.is_empty() {
        return Err(Stop::Fatal("Not in the server's library yet".into()));
    }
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
    let key = item
        .library_id
        .map(|l| format!("item-{l}"))
        .or_else(|| item.imdb_id.as_ref().map(|i| format!("imdb-{i}")))
        .unwrap_or_else(|| id.to_string());
    // another episode of the same show already has it
    let same = |i: &Item| (item.library_id.is_some() && i.library_id == item.library_id) || (item.imdb_id.is_some() && i.imdb_id == item.imdb_id);
    let existing = off.items.lock().unwrap().iter().find_map(|i| i.poster.clone().filter(|_| same(i)));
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
    for s in &it.subs {
        let _ = std::fs::remove_file(off.videos.join(s));
    }
    if it.path.is_empty() {
        eprintln!("[offline] {id}: removed (it was waiting for the server)");
        off.save();
        emit(app, false);
        return;
    }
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
            off.update(&id, retry);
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
    poll_soon(&app);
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

/// mpv options for this one file (`loadfile ... -1 <options>`, reset at the next file): where to start, and the
/// subtitles the profile wants (a language turns its track on, saved or in the file; "off" turns them off).
pub fn file_options(start: u64, sub_pick: Option<&str>) -> String {
    let mut o = Vec::new();
    if start > 0 {
        o.push(format!("start=+{start}"));
    }
    match sub_pick {
        Some("off") => o.push("sid=no".into()),
        Some(l) if lang_ok(l) => o.push(format!("slang={l}")),
        _ => {}
    }
    o.join(",")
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
    let opts = file_options(start, item.sub_pick.as_deref());
    if !opts.is_empty() {
        cmd.push("-1".into());
        cmd.push(opts);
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
    fn video_ids() {
        assert!(video_id_ok("tt0903747"));
        assert!(video_id_ok("tt0903747:1:2"));
        assert!(!video_id_ok("tt0903747:1"));
        assert!(!video_id_ok("tt:1:2"));
        assert!(!video_id_ok("tt12/../x"));
        assert!(!video_id_ok("kitsu:1"));
        assert_eq!(video_id_of(Some("tt1"), "series", Some(1), Some(2)).as_deref(), Some("tt1:1:2"));
        assert_eq!(video_id_of(Some("tt1"), "series", Some(1), None), None);
        assert_eq!(video_id_of(Some("tt1"), "movie", None, None).as_deref(), Some("tt1"));
        assert_eq!(video_id_of(None, "movie", None, None), None);
    }

    #[test]
    fn subtitle_choices_from_the_page() {
        let (langs, pick) = subs_from_page(&json!({ "subLangs": ["hin", "ENG", "eng", "../x", "e", 5, "spa", "fra", "deu"], "subPick": "hin" }));
        assert_eq!(langs, vec!["hin", "eng", "spa", "fra"]);
        assert_eq!(pick.as_deref(), Some("hin"));
        assert_eq!(subs_from_page(&json!({ "subPick": "off" })).1.as_deref(), Some("off"));
        assert_eq!(subs_from_page(&json!({ "subPick": "<b>" })), (vec![], None));
    }

    fn waiting(vid: &str) -> Item {
        waiting_from_page(&json!({ "server": true, "videoId": vid, "title": "Dark", "year": 2017, "subLangs": ["hin", "eng"], "subPick": "hin",
                                   "poster": "https://images.example.org/p.jpg" }))
        .unwrap()
    }

    #[test]
    fn waiting_entries() {
        let w = waiting("tt5753856:1:2");
        assert_eq!(w.id, "wv_tt5753856_1_2");
        assert_eq!((w.state, w.file_id, w.kind.as_str(), w.season, w.episode), (State::Waiting, 0, "series", Some(1), Some(2)));
        assert_eq!(w.imdb_id.as_deref(), Some("tt5753856"));
        assert_eq!(w.path, "");
        let m = waiting_from_page(&json!({ "videoId": "tt1375666", "title": "Inception" })).unwrap();
        assert_eq!((m.kind.as_str(), m.season), ("movie", None));
        assert!(waiting_from_page(&json!({ "videoId": "tt1:1", "title": "x" })).is_err());
        assert!(waiting_from_page(&json!({ "videoId": "tt1" })).is_err());
    }

    fn library_entry(file_id: u64) -> Value {
        json!({ "fileId": file_id, "size": 1000, "type": "series", "title": "Dark", "name": "Dark.S01E02.mkv", "season": 1, "episode": 2,
                "imdbId": "tt5753856", "libraryId": 7 })
    }

    #[test]
    fn a_library_file_takes_the_place_of_its_waiting_twin() {
        let none = |_: &str| false;
        let mut items = vec![waiting("tt5753856:1:1"), waiting("tt5753856:1:2"), waiting("tt5753856:1:3")];
        items[1].poster = Some("imdb-tt5753856.jpg".into());
        items[1].added_at = 5;
        let lf = item_from_page(&library_entry(42), &none).unwrap();
        assert_eq!(lf.video_id.as_deref(), Some("tt5753856:1:2"), "worked out from the IMDb id and episode");
        assert!(place(&mut items, lf));
        assert_eq!(items.len(), 3);
        assert_eq!(items[1].id, "lf_42");
        assert_eq!(items[1].state, State::Queued);
        assert_eq!(items[1].sub_langs, vec!["hin", "eng"], "the subtitle choice made on the title page stays");
        assert_eq!(items[1].sub_pick.as_deref(), Some("hin"));
        assert_eq!(items[1].poster.as_deref(), Some("imdb-tt5753856.jpg"));
        assert_eq!(items[1].added_at, 5);
        // the same file again: nothing new
        assert!(!place(&mut items, item_from_page(&library_entry(42), &none).unwrap()));
        assert_eq!(items.len(), 3);
        // already on the list, and a waiting twin turns up: the twin goes
        items.push(waiting("tt5753856:1:2"));
        assert!(!place(&mut items, item_from_page(&library_entry(42), &none).unwrap()));
        assert_eq!(items.iter().filter(|i| i.video_id.as_deref() == Some("tt5753856:1:2")).count(), 1);
    }

    #[test]
    fn server_answers_move_waiting_titles_along() {
        let mut items = vec![waiting("tt1:1:1"), waiting("tt1:1:2"), waiting("tt1:1:3"), waiting("tt1:1:4"), waiting("tt1:1:5"), waiting("tt1:1:6")];
        let mut entry = library_entry(9);
        entry["imdbId"] = json!("tt1");
        entry["episode"] = json!(1);
        entry["name"] = json!("Dark.S01E01.mkv");
        let answer = json!({
            "tt1:1:1": { "state": "library", "entry": entry },
            "tt1:1:2": { "state": "server", "status": "downloading", "progress": 0.426, "size": 734003200 },
            "tt1:1:3": { "state": "server", "status": "importing", "progress": 1 },
            "tt1:1:4": { "state": "searching" },
            "tt1:1:5": { "state": "failed", "error": "No release fits the quality profile “1080p”" },
        });
        let queued = apply_poll(&mut items, &answer, 1000);
        assert_eq!(queued, vec!["lf_9"]);
        assert_eq!((items[0].id.as_str(), items[0].state, items[0].video_id.as_deref()), ("lf_9", State::Queued, Some("tt1:1:1")));
        assert_eq!(items[1].note.as_deref(), Some("On the server · 42%"));
        assert_eq!(items[1].size, 734003200);
        assert_eq!(items[2].note.as_deref(), Some("On the server · adding it to the library"));
        assert_eq!(items[3].note.as_deref(), Some("The server is looking for a release"));
        assert_eq!(items[4].state, State::Failed);
        assert!(items[4].error.as_deref().unwrap().contains("quality profile"));
        // not known to the server (no answer for it): waits a while, then fails
        assert_eq!((items[5].state, items[5].missing_since), (State::Waiting, Some(1000)));
        apply_poll(&mut items, &json!({}), 1000 + GONE_AFTER);
        assert_eq!(items[5].state, State::Waiting);
        apply_poll(&mut items, &json!({}), 1001 + GONE_AFTER);
        assert_eq!(items[5].state, State::Failed);
        // a later answer resets the clock
        let mut w = vec![waiting("tt2")];
        apply_poll(&mut w, &json!({}), 10);
        apply_poll(&mut w, &json!({ "tt2": { "state": "searching" } }), 20);
        assert_eq!(w[0].missing_since, None);
        // asking again brings a failed waiting title back to waiting, a failed download back to the queue
        retry(&mut items[4]);
        assert_eq!(items[4].state, State::Waiting);
        items[0].state = State::Failed;
        retry(&mut items[0]);
        assert_eq!(items[0].state, State::Queued);
    }

    #[test]
    fn poll_answers() {
        assert_eq!(poll_verdict(200, Some("application/json; charset=utf-8")), Poll::Read);
        assert_eq!(poll_verdict(302, None), Poll::Signin);
        assert_eq!(poll_verdict(401, Some("application/json")), Poll::Signin);
        assert_eq!(poll_verdict(200, Some("text/html")), Poll::Signin, "a captive portal's page");
        // an older server, or the plugin is off: Express's own 404 page
        assert_eq!(poll_verdict(404, Some("text/html; charset=utf-8")), Poll::Unsupported);
        assert!(matches!(poll_verdict(502, None), Poll::Retry(_)));
        assert!(matches!(poll_verdict(200, Some("text/plain")), Poll::Retry(_)));
    }

    #[test]
    fn subtitle_files() {
        assert_eq!(sub_ext(b"1\n00:00:01,000 --> 00:00:02,000\nHi\n"), Some("srt"));
        assert_eq!(sub_ext("\u{feff}WEBVTT\n\n00:01.000 --> 00:02.000\nHi".as_bytes()), Some("vtt"));
        assert_eq!(sub_ext(b"[Script Info]\nTitle: x\n"), Some("ass"));
        assert_eq!(sub_ext(b"  <!DOCTYPE html><html>"), None);
        assert_eq!(sub_ext(b""), None);
        assert_eq!(sub_name("Dark.S01E02.mkv", Some("eng"), "srt", &[]), "Dark.S01E02.eng.srt");
        assert_eq!(sub_name("Dark.S01E02.mkv", None, "ass", &[]), "Dark.S01E02.ass");
        assert_eq!(sub_name("Dark.S01E02.mkv", Some("eng"), "srt", &["Dark.S01E02.eng.srt".into()]), "Dark.S01E02.eng.2.srt");
        assert_eq!(sub_name("noext", Some("hin"), "srt", &[]), "noext.hin.srt");
    }

    #[test]
    fn lists_from_the_previous_version_still_load() {
        // what 0.2.0 wrote: no video id, subtitles or notes
        let old = r#"[{"id":"lf_42","fileId":42,"libraryId":7,"kind":"series","title":"Dark","year":2017,"season":1,"episode":2,
            "imdbId":"tt5753856","name":"Dark.S01E02.mkv","size":1000,"bytes":1000,"state":"done","error":null,
            "path":"TV/Dark/Season 01/Dark.S01E02.mkv","poster":"item-7.jpg","posterUrl":null,"resolution":"1080p","codec":"h264",
            "addedAt":1,"doneAt":2,"position":0.0,"duration":0.0,"watched":false}]"#;
        let items: Vec<Item> = serde_json::from_str(old).unwrap();
        assert_eq!(items[0].state, State::Done);
        assert!(items[0].sub_langs.is_empty() && !items[0].subs_done && items[0].video_id.is_none());
        let back = serde_json::to_value(&items[0]).unwrap();
        assert_eq!(back["videoId"], Value::Null);
        assert_eq!(back["subs"], json!([]));
        assert_eq!(serde_json::to_value(State::Waiting).unwrap(), json!("waiting"));
    }

    #[test]
    fn options_for_one_file() {
        assert_eq!(file_options(0, None), "");
        assert_eq!(file_options(120, None), "start=+120");
        assert_eq!(file_options(120, Some("hin")), "start=+120,slang=hin");
        assert_eq!(file_options(0, Some("off")), "sid=no");
        assert_eq!(file_options(0, Some("x,sid=1")), "", "nothing from the list reaches mpv unchecked");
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
