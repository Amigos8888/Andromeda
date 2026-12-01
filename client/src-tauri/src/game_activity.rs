#[cfg(not(target_os = "android"))]
use serde::Serialize;
#[cfg(not(target_os = "android"))]
use std::sync::{Mutex, OnceLock};
#[cfg(not(target_os = "android"))]
use tauri::{AppHandle, Emitter};

#[cfg(not(target_os = "android"))]
static CURRENT_GAME: OnceLock<Mutex<Option<String>>> = OnceLock::new();

#[cfg(not(target_os = "android"))]
fn current_game_cell() -> &'static Mutex<Option<String>> {
    CURRENT_GAME.get_or_init(|| Mutex::new(None))
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GameActivityPayload {
    game: Option<String>,
}

/// Возвращает название текущей запущенной игры на Windows (на Android всегда None).
#[cfg(not(target_os = "android"))]
pub fn get_current_game() -> Option<String> {
    current_game_cell()
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

#[cfg(target_os = "android")]
pub fn get_current_game() -> Option<String> {
    None
}

/// Словарь 40+ популярных игр Windows (имя процесса в нижнем регистре -> отображаемое название).
#[cfg(all(windows, not(target_os = "android")))]
const GAME_PROCESS_MAP: &[(&str, &str)] = &[
    ("minecraft.windows.exe", "Minecraft"),
    ("minecraftlauncher.exe", "Minecraft"),
    ("cs2.exe", "Counter-Strike 2"),
    ("csgo.exe", "Counter-Strike"),
    ("dota2.exe", "Dota 2"),
    ("gta5.exe", "GTA V"),
    ("gta5_enhanced.exe", "GTA V"),
    ("playgtav.exe", "GTA V"),
    ("fivem_gtaprocess.exe", "GTA V (FiveM)"),
    ("rustclient.exe", "Rust"),
    ("valorant-win64-shipping.exe", "VALORANT"),
    ("fortniteclient-win64-shipping.exe", "Fortnite"),
    ("cyberpunk2077.exe", "Cyberpunk 2077"),
    ("r5apex.exe", "Apex Legends"),
    ("r5apex_dx12.exe", "Apex Legends"),
    ("tslgame.exe", "PUBG: BATTLEGROUNDS"),
    ("league of legends.exe", "League of Legends"),
    ("overwatch.exe", "Overwatch 2"),
    ("rainbowsix.exe", "Rainbow Six Siege"),
    ("rainbowsix_vulkan.exe", "Rainbow Six Siege"),
    ("escapefromtarkov.exe", "Escape from Tarkov"),
    ("worldoftanks.exe", "World of Tanks"),
    ("aces.exe", "War Thunder"),
    ("eldenring.exe", "Elden Ring"),
    ("bg3.exe", "Baldur's Gate 3"),
    ("bg3_dx11.exe", "Baldur's Gate 3"),
    ("witcher3.exe", "The Witcher 3"),
    ("rdr2.exe", "Red Dead Redemption 2"),
    ("helldivers2.exe", "Helldivers 2"),
    ("project8.exe", "Deadlock"),
    ("lethal company.exe", "Lethal Company"),
    ("terraria.exe", "Terraria"),
    ("robloxplayerbeta.exe", "Roblox"),
    ("genshinimpact.exe", "Genshin Impact"),
    ("starrail.exe", "Honkai: Star Rail"),
    ("zenlesszonezero.exe", "Zenless Zone Zero"),
    ("wow.exe", "World of Warcraft"),
    ("wowclassic.exe", "World of Warcraft Classic"),
    ("destiny2.exe", "Destiny 2"),
    ("cod.exe", "Call of Duty"),
    ("bf2042.exe", "Battlefield 2042"),
    ("dayz_x64.exe", "DayZ"),
    ("phasmophobia.exe", "Phasmophobia"),
    ("eurotrucks2.exe", "Euro Truck Simulator 2"),
    ("factorio.exe", "Factorio"),
    ("stardew valley.exe", "Stardew Valley"),
    ("pathofexile.exe", "Path of Exile"),
    ("pathofexilesteam.exe", "Path of Exile"),
    ("pathofexile_x64.exe", "Path of Exile"),
    ("pathofexile2.exe", "Path of Exile 2"),
    ("stalker2-win64-shipping.exe", "S.T.A.L.K.E.R. 2"),
    ("hogwartslegacy.exe", "Hogwarts Legacy"),
    ("rocketleague.exe", "Rocket League"),
    ("deadbydaylight-win64-shipping.exe", "Dead by Daylight"),
    ("warframe.x64.exe", "Warframe"),
    ("hl2.exe", "Half-Life 2 / Garry's Mod"),
    ("gmod.exe", "Garry's Mod"),
    ("palworld-win64-shipping.exe", "Palworld"),
    ("arma3_x64.exe", "Arma 3"),
    ("squadgame.exe", "Squad"),
    ("scum.exe", "SCUM"),
];

#[cfg(all(windows, not(target_os = "android")))]
fn lookup_game_by_exe(exe_lower: &str) -> Option<&'static str> {
    for &(process_name, title) in GAME_PROCESS_MAP {
        if exe_lower == process_name {
            return Some(title);
        }
    }
    None
}

/// Проверяет, принадлежит ли видимое окно `javaw.exe` игре Minecraft (исключая фоновые утилиты вроде DuckDNS).
#[cfg(all(windows, not(target_os = "android")))]
fn has_minecraft_java_window() -> bool {
    use windows_sys::Win32::{
        Foundation::{BOOL, HWND, LPARAM, TRUE},
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible,
        },
    };

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let found = &mut *(lparam as *mut bool);
        if *found || IsWindowVisible(hwnd) == 0 {
            return TRUE;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 || len > 256 {
            return TRUE;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return TRUE;
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize]).to_ascii_lowercase();
        if title.contains("minecraft")
            || title.contains("lunar client")
            || title.contains("badlion")
            || title.contains("feather client")
            || title.contains("prism launcher")
            || title.contains("modrinth")
        {
            *found = true;
            return 0;
        }
        TRUE
    }

    let mut found = false;
    unsafe {
        EnumWindows(Some(callback), &mut found as *mut bool as LPARAM);
    }
    found
}

#[cfg(all(windows, not(target_os = "android")))]
fn detect_running_game() -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::{
            ProcessStatus::EnumProcesses,
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };

    let mut pids = vec![0u32; 1024];
    let mut bytes_returned: u32 = 0;

    let ok = unsafe {
        EnumProcesses(
            pids.as_mut_ptr(),
            (pids.len() * std::mem::size_of::<u32>()) as u32,
            &mut bytes_returned,
        ) != 0
    };
    if !ok || bytes_returned == 0 {
        return None;
    }

    let count = (bytes_returned as usize / std::mem::size_of::<u32>()).min(pids.len());
    let mut has_javaw = false;
    let mut buf = [0u16; 320];

    for &pid in &pids[..count] {
        if pid == 0 {
            continue;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            continue;
        }

        let mut len = buf.len() as u32;
        let queried =
            unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0 };
        unsafe {
            CloseHandle(handle);
        }

        if !queried || len == 0 {
            continue;
        }

        let full_path = String::from_utf16_lossy(&buf[..len as usize]);
        let exe = full_path
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or(&full_path)
            .to_ascii_lowercase();

        if exe == "javaw.exe" || exe == "java.exe" {
            has_javaw = true;
            continue;
        }

        if let Some(title) = lookup_game_by_exe(&exe) {
            return Some(title.to_string());
        }
    }

    if has_javaw && has_minecraft_java_window() {
        return Some("Minecraft".to_string());
    }

    None
}

/// Запускает лёгкий фоновый мониторинг запущенных игр раз в 10 секунд (только Windows).
#[cfg(all(windows, not(target_os = "android")))]
pub fn start_game_activity_monitor(app_handle: AppHandle) {
    let spawn_res = std::thread::Builder::new()
        .name("andromeda-game-activity".into())
        .spawn(move || {
            let mut last_game: Option<String> = None;
            loop {
                let detected = detect_running_game();
                if detected != last_game {
                    last_game = detected.clone();
                    if let Ok(mut guard) = current_game_cell().lock() {
                        *guard = detected.clone();
                    }
                    let _ = app_handle.emit(
                        "game-activity-changed",
                        GameActivityPayload { game: detected },
                    );
                }
                std::thread::sleep(std::time::Duration::from_secs(10));
            }
        });

    if let Err(err) = spawn_res {
        crate::storage::append_crash_log(&format!("Game activity monitor warning: {err}"));
    }
}

#[cfg(all(not(windows), not(target_os = "android")))]
pub fn start_game_activity_monitor(_app_handle: AppHandle) {}
