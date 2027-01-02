// NovelLingo 2.1.2 — настольный переводчик веб-новелл и манги.
// Бэкенд восстановлен по фронтенду из установленной сборки: захват экрана (Win32 GDI),
// оверлей-сессии, горячие клавиши, трей, настройки, SQLite-библиотека, обновления,
// портативный режим и перевод через публичный endpoint Google Translate.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use url::Url;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

// ===========================================================================
// Настройки
// ===========================================================================

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
struct LastSelection {
    #[serde(default)] x: i32,
    #[serde(default)] y: i32,
    #[serde(default)] width: i32,
    #[serde(default)] height: i32,
    #[serde(default)] sw: i32,
    #[serde(default)] sh: i32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Hotkeys {
    #[serde(default = "hk_select")] select: String,
    #[serde(default = "hk_full")] full: String,
    #[serde(default = "hk_repeat")] repeat: String,
    #[serde(default = "hk_hover")] hover: String,
    #[serde(default = "hk_live")] live: String,
    #[serde(default = "hk_chapter")] chapter: String,
    #[serde(default = "hk_clipboard")] clipboard: String,
}

fn hk_select() -> String { "Ctrl+Alt+T".into() }
fn hk_full() -> String { "Ctrl+Alt+F".into() }
fn hk_repeat() -> String { "Ctrl+Alt+R".into() }
fn hk_hover() -> String { "Alt+Q".into() }
fn hk_live() -> String { "Ctrl+Alt+L".into() }
fn hk_chapter() -> String { "Ctrl+Alt+C".into() }
fn hk_clipboard() -> String { "Ctrl+Alt+V".into() }

impl Default for Hotkeys {
    fn default() -> Self {
        Self {
            select: hk_select(),
            full: hk_full(),
            repeat: hk_repeat(),
            hover: hk_hover(),
            live: hk_live(),
            chapter: hk_chapter(),
            clipboard: hk_clipboard(),
        }
    }
}

impl Hotkeys {
    fn get(&self, action: &str) -> Option<&str> {
        match action {
            "select" => Some(&self.select),
            "full" => Some(&self.full),
            "repeat" => Some(&self.repeat),
            "hover" => Some(&self.hover),
            "live" => Some(&self.live),
            "chapter" => Some(&self.chapter),
            "clipboard" => Some(&self.clipboard),
            _ => None,
        }
    }
    fn get_mut(&mut self, action: &str) -> Option<&mut String> {
        match action {
            "select" => Some(&mut self.select),
            "full" => Some(&mut self.full),
            "repeat" => Some(&mut self.repeat),
            "hover" => Some(&mut self.hover),
            "live" => Some(&mut self.live),
            "chapter" => Some(&mut self.chapter),
            "clipboard" => Some(&mut self.clipboard),
            _ => None,
        }
    }
    fn iter(&self) -> [(&'static str, &str); 7] {
        [
            ("select", &self.select),
            ("full", &self.full),
            ("repeat", &self.repeat),
            ("hover", &self.hover),
            ("live", &self.live),
            ("chapter", &self.chapter),
            ("clipboard", &self.clipboard),
        ]
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Settings {
    #[serde(default)]
    hotkeys: Hotkeys,
    #[serde(default)]
    last_selection: Option<LastSelection>,
}

fn action_title(action: &str) -> &'static str {
    match action {
        "select" => "Перевести область",
        "full" => "Перевести весь экран",
        "repeat" => "Повторить последнюю область",
        "hover" => "Перевести абзац под курсором",
        "live" => "Режим субтитров",
        "chapter" => "Собрать главу целиком",
        "clipboard" => "Перевести буфер обмена",
        _ => "",
    }
}

const ACTIONS: [&str; 7] = ["select", "full", "repeat", "hover", "live", "chapter", "clipboard"];

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ===========================================================================
// Приложение: состояние
// ===========================================================================

struct AppState {
    capture: Mutex<CaptureState>,
    settings: Mutex<Settings>,
    cache: Mutex<TranslationCache>,
}

/// Быстрый кэш переводов в памяти (FIFO-вытеснение) + постоянный кэш в SQLite.
struct TranslationCache {
    map: HashMap<String, TranslateResult>,
    order: VecDeque<String>,
    hits: u64,
    misses: u64,
}

const MEMORY_CACHE_LIMIT: usize = 1500;

impl TranslationCache {
    fn new() -> Self {
        Self { map: HashMap::new(), order: VecDeque::new(), hits: 0, misses: 0 }
    }
    fn get(&mut self, key: &str) -> Option<TranslateResult> {
        if let Some(result) = self.map.get(key).cloned() {
            self.hits += 1;
            Some(result)
        } else {
            None
        }
    }
    fn insert(&mut self, key: String, value: TranslateResult) {
        if self.map.contains_key(&key) {
            self.map.insert(key, value);
            return;
        }
        while self.map.len() >= MEMORY_CACHE_LIMIT {
            match self.order.pop_front() {
                Some(old) => {
                    if self.map.remove(&old).is_some() {
                        break;
                    }
                }
                None => break,
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
    }
    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.hits = 0;
        self.misses = 0;
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

#[derive(Clone, Debug)]
struct CaptureSession {
    id: u64,
    data_url: String,
    width: i32,
    height: i32,
    x: i32,
    y: i32,
    auto_rect: Option<Rect>,
    live: bool,
    chapter: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureSessionDto {
    id: u64,
    data_url: String,
    width: i32,
    height: i32,
    x: i32,
    y: i32,
    auto_rect: Option<Rect>,
    live: bool,
    chapter: bool,
    crop: Option<Rect>,
}

impl From<&CaptureSession> for CaptureSessionDto {
    fn from(s: &CaptureSession) -> Self {
        Self {
            id: s.id,
            data_url: s.data_url.clone(),
            width: s.width,
            height: s.height,
            x: s.x,
            y: s.y,
            auto_rect: s.auto_rect.clone(),
            live: s.live,
            chapter: s.chapter,
            crop: None,
        }
    }
}

#[derive(Default)]
struct CaptureState {
    busy: bool,
    next_id: u64,
    session: Option<CaptureSession>,
    overlay_live: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveFrame {
    unchanged: bool,
    signature: Option<String>,
    session: Option<CaptureSessionDto>,
}

// ===========================================================================
// Файлы данных и настройки
// ===========================================================================

fn exe_dir() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map_err(|e| format!("Не удалось определить путь к программе: {e}"))?
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "Не удалось определить папку программы.".to_string())
}

fn portable_flag_path() -> Result<PathBuf, String> {
    Ok(exe_dir()?.join("portable.flag"))
}

fn default_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Не удалось определить папку данных: {e}"))
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = if portable_flag_path()?.exists() {
        exe_dir()?.join("NovelLingo-data")
    } else {
        default_data_dir(app)?
    };
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку данных: {e}"))?;
    Ok(dir)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("settings.json"))
}

fn load_settings(app: &AppHandle) -> Settings {
    let Ok(path) = settings_path(app) else { return Settings::default() };
    let Ok(text) = fs::read_to_string(path) else { return Settings::default() };
    let mut settings: Settings = serde_json::from_str(&text).unwrap_or_default();
    // Некорректные значения заменяем значениями по умолчанию.
    let defaults = Hotkeys::default();
    for (action, def) in defaults.iter() {
        let Some(value) = settings.hotkeys.get_mut(action) else { continue };
        if canonicalize_accelerator(value).is_err() {
            *value = def.to_string();
        } else if let Ok(canon) = canonicalize_accelerator(value) {
            *value = canon;
        }
    }
    settings
}

fn save_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let dir = data_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку настроек: {e}"))?;
    let path = dir.join("settings.json");
    let text = serde_json::to_string_pretty(settings).map_err(|e| format!("Не удалось сохранить настройки: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("Не удалось сохранить настройки: {e}"))
}

// ===========================================================================
// Горячие клавиши
// ===========================================================================

fn canonicalize_accelerator(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("Пустое сочетание клавиш.".into());
    }
    let parts: Vec<&str> = value.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return Err("Пустое сочетание клавиш.".into());
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut key = String::new();
    for (i, part) in parts.iter().enumerate() {
        let lower = part.to_lowercase();
        let is_last = i == parts.len() - 1;
        match lower.as_str() {
            "ctrl" | "control" => {
                if is_last { return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into()); }
                ctrl = true;
            }
            "alt" => {
                if is_last { return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into()); }
                alt = true;
            }
            "shift" => {
                if is_last { return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into()); }
                shift = true;
            }
            "win" | "windows" | "meta" | "super" | "cmd" | "command" => {
                return Err("Сочетания с клавишей Windows не поддерживаются.".into());
            }
            _ => {
                if !is_last || !key.is_empty() {
                    return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into());
                }
                key = canonical_key(part)?;
            }
        }
    }
    if key.is_empty() {
        return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into());
    }
    if alt && key == "F4" && !ctrl && !shift {
        return Err("Alt+F4 зарезервирована Windows.".into());
    }
    let mut out: Vec<&str> = Vec::new();
    if ctrl { out.push("Ctrl"); }
    if alt { out.push("Alt"); }
    if shift { out.push("Shift"); }
    Ok(format!("{}{}", if out.is_empty() { String::new() } else { format!("{}+", out.join("+")) }, key))
}

fn canonical_key(token: &str) -> Result<String, String> {
    let t = token.trim();
    if t.eq_ignore_ascii_case("ё") || t == "Ё" || t == "`" || t == "~" || t.eq_ignore_ascii_case("Backquote") {
        return Ok("Ё".into());
    }
    if t.chars().count() == 1 {
        let c = t.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            return Ok(c.to_ascii_uppercase().to_string());
        }
        if c.is_ascii_digit() {
            return Ok(c.to_string());
        }
    }
    let upper = t.to_ascii_uppercase();
    if matches!(upper.as_str(), "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12") {
        return Ok(upper);
    }
    Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into())
}

fn key_code(key: &str) -> Result<Code, String> {
    let code = match key {
        "A" => Code::KeyA, "B" => Code::KeyB, "C" => Code::KeyC, "D" => Code::KeyD,
        "E" => Code::KeyE, "F" => Code::KeyF, "G" => Code::KeyG, "H" => Code::KeyH,
        "I" => Code::KeyI, "J" => Code::KeyJ, "K" => Code::KeyK, "L" => Code::KeyL,
        "M" => Code::KeyM, "N" => Code::KeyN, "O" => Code::KeyO, "P" => Code::KeyP,
        "Q" => Code::KeyQ, "R" => Code::KeyR, "S" => Code::KeyS, "T" => Code::KeyT,
        "U" => Code::KeyU, "V" => Code::KeyV, "W" => Code::KeyW, "X" => Code::KeyX,
        "Y" => Code::KeyY, "Z" => Code::KeyZ,
        "0" => Code::Digit0, "1" => Code::Digit1, "2" => Code::Digit2, "3" => Code::Digit3,
        "4" => Code::Digit4, "5" => Code::Digit5, "6" => Code::Digit6, "7" => Code::Digit7,
        "8" => Code::Digit8, "9" => Code::Digit9,
        "F1" => Code::F1, "F2" => Code::F2, "F3" => Code::F3, "F4" => Code::F4,
        "F5" => Code::F5, "F6" => Code::F6, "F7" => Code::F7, "F8" => Code::F8,
        "F9" => Code::F9, "F10" => Code::F10, "F11" => Code::F11, "F12" => Code::F12,
        "Ё" => Code::Backquote,
        _ => return Err("Не удалось распознать сочетание клавиш. Поддерживаются буквы A–Z, цифры 0–9, клавиши F1–F12 и клавиша Ё.".into()),
    };
    Ok(code)
}

fn parse_shortcut(accel: &str) -> Result<Shortcut, String> {
    let canon = canonicalize_accelerator(accel)?;
    let parts: Vec<&str> = canon.split('+').collect();
    let mut mods = Modifiers::empty();
    for part in &parts[..parts.len() - 1] {
        match *part {
            "Ctrl" => mods |= Modifiers::CONTROL,
            "Alt" => mods |= Modifiers::ALT,
            "Shift" => mods |= Modifiers::SHIFT,
            _ => {}
        }
    }
    let code = key_code(parts[parts.len() - 1])?;
    let modifiers = if mods.is_empty() { None } else { Some(mods) };
    Ok(Shortcut::new(modifiers, code))
}

fn register_action_shortcut(app: &AppHandle, action: &'static str, accel: &str) -> Result<(), String> {
    let shortcut = parse_shortcut(accel)?;
    app.global_shortcut()
        .on_shortcut(shortcut, move |handle, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                handle_hotkey(handle, action);
            }
        })
        .map_err(|e| format!("Не удалось назначить {}: возможно, сочетание уже занято другой программой. ({e})", accel))
}

fn register_all_hotkeys(app: &AppHandle) {
    let hotkeys = app.state::<AppState>().settings.lock().unwrap().hotkeys.clone();
    for (action, accel) in hotkeys.iter() {
        if let Err(err) = register_action_shortcut(app, action, accel) {
            eprintln!("[hotkey] {action}: {err}");
        }
    }
}

#[tauri::command]
fn get_hotkeys(state: State<'_, AppState>) -> Hotkeys {
    state.settings.lock().unwrap().hotkeys.clone()
}

#[tauri::command]
fn set_hotkey(app: AppHandle, state: State<'_, AppState>, action: String, accelerator: String) -> Result<Hotkeys, String> {
    let Some(_) = ACTIONS.iter().find(|a| **a == action) else {
        return Err("Неизвестное действие.".into());
    };
    // Сочетание проверяем без удержания блокировки состояния.
    let new_accel = canonicalize_accelerator(&accelerator)?;
    let mut settings = state.settings.lock().unwrap().clone();

    for (other, other_accel) in settings.hotkeys.iter() {
        if other != action && canonicalize_accelerator(other_accel).ok().as_deref() == Some(new_accel.as_str()) {
            return Err(format!("Это сочетание уже назначено действию «{}».", action_title(other)));
        }
    }
    let old_accel = settings.hotkeys.get(&action).unwrap_or("").to_string();
    let old_canon = canonicalize_accelerator(&old_accel).unwrap_or(old_accel.clone());
    if old_canon != new_accel {
        if let Ok(old_shortcut) = parse_shortcut(&old_canon) {
            let _ = app.global_shortcut().unregister(old_shortcut);
        }
        let action_static: &'static str = ACTIONS.iter().find(|a| **a == action).copied().unwrap_or("select");
        if let Err(err) = register_action_shortcut(&app, action_static, &new_accel) {
            // Возвращаем старое сочетание, чтобы действие не осталось без горячей клавиши.
            let _ = register_action_shortcut(&app, action_static, &old_canon);
            return Err(err);
        }
        if let Some(slot) = settings.hotkeys.get_mut(&action) {
            *slot = new_accel;
        }
        {
            let mut guard = state.settings.lock().unwrap();
            *guard = settings.clone();
            save_settings(&app, &guard).map_err(|e| format!("Не удалось сохранить настройки: {e}"))?;
        }
    }
    Ok(settings.hotkeys)
}

fn quick_clipboard_translate(app: &AppHandle) {
    match app.clipboard().read_text() {
        Ok(text) if !text.trim().is_empty() => {
            show_main(app);
            if let Err(err) = app.emit("novelingo://translate-clipboard", text) {
                eprintln!("[clipboard] {err}");
            }
        }
        Ok(_) => {}
        Err(err) => eprintln!("[clipboard] {err}"),
    }
}

fn handle_hotkey(app: &AppHandle, action: &str) {
    if action == "clipboard" {
        quick_clipboard_translate(app);
        return;
    }
    if action == "live" {
        let live = app.state::<AppState>().capture.lock().unwrap().overlay_live;
        if live {
            stop_live(app);
        } else if let Err(err) = begin_capture(app, "live") {
            eprintln!("[hotkey] live: {err}");
        }
        return;
    }
    if let Err(err) = begin_capture(app, action) {
        eprintln!("[hotkey] {action}: {err}");
    }
}

// ===========================================================================
// Автозапуск
// ===========================================================================

const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "NovelLingo";

fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Читает автозапуск напрямую через Win32 Registry API — без запуска reg.exe,
/// который раньше надолго блокировал UI при каждом открытии настроек.
fn autostart_enabled() -> Result<bool, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ};
    let sub = wide_null(RUN_SUBKEY);
    let name = wide_null(RUN_VALUE);
    unsafe {
        let mut key = HKEY::default();
        let status = RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(sub.as_ptr()), Some(0), KEY_READ, &mut key);
        if status != ERROR_SUCCESS {
            return Ok(false);
        }
        let mut len: u32 = 0;
        let status = RegQueryValueExW(key, PCWSTR(name.as_ptr()), None, None, None, Some(&mut len));
        let _ = RegCloseKey(key);
        Ok(status == ERROR_SUCCESS)
    }
}

fn autostart_set(enabled: bool) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };
    let sub = wide_null(RUN_SUBKEY);
    let name = wide_null(RUN_VALUE);
    unsafe {
        let mut key = HKEY::default();
        let status = RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(sub.as_ptr()), Some(0), KEY_SET_VALUE, &mut key);
        if status != ERROR_SUCCESS {
            return Err(format!("Не удалось открыть раздел автозапуска: {status:?}"));
        }
        let result = if enabled {
            let exe = std::env::current_exe().map_err(|e| format!("Не удалось определить путь к программе: {e}"))?;
            let value = wide_null(&format!("\"{}\" --hidden", exe.display()));
            let bytes = std::slice::from_raw_parts(value.as_ptr() as *const u8, value.len() * 2);
            let status = RegSetValueExW(key, PCWSTR(name.as_ptr()), Some(0), REG_SZ, Some(bytes));
            if status == ERROR_SUCCESS {
                Ok(())
            } else {
                Err("Windows не позволил добавить программу в автозапуск.".to_string())
            }
        } else {
            let status = RegDeleteValueW(key, PCWSTR(name.as_ptr()));
            if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                Err("Не удалось убрать программу из автозапуска.".to_string())
            }
        };
        let _ = RegCloseKey(key);
        result
    }
}

#[tauri::command]
async fn get_autostart() -> Result<bool, String> {
    autostart_enabled()
}

#[tauri::command]
async fn set_autostart(enabled: bool) -> Result<bool, String> {
    autostart_set(enabled)?;
    autostart_enabled()
}

// ===========================================================================
// Перевод (Google Translate, основной и резервный endpoint)
// ===========================================================================

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
struct TranslateResult {
    text: String,
    #[serde(default)]
    detected: String,
}

fn translation_error(code: &str, message: &str, retry_after_ms: Option<u64>) -> String {
    let mut obj = serde_json::Map::new();
    obj.insert("code".into(), serde_json::Value::String(code.into()));
    obj.insert("message".into(), serde_json::Value::String(message.into()));
    if let Some(ms) = retry_after_ms {
        obj.insert("retryAfterMs".into(), serde_json::Value::from(ms));
    }
    serde_json::Value::Object(obj).to_string()
}

fn parse_primary_response(value: &serde_json::Value) -> Result<TranslateResult, String> {
    let segments = value.get(0).and_then(|v| v.as_array()).ok_or_else(|| translation_error("parse", "Сервис перевода вернул ответ в неожиданном формате.", None))?;
    let mut text = String::new();
    for segment in segments {
        if let Some(arr) = segment.as_array() {
            if let Some(part) = arr.first().and_then(|v| v.as_str()) {
                text.push_str(part);
            }
        }
    }
    if text.is_empty() {
        return Err(translation_error("parse", "Сервис перевода вернул пустой ответ.", None));
    }
    let detected = value.get(2).and_then(|v| v.as_str()).unwrap_or("").to_string();
    Ok(TranslateResult { text, detected })
}

fn parse_fallback_response(value: &serde_json::Value) -> Result<TranslateResult, String> {
    if let Some(s) = value.as_str() {
        if s.is_empty() {
            return Err(translation_error("parse", "Резервный сервис вернул пустой ответ.", None));
        }
        return Ok(TranslateResult { text: s.to_string(), detected: String::new() });
    }
    let arr = value.as_array().ok_or_else(|| translation_error("parse", "Резервный сервис вернул ответ в неожиданном формате.", None))?;
    if arr.is_empty() {
        return Err(translation_error("parse", "Резервный сервис вернул пустой ответ.", None));
    }
    if arr.iter().all(|v| v.is_string()) {
        let text: String = arr.iter().filter_map(|v| v.as_str()).collect();
        if text.is_empty() {
            return Err(translation_error("parse", "Резервный сервис вернул пустой ответ.", None));
        }
        return Ok(TranslateResult { text, detected: String::new() });
    }
    let first = arr[0].as_array().ok_or_else(|| translation_error("parse", "Резервный сервис вернул ответ в неожиданном формате.", None))?;
    if first.is_empty() {
        return Err(translation_error("parse", "Резервный сервис вернул пустой ответ.", None));
    }
    let mut text = String::new();
    let mut detected = String::new();
    if first[0].is_array() {
        for segment in first {
            if let Some(seg) = segment.as_array() {
                if let Some(part) = seg.first().and_then(|v| v.as_str()) {
                    text.push_str(part);
                }
                if detected.is_empty() {
                    if let Some(lang) = seg.get(1).and_then(|v| v.as_str()) {
                        detected = lang.to_string();
                    }
                }
            } else if let Some(part) = segment.as_str() {
                text.push_str(part);
            }
        }
    } else if let Some(part) = first[0].as_str() {
        text.push_str(part);
        if let Some(lang) = first.get(1).and_then(|v| v.as_str()) {
            detected = lang.to_string();
        }
    } else {
        return Err(translation_error("parse", "Резервный сервис вернул ответ в неожиданном формате.", None));
    }
    if text.is_empty() {
        return Err(translation_error("parse", "Резервный сервис вернул пустой ответ.", None));
    }
    Ok(TranslateResult { text, detected })
}

fn normalize_source_lang(source: &str) -> String {
    match source {
        "auto" | "" => "auto".into(),
        "en" => "en".into(),
        "es" => "es".into(),
        "zh-CN" | "zh" => "zh-CN".into(),
        "ja" => "ja".into(),
        "ko" => "ko".into(),
        "ru" => "ru".into(),
        other => other.to_string(),
    }
}

static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// Общий HTTP-клиент: одно TLS-соединение и keep-alive на все фрагменты перевода.
fn http_client() -> Result<reqwest::Client, String> {
    if let Some(client) = HTTP_CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Duration::from_secs(60))
        .gzip(true)
        .build()
        .map_err(|e| translation_error("network", &format!("Не удалось отправить запрос сервису перевода. ({e})"), None))?;
    let _ = HTTP_CLIENT.set(client.clone());
    Ok(client)
}

fn retry_after_ms(resp: &reqwest::Response) -> Option<u64> {
    resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<u64>().ok()).filter(|n| *n > 0).map(|s| s * 1000)
}

async fn primary_translate(client: &reqwest::Client, text: &str, source: &str, target: &str) -> Result<TranslateResult, String> {
    let resp = client
        .post("https://translate.googleapis.com/translate_a/single")
        .form(&[("client", "gtx"), ("sl", source), ("tl", target), ("dt", "t"), ("q", text)])
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                translation_error("timeout", "Сервис перевода отвечает слишком долго.", None)
            } else {
                translation_error("network", "Не удалось отправить запрос сервису перевода.", None)
            }
        })?;
    let status = resp.status();
    if status.as_u16() == 429 {
        return Err(translation_error("rate_limit", "Сервис перевода временно ограничил частоту запросов.", retry_after_ms(&resp)));
    }
    if status.as_u16() == 408 || status.as_u16() == 504 {
        return Err(translation_error("timeout", "Сервис перевода отвечает слишком долго.", None));
    }
    if status.is_server_error() {
        return Err(translation_error("server", "Сервис перевода временно недоступен.", None));
    }
    if status.as_u16() == 400 || status.as_u16() == 413 {
        if text.chars().count() > 2000 {
            return Err(translation_error("chunk_too_large", "Фрагмент текста оказался слишком большим для сервиса перевода.", None));
        }
        return Err(translation_error("http", &format!("Сервис перевода вернул ошибку (код {}).", status.as_u16()), None));
    }
    if !status.is_success() {
        return Err(translation_error("http", &format!("Сервис перевода вернул ошибку (код {}).", status.as_u16()), None));
    }
    let value: serde_json::Value = resp.json().await.map_err(|_| translation_error("parse", "Не удалось прочитать ответ сервиса перевода.", None))?;
    parse_primary_response(&value)
}

async fn fallback_translate(client: &reqwest::Client, text: &str, source: &str, target: &str) -> Result<TranslateResult, String> {
    let resp = client
        .post("https://clients5.google.com/translate_a/t?client=dict-chrome-ex")
        .header("Accept", "application/json, text/plain, */*")
        .form(&[("q", text), ("sl", source), ("tl", target)])
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                translation_error("timeout", "Сервис перевода отвечает слишком долго.", None)
            } else {
                translation_error("network", "Нет соединения с сервисом перевода. Проверьте подключение к интернету.", None)
            }
        })?;
    let status = resp.status();
    if status.as_u16() == 429 {
        return Err(translation_error("rate_limit", "Сервис перевода временно ограничил частоту запросов.", retry_after_ms(&resp)));
    }
    if status.as_u16() == 408 || status.as_u16() == 504 {
        return Err(translation_error("timeout", "Сервис перевода отвечает слишком долго.", None));
    }
    if status.is_server_error() {
        return Err(translation_error("server", "Сервис перевода временно недоступен.", None));
    }
    if !status.is_success() {
        return Err(translation_error("http", &format!("Сервис перевода вернул ошибку (код {}).", status.as_u16()), None));
    }
    let value: serde_json::Value = resp.json().await.map_err(|_| translation_error("parse", "Резервный сервис вернул ответ в неожиданном формате.", None))?;
    parse_fallback_response(&value)
}

async fn translate_text(text: &str, source: &str, target: &str) -> Result<TranslateResult, String> {
    if text.trim().is_empty() {
        return Ok(TranslateResult { text: String::new(), detected: String::new() });
    }
    let client = http_client()?;
    let sl = normalize_source_lang(source);
    let tl = normalize_source_lang(target);
    match primary_translate(&client, text, &sl, &tl).await {
        Ok(result) => Ok(result),
        Err(primary_err) => {
            // Если основной сервис вернул слишком большой фрагмент или rate limit, резерв не поможет.
            let code = serde_json::from_str::<serde_json::Value>(&primary_err)
                .ok()
                .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()))
                .unwrap_or_default();
            if code == "chunk_too_large" {
                return Err(primary_err);
            }
            match fallback_translate(&client, text, &sl, &tl).await {
                Ok(result) => Ok(result),
                Err(fallback_err) => {
                    // Если основной сервис ограничил частоту, а резервный просто недоступен — сообщаем о лимите.
                    let fallback_code = serde_json::from_str::<serde_json::Value>(&fallback_err)
                        .ok()
                        .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()))
                        .unwrap_or_default();
                    if code == "rate_limit" && fallback_code == "network" {
                        Err(primary_err)
                    } else if code == "rate_limit" {
                        Err(primary_err)
                    } else {
                        Err(fallback_err)
                    }
                }
            }
        }
    }
}

/// 128-битный ключ кэша по языкам и исходному тексту (две независимые FNV-хеш-функции).
fn cache_key(source: &str, target: &str, text: &str) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            h1 ^= b as u64;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.rotate_left(5) ^ (b as u64);
            h2 = h2.wrapping_mul(0x9e3779b97f4a7c15);
        }
    };
    feed(source.as_bytes());
    feed(&[0]);
    feed(target.as_bytes());
    feed(&[0]);
    feed(text.as_bytes());
    format!("{h1:016x}{h2:016x}")
}

fn db_cache_get_conn(conn: &rusqlite::Connection, key: &str, source: &str, target: &str, src_text: &str) -> Option<TranslateResult> {
    let row: (String, String, String, String) = conn
        .query_row(
            "SELECT src_text, out_text, detected, source_lang FROM translation_cache WHERE key = ?1 AND target_lang = ?2",
            rusqlite::params![key, target],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .ok()?;
    let (stored_text, out_text, detected, stored_source) = row;
    if stored_text != src_text || stored_source != source {
        return None;
    }
    let _ = conn.execute(
        "UPDATE translation_cache SET last_used_at = ?1, hits = hits + 1 WHERE key = ?2",
        rusqlite::params![now_ms(), key],
    );
    Some(TranslateResult { text: out_text, detected })
}

fn db_cache_put_conn(conn: &rusqlite::Connection, key: &str, source: &str, target: &str, src_text: &str, result: &TranslateResult, now: i64) {
    let _ = conn.execute(
        "INSERT INTO translation_cache (key, source_lang, target_lang, src_text, out_text, detected, created_at, last_used_at, hits) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 0) \
         ON CONFLICT(key) DO UPDATE SET out_text = excluded.out_text, detected = excluded.detected, last_used_at = excluded.last_used_at",
        rusqlite::params![key, source, target, src_text, result.text, result.detected, now],
    );
}

fn cache_db_get(app: &AppHandle, key: &str, source: &str, target: &str, src_text: &str) -> Option<TranslateResult> {
    let conn = open_library(app).ok()?;
    db_cache_get_conn(&conn, key, source, target, src_text)
}

static CACHE_PUT_COUNTER: AtomicU64 = AtomicU64::new(0);

fn cache_db_put(app: &AppHandle, key: &str, source: &str, target: &str, src_text: &str, result: &TranslateResult) {
    let Ok(conn) = open_library(app) else { return };
    db_cache_put_conn(&conn, key, source, target, src_text, result, now_ms());
    // Периодически подчищаем самые старые записи, чтобы база не росла бесконечно.
    if CACHE_PUT_COUNTER.fetch_add(1, Ordering::Relaxed) % 250 == 249 {
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM translation_cache", [], |r| r.get(0)).unwrap_or(0);
        if count > 25000 {
            let _ = conn.execute(
                "DELETE FROM translation_cache WHERE key IN (SELECT key FROM translation_cache ORDER BY last_used_at ASC LIMIT ?1)",
                rusqlite::params![count - 20000],
            );
        }
    }
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct CacheStats {
    entries: i64,
    memory_entries: usize,
    hits: u64,
    misses: u64,
}

#[tauri::command]
async fn translate_chunk(
    app: AppHandle,
    state: State<'_, AppState>,
    text: String,
    source: String,
    target: String,
) -> Result<TranslateResult, String> {
    if text.trim().is_empty() {
        return Ok(TranslateResult { text: String::new(), detected: String::new() });
    }
    let sl = normalize_source_lang(&source);
    let tl = normalize_source_lang(&target);
    let key = cache_key(&sl, &tl, &text);

    let memory_hit = { state.cache.lock().unwrap().get(&key) };
    if let Some(result) = memory_hit {
        return Ok(result);
    }
    if let Some(result) = cache_db_get(&app, &key, &sl, &tl, &text) {
        let mut cache = state.cache.lock().unwrap();
        cache.hits += 1;
        cache.insert(key, result.clone());
        return Ok(result);
    }

    let result = translate_text(&text, &sl, &tl).await?;
    {
        let mut cache = state.cache.lock().unwrap();
        cache.misses += 1;
        cache.insert(key.clone(), result.clone());
    }
    cache_db_put(&app, &key, &sl, &tl, &text, &result);
    Ok(result)
}

#[tauri::command]
async fn translation_cache_stats(app: AppHandle, state: State<'_, AppState>) -> Result<CacheStats, String> {
    let entries = open_library(&app)
        .ok()
        .and_then(|conn| conn.query_row("SELECT COUNT(*) FROM translation_cache", [], |r| r.get::<_, i64>(0)).ok())
        .unwrap_or(0);
    let cache = state.cache.lock().unwrap();
    Ok(CacheStats { entries, memory_entries: cache.map.len(), hits: cache.hits, misses: cache.misses })
}

#[tauri::command]
async fn translation_cache_clear(app: AppHandle, state: State<'_, AppState>) -> Result<i64, String> {
    let conn = open_library(&app)?;
    let removed: i64 = conn
        .query_row("SELECT COUNT(*) FROM translation_cache", [], |r| r.get(0))
        .unwrap_or(0);
    conn.execute("DELETE FROM translation_cache", [])
        .map_err(|e| format!("Не удалось очистить кэш переводов: {e}"))?;
    state.cache.lock().unwrap().clear();
    Ok(removed)
}

// ===========================================================================
// Захват экрана (Win32 GDI)
// ===========================================================================

use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, GetMonitorInfoW, MonitorFromPoint,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, MONITORINFO, MONITOR_DEFAULTTOPRIMARY, SRCCOPY,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_WHEEL, MOUSEINPUT};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, SetCursorPos, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
};

const WHEEL_DELTA: i32 = 120;

#[derive(Clone)]
struct ScreenShot {
    image: image::RgbaImage,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// Границы основного монитора в физических координатах.
/// Снимок и оверлей ограничиваем только им: если захватывать весь виртуальный
/// экран из нескольких мониторов, окно оверлея растягивается на все дисплеи,
/// а его шапка и рамка выделения оказываются на стыке между мониторами.
fn primary_monitor_bounds() -> Result<(i32, i32, i32, i32), String> {
    unsafe {
        let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        if monitor.is_invalid() {
            return Err("Не удалось определить основной монитор.".into());
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            return Err("Не удалось определить параметры основного монитора.".into());
        }
        let x = info.rcMonitor.left;
        let y = info.rcMonitor.top;
        let w = info.rcMonitor.right - x;
        let h = info.rcMonitor.bottom - y;
        if w <= 0 || h <= 0 {
            return Err("Не удалось определить параметры монитора.".into());
        }
        Ok((x, y, w, h))
    }
}

fn capture_region(src_x: i32, src_y: i32, width: i32, height: i32, region: bool) -> Result<image::RgbaImage, String> {
    if width <= 0 || height <= 0 || width > 20000 || height > 20000 {
        return Err("Некорректный размер области экрана.".into());
    }
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("Не удалось получить доступ к экрану.".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            ReleaseDC(None, screen_dc);
            return Err("Не удалось подготовить буфер экрана.".into());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
        if bitmap.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
            return Err("Не удалось подготовить буфер экрана.".into());
        }
        let old = SelectObject(mem_dc, bitmap.into());
        if old.is_invalid() {
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
            return Err("Не удалось подготовить буфер экрана.".into());
        }
        let blt = BitBlt(mem_dc, 0, 0, width, height, Some(screen_dc), src_x, src_y, SRCCOPY | CAPTUREBLT);
        if blt.is_err() {
            let _ = SelectObject(mem_dc, old);
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
            return Err(if region {
                "Не удалось скопировать область экрана.".into()
            } else {
                "Не удалось скопировать изображение экрана.".into()
            });
        }
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0, // BI_RGB
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [windows::Win32::Graphics::Gdi::RGBQUAD::default(); 1],
        };
        let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(mem_dc, bitmap, 0, height as u32, Some(buf.as_mut_ptr() as *mut core::ffi::c_void), &mut bmi, DIB_RGB_COLORS);
        let _ = SelectObject(mem_dc, old);
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        if lines <= 0 {
            return Err("Не удалось собрать изображение экрана.".into());
        }
        // BGRA -> RGBA
        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        image::RgbaImage::from_raw(width as u32, height as u32, buf).ok_or_else(|| "Не удалось собрать изображение экрана.".into())
    }
}

fn encode_png_data_url(img: &image::RgbaImage) -> Result<String, String> {
    let mut bytes = Vec::new();
    let mut cursor = Cursor::new(&mut bytes);
    image::DynamicImage::ImageRgba8(img.clone())
        .write_to(&mut cursor, image::ImageFormat::Png)
        .map_err(|e| format!("Не удалось сохранить снимок экрана: {e}"))?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

/// Быстрое JPEG-кодирование кадров субтитров: в разы быстрее PNG при том же качестве OCR.
fn encode_jpeg_data_url(img: &image::RgbaImage, quality: u8) -> Result<String, String> {
    let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    let mut bytes = Vec::new();
    let mut cursor = Cursor::new(&mut bytes);
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, quality);
    encoder
        .encode(&rgb, img.width(), img.height(), image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("Не удалось сохранить кадр субтитров: {e}"))?;
    Ok(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

fn capture_screen() -> Result<ScreenShot, String> {
    let (x, y, w, h) = primary_monitor_bounds()?;
    let image = capture_region(x, y, w, h, false)?;
    Ok(ScreenShot { image, x, y, width: w, height: h })
}

fn frame_signature(img: &image::RgbaImage) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    let mix = |hash: &mut u64, bytes: &[u8]| {
        for b in bytes {
            *hash ^= *b as u64;
            *hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    mix(&mut hash, &img.width().to_le_bytes());
    mix(&mut hash, &img.height().to_le_bytes());
    mix(&mut hash, img.as_raw());
    format!("{hash:016x}")
}

// ===========================================================================
// Оверлей и сессии захвата
// ===========================================================================

fn ensure_overlay_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("overlay") {
        return Ok(window);
    }
    WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("NovelLingo Overlay")
        .inner_size(200.0, 200.0)
        .position(0.0, 0.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Не удалось создать окно оверлея: {e}"))
}

fn overlay_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window("overlay").ok_or_else(|| "Окно перевода не найдено.".to_string())
}

/// Включает/выключает прозрачный click-through оверлей и исключение его из захвата экрана.
/// Возвращает true, если Windows поддерживает WDA_EXCLUDEFROMCAPTURE и окно исключено из кадра.
fn set_overlay_live_impl(app: &AppHandle, enabled: bool) -> Result<bool, String> {
    let window = overlay_window(app)?;
    let hwnd = window.hwnd().map_err(|_| "Окно перевода не найдено.".to_string())?;
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|e| format!("Не удалось переключить режим субтитров: {e}"))?;
    let raw = HWND(hwnd.0 as *mut core::ffi::c_void);
    unsafe {
        if enabled {
            let ok = SetWindowDisplayAffinity(raw, WDA_EXCLUDEFROMCAPTURE).is_ok();
            Ok(ok)
        } else {
            let _ = SetWindowDisplayAffinity(raw, WDA_NONE);
            Ok(false)
        }
    }
}

#[tauri::command]
fn set_overlay_live(app: AppHandle, state: State<'_, AppState>, enabled: bool) -> Result<bool, String> {
    let result = set_overlay_live_impl(&app, enabled);
    if result.is_ok() {
        state.capture.lock().unwrap().overlay_live = enabled;
    }
    result
}

fn scale_selection(last: &LastSelection, width: i32, height: i32) -> Option<Rect> {
    if last.width < 8 || last.height < 8 || width < 8 || height < 8 {
        return None;
    }
    let scale_x = if last.sw > 0 { width as f64 / last.sw as f64 } else { 1.0 };
    let scale_y = if last.sh > 0 { height as f64 / last.sh as f64 } else { 1.0 };
    let x = (last.x as f64 * scale_x).round() as i32;
    let y = (last.y as f64 * scale_y).round() as i32;
    let w = (last.width as f64 * scale_x).round() as i32;
    let h = (last.height as f64 * scale_y).round() as i32;
    let x = x.clamp(0, (width - 8).max(0));
    let y = y.clamp(0, (height - 8).max(0));
    let w = w.clamp(8, width - x);
    let h = h.clamp(8, height - y);
    Some(Rect { x, y, w, h })
}

fn last_selection_rect(app: &AppHandle, width: i32, height: i32) -> Option<Rect> {
    let last = app.state::<AppState>().settings.lock().unwrap().last_selection.clone()?;
    scale_selection(&last, width, height)
}

fn hover_rect(shot: &ScreenShot) -> Result<Rect, String> {
    let mut pt = POINT::default();
    unsafe {
        GetCursorPos(&mut pt).map_err(|e| format!("Не удалось определить позицию курсора. ({e})"))?;
    }
    let rel_x = pt.x - shot.x;
    let rel_y = pt.y - shot.y;
    let band_w = ((shot.width as f64) * 0.62).round() as i32;
    let band_w = band_w.clamp(480.min(shot.width), shot.width);
    let band_h = 220.min(shot.height);
    let x = (rel_x - band_w / 2).clamp(0, (shot.width - band_w).max(0));
    let y = (rel_y - band_h / 2).clamp(0, (shot.height - band_h).max(0));
    Ok(Rect { x, y, w: band_w, h: band_h })
}

fn begin_capture(app: &AppHandle, mode: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut capture = state.capture.lock().unwrap();
        if capture.busy {
            return Err("Захват экрана уже выполняется.".into());
        }
        capture.busy = true;
    }
    let outcome = (|| -> Result<(), String> {
        let shot = capture_screen()?;
        let mut auto_rect: Option<Rect> = None;
        let mut live = false;
        let mut chapter = false;
        match mode {
            "select" => {}
            "full" => auto_rect = Some(Rect { x: 0, y: 0, w: shot.width, h: shot.height }),
            "repeat" => auto_rect = last_selection_rect(app, shot.width, shot.height),
            "hover" => auto_rect = Some(hover_rect(&shot)?),
            "live" => {
                live = true;
                auto_rect = last_selection_rect(app, shot.width, shot.height);
            }
            "chapter" => chapter = true,
            _ => return Err("Неизвестный режим захвата экрана.".into()),
        }
        let data_url = encode_png_data_url(&shot.image)?;
        let overlay = ensure_overlay_window(app)?;
        // Новый захват всегда выключает режим субтитров и click-through.
        let _ = set_overlay_live_impl(app, false);
        {
            let mut capture = state.capture.lock().unwrap();
            capture.next_id += 1;
            let id = capture.next_id;
            capture.session = Some(CaptureSession {
                id,
                data_url,
                width: shot.width,
                height: shot.height,
                x: shot.x,
                y: shot.y,
                auto_rect,
                live,
                chapter,
            });
            capture.overlay_live = false;
        }
        overlay
            .set_position(PhysicalPosition::new(shot.x, shot.y))
            .map_err(|e| format!("Не удалось разместить оверлей: {e}"))?;
        overlay
            .set_size(PhysicalSize::new(shot.width as u32, shot.height as u32))
            .map_err(|e| format!("Не удалось задать размер оверлея: {e}"))?;
        overlay.show().map_err(|e| format!("Не удалось показать оверлей: {e}"))?;
        let _ = overlay.set_focus();
        app.emit("novelingo://capture", ()).map_err(|e| format!("Не удалось показать оверлей: {e}"))?;
        Ok(())
    })();
    state.capture.lock().unwrap().busy = false;
    outcome
}

#[tauri::command]
async fn start_screen_capture(app: AppHandle) -> Result<(), String> {
    begin_capture(&app, "select")
}

#[tauri::command]
async fn start_screen_capture_mode(app: AppHandle, mode: String) -> Result<(), String> {
    begin_capture(&app, &mode)
}

#[tauri::command]
fn get_capture_session(state: State<'_, AppState>) -> Option<CaptureSessionDto> {
    state.capture.lock().unwrap().session.as_ref().map(CaptureSessionDto::from)
}

#[tauri::command]
fn remember_selection(app: AppHandle, state: State<'_, AppState>, x: i32, y: i32, width: i32, height: i32, sw: i32, sh: i32) -> Result<(), String> {
    if width < 8 || height < 8 || sw <= 0 || sh <= 0 {
        return Ok(());
    }
    let mut guard = state.settings.lock().unwrap();
    guard.last_selection = Some(LastSelection { x, y, width, height, sw, sh });
    save_settings(&app, &guard)
}

#[tauri::command]
fn close_overlay(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _ = set_overlay_live_impl(&app, false);
    {
        let mut capture = state.capture.lock().unwrap();
        capture.overlay_live = false;
    }
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.hide();
    }
    Ok(())
}

fn stop_live(app: &AppHandle) {
    let _ = app.emit("novelingo://stop-live", ());
    app.state::<AppState>().capture.lock().unwrap().overlay_live = false;
}

#[tauri::command]
async fn live_capture(
    state: State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    last_signature: String,
) -> Result<LiveFrame, String> {
    if width < 8 || height < 8 || width > 20000 || height > 20000 {
        return Err("Некорректный размер области субтитров.".into());
    }
    let base = {
        let guard = state.capture.lock().unwrap();
        guard.session.clone().ok_or_else(|| "Не удалось собрать кадр субтитров.".to_string())?
    };
    let img = capture_region(x, y, width, height, true)
        .map_err(|e| format!("Не удалось собрать кадр субтитров: {e}"))?;
    let signature = frame_signature(&img);
    if !last_signature.is_empty() && signature == last_signature {
        return Ok(LiveFrame { unchanged: true, signature: None, session: None });
    }
    let data_url = encode_jpeg_data_url(&img, 82)?;
    let mut capture = state.capture.lock().unwrap();
    capture.next_id += 1;
    let id = capture.next_id;
    let rel = Rect { x: x - base.x, y: y - base.y, w: width, h: height };
    let session = CaptureSessionDto {
        id,
        data_url,
        width: base.width,
        height: base.height,
        x: base.x,
        y: base.y,
        auto_rect: None,
        live: true,
        chapter: false,
        crop: Some(rel),
    };
    Ok(LiveFrame { unchanged: false, signature: Some(signature), session: Some(session) })
}

fn send_mouse_wheel(notches: i32) -> Result<(), String> {
    if notches == 0 {
        return Ok(());
    }
    let sign = if notches > 0 { -1 } else { 1 };
    for _ in 0..notches.abs().min(30) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: (sign * WHEEL_DELTA) as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
        if sent == 0 {
            return Err("Не удалось выполнить прокрутку колесом мыши.".into());
        }
        std::thread::sleep(Duration::from_millis(18));
    }
    Ok(())
}

#[tauri::command]
async fn chapter_scroll_capture(
    app: AppHandle,
    state: State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    notches: i32,
    delay_ms: u64,
) -> Result<CaptureSessionDto, String> {
    if width < 8 || height < 8 {
        return Err("Некорректный размер области экрана.".into());
    }
    let base = {
        let guard = state.capture.lock().unwrap();
        guard.session.clone().ok_or_else(|| "Снимок экрана ещё не готов.".to_string())?
    };
    let overlay = overlay_window(&app)?;
    let cx = base.x + x + width / 2;
    let cy = base.y + y + height / 2;

    overlay.hide().map_err(|e| format!("Не удалось скрыть оверлей: {e}"))?;
    std::thread::sleep(Duration::from_millis(90));
    let scroll_result = (|| -> Result<(), String> {
        unsafe {
            SetCursorPos(cx, cy).map_err(|e| format!("Не удалось определить позицию курсора. ({e})"))?;
        }
        std::thread::sleep(Duration::from_millis(30));
        send_mouse_wheel(notches)?;
        std::thread::sleep(Duration::from_millis(delay_ms.max(50)));
        Ok(())
    })();

    let shot_result = if scroll_result.is_ok() { capture_screen() } else { Err(scroll_result.err().unwrap_or_else(|| "Ошибка ожидания прокрутки.".into())) };
    let _ = overlay.show();
    let _ = overlay.set_focus();
    let shot = shot_result?;

    let data_url = encode_png_data_url(&shot.image).map_err(|e| format!("Не удалось захватить кадр: {e}"))?;
    let mut capture = state.capture.lock().unwrap();
    capture.next_id += 1;
    let id = capture.next_id;
    let session = CaptureSession {
        id,
        data_url,
        width: shot.width,
        height: shot.height,
        x: shot.x,
        y: shot.y,
        auto_rect: None,
        live: false,
        chapter: false,
    };
    capture.session = Some(session.clone());
    Ok(CaptureSessionDto::from(&session))
}

// ===========================================================================
// Буфер обмена, файлы, окно, обновления, портативный режим
// ===========================================================================

#[tauri::command]
fn clipboard_read(app: AppHandle) -> Result<String, String> {
    app.clipboard().read_text().map_err(|e| format!("Не удалось прочитать буфер обмена. ({e})"))
}

#[tauri::command]
fn clipboard_write(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| format!("Не удалось скопировать текст в буфер обмена. ({e})"))
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name).file_name().and_then(|s| s.to_str()).unwrap_or("NovelLingo");
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if trimmed.is_empty() { "NovelLingo".into() } else { trimmed }
}

fn downloads_dir() -> Result<PathBuf, String> {
    let profile = std::env::var("USERPROFILE").ok().filter(|s| !s.trim().is_empty()).ok_or_else(|| "Не удалось определить папку загрузок.".to_string())?;
    let dir = PathBuf::from(profile).join("Downloads");
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось определить папку загрузок: {e}"))?;
    Ok(dir)
}

fn unique_download_path(filename: &str) -> Result<PathBuf, String> {
    let dir = downloads_dir()?;
    let name = sanitize_filename(filename);
    let first = dir.join(&name);
    if !first.exists() {
        return Ok(first);
    }
    let path = Path::new(&name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("NovelLingo");
    let ext = path.extension().and_then(|s| s.to_str());
    for i in 2..10000u32 {
        let candidate = match ext {
            Some(ext) => dir.join(format!("{stem}-{i}.{ext}")),
            None => dir.join(format!("{stem}-{i}")),
        };
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("Не удалось подобрать свободное имя файла.".into())
}

#[tauri::command]
async fn save_translation(content: String, filename: String) -> Result<String, String> {
    let name = if filename.trim().is_empty() { "NovelLingo-перевод.txt".to_string() } else { filename };
    let path = unique_download_path(&name)?;
    fs::write(&path, content.as_bytes()).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
async fn save_export(content: String, filename: String, encoding: Option<String>) -> Result<String, String> {
    let path = unique_download_path(&filename)?;
    let bytes = if encoding.as_deref().map(|e| e.eq_ignore_ascii_case("base64")).unwrap_or(false) {
        base64::engine::general_purpose::STANDARD
            .decode(content.trim())
            .map_err(|e| format!("Не удалось сохранить файл: повреждённые данные ({e})."))?
    } else {
        content.into_bytes()
    };
    fs::write(&path, bytes).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[derive(Deserialize)]
struct ExportFileIn {
    name: String,
    content: String,
}

#[tauri::command]
async fn save_export_folder(folder_name: String, files: Vec<ExportFileIn>) -> Result<String, String> {
    let downloads = downloads_dir()?;
    let base = sanitize_filename(&folder_name);
    let mut dir = downloads.join(&base);
    if dir.exists() {
        for i in 2..10000u32 {
            let candidate = downloads.join(format!("{base}-{i}"));
            if !candidate.exists() {
                dir = candidate;
                break;
            }
        }
    }
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку: {e}"))?;
    for file in files {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(file.content.trim())
            .map_err(|e| format!("Не удалось сохранить файл: повреждённые данные ({e})."))?;
        let name = sanitize_filename(&file.name);
        fs::write(dir.join(name), bytes).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("Файл не найден.".into());
    }
    let result = if p.is_dir() {
        Command::new("explorer.exe").arg(&p).spawn()
    } else {
        Command::new("explorer.exe").arg(format!("/select,\"{}\"", p.display())).spawn()
    };
    result.map(|_| ()).map_err(|e| format!("Не удалось открыть проводник: {e}"))
}

fn main_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window("main").ok_or_else(|| "Главное окно не найдено.".to_string())
}

fn show_main(app: &AppHandle) {
    if let Ok(window) = main_window(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn window_minimize(app: AppHandle) -> Result<(), String> {
    // Сворачивание в трей.
    if let Ok(window) = main_window(&app) {
        let _ = window.hide();
    }
    Ok(())
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> Result<(), String> {
    let window = main_window(&app)?;
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn window_close(app: AppHandle) -> Result<(), String> {
    if let Ok(window) = main_window(&app) {
        let _ = window.hide();
    }
    Ok(())
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> Result<bool, String> {
    let window = main_window(&app)?;
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn show_library(app: AppHandle, book_id: String) -> Result<(), String> {
    show_main(&app);
    app.emit("novelingo://open-library", book_id).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    Ok(())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    portable: bool,
    data_dir: String,
}

fn app_info(app: &AppHandle) -> Result<AppInfo, String> {
    let flag = portable_flag_path()?;
    let dir = data_dir(app)?;
    Ok(AppInfo {
        version: APP_VERSION.to_string(),
        portable: flag.exists(),
        data_dir: dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
async fn get_app_info(app: AppHandle) -> Result<AppInfo, String> {
    app_info(&app)
}

#[tauri::command]
async fn set_portable_mode(app: AppHandle, enabled: bool) -> Result<AppInfo, String> {
    let flag = portable_flag_path()?;
    let exe = exe_dir()?;
    let portable_dir = exe.join("NovelLingo-data");
    let normal_dir = default_data_dir(&app)?;
    let files = ["settings.json", "library.sqlite3"];
    if enabled {
        fs::create_dir_all(&portable_dir).map_err(|e| format!("Не удалось включить портативный режим: {e}"))?;
        let _ = fs::create_dir_all(&normal_dir);
        for name in files {
            let src = normal_dir.join(name);
            let dst = portable_dir.join(name);
            if !dst.exists() && src.exists() {
                fs::copy(&src, &dst).map_err(|e| format!("Не удалось включить портативный режим: {e}"))?;
            }
        }
        fs::write(&flag, b"").map_err(|e| format!("Не удалось включить портативный режим: {e}"))?;
    } else {
        fs::create_dir_all(&normal_dir).map_err(|e| format!("Не удалось выключить портативный режим: {e}"))?;
        for name in files {
            let src = portable_dir.join(name);
            let dst = normal_dir.join(name);
            if src.exists() {
                fs::copy(&src, &dst).map_err(|e| format!("Не удалось выключить портативный режим: {e}"))?;
            }
        }
        if flag.exists() {
            fs::remove_file(&flag).map_err(|e| format!("Не удалось выключить портативный режим: {e}"))?;
        }
    }
    app_info(&app)
}

#[derive(Deserialize)]
struct UpdateManifest {
    #[serde(default)]
    version: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    notes: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    has_update: bool,
    current: String,
    latest: String,
    url: String,
    notes: String,
}

fn validate_http_url(raw: &str) -> Result<Url, String> {
    let value = raw.trim();
    let url = Url::parse(value).map_err(|_| "Укажите адрес манифеста обновлений (http или https).".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("Укажите адрес манифеста обновлений (http или https).".into());
    }
    Ok(url)
}

fn compare_versions(current: &str, latest: &str) -> Result<UpdateInfo, String> {
    let current_v = semver::Version::parse(current).map_err(|_| "Манифест обновлений имеет неверный формат.".to_string())?;
    if latest.trim().is_empty() {
        return Err("В манифесте не указана версия.".into());
    }
    let latest_v = semver::Version::parse(latest.trim()).map_err(|_| "Манифест обновлений имеет неверный формат.".to_string())?;
    Ok(UpdateInfo {
        has_update: latest_v > current_v,
        current: current.to_string(),
        latest: latest.trim().to_string(),
        url: String::new(),
        notes: String::new(),
    })
}

#[tauri::command]
async fn check_update(url: String) -> Result<UpdateInfo, String> {
    let parsed = validate_http_url(&url)?;
    let client = reqwest::Client::builder()
        .user_agent("NovelLingo")
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Не удалось связаться с сервером обновлений.".to_string())?;
    let resp = client
        .get(parsed)
        .send()
        .await
        .map_err(|_| "Не удалось связаться с сервером обновлений.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Сервер обновлений ответил ошибкой ({}).", resp.status().as_u16()));
    }
    let text = resp.text().await.map_err(|_| "Не удалось связаться с сервером обновлений.".to_string())?;
    let manifest: UpdateManifest = serde_json::from_str(&text).map_err(|_| "Манифест обновлений имеет неверный формат.".to_string())?;
    if manifest.version.trim().is_empty() {
        return Err("В манифесте не указана версия.".into());
    }
    let mut info = compare_versions(APP_VERSION, &manifest.version)?;
    info.url = manifest.url.trim().to_string();
    info.notes = manifest.notes;
    Ok(info)
}

#[tauri::command]
async fn install_update(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|_| "Некорректная ссылка на обновление.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Некорректная ссылка на обновление.".into());
    }
    let client = reqwest::Client::builder()
        .user_agent("NovelLingo")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| "Не удалось скачать обновление.".to_string())?;
    let resp = client.get(parsed).send().await.map_err(|_| "Не удалось скачать обновление.".to_string())?;
    if !resp.status().is_success() {
        return Err("Сервер не отдал файл обновления.".into());
    }
    let expected = resp.content_length();
    let bytes = resp.bytes().await.map_err(|_| "Загрузка обновления прервалась.".to_string())?;
    if bytes.is_empty() {
        return Err("Сервер не отдал файл обновления.".into());
    }
    if let Some(exp) = expected {
        if exp != bytes.len() as u64 {
            return Err("Файл обновления имеет неожиданный размер.".into());
        }
    }
    let path = std::env::temp_dir().join("NovelLingo-update.exe");
    fs::write(&path, &bytes).map_err(|e| format!("Не удалось сохранить обновление: {e}"))?;
    Command::new(&path)
        .arg("/S")
        .spawn()
        .map_err(|e| format!("Не удалось запустить установщик: {e}"))?;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        handle.exit(0);
    });
    Ok(())
}

// ===========================================================================
// Библиотека (SQLite)
// ===========================================================================

const LIBRARY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    source_lang TEXT NOT NULL DEFAULT 'auto',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_chapter_id TEXT
);
CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    title TEXT NOT NULL,
    source_lang TEXT NOT NULL DEFAULT 'auto',
    src TEXT NOT NULL DEFAULT '',
    out TEXT NOT NULL DEFAULT '',
    progress REAL NOT NULL DEFAULT 0,
    bookmarked INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, idx);
CREATE TABLE IF NOT EXISTS translation_cache (
    key TEXT PRIMARY KEY,
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    src_text TEXT NOT NULL,
    out_text TEXT NOT NULL,
    detected TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_translation_cache_used ON translation_cache(last_used_at);
"#;

/// Полнотекстовый поиск FTS5. Если сборка SQLite без FTS5 — просто игнорируем,
/// поиск автоматически откатится на обычный перебор глав.
const FTS_SCHEMA: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
    chapter_id UNINDEXED,
    book_id UNINDEXED,
    chapter_title,
    src,
    out,
    book_title,
    author,
    tokenize = 'unicode61'
);
"#;

fn open_library(app: &AppHandle) -> Result<rusqlite::Connection, String> {
    let dir = data_dir(app)?;
    let path = dir.join("library.sqlite3");
    let conn = rusqlite::Connection::open(&path).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    // WAL ускоряет параллельные чтения и запись библиотеки и кэша переводов.
    let _ = conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    conn.execute_batch(LIBRARY_SCHEMA).map_err(|e| format!("Не удалось подготовить библиотеку: {e}"))?;
    let _ = conn.execute_batch(FTS_SCHEMA);
    fts_sync_if_needed(&conn);
    Ok(conn)
}

fn fts_table_exists(conn: &rusqlite::Connection) -> bool {
    conn.prepare("SELECT 1 FROM chapters_fts LIMIT 0").is_ok()
}

fn fts_rebuild(conn: &rusqlite::Connection) {
    if !fts_table_exists(conn) { return; }
    let _ = conn.execute("DELETE FROM chapters_fts", []);
    let _ = conn.execute(
        "INSERT INTO chapters_fts (chapter_id, book_id, chapter_title, src, out, book_title, author) \
         SELECT c.id, c.book_id, c.title, c.src, c.out, b.title, b.author FROM chapters c JOIN books b ON b.id = c.book_id",
        [],
    );
}

fn fts_sync_if_needed(conn: &rusqlite::Connection) {
    if !fts_table_exists(conn) { return; }
    let fts_count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters_fts", [], |r| r.get(0)).unwrap_or(-1);
    let chapters_count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters", [], |r| r.get(0)).unwrap_or(-2);
    if fts_count != chapters_count {
        fts_rebuild(conn);
    }
}

fn fts_refresh_chapter(conn: &rusqlite::Connection, chapter_id: &str) {
    if !fts_table_exists(conn) { return; }
    let _ = conn.execute("DELETE FROM chapters_fts WHERE chapter_id = ?1", [chapter_id]);
    let _ = conn.execute(
        "INSERT INTO chapters_fts (chapter_id, book_id, chapter_title, src, out, book_title, author) \
         SELECT c.id, c.book_id, c.title, c.src, c.out, b.title, b.author FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?1",
        [chapter_id],
    );
}

fn fts_remove_chapter(conn: &rusqlite::Connection, chapter_id: &str) {
    if !fts_table_exists(conn) { return; }
    let _ = conn.execute("DELETE FROM chapters_fts WHERE chapter_id = ?1", [chapter_id]);
}

fn fts_remove_book(conn: &rusqlite::Connection, book_id: &str) {
    if !fts_table_exists(conn) { return; }
    let _ = conn.execute("DELETE FROM chapters_fts WHERE book_id = ?1", [book_id]);
}

fn fts_refresh_book(conn: &rusqlite::Connection, book_id: &str) {
    if !fts_table_exists(conn) { return; }
    let _ = conn.execute("DELETE FROM chapters_fts WHERE book_id = ?1", [book_id]);
    let _ = conn.execute(
        "INSERT INTO chapters_fts (chapter_id, book_id, chapter_title, src, out, book_title, author) \
         SELECT c.id, c.book_id, c.title, c.src, c.out, b.title, b.author FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.book_id = ?1",
        [book_id],
    );
}

static UID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn gen_id(prefix: &str) -> String {
    let n = UID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{prefix}_{:x}{:x}", t, n)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ChapterMetaDto {
    id: String,
    book_id: String,
    idx: i64,
    title: String,
    source_lang: String,
    src_chars: usize,
    out_chars: usize,
    progress: f64,
    bookmarked: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct BookDto {
    id: String,
    title: String,
    author: String,
    source_lang: String,
    created_at: i64,
    updated_at: i64,
    last_chapter_id: Option<String>,
    chapters: Vec<ChapterMetaDto>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ChapterDto {
    id: String,
    book_id: String,
    idx: i64,
    title: String,
    source_lang: String,
    src: String,
    out: String,
    progress: f64,
    bookmarked: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct BookFullDto {
    id: String,
    title: String,
    author: String,
    source_lang: String,
    created_at: i64,
    updated_at: i64,
    last_chapter_id: Option<String>,
    chapters: Vec<ChapterDto>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ChapterInput {
    #[serde(default)] id: Option<String>,
    #[serde(default)] title: Option<String>,
    #[serde(default)] source_lang: Option<String>,
    #[serde(default)] src: Option<String>,
    #[serde(default)] out: Option<String>,
    #[serde(default)] progress: Option<f64>,
    #[serde(default)] bookmarked: Option<bool>,
    #[serde(default)] created_at: Option<i64>,
    #[serde(default)] updated_at: Option<i64>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct BookInput {
    #[serde(default)] id: Option<String>,
    #[serde(default)] title: Option<String>,
    #[serde(default)] author: Option<String>,
    #[serde(default)] source_lang: Option<String>,
    #[serde(default)] chapters: Vec<ChapterInput>,
    #[serde(default)] created_at: Option<i64>,
    #[serde(default)] updated_at: Option<i64>,
    #[serde(default)] last_chapter_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct SearchHit {
    book_id: String,
    book_title: String,
    chapter_id: String,
    chapter_title: String,
    snippet: String,
    field: String,
}

fn row_to_book_base(row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String, String, String, i64, i64, Option<String>)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
}

fn load_book_meta(conn: &rusqlite::Connection, id: &str) -> Result<BookDto, String> {
    let base = conn
        .query_row(
            "SELECT id, title, author, source_lang, created_at, updated_at, last_chapter_id FROM books WHERE id = ?1",
            [id],
            row_to_book_base,
        )
        .map_err(|_| "Книга не найдена.".to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at FROM chapters WHERE book_id = ?1 ORDER BY idx ASC, created_at ASC")
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let rows = stmt
        .query_map([id], |row| {
            let src: String = row.get(5)?;
            let out: String = row.get(6)?;
            Ok(ChapterMetaDto {
                id: row.get(0)?,
                book_id: row.get(1)?,
                idx: row.get(2)?,
                title: row.get(3)?,
                source_lang: row.get(4)?,
                src_chars: src.chars().count(),
                out_chars: out.chars().count(),
                progress: row.get(7)?,
                bookmarked: row.get::<_, i64>(8)? != 0,
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        })
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let mut chapters = Vec::new();
    for row in rows {
        chapters.push(row.map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?);
    }
    Ok(BookDto {
        id: base.0,
        title: base.1,
        author: base.2,
        source_lang: base.3,
        created_at: base.4,
        updated_at: base.5,
        last_chapter_id: base.6,
        chapters,
    })
}

fn load_all_books(conn: &rusqlite::Connection) -> Result<Vec<BookDto>, String> {
    let ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM books ORDER BY updated_at DESC, created_at DESC").map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row.map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?);
        }
        ids
    };
    let mut books = Vec::new();
    for id in ids {
        books.push(load_book_meta(conn, &id)?);
    }
    Ok(books)
}

fn load_chapter(conn: &rusqlite::Connection, id: &str) -> Result<ChapterDto, String> {
    conn.query_row(
        "SELECT id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at FROM chapters WHERE id = ?1",
        [id],
        |row| {
            Ok(ChapterDto {
                id: row.get(0)?,
                book_id: row.get(1)?,
                idx: row.get(2)?,
                title: row.get(3)?,
                source_lang: row.get(4)?,
                src: row.get(5)?,
                out: row.get(6)?,
                progress: row.get(7)?,
                bookmarked: row.get::<_, i64>(8)? != 0,
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        },
    )
    .map_err(|_| "Глава не найдена.".to_string())
}

fn load_full_books(conn: &rusqlite::Connection) -> Result<Vec<BookFullDto>, String> {
    let bases = {
        let mut stmt = conn
            .prepare("SELECT id, title, author, source_lang, created_at, updated_at, last_chapter_id FROM books ORDER BY updated_at DESC, created_at DESC")
            .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let rows = stmt.query_map([], row_to_book_base).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let mut v = Vec::new();
        for row in rows {
            v.push(row.map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?);
        }
        v
    };
    let mut out = Vec::new();
    for base in bases {
        let mut stmt = conn
            .prepare("SELECT id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at FROM chapters WHERE book_id = ?1 ORDER BY idx ASC, created_at ASC")
            .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let rows = stmt
            .query_map([&base.0], |row| {
                Ok(ChapterDto {
                    id: row.get(0)?,
                    book_id: row.get(1)?,
                    idx: row.get(2)?,
                    title: row.get(3)?,
                    source_lang: row.get(4)?,
                    src: row.get(5)?,
                    out: row.get(6)?,
                    progress: row.get(7)?,
                    bookmarked: row.get::<_, i64>(8)? != 0,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            })
            .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let mut chapters = Vec::new();
        for row in rows {
            chapters.push(row.map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?);
        }
        out.push(BookFullDto {
            id: base.0,
            title: base.1,
            author: base.2,
            source_lang: base.3,
            created_at: base.4,
            updated_at: base.5,
            last_chapter_id: base.6,
            chapters,
        });
    }
    Ok(out)
}

fn db_add_book(conn: &mut rusqlite::Connection, book: BookInput) -> Result<BookDto, String> {
    let now = now_ms();
    let id = book.id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| gen_id("b"));
    let title = book.title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Без названия".into());
    let author = book.author.unwrap_or_default();
    let source_lang = book.source_lang.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "auto".into());
    let created_at = book.created_at.unwrap_or(now);
    let updated_at = book.updated_at.unwrap_or(now);
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.execute(
        "INSERT INTO books (id, title, author, source_lang, created_at, updated_at, last_chapter_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
        rusqlite::params![id, title, author, source_lang, created_at, updated_at],
    )
    .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let mut first_chapter: Option<String> = None;
    let mut chapter_ids = Vec::new();
    for (idx, chapter) in book.chapters.into_iter().enumerate() {
        let cid = chapter.id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| gen_id("c"));
        chapter_ids.push(cid.clone());
        if first_chapter.is_none() {
            first_chapter = Some(cid.clone());
        }
        let c_title = chapter.title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("Глава {}", idx + 1));
        let c_lang = chapter.source_lang.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| source_lang.clone());
        let c_created = chapter.created_at.unwrap_or(created_at);
        let c_updated = chapter.updated_at.unwrap_or(updated_at);
        tx.execute(
            "INSERT INTO chapters (id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                cid,
                id,
                idx as i64,
                c_title,
                c_lang,
                chapter.src.unwrap_or_default(),
                chapter.out.unwrap_or_default(),
                chapter.progress.unwrap_or(0.0).clamp(0.0, 100.0),
                if chapter.bookmarked.unwrap_or(false) { 1i64 } else { 0i64 },
                c_created,
                c_updated,
            ],
        )
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    if let Some(ref first) = first_chapter {
        tx.execute("UPDATE books SET last_chapter_id = ?1 WHERE id = ?2", rusqlite::params![first, id])
            .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    for cid in &chapter_ids {
        fts_refresh_chapter(conn, cid);
    }
    load_book_meta(conn, &id)
}

fn db_add_chapter(conn: &mut rusqlite::Connection, book_id: &str, chapter: ChapterInput) -> Result<BookDto, String> {
    let exists: i64 = conn
        .query_row("SELECT COUNT(*) FROM books WHERE id = ?1", [book_id], |row| row.get(0))
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if exists == 0 {
        return Err("Книга не найдена.".into());
    }
    let now = now_ms();
    let idx: i64 = conn
        .query_row("SELECT COALESCE(MAX(idx), -1) + 1 FROM chapters WHERE book_id = ?1", [book_id], |row| row.get(0))
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let cid = chapter.id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| gen_id("c"));
    let title = chapter.title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("Глава {}", idx + 1));
    let lang = chapter.source_lang.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "auto".into());
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.execute(
        "INSERT INTO chapters (id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, ?8, ?9)",
        rusqlite::params![cid, book_id, idx, title, lang, chapter.src.unwrap_or_default(), chapter.out.unwrap_or_default(), now, now],
    )
    .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.execute("UPDATE books SET updated_at = ?1 WHERE id = ?2", rusqlite::params![now, book_id])
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let first: Option<String> = {
        let mut stmt = tx.prepare("SELECT id FROM chapters WHERE book_id = ?1 ORDER BY idx ASC LIMIT 1").map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        let mut rows = stmt.query([book_id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        if let Some(row) = rows.next().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))? {
            Some(row.get(0).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?)
        } else { None }
    };
    let has_last: Option<String> = tx.query_row("SELECT last_chapter_id FROM books WHERE id = ?1", [book_id], |row| row.get(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if has_last.is_none() {
        tx.execute("UPDATE books SET last_chapter_id = ?1 WHERE id = ?2", rusqlite::params![first, book_id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    fts_refresh_chapter(conn, &cid);
    load_book_meta(conn, book_id)
}

fn db_delete_book(conn: &mut rusqlite::Connection, id: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.execute("DELETE FROM chapters WHERE book_id = ?1", [id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.execute("DELETE FROM books WHERE id = ?1", [id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    fts_remove_book(conn, id);
    Ok(())
}

fn db_update_book(conn: &mut rusqlite::Connection, id: &str, title: Option<String>, author: Option<String>, last_chapter_id: Option<String>) -> Result<(), String> {
    let now = now_ms();
    let mut searchable_changed = false;
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let exists: i64 = tx.query_row("SELECT COUNT(*) FROM books WHERE id = ?1", [id], |row| row.get(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if exists == 0 {
        return Err("Книга не найдена.".into());
    }
    if let Some(title) = title {
        let title = if title.trim().is_empty() { "Без названия".to_string() } else { title };
        tx.execute("UPDATE books SET title = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![title, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        searchable_changed = true;
    }
    if let Some(author) = author {
        tx.execute("UPDATE books SET author = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![author, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        searchable_changed = true;
    }
    if let Some(last) = last_chapter_id {
        let belongs: i64 = tx.query_row("SELECT COUNT(*) FROM chapters WHERE id = ?1 AND book_id = ?2", rusqlite::params![last, id], |row| row.get(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        if belongs > 0 {
            tx.execute("UPDATE books SET last_chapter_id = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![last, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        }
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if searchable_changed {
        fts_refresh_book(conn, id);
    }
    Ok(())
}

fn db_update_chapter(conn: &mut rusqlite::Connection, id: &str, title: Option<String>, src: Option<String>, out: Option<String>) -> Result<(), String> {
    let now = now_ms();
    let mut searchable_changed = false;
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if let Some(title) = title {
        let title = if title.trim().is_empty() { "Без названия".to_string() } else { title };
        tx.execute("UPDATE chapters SET title = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![title, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        searchable_changed = true;
    }
    if let Some(src) = src {
        tx.execute("UPDATE chapters SET src = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![src, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        searchable_changed = true;
    }
    if let Some(out) = out {
        tx.execute("UPDATE chapters SET out = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![out, now, id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        searchable_changed = true;
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if searchable_changed {
        fts_refresh_chapter(conn, id);
    }
    Ok(())
}

fn db_delete_chapter(conn: &mut rusqlite::Connection, id: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let book_id: Option<String> = tx.query_row("SELECT book_id FROM chapters WHERE id = ?1", [id], |row| row.get(0)).ok();
    tx.execute("DELETE FROM chapters WHERE id = ?1", [id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if let Some(book_id) = book_id {
        let next: Option<String> = {
            let mut stmt = tx.prepare("SELECT id FROM chapters WHERE book_id = ?1 ORDER BY idx ASC LIMIT 1").map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
            let mut rows = stmt.query([&book_id]).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
            if let Some(row) = rows.next().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))? {
                Some(row.get(0).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?)
            } else { None }
        };
        tx.execute(
            "UPDATE books SET last_chapter_id = CASE WHEN last_chapter_id = ?1 THEN ?2 ELSE last_chapter_id END, updated_at = ?3 WHERE id = ?4",
            rusqlite::params![id, next, now_ms(), book_id],
        ).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    fts_remove_chapter(conn, id);
    Ok(())
}

fn db_set_progress(conn: &rusqlite::Connection, id: &str, progress: f64) -> Result<(), String> {
    let value = if progress.is_finite() { progress.clamp(0.0, 100.0) } else { 0.0 };
    conn.execute("UPDATE chapters SET progress = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![value, now_ms(), id])
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    Ok(())
}

fn db_set_bookmark(conn: &rusqlite::Connection, id: &str, bookmarked: bool) -> Result<(), String> {
    conn.execute("UPDATE chapters SET bookmarked = ?1, updated_at = ?2 WHERE id = ?3", rusqlite::params![if bookmarked { 1i64 } else { 0i64 }, now_ms(), id])
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    Ok(())
}

fn make_snippet(text: &str, q: &str) -> String {
    let lower = text.to_lowercase();
    let Some(byte_pos) = lower.find(q) else { return String::new() };
    let chars: Vec<char> = text.chars().collect();
    let char_pos = lower[..byte_pos].chars().count();
    let q_len = q.chars().count();
    let start = char_pos.saturating_sub(60);
    let end = (char_pos + q_len + 60).min(chars.len());
    let mut snippet = String::new();
    if start > 0 { snippet.push('…'); }
    let slice: String = chars[start..end].iter().collect();
    snippet.push_str(&slice.split_whitespace().collect::<Vec<_>>().join(" "));
    if end < chars.len() { snippet.push('…'); }
    snippet
}

#[allow(clippy::too_many_arguments)]
fn search_hit_from_fields(chapter_id: &str, book_id: &str, chapter_title: &str, book_title: &str, src: &str, out: &str, author: &str, q: &str) -> Option<SearchHit> {
    let fields = [
        ("translation", out),
        ("original", src),
        ("chapter", chapter_title),
        ("book", book_title),
        ("author", author),
    ];
    for (field, text) in fields {
        if text.to_lowercase().contains(q) {
            return Some(SearchHit {
                book_id: book_id.to_string(),
                book_title: book_title.to_string(),
                chapter_id: chapter_id.to_string(),
                chapter_title: chapter_title.to_string(),
                snippet: make_snippet(text, q),
                field: field.to_string(),
            });
        }
    }
    None
}

fn search_hit_for_chapter(conn: &rusqlite::Connection, chapter_id: &str, q: &str) -> Option<SearchHit> {
    let row = conn
        .query_row(
            "SELECT c.id, c.book_id, c.title, b.title, c.src, c.out, b.author FROM chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ?1",
            [chapter_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .ok()?;
    search_hit_from_fields(&row.0, &row.1, &row.2, &row.3, &row.4, &row.5, &row.6, q)
}

fn db_search(conn: &rusqlite::Connection, query: &str) -> Result<Vec<SearchHit>, String> {
    let q = query.trim().to_lowercase();
    if q.chars().count() < 2 {
        return Ok(Vec::new());
    }
    // Быстрый путь: полнотекстовый индекс FTS5 (префиксный поиск по словам).
    if fts_table_exists(conn) {
        let tokens: Vec<String> = q
            .split_whitespace()
            .filter(|t| t.chars().any(|c| c.is_alphanumeric()))
            .map(|t| format!("\"{}\"*", t.replace('"', "")))
            .collect();
        if !tokens.is_empty() {
            let fts_query = tokens.join(" ");
            let ids: Vec<String> = conn
                .prepare("SELECT chapter_id FROM chapters_fts WHERE chapters_fts MATCH ?1 ORDER BY rank LIMIT 300")
                .ok()
                .and_then(|mut stmt| {
                    stmt.query_map([&fts_query], |row| row.get::<_, String>(0))
                        .ok()
                        .map(|rows| rows.filter_map(|r| r.ok()).collect())
                })
                .unwrap_or_default();
            let mut hits = Vec::new();
            for id in ids {
                if let Some(hit) = search_hit_for_chapter(conn, &id, &q) {
                    hits.push(hit);
                    if hits.len() >= 60 {
                        break;
                    }
                }
            }
            if !hits.is_empty() {
                return Ok(hits);
            }
        }
    }
    // Резерв: перебор глав (подстроки внутри слов, сборки без FTS5).
    let mut stmt = conn
        .prepare("SELECT c.id, c.book_id, c.title, b.title, c.src, c.out, b.author FROM chapters c JOIN books b ON b.id = c.book_id ORDER BY b.updated_at DESC, c.idx ASC")
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })
        .map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    let mut hits = Vec::new();
    for row in rows {
        let (chapter_id, book_id, chapter_title, book_title, src, out, author) = row.map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        if let Some(hit) = search_hit_from_fields(&chapter_id, &book_id, &chapter_title, &book_title, &src, &out, &author, &q) {
            hits.push(hit);
            if hits.len() >= 60 {
                break;
            }
        }
    }
    Ok(hits)
}

fn db_export_json(conn: &rusqlite::Connection) -> Result<String, String> {
    let books = load_full_books(conn)?;
    let value = serde_json::json!({
        "app": "NovelLingo",
        "version": 2,
        "exportedAt": now_ms(),
        "books": books,
    });
    serde_json::to_string(&value).map_err(|e| format!("Не удалось сохранить настройки: {e}"))
}

fn db_import_json(conn: &mut rusqlite::Connection, json: &str, replace: bool) -> Result<usize, String> {
    let parsed: serde_json::Value = serde_json::from_str(json).map_err(|_| "Файл не похож на резервную копию NovelLingo.".to_string())?;
    let books_value = parsed.get("books").and_then(|v| v.as_array()).ok_or_else(|| "Файл не похож на резервную копию NovelLingo.".to_string())?;
    let mut books: Vec<BookInput> = Vec::new();
    for book in books_value {
        let input: BookInput = serde_json::from_value(book.clone()).map_err(|_| "Файл не похож на резервную копию NovelLingo.".to_string())?;
        books.push(input);
    }
    let count = books.len();
    let tx = conn.transaction().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    if replace {
        tx.execute("DELETE FROM chapters", []).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        tx.execute("DELETE FROM books", []).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    let now = now_ms();
    for book in books {
        let mut id = book.id.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| gen_id("b"));
        loop {
            let exists: i64 = tx.query_row("SELECT COUNT(*) FROM books WHERE id = ?1", [&id], |row| row.get(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
            if exists == 0 { break; }
            id = gen_id("b");
        }
        let title = book.title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Без названия".into());
        let author = book.author.unwrap_or_default();
        let source_lang = book.source_lang.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "auto".into());
        let created_at = book.created_at.unwrap_or(now);
        let updated_at = book.updated_at.unwrap_or(now);
        let mut chapter_ids = Vec::new();
        let chapters = book.chapters;
        for (idx, chapter) in chapters.into_iter().enumerate() {
            let cid = chapter.id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| gen_id("c"));
            let exists: i64 = tx.query_row("SELECT COUNT(*) FROM chapters WHERE id = ?1", [&cid], |row| row.get(0)).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
            let cid = if exists > 0 { gen_id("c") } else { cid };
            chapter_ids.push(cid.clone());
            let c_title = chapter.title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("Глава {}", idx + 1));
            let c_lang = chapter.source_lang.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| source_lang.clone());
            tx.execute(
                "INSERT INTO chapters (id, book_id, idx, title, source_lang, src, out, progress, bookmarked, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![
                    cid,
                    id,
                    idx as i64,
                    c_title,
                    c_lang,
                    chapter.src.unwrap_or_default(),
                    chapter.out.unwrap_or_default(),
                    chapter.progress.unwrap_or(0.0).clamp(0.0, 100.0),
                    if chapter.bookmarked.unwrap_or(false) { 1i64 } else { 0i64 },
                    chapter.created_at.unwrap_or(created_at),
                    chapter.updated_at.unwrap_or(updated_at),
                ],
            ).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
        }
        let mut last = book.last_chapter_id.filter(|l| chapter_ids.contains(l));
        if last.is_none() {
            last = chapter_ids.first().cloned();
        }
        tx.execute(
            "INSERT INTO books (id, title, author, source_lang, created_at, updated_at, last_chapter_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![id, title, author, source_lang, created_at, updated_at, last],
        ).map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    }
    tx.commit().map_err(|e| format!("Не удалось открыть библиотеку: {e}"))?;
    fts_rebuild(conn);
    Ok(count)
}

#[tauri::command]
async fn library_list_books(app: AppHandle) -> Result<Vec<BookDto>, String> {
    let conn = open_library(&app)?;
    load_all_books(&conn)
}

#[tauri::command]
async fn library_get_chapter(app: AppHandle, id: String) -> Result<ChapterDto, String> {
    let conn = open_library(&app)?;
    load_chapter(&conn, &id)
}

#[tauri::command]
async fn library_add_book(app: AppHandle, book: BookInput) -> Result<BookDto, String> {
    let mut conn = open_library(&app)?;
    db_add_book(&mut conn, book)
}

#[tauri::command]
async fn library_delete_book(app: AppHandle, id: String) -> Result<(), String> {
    let mut conn = open_library(&app)?;
    db_delete_book(&mut conn, &id)
}

#[tauri::command]
async fn library_add_chapter(app: AppHandle, book_id: String, chapter: ChapterInput) -> Result<BookDto, String> {
    let mut conn = open_library(&app)?;
    db_add_chapter(&mut conn, &book_id, chapter)
}

#[tauri::command]
async fn library_update_book(app: AppHandle, id: String, title: Option<String>, author: Option<String>, last_chapter_id: Option<String>) -> Result<(), String> {
    let mut conn = open_library(&app)?;
    db_update_book(&mut conn, &id, title, author, last_chapter_id)
}

#[tauri::command]
async fn library_update_chapter(app: AppHandle, id: String, title: Option<String>, src: Option<String>, out: Option<String>) -> Result<(), String> {
    let mut conn = open_library(&app)?;
    db_update_chapter(&mut conn, &id, title, src, out)
}

#[tauri::command]
async fn library_delete_chapter(app: AppHandle, id: String) -> Result<(), String> {
    let mut conn = open_library(&app)?;
    db_delete_chapter(&mut conn, &id)
}

#[tauri::command]
async fn library_set_progress(app: AppHandle, id: String, progress: f64) -> Result<(), String> {
    let conn = open_library(&app)?;
    db_set_progress(&conn, &id, progress)
}

#[tauri::command]
async fn library_set_bookmark(app: AppHandle, id: String, bookmarked: bool) -> Result<(), String> {
    let conn = open_library(&app)?;
    db_set_bookmark(&conn, &id, bookmarked)
}

#[tauri::command]
async fn library_search(app: AppHandle, query: String) -> Result<Vec<SearchHit>, String> {
    let conn = open_library(&app)?;
    db_search(&conn, &query)
}

#[tauri::command]
async fn library_export_json(app: AppHandle) -> Result<String, String> {
    let conn = open_library(&app)?;
    db_export_json(&conn)
}

#[tauri::command]
async fn library_import_json(app: AppHandle, json: String, replace: bool) -> Result<usize, String> {
    let mut conn = open_library(&app)?;
    db_import_json(&mut conn, &json, replace)
}

// ===========================================================================
// Трей и запуск
// ===========================================================================

fn tray_click(app: &AppHandle, id: &str) {
    match id {
        "open" => show_main(app),
        "capture_select" => { let _ = begin_capture(app, "select"); }
        "capture_full" => { let _ = begin_capture(app, "full"); }
        "capture_repeat" => { let _ = begin_capture(app, "repeat"); }
        "capture_hover" => { let _ = begin_capture(app, "hover"); }
        "capture_live" => { let _ = begin_capture(app, "live"); }
        "capture_chapter" => { let _ = begin_capture(app, "chapter"); }
        "clipboard" => quick_clipboard_translate(app),
        "stop_live" => stop_live(app),
        "quit" => app.exit(0),
        _ => {}
    }
}

fn create_tray(app: &AppHandle) -> Result<(), String> {
    let open = MenuItem::with_id(app, "open", "Открыть NovelLingo", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let select = MenuItem::with_id(app, "capture_select", "Перевести экран", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let full = MenuItem::with_id(app, "capture_full", "Перевести весь экран", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let repeat = MenuItem::with_id(app, "capture_repeat", "Повторить последнюю область", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let hover = MenuItem::with_id(app, "capture_hover", "Перевести абзац под курсором", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let clipboard = MenuItem::with_id(app, "clipboard", "Перевести буфер обмена", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let live = MenuItem::with_id(app, "capture_live", "Режим субтитров (последняя область)", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let stop = MenuItem::with_id(app, "stop_live", "Остановить субтитры", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let chapter = MenuItem::with_id(app, "capture_chapter", "Собрать главу целиком", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>).map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let menu = Menu::with_items(app, &[&open, &sep1, &select, &full, &repeat, &hover, &clipboard, &live, &stop, &chapter, &sep2, &quit])
        .map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    TrayIconBuilder::with_id("novelingo-tray")
        .icon(icon)
        .tooltip("NovelLingo — переводчик веб-новелл")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| tray_click(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| format!("Не удалось создать иконку в трее: {e}"))?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let label = window.label().to_string();
                let _ = window.hide();
                if label == "overlay" {
                    if let Some(state) = window.try_state::<AppState>() {
                        state.capture.lock().unwrap().overlay_live = false;
                    }
                    if let Ok(hwnd) = window.hwnd() {
                        unsafe {
                            let _ = SetWindowDisplayAffinity(HWND(hwnd.0 as *mut core::ffi::c_void), WDA_NONE);
                        }
                    }
                    let _ = window.set_ignore_cursor_events(false);
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let settings = load_settings(&handle);
            app.manage(AppState {
                capture: Mutex::new(CaptureState::default()),
                settings: Mutex::new(settings),
                cache: Mutex::new(TranslationCache::new()),
            });
            if let Err(err) = create_tray(&handle) {
                eprintln!("[tray] {err}");
            }
            register_all_hotkeys(&handle);
            if let Err(err) = ensure_overlay_window(&handle) {
                eprintln!("[overlay] {err}");
            }
            let hidden = std::env::args().any(|a| a == "--hidden");
            if hidden {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            translate_chunk,
            clipboard_read,
            clipboard_write,
            save_translation,
            save_export,
            save_export_folder,
            reveal_path,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_is_maximized,
            start_screen_capture,
            start_screen_capture_mode,
            get_capture_session,
            remember_selection,
            set_overlay_live,
            close_overlay,
            live_capture,
            chapter_scroll_capture,
            get_hotkeys,
            set_hotkey,
            get_autostart,
            set_autostart,
            check_update,
            install_update,
            get_app_info,
            set_portable_mode,
            show_library,
            library_list_books,
            library_get_chapter,
            library_add_book,
            library_delete_book,
            library_add_chapter,
            library_update_book,
            library_update_chapter,
            library_delete_chapter,
            library_set_progress,
            library_set_bookmark,
            library_search,
            library_export_json,
            library_import_json,
            translation_cache_stats,
            translation_cache_clear,
        ])
        .run(tauri::generate_context!())
        .expect("error while running NovelLingo");
}

// ===========================================================================
// Тесты
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(LIBRARY_SCHEMA).unwrap();
        conn.execute_batch(FTS_SCHEMA).unwrap();
        conn
    }

    #[test]
    fn fts5_search_index_stays_in_sync_with_changes() {
        let mut conn = memory_db();
        assert!(fts_table_exists(&conn));
        db_add_book(&mut conn, sample_book("b1")).unwrap();
        let indexed: i64 = conn.query_row("SELECT COUNT(*) FROM chapters_fts WHERE chapters_fts MATCH '\"brown\"*'", [], |r| r.get(0)).unwrap();
        assert_eq!(indexed, 1);
        // Префиксный поиск через FTS5.
        let hits = db_search(&conn, "brow").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].field, "original");
        // Обновление перевода обновляет индекс.
        db_update_chapter(&mut conn, "c1", None, None, Some("Дракон сторожит мост".into())).unwrap();
        let hits = db_search(&conn, "дракон").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].field, "translation");
        // Переименование книги обновляет book_title в индексе.
        db_update_book(&mut conn, "b1", Some("Новое имя книги".into()), None, None).unwrap();
        let hits = db_search(&conn, "имя").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].field, "book");
        // Удаление главы убирает её из индекса.
        db_delete_chapter(&mut conn, "c1").unwrap();
        assert!(db_search(&conn, "дракон").unwrap().is_empty());
        let indexed: i64 = conn.query_row("SELECT COUNT(*) FROM chapters_fts", [], |r| r.get(0)).unwrap();
        assert_eq!(indexed, 0);
        // Импорт перестраивает индекс.
        let json = r#"{"books":[{"id":"bx","title":"Импорт","author":"Автор","sourceLang":"en","chapters":[{"id":"cx","title":"Гл","src":"imported unicorn text","out":"единорог"}]}]}"#;
        assert_eq!(db_import_json(&mut conn, json, true).unwrap(), 1);
        let hits = db_search(&conn, "единорог").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].field, "translation");
    }

    #[test]
    fn live_frame_jpeg_encoder_produces_data_url() {
        let img = image::RgbaImage::from_pixel(64, 32, image::Rgba([120, 80, 200, 255]));
        let url = encode_jpeg_data_url(&img, 82).unwrap();
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(url.len() > 200);
        assert!(url.len() < 20000);
    }

    #[test]
    fn primary_monitor_bounds_are_valid() {
        let (x, y, w, h) = primary_monitor_bounds().expect("основной монитор должен определяться");
        assert!(w > 0 && h > 0);
        assert!(w <= 20000 && h <= 20000);
        // В виртуальных координатах Windows основной монитор всегда начинается с (0, 0),
        // даже если соседний дисплей расположен левее или выше.
        assert_eq!((x, y), (0, 0));
    }

    fn sample_book(id: &str) -> BookInput {
        BookInput {
            id: Some(id.into()),
            title: Some("The Lantern Keeper".into()),
            author: Some("Elian".into()),
            source_lang: Some("en".into()),
            chapters: vec![ChapterInput {
                id: Some("c1".into()),
                title: Some("Chapter 1".into()),
                source_lang: Some("en".into()),
                src: Some("The quick brown fox jumps over the lazy dog.".into()),
                out: Some("Быстрая коричневая лиса прыгает через ленивую собаку.".into()),
                progress: None,
                bookmarked: None,
                created_at: None,
                updated_at: None,
            }],
            created_at: None,
            updated_at: None,
            last_chapter_id: None,
        }
    }

    #[test]
    fn default_hotkeys_are_valid_and_parse() {
        let hk = Hotkeys::default();
        assert_eq!(hk.select, "Ctrl+Alt+T");
        assert_eq!(hk.chapter, "Ctrl+Alt+C");
        assert_eq!(hk.clipboard, "Ctrl+Alt+V");
        for (_, accel) in hk.iter() {
            assert_eq!(canonicalize_accelerator(accel).unwrap(), accel);
            assert!(parse_shortcut(accel).is_ok());
        }
    }

    #[test]
    fn old_settings_without_clipboard_hotkey_get_default() {
        let settings: Settings = serde_json::from_str(r#"{"hotkeys":{"select":"Ctrl+Alt+T"},"last_selection":null}"#).unwrap();
        assert_eq!(settings.hotkeys.clipboard, "Ctrl+Alt+V");
        assert_eq!(settings.hotkeys.live, "Ctrl+Alt+L");
        assert_eq!(settings.hotkeys.select, "Ctrl+Alt+T");
    }

    #[test]
    fn translation_cache_key_is_stable_and_language_sensitive() {
        let a = cache_key("en", "ru", "Hello world");
        let b = cache_key("en", "ru", "Hello world");
        let c = cache_key("en", "ru", "Hello world!");
        let d = cache_key("es", "ru", "Hello world");
        let e = cache_key("en", "de", "Hello world");
        assert_eq!(a, b);
        assert_eq!(a.len(), 32);
        assert_ne!(a, c);
        assert_ne!(a, d);
        assert_ne!(a, e);
    }

    #[test]
    fn translation_cache_db_roundtrip_ignores_foreign_text_and_counts_hits() {
        let mut conn = memory_db();
        let _ = db_add_book(&mut conn, sample_book("b1")).unwrap();
        let source = "en";
        let target = "ru";
        let text = "Hello world";
        let key = cache_key(source, target, text);
        let result = TranslateResult { text: "Привет, мир".into(), detected: "en".into() };
        db_cache_put_conn(&conn, &key, source, target, text, &result, 1000);
        let hit = db_cache_get_conn(&conn, &key, source, target, text).unwrap();
        assert_eq!(hit, result);
        // Чужой исходный текст с тем же ключом не отдаётся.
        assert!(db_cache_get_conn(&conn, &key, source, target, "Other text").is_none());
        // Другой язык назначения не отдаётся.
        assert!(db_cache_get_conn(&conn, &key, source, "de", text).is_none());
        let hits: i64 = conn.query_row("SELECT hits FROM translation_cache WHERE key = ?1", [&key], |r| r.get(0)).unwrap();
        assert_eq!(hits, 1);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM translation_cache", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
        // Повторная запись обновляет перевод, не создавая дубликат.
        let updated = TranslateResult { text: "Здравствуй, мир".into(), detected: "en".into() };
        db_cache_put_conn(&conn, &key, source, target, text, &updated, 2000);
        assert_eq!(db_cache_get_conn(&conn, &key, source, target, text).unwrap(), updated);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM translation_cache", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
        // Библиотечные данные не пострадали от появления таблицы кэша.
        assert_eq!(load_all_books(&conn).unwrap().len(), 1);
    }

    #[test]
    fn memory_translation_cache_evicts_oldest_entries() {
        let mut cache = TranslationCache::new();
        for i in 0..(MEMORY_CACHE_LIMIT + 10) {
            cache.insert(format!("k{i}"), TranslateResult { text: format!("t{i}"), detected: String::new() });
        }
        assert_eq!(cache.map.len(), MEMORY_CACHE_LIMIT);
        assert!(cache.map.get("k0").is_none());
        assert!(cache.map.get(&format!("k{}", MEMORY_CACHE_LIMIT + 9)).is_some());
        let _ = cache.get(&format!("k{}", MEMORY_CACHE_LIMIT + 9));
        assert_eq!(cache.hits, 1);
        cache.clear();
        assert!(cache.map.is_empty());
        assert_eq!(cache.hits, 0);
    }

    #[test]
    fn accelerator_canonicalization_and_single_keys() {
        assert_eq!(canonicalize_accelerator("shift+ctrl+a").unwrap(), "Ctrl+Shift+A");
        assert_eq!(canonicalize_accelerator("ctrl+alt+ё").unwrap(), "Ctrl+Alt+Ё");
        assert_eq!(canonicalize_accelerator("a").unwrap(), "A");
        assert_eq!(canonicalize_accelerator("5").unwrap(), "5");
        assert_eq!(canonicalize_accelerator("f12").unwrap(), "F12");
        assert_eq!(canonicalize_accelerator("Alt+Q").unwrap(), "Alt+Q");
        assert!(parse_shortcut("Ё").is_ok());
        assert!(parse_shortcut("Ctrl+Alt+Ё").is_ok());
    }

    #[test]
    fn accelerator_validation_rejects_reserved_and_unknown() {
        assert!(canonicalize_accelerator("").is_err());
        assert!(canonicalize_accelerator("Ctrl+Shift").is_err());
        assert_eq!(canonicalize_accelerator("Alt+F4").unwrap_err(), "Alt+F4 зарезервирована Windows.");
        assert_eq!(canonicalize_accelerator("Win+A").unwrap_err(), "Сочетания с клавишей Windows не поддерживаются.");
        assert!(canonicalize_accelerator("Ctrl+Alt+Enter").is_err());
        assert!(canonicalize_accelerator("Ctrl+A+B").is_err());
    }

    #[test]
    fn selection_scales_and_clamps_to_screen() {
        let last = LastSelection { x: 100, y: 200, width: 400, height: 300, sw: 1000, sh: 500 };
        let rect = scale_selection(&last, 2000, 1000).unwrap();
        assert_eq!((rect.x, rect.y, rect.w, rect.h), (200, 400, 800, 600));

        let edge = LastSelection { x: 900, y: 450, width: 400, height: 300, sw: 1000, sh: 500 };
        let rect = scale_selection(&edge, 1000, 500).unwrap();
        assert!(rect.x + rect.w <= 1000 && rect.y + rect.h <= 500);
        assert!(rect.w >= 8 && rect.h >= 8);
        assert!(scale_selection(&LastSelection::default(), 1000, 500).is_none());
    }

    #[test]
    fn filename_sanitization_strips_paths_and_bad_chars() {
        assert_eq!(sanitize_filename(r"C:\evil\..\папка\файл?.txt"), "файл_.txt");
        assert_eq!(sanitize_filename("  ..  "), "NovelLingo");
        assert_eq!(sanitize_filename("report.epub"), "report.epub");
    }

    #[test]
    fn primary_translation_response_parses_segments() {
        let value: serde_json::Value = serde_json::from_str(r#"[ [ ["Привет, ", "Hello, ", null, null, 10], ["мир!", "world!"] ], null, "en" ]"#).unwrap();
        let result = parse_primary_response(&value).unwrap();
        assert_eq!(result.text, "Привет, мир!");
        assert_eq!(result.detected, "en");
        assert!(parse_primary_response(&serde_json::json!([[[]]])).is_err());
    }

    #[test]
    fn fallback_translation_response_parses_both_shapes() {
        let single = serde_json::json!([["Привет", "en"]]);
        let r = parse_fallback_response(&single).unwrap();
        assert_eq!(r.text, "Привет");
        assert_eq!(r.detected, "en");

        let segments = serde_json::json!([[["Привет", "en"], [" мир"]]]);
        let r = parse_fallback_response(&segments).unwrap();
        assert_eq!(r.text, "Привет мир");
        assert_eq!(r.detected, "en");

        let plain = serde_json::json!(["Привет", " мир"]);
        assert_eq!(parse_fallback_response(&plain).unwrap().text, "Привет мир");
        assert!(parse_fallback_response(&serde_json::json!([])).is_err());
    }

    #[test]
    fn update_versions_compare_with_semver() {
        let info = compare_versions("2.1.2", "2.2.0").unwrap();
        assert!(info.has_update);
        assert_eq!(info.latest, "2.2.0");
        let info = compare_versions("2.2.0", "2.2.0").unwrap();
        assert!(!info.has_update);
        let info = compare_versions("2.2.0", "2.1.9").unwrap();
        assert!(!info.has_update);
        assert!(compare_versions("2.2.0", "not-a-version").is_err());
        assert_eq!(compare_versions("2.2.0", "").unwrap_err(), "В манифесте не указана версия.");
    }

    #[test]
    fn library_crud_progress_bookmarks_and_search() {
        let mut conn = memory_db();
        let book = db_add_book(&mut conn, sample_book("b1")).unwrap();
        assert_eq!(book.id, "b1");
        assert_eq!(book.chapters.len(), 1);
        assert_eq!(book.last_chapter_id.as_deref(), Some("c1"));
        assert_eq!(book.chapters[0].src_chars, 44);

        db_set_progress(&conn, "c1", 150.0).unwrap();
        db_set_bookmark(&conn, "c1", true).unwrap();
        let chapter = load_chapter(&conn, "c1").unwrap();
        assert_eq!(chapter.progress, 100.0);
        assert!(chapter.bookmarked);

        let hits = db_search(&conn, "brown").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].field, "original");
        assert!(hits[0].snippet.contains("brown"));
        let hits = db_search(&conn, "лиса").unwrap();
        assert_eq!(hits[0].field, "translation");
        let hits = db_search(&conn, "Elian").unwrap();
        assert_eq!(hits[0].field, "author");
        assert!(db_search(&conn, "a").unwrap().is_empty());

        let added = db_add_chapter(&mut conn, "b1", ChapterInput {
            id: None, title: Some("Chapter 2".into()), source_lang: Some("en".into()),
            src: Some("Second chapter text".into()), out: Some("Текст второй главы".into()),
            progress: None, bookmarked: None, created_at: None, updated_at: None,
        }).unwrap();
        assert_eq!(added.chapters.len(), 2);
        assert_eq!(added.chapters[1].idx, 1);

        db_delete_chapter(&mut conn, "c1").unwrap();
        let book = load_book_meta(&conn, "b1").unwrap();
        assert_eq!(book.chapters.len(), 1);
        assert_eq!(book.last_chapter_id.as_deref(), Some(book.chapters[0].id.as_str()));

        db_update_book(&mut conn, "b1", Some("New title".into()), Some("Author".into()), None).unwrap();
        let book = load_book_meta(&conn, "b1").unwrap();
        assert_eq!(book.title, "New title");
        assert_eq!(book.author, "Author");

        db_delete_book(&mut conn, "b1").unwrap();
        assert!(load_all_books(&conn).unwrap().is_empty());
    }

    #[test]
    fn library_export_import_roundtrip_and_validation() {
        let mut conn = memory_db();
        db_add_book(&mut conn, sample_book("b1")).unwrap();
        let exported = db_export_json(&conn).unwrap();
        let value: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(value["app"], "NovelLingo");
        assert_eq!(value["version"], 2);
        assert_eq!(value["books"][0]["chapters"][0]["src"], "The quick brown fox jumps over the lazy dog.");

        let mut other = memory_db();
        let count = db_import_json(&mut other, &exported, true).unwrap();
        assert_eq!(count, 1);
        let books = load_all_books(&other).unwrap();
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].title, "The Lantern Keeper");
        assert_eq!(books[0].chapters[0].src_chars, 44);

        // Повторный импорт без замены не должен падать на совпадающих id.
        let count = db_import_json(&mut other, &exported, false).unwrap();
        assert_eq!(count, 1);
        assert_eq!(load_all_books(&other).unwrap().len(), 2);

        assert!(db_import_json(&mut other, "not json", true).is_err());
        assert!(db_import_json(&mut other, r#"{"app":"Other"}"#, true).is_err());
    }

    #[test]
    fn frame_signature_changes_with_pixels() {
        let a = image::RgbaImage::from_pixel(10, 10, image::Rgba([1, 2, 3, 255]));
        let b = image::RgbaImage::from_pixel(10, 10, image::Rgba([1, 2, 3, 255]));
        let mut c = a.clone();
        c.put_pixel(5, 5, image::Rgba([9, 9, 9, 255]));
        assert_eq!(frame_signature(&a), frame_signature(&b));
        assert_ne!(frame_signature(&a), frame_signature(&c));
    }

    #[tokio::test]
    #[ignore]
    async fn live_translation_smoke() {
        let result = translate_text("Hello, world!", "en", "ru").await.unwrap();
        assert!(!result.text.is_empty());
    }
}
