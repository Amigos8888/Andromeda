# ANDROMEDA — Архитектурный паспорт проекта (`AI_CONTEXT.md`)

> **Принцип «Актуальный срез, а не летопись»:** описывает только текущее состояние кода без истории прошлых версий и логов коммитов. При любой новой фиче или релизе обновляется на месте с удержанием объёма строго в пределах **300–400 строк**.

---

## 1. Метаданные, платформы и стек SDK

| Параметр | Текущее значение |
| --- | --- |
| **Проект / Репозиторий** | **Andromeda** (`Amigos8888/Andromeda`, корень `d:\sparta\`) — бессерверный кроссплатформенный P2P-мессенджер (голос, стрим экрана 60 FPS, чат/файлы) |
| **Актуальная версия** | **`1.5.0`** (`versionCode = 1005000`), `appId` / `identifier`: **`app.sparta.messenger`** |
| **Целевые платформы** | **Windows x64** (`WebView2`, NSIS `Andromeda-v1.5.0-setup.exe`) · **Android ARM64** (`aarch64-linux-android`, `arm64-v8a`, `Andromeda-v1.5.0.apk`) |
| **Каркас и Rust-ядро** | Tauri v2 **`2.13.0`** (`tauri`, `@tauri-apps/api`, `@tauri-apps/cli`) · Rust **`1.100.1`** (`edition = 2021`, `serde 1.0.229`, `serde_json 1.0.154`, `reqwest 0.13.5`, `windows-sys 0.59.0`) |
| **Плагины Tauri (Desktop)** | `tauri-plugin-single-instance 2.5.5`, `tauri-plugin-updater 2.14.1`, `tauri-plugin-process 2.4.0` (строго под `#[cfg(not(target_os = "android"))]`) |
| **Фронтенд UI / Стейт** | React **`18.3.1`**, TypeScript **`5.9.3`**, Vite **`6.4.6`**, Tailwind CSS **`3.4.19`**, Zustand **`5.1.0`**, `lucide-react 0.475.0` |
| **Крипто, аудио, QR** | `nostr-tools 2.26.1` (`secp256k1`, `nip19`, `nip44` v2), `@shiguredo/rnnoise-wasm 2025.1.5` (`AudioWorklet`), `jsqr 1.4.0` |
| **Android SDK / Toolchain** | Kotlin **`2.2.10`**, AGP **`9.5.2`**, Gradle **`9.9.2`**, NDK **`27.2.12479018`**, `minSdk 24`, `compileSdk 37`, `targetSdk 37`, JDK 17 |
| **AndroidX-зависимости** | `webkit 1.14.0`, `appcompat 1.7.1`, `activity-ktx 1.10.1`, `material 1.12.0`, `lifecycle-process 2.10.0` (WebSocket/NIP-44 без внешних Gradle-библиотек) |
| **Кэши сборки (Windows)** | Строго `D:\DevCache\` (`CARGO_HOME`, `RUSTUP_HOME`, `GRADLE_USER_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `NDK_HOME=...\ndk\27.2.12479018`) |
| **OTA-манифест и CI** | `https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json` · `.github/workflows/release.yml` (строго 3 ассета, `generate_release_notes: false`) |

---

## 2. Архитектурные схемы и дерево модулей

### 2.1. Потоки данных (Сигналинг, WebRTC, Android-фон и «Чёрный ящик»)
```text
[React UI (<768px MobileShell | >=768px Desktop)] <--> [Zustand useAppStore (7 slices)]
   |--> services/nostrSignaling.ts (6 WSS релеев, NIP-44 v2, kinds 0/3/30000/30078/4444/24242/27235)
   |--> webrtc/meshManager.ts (Full-Mesh <=6 + DM peerId::deviceId, STUN + Metered TURN)
   |       |--> webrtc/audioEngine.ts (HPF 80Hz -> RNNoise WASM Worklet -> Gate -> Comp; VAD)
   |       |--> webrtc/screenCapture.ts + sdpUtils.ts + systemAudioBridge.ts (WGC + WASAPI fallback)
   |       |--> webrtc/dataChannel.ts (JSON control + 16KB binary frames, <=256MB, Blob URL)
   |--> services/tauriBridge.ts <== Tauri IPC (36 команд) ==> [Rust src-tauri/src/*.rs]
   |--> services/clipboardService.ts (единый буфер обмена ПК/Android + CLIPBOARD_ERROR в Чёрный ящик)
   |--> features/mobile/androidBridge.ts <== __ANDROMEDA_ANDROID__ (31 метод) ==> [MainActivity.kt]

[Android закрытый UI / Lock-screen]
  MainActivity.onDestroy / onTaskRemoved -> AndromedaCallService (START_STICKY, DATA_SYNC)
    -> NostrBackgroundWatcher (TLS RFC 6455) + Nip44Decryptor (AndroidKeyStore AES/GCM)
    -> входящий звонок: WakeLock + IMPORTANCE_HIGH + Full-Screen Intent -> IncomingCallActivity (холодный автоприём)
    -> входящее ЛС: CHANNEL_ID_MESSAGES (BigTextStyle) -> ACTION_OPEN_DM_CHAT

[Сквозная диагностика «Чёрный ящик»]
  WebView blackBox.ts -> append_diagnostic_event -> diagnostics.rs -> session-*.jsonl (5 файлов / 15 МБ)
  Kotlin модули -> AndromedaNativeLogger (async queue, без поллинга) -> filesDir/diagnostics/android-native-*.jsonl (5 / 15 МБ)
  Экспорт: flushPendingForExport() -> flushNativeDiagnostics() -> export_black_box_zip (spawn_blocking) -> ZIP (+ Share Sheet / Explorer)
```

### 2.2. Дерево репозитория
```text
d:\sparta\
├── AI_CONTEXT.md, AGENTS.md, .cursorrules, FEATURES.md, .github/workflows/release.yml
└── client/
    ├── package.json, package-lock.json, vite.config.ts, tailwind.config.js
    ├── src/
    │   ├── main.tsx (роуты: #/ App, #/overlay GameOverlay, #/incoming-call IncomingCallWindow; все в ErrorBoundary)
    │   ├── App.tsx, index.css, types/{app,signaling}.ts
    │   ├── store/useAppStore.ts + slices/{types,storeShared,authProfileSlice,friendsPresenceSlice,
    │   │                                  voiceAudioSlice,callWebRtcSlice,screenStreamSlice,chatHistorySlice,settingsUiSlice}.ts
    │   ├── webrtc/{meshManager,audioEngine,screenCapture,sdpUtils,dataChannel}.ts
    │   ├── services/{nostrSignaling,tauriBridge,updaterService,clipboardService}.ts
    │   ├── utils/{avatar,identity,sounds,chatLinks,desktopClipboard,appGuards,backgroundTimer}.ts
    │   ├── components/{TitleBar,Sidebar,CallStage,ControlDock,ChatPanel,DesktopInputContextMenu,StreamPlayer,
    │   │               StreamConfigModal,SettingsModal,OnboardingModal,LogoutConfirmModal,IncomingCallModal,
    │   │               InviteModal,GameOverlay,UserAvatar,ErrorBoundary}.tsx
    │   └── features/{friends,voice,video,overlay,profile,nostr,mobile,settings,diagnostics,updater}/
    ├── tests/{e2e-stress.mjs,e2e-friends-and-updater.mjs} (Playwright E2E: друзья/синхронизация/апдейтер + Chaos/WebRTC getStats)
    └── src-tauri/
        ├── tauri.conf.json, Cargo.toml, capabilities/{default,mobile}.json
        ├── src/ (16 Rust-модулей)
        ├── android-native/ (11 файлов — Git-зеркало 1:1 с gen/android/app/src/main/)
        └── gen/android/app/{build.gradle.kts,tauri.properties,src/main/...}
```

### 2.3. Zustand-слайсы (`client/src/store/slices/`, точка входа `useAppStore.ts`)

| Модуль | Зона ответственности |
| --- | --- |
| `types.ts` | Интерфейсы `AppStoreState`, всех 7 слайсов, `ToastNotice`, `StoreGet`, `StoreSet` |
| `storeShared.ts` | `STORAGE_KEYS`, стартовая гидратация, дебаунс-запись `config.json` (`diskConfigHydrated`, `explicitLogout`), синк Android FGS/BG-конфига |
| `authProfileSlice.ts` | `initializeApp`, онбординг/вход по `nsec`, выход с очисткой, `kind: 0` профиль/био/аватар, гидратация диска, подписки на события Tauri/Android |
| `friendsPresenceSlice.ts` | Система взаимных заявок в друзья (Lamport CRDT `friendEdges`, офлайн-очередь `pendingFriendActions`, автоподтверждение встречных заявок, взаимное удаление, совместимость v1.4.6), умный поиск без призраков, контакты (`kind: 3/30000/30078`), `presence` маяки/sweep (`110с` + `15с` grace), `PRESENCE_MISMATCH`, здоровье 6 релеев |
| `voiceAudioSlice.ts` | `AudioSettings`, `RNNoise AI`/DSP, `mute`/`deafen` (с восстановлением микрофона после undeafen), громкость пиров (`0–200%`) и стрима, `PTT`, `speakingPeers` |
| `callWebRtcSlice.ts` | Комнаты до 6 чел. (`startCall`, `inviteToCall`, `accept/decline`, `leaveCall`), входящие вызовы + `self_sync`, холодный автоприём Android, `peerMeta` |
| `screenStreamSlice.ts` | Конфигурация, старт/стоп и live-переключение параметров стрима экрана Windows, `remoteScreens`, `focusedStreamPeerId` |
| `chatHistorySlice.ts` | DM и чат комнаты, Optimistic UI, прогрев DM DataChannel, гибридная доставка (P2P / NIP-44), дисковая история `history_*.json`, `kind: 4444` |
| `settingsUiSlice.ts` | `networkSettings`, `overlaySettings` + 5с тест, модалки/тосты, тихие проверки и установка OTA для Windows и Android |

### 2.4. Ключевые фронтенд-модули (`webrtc/`, `services/`, `features/`, `utils/`)

| Слой / Модуль | Ответственность |
| --- | --- |
| `webrtc/meshManager.ts` | Full-Mesh `RTCPeerConnection` (комнаты + DM `peerId::remoteDeviceId`), Perfect Negotiation, разделённый `ICE Restart` между `dm`/`call` (sticky `online`, сброс попыток и пересоздание `RTCPeerConnection` при восстановлении сети/релеев, Web Worker watchdog), DM 9с TURN-фолбэк |
| `webrtc/audioEngine.ts` | DSP-тракт (`HPF 80Hz -> RNNoise Worklet -> Noise Gate -> Comp`), Android 75мс джиттер-буфер, VAD (`track.id` + `getSynchronizationSources`), keepalive 20 Гц + watchdog 1с |
| `webrtc/screenCapture.ts` + `sdpUtils.ts` | Жёсткая сетка битрейтов по пресетам (`720p@60`: 8/4 Mbps, `1080p@60`: 15/8 Mbps, `2K@60`: 20/10 Mbps; `30 FPS`: 4/8/10 Mbps), `degradationPreference: "maintain-framerate"`, `contentHint: "motion"`, live-переключение `setParameters` + SDP `x-google-*-bitrate` с сохранением всех PT (включая RTX для RED) |
| `webrtc/dataChannel.ts` | `P2PDataChannelSession`: JSON-пакеты управления и бинарные чанки 16 КБ с backpressure (HWM 1 МБ / LWM 256 КБ), лимит 256 МБ |
| `services/nostrSignaling.ts` | Пул 6 WSS-релеев, кэш `conversationKey` NIP-44, каталог профилей и парные рёбра дружбы (`kind: 30078`), `lookupUserProfile` (без регистра, `npub`/hex, без призраков), мгновенный `self_friend_sync` ПК↔Android, Web Worker keep-alive 20с / ping-зонд 12с / zombie 65с, мгновенный сброс полуоткрытых сокетов при `offline`, `presence_ping`/`pong`, канал обновлений `andromeda-app-update`, пакетная расшифровка истории (6/тик), 4с ретрансляция `call_invite` |
| `services/tauriBridge.ts` + `updaterService.ts` + `clipboardService.ts` | Типизированные обёртки 36 Tauri IPC-команд/событий с репортом отказов в `blackBox`; безлимитный OTA без HTTP 403 (`User-Agent: Andromeda-Updater`, Rust `resolve_latest_github_release` / `releases/latest` редирект → `latest.json` → `api.github.com` только как резерв, `check_update_nocache`, двухшаговый `download -> leaveCall -> install`); неблокирующий буфер обмена (`clipboardService.ts`: async Win32 `spawn_blocking`, `textOnly`, `base64ToBlobAsync`) |
| `features/friends/*` | `friendProtocol.ts` (парсер `Ник#цифры`/`npub`/hex, NIP-78 `andromeda-directory-v1` + `andromeda-fr-v1:<peerPk>`, Lamport CRDT `deriveRelationState`), `FriendSearchBox.tsx` (умный поиск, «Такого пользователя не существует», превью-карточка, защита от дабл-клика), `FriendRequestsPanel.tsx` (вкладки «Друзья» / «Входящие» с бейджем / «Исходящие», адаптив ПК + Android) |
| `features/voice/*` | `rnnoiseWorklet.ts` + `noiseSuppressor.ts` (WASM 480 сэмплов @ 48 кГц, 0 аллокаций), `MicTestCard.tsx` (7с запись в ОЗУ), `IncomingCallWindow.tsx` (`#/incoming-call`) |
| `features/video/*` + `settings/*` + `overlay/*` + `updater/*` | `systemAudioBridge.ts` (WASAPI PCM -> AudioWorklet), `VideoScreenSettingsTab.tsx`, `settingsNavigation.ts`, `AboutAppTab.tsx` (динамическая сборка + единственная карточка обновлений), `overlayMetrics.ts` (HiDPI без `transform: scale`), глобальный `WhatsNewModal.tsx` |
| `features/profile/*` | `avatarUploader.ts` (Blossom/NIP-96), `localAvatarCache.ts`, `presenceStatus.ts`, `saoBadges.ts` + `CreatorBadge.tsx`, `FriendProfileModal.tsx`, `GameActivityCard.tsx`, QR (`NsecQrModal`, `PcQrLoginModal`, `QrCameraScannerModal`, `qrCodeEncoder`) |
| `features/nostr/*` | `historySync.ts` (`kind: 4444` + миграция на диск), `multiDeviceSync.ts` (`CURRENT_DEVICE_ID`, `self_sync`), `NetworkStatusSummary.tsx`, `qrAuthProtocol.ts` |
| `features/mobile/*` | `platform.ts` (`< 768px` / Android), `MobileShell.tsx`, `MobileTabBar.tsx`, `MobileProfileView.tsx`, `androidBridge.ts`, `androidUpdater.ts` (прямой `.apk` + нативный загрузчик с прогрессом) |
| `features/diagnostics/blackBox.ts` | `BlackBoxDiagnostics`: перехват `RTCPeerConnection`/`getStats`/`getDisplayMedia`, `UI_LAG`, `CLIPBOARD_ERROR`, `UI_ACTION_ERROR`, `PRESENCE_MISMATCH`, breadcrumbs, `HARDWARE_PROFILE` + `androidDevice`, скраббинг, `buildAiDiagnosticLog()` |
| `utils/*` | `avatar.ts` (GIF/WebP <= 3 МБ без `<canvas>`, статика `256×256`), `identity.ts` (`nsec`/`npub`), `sounds.ts` (0 dBFS + `DynamicsCompressor` / Android native), `chatLinks.ts`, `desktopClipboard.ts`, `appGuards.ts`, `backgroundTimer.ts` (Web Worker интервалы против троттлинга в трее) |

### 2.5. UI-компоненты и замороженная геометрия (`client/src/components/`, 16 файлов)

| Компонент | Зона экрана и инварианты |
| --- | --- |
| `TitleBar.tsx` | Верхняя полоса ПК (`>= 768px`, `data-tauri-drag-region`): логотип `Λ Andromeda` + кнопки `_`, `□`, `×` (в трей); без кнопок OTA |
| `Sidebar.tsx` | Левая панель ПК (`240px`): шапка (`vX.X.X`, релеи `N/6`), умный поиск `FriendSearchBox` + 3 вкладки (`Друзья` / `Входящие` с бейджем / `Исходящие`), список друзей (сортировка: `in_call` -> `online` -> `dnd` -> `offline`), нижний профиль + **единственная шестерёнка** настроек (с зелёным бейджем OTA) |
| `CallStage.tsx` | Центр: вне звонка — **неприкосновенный** заголовок `«Andromeda готова к звонкам»`, ID и быстрые звонки; в звонке — сетка до 6 карточек (`speaking-ring`, `P2P/TURN · RTT`, громкость `0–200%`), кнопка «Чат» корректно переключает с DM на чат звонка |
| `ControlDock.tsx` | Нижний док: **отсутствует в DOM** при `activeRoomId === null`; порядок кнопок фиксирован: Микрофон (`PTT`) · Наушники · «Стрим экрана» (скрыта на Android) · «Выйти» (без шестерёнки!) |
| `ChatPanel.tsx` + `DesktopInputContextMenu.tsx` | Правая панель (`320px`, сворачиваемая) + единое глобальное portal-меню ПК для ВСЕХ остальных полей ввода (`<input>`/`<textarea>` в регистрации, входе по `nsec`, добавлении друзей, настройках) строго из 3 пунктов («Вставить», «Копировать», «Вырезать», без «Выделить всё»), через `clipboardService.ts`; в `ChatComposerForm` + `Ctrl+V` фолбэк для Win32 `CF_DIB`, оконный рендер (16→50, +50), кликабельные URL |
| `StreamPlayer.tsx` | Плеер стрима: переключение стримов, телеметрия (`GPU`/`CPU`, `P2P`/`TURN`, RTT), громкость `0–200%`, live `60/30 FPS`, PiP, полноэкранный (`sensorLandscape` на Android), GPU-композитинг |
| `SettingsModal.tsx` | Discord-структура на 4 категории / 7 вкладок (`Профиль и аккаунт`, `Звук и голос`, `Видео и экран`, `Игровой оверлей` + `GameActivityCard`, `Сеть и релеи`, `Система и диагностика`, `О приложении`), `max-w-[880px] h-[660px]` (ПК 2 колонки) / верхние прокручиваемые вкладки + меню категорий (узкие экраны, 100% ширины); без дублирующей нижней панели обновлений (единственная карточка OTA — в «О приложении») |
| `StreamConfigModal.tsx` | Настройка стрима ПК: экраны/окна WGC, умный DPI-фильтр разрешений, `60/30 FPS`, CBR-Lock `15–35 Мбит/с`, кодировщик, системный звук, debounce запуска |
| `OnboardingModal.tsx` | Вход (`profile === null`): 2 вкладки («Создать аккаунт», «Войти по ключу» + «Войти по QR-коду»: ПК `PcQrLoginModal` / Android `QrCameraScannerModal`) |
| `GameOverlay.tsx` | Маршрут `#/overlay`: click-through поверх игр, `transition: none`, HiDPI без `transform: scale`, честная прозрачность `rgba` |
| `IncomingCallModal.tsx`, `InviteModal.tsx`, `LogoutConfirmModal.tsx`, `UserAvatar.tsx`, `ErrorBoundary.tsx` | Модалка входящего вызова, приглашение в комнату до 6 чел., подтверждение выхода с копированием `nsec`, GIF/фото аватар, обёртка всех маршрутов в `main.tsx` |

### 2.6. Rust-модули ядра (`client/src-tauri/src/`, 16 файлов)

| Модуль | Платформа | Ответственность |
| --- | --- | --- |
| `lib.rs` / `main.rs` | Win + Android | Инициализация Tauri v2, 36 IPC-команд, плагины Desktop, события окна/сворачивания в трей, `open_external_url` (`ShellExecuteW`) |
| `storage.rs` | Win + Android | Атомарная запись (`.tmp` + `sync_all` + `MoveFileExW`/`rename`): `config.json` + `.bak`, `history_<prefix>.json` + `.bak`, `avatars/`, версионированный `crash.log` + panic-hook |
| `diagnostics.rs` | Win + Android | JSONL «Чёрный ящик» (ротация `session-*` 5/15 МБ, изоляция по `last_logged_version.txt` и фильтрация по текущей версии при экспорте), паспорт железа WinAPI, скраббер `nsec`, асинхронный ZIP (`spawn_blocking`), унификация с `filesDir/diagnostics/` на Android |
| `clipboard.rs` | Windows (no-op Android) | Асинхронный (`spawn_blocking`) Win32-буфер (`text_only` быстрый путь, `PNG`, `CF_DIB`/`CF_DIBV5` → BMP, `CF_UNICODETEXT`/`CF_TEXT`) с кодами `GetLastError` и UTF-16 запись (`write_desktop_clipboard_text`, 8 ретраев `OpenClipboard`) |
| `overlay.rs` | Windows (no-op Android) | Ленивое создание `game-overlay` (`WebviewWindowBuilder`), Win32 `TOPMOST\|TRANSPARENT\|TOOLWINDOW\|NOACTIVATE`, keepalive 2с, HiDPI-высота |
| `incoming_call.rs` | Windows (no-op Android) | Ленивое плавающее окно `#/incoming-call` поверх всех окон при свёрнутом/неактивном главном окне |
| `notifications.rs` | Windows (no-op Android) | Системные Win32 Toast (`Shell_NotifyIconW` / `NIF_INFO`) + переход в DM по `NIN_BALLOONUSERCLICK` (`notification-open-chat`) |
| `system_audio.rs` | Windows (no-op Android) | Нативный WASAPI Shared Loopback 48 кГц стерео PCM16 -> событие `system-audio-pcm` |
| `tray.rs` | Windows (no-op Android) | Системный трей ровно на 4 пункта («Открыть Andromeda», «Микрофон», «Наушники», «Выход»), восстановление главного окна |
| `ptt.rs` | Windows (no-op Android) | Глобальный Win32-хук клавиатуры и `Mouse4`/`Mouse5` (`ptt-state`, `ptt-key-captured`) |
| `capture.rs` | Windows (no-op Android) | Перечисление мониторов и окон Windows (WGC/Win32) для `StreamConfigModal` |
| `performance.rs` | Windows (no-op Android) | `HIGH_PRIORITY_CLASS` + 1мс таймер `timeBeginPeriod(1)` + `SetThreadExecutionState` + отключение EcoQoS и `IGNORE_TIMER_RESOLUTION` для `sparta.exe` и дочернего дерева `msedgewebview2.exe`, `ABOVE_NORMAL` в звонке, `trim_working_set` |
| `game_activity.rs` | Windows (no-op Android) | 3-уровневый детектор игр раз в 10с (Steam VDF/ACF, PE-метаданные, DX/Vulkan/OpenGL; исключён Wallpaper Engine) -> `game-activity-changed` |
| `updater_watch.rs` | Win + Android (stub) | Рантайм-сводка `get_build_runtime_info`, безлимитный `resolve_latest_github_release` (`User-Agent: Andromeda-Updater`, прямой редирект `/releases/latest` → `latest.json` → резервный API), анти-кэш `check_update_nocache` и 25с фоновый наблюдатель -> `app:update_available` |
| `state.rs` | Win + Android | Потокобезопасные атомики рантайма (`in_call`, `streaming`, `muted`, `deafened`, PTT) |

### 2.7. Нативные Android-модули (`client/src-tauri/android-native/` ↔ `gen/android/app/src/main/`, 11 файлов 1:1)

| Файл | Ответственность |
| --- | --- |
| `AndroidManifest.xml` | Разрешения (`RECORD_AUDIO`, `CAMERA`, `POST_NOTIFICATIONS`, `USE_FULL_SCREEN_INTENT`, `WAKE_LOCK`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `REQUEST_INSTALL_PACKAGES`, FGS типы `dataSync\|microphone\|mediaPlayback\|connectedDevice`), `MainActivity`, `IncomingCallActivity`, `AndromedaCallService` (`stopWithTask=false`), `FileProvider` |
| `file_paths.xml` | Пути `FileProvider`: `cache-path` (`diagnostics/`, `updates/`), `files-path` (`app_files`), `external-path` |
| `MainActivity.kt` | `TauriActivity`, защита `onPause`/`onStop` (`onResume` + `resumeTimers`), автодоустановка APK в `onResume()`, JS-мост `window.__ANDROMEDA_ANDROID__` (31 метод, включая `checkLatestReleaseAsync`), `volumeControlStream`, `sensorLandscape`, Share Sheet, `AndromedaNativeLogger` |
| `AndromedaNativeLogger.kt` | Потокобезопасный асинхронный буферизованный JSONL-логгер в `filesDir/diagnostics/android-native-*.jsonl` (ротация `<= 5` файлов / `<= 15 МБ`, без фонового поллинга, скраббинг секретов/текстов), снимок устройства/разрешений `ANDROID_DEVICE_SNAPSHOT` |
| `AndromedaCallService.kt` | Двухрежимный Foreground Service (`START_STICKY`: `online` `DATA_SYNC` / `in_call` `MICROPHONE\|MEDIA_PLAYBACK`), `PARTIAL_WAKE_LOCK` + `WifiLock`, уведомления, мониторинг аудиомаршрутизации (`AudioDeviceCallback` + API 31+ `OnCommunicationDeviceChangedListener`), `onTimeout` (API 35+), `onTrimMemory`/`onLowMemory` |
| `AndromedaUpdater.kt` | Нативная безлимитная проверка релизов (`checkLatestRelease`: `User-Agent: Andromeda-Updater`, без CORS и HTTP 403 — прямой редирект `/releases/latest` → `latest.json` → резервный API) + загрузчик/установщик APK в `cacheDir/updates/` (прогресс, `>= 500 КБ` + `PK\x03\x04`, `REQUEST_INSTALL_PACKAGES`, `FileProvider`) |
| `NostrBackgroundWatcher.kt` | Автономный RFC 6455 TLS WebSocket-наблюдатель при закрытом UI + `BackgroundRelayConfig` (`SharedPreferences` + `AndroidKeyStore` `AES/GCM/NoPadding` для `convKeys`, без `nsec`); принимает `andromeda-call`/`call-end`/`andromeda-msg` |
| `Nip44Decryptor.kt` | Чистая Kotlin-реализация дешифрования NIP-44 v2 (HKDF-SHA256 + HMAC-SHA256 + ChaCha20) без внешних либ, с диагностикой причин сбоев без утечки ключей |
| `IncomingCallActivity.kt` | Полноэкранный lock-screen экран вызова (`Full-Screen Intent`, `setShowWhenLocked`, `setTurnScreenOn`, `requestDismissKeyguard`), таймер 30с, холодный автоприём и логирование отказов ОС |
| `AndromedaSoundPlayer.kt` | Нативный PCM16 `AudioTrack` синтезатор с `tanh`-лимитером и жёсткими потоками ОС (`USAGE_MEDIA`, `USAGE_NOTIFICATION`, `USAGE_NOTIFICATION_RINGTONE`, `USAGE_VOICE_COMMUNICATION`) |
| `AndromedaFileSaver.kt` | Фоновое потоковое сохранение файлов/фото чанками 384 КБ через `MediaStore` (`Pictures/Andromeda`, `Downloads/Andromeda`) + legacy API <= 28 |

---

## 3. Хранилища и модели данных

| Хранилище | Путь (Windows / Android) | Формат, атомарность и содержимое |
| --- | --- | --- |
| **Конфиг `config.json`** | `%APPDATA%\app.sparta.messenger\config.json` (+ `.bak`) / `app_data_dir()/config.json` | JSON (`schemaVersion: 3`), `deep_merge_json`, `#[serde(default)]`, атомарная запись `.tmp`+`sync_all`+`MoveFileExW`/`rename`. Хранит `profile`, `friends[]`, `friendEdges`, `pendingFriendActions`, `audioSettings`, `networkSettings`, `streamConfig`, `streamVolume`, `peerVolumes`, `selfStatus`, `overlaySettings`, `showGameActivity` |
| **История `history_*.json`** | `app_data_dir()/history_<pubkey16>.json` (+ `.bak`) | JSON (`schemaVersion: 1`), атомарная запись; лимиты: `300` сообщений/канал, `200–300` `callLogs`, `1500–2000` `syncedEventIds`, `lastSyncedSec`. Одноразовая миграция из `localStorage` (`sparta:history:v1:<pk>`) |
| **Кэш аватаров `avatars/`** | `app_data_dir()/avatars/avatar_<pk16>.{gif,webp,png,jpg}` + `avatar_meta.json` | Локальный бинарный кэш до 4 МБ (GIF/WebP до 3 МБ без `<canvas>`, статика `256×256`), выдаётся как `data:` URL |
| **Диагностика `diagnostics/`** | Win: `app_log_dir()/diagnostics/` (+ `d:\sparta\diagnostics\`) · Android: `filesDir/diagnostics/` (`app_data_dir()/files/diagnostics/`) | JSONL: `session-<UTC>-<pid>.jsonl` (WebView/Rust, 5/15 МБ) + Android `android-native-<UTC>-<pid>.jsonl` (Kotlin, 5/15 МБ) + маркер `last_logged_version.txt` (сохраняет логи при перезапуске той же версии, очищает при обновлении/откате). Первая строка `HARDWARE_PROFILE` (+ `androidDevice` на Android). Экспорт ZIP и «Лог для ИИ» строго фильтруются по текущей версии |
| **WebView `localStorage`** | Быстрый кэш старта (`storeShared.ts`, `multiDeviceSync.ts`, `blackBox.ts`) | Ключи: `sparta:{profile:v2, friends:v2, friendEdges:v1, pendingFriendActions:v1, audio:v1, network:v2, stream:v2, streamVolume:v1, peerVolumes:v1, selfStatus:v1, overlay:v1, showGameActivity:v1, presenceLastSeen:v1, deviceId:v1, diag:last_logged_version}` |
| **Android KeyStore / Prefs** | `SharedPreferences("andromeda_bg_prefs")` + `AndroidKeyStore` alias `andromeda_bg_conv_keys_v1` | Без `nsec`: `inbox_tag_hash`, `self_pubkey`, `user_id`, `relays_json`, `friends_json`, `msg_sounds_muted` + `conv_keys_enc_v1` (`AES/GCM/NoPadding` 256-bit для `bootstrapKeyHex` и `convKeysJson`) |

### 3.1. Структуры ключевых сущностей (`types/app.ts`, `types/signaling.ts`, `androidBridge.ts`)
- `UserProfile`: `{ userId ("Ник#0000"), nickname, avatarColor, avatarUrl?, about?, nostrSecretKeyHex, nostrPubkey, createdAt }`
- `FriendEntry`: `{ userId, nickname, avatarColor, avatarUrl?, about?, currentGame?, nostrPubkey?, status ("offline"|"online"|"in_call"|"dnd"), roomId, known, lastSeenAt, volume (0..200) }`
- `AudioSettings`: `{ inputDeviceId, outputDeviceId, opusBitrateKbps (64|96|128), noiseSuppression, echoCancellation, autoGainControl, noiseGateEnabled, noiseGateThresholdDb (-58), pttEnabled, pttVkCode, pttKeyLabel, pttReleaseDelayMs, uiSoundsVolume (100), uiSoundsMuted }`
- `NetworkSettings`: `{ relays[6], turnEnabled (true), turnUrls, turnUsername, turnCredential, forceRelay }`
- `StreamQualityConfig`: `{ resolution ("native"|"1080p"|"2k"|"4k"|"720p"), fps (30|60), bitrateMbps (2..25, default 15), priority ("smoothness"|"clarity"), encoder ("auto"|"gpu_h264"|"gpu_av1_vp9"|"cpu_vp8"), includeAudio }`
- `OverlaySettings`: `{ enabled, corner, offsetX (8..64), offsetY (8..64), displayMode ("all"|"speaking"), scale, scalePercent (80..130), opacity (0..100) }`
- `ChatMessage`: `{ id, channelKey ("call"|friendUserId), senderId, senderName, senderColor, senderAvatarUrl?, text, timestamp, attachment?: { fileId, name, mimeType, size, url?, progress, status }, callLog?: { direction, outcome, durationSec } }`
- `AndroidDeviceDiagnosticsSnapshot`: `{ manufacturer, brand, model, device, abi, androidVersion, sdkInt, appVersion, appVersionCode, permissions: { recordAudio, postNotifications, notificationsEnabled, fullScreenIntent, ignoringBatteryOptimizations, powerSaveMode, backgroundRestricted } }`

---

## 4. Сетевые протоколы, WebRTC и нативные мосты

### 4.1. Nostr Event Kinds и 6 публичных релеев
**Релеи (`DEFAULT_NOSTR_RELAYS`):** `wss://nostr.mom`, `wss://nos.lol`, `wss://relay.angor.io`, `wss://relay.nostr.net`, `wss://nostr.bitcoiner.social`, `wss://offchain.pub` (Web Worker keep-alive 20с, двухфазный ping-зонд 12с / zombie timeout 65с с защитой от фонового троттлинга в трее, мгновенный реконнект и переподписка при `online`/`visibilitychange`).

| Kind | Шифрование / Теги | Назначение |
| --- | --- | --- |
| **`0`** | Открытый JSON + `["t","andromeda-id:<lower>"]` | Профиль (`name`, `display_name`, `picture`, `about`, `andromeda_id`, `andromeda_color`) |
| **`3`** | Открытый | Список контактов (`p`-теги друзей) |
| **`30000`** | `["d", "andromeda-friends"]` | Резервная копия друзей с метаданными (`userId`, `nickname`, `avatarColor`, `nostrPubkey`) |
| **`30078`** | NIP-78 (`andromeda-directory-v1` / NIP-44 `andromeda-fr-v1:<peerPk>`) | Каталог позывных без регистра для умного поиска + постоянные парные рёбра заявок в друзья (`request`/`accept`/`reject`/`cancel`/`unfriend`, Lamport CRDT, кросс-девайсная синхронизация ПК↔Android) |
| **`4444`** | Self **NIP-44 v2**, `["t", "andromeda-history-v1"]` | Кросс-девайсная синхронизация истории чатов и `call_log` (ПК ↔ Android), `since`, расшифровка 6/тик + батч 60мс |
| **`24242`** | Эфемерный **NIP-44 v2** / `enc: id` / `self_sync` | WebRTC (`rtc_offer`, `rtc_answer`, `rtc_ice_batch`, `dm_peer_request`), звонки (`call_invite` 4с ретрансляция / TTL 30с + `["t","andromeda-call"]`/`["room",id]`, `call_accept/reject/cancel` + `andromeda-call-end`), ЛС (`chat_notify` + `["t","andromeda-msg"]`), `presence` (маяк 18с, оффлайн 110с + 15с grace, `since` 120с, sweep 5с, `presence_ping`/`pong` + `currentGame`), `self_device_sync`, QR-авторизация ПК (`["t","andromeda-qr-auth"]`), Blossom auth (`blossom.primal.net/upload`) |
| **`27235`** | NIP-98 HTTP Auth | Авторизация загрузки аватаров на резервные медиа-серверы (`nostr.build/api/v2/nip96/upload`, `cdn.satellite.earth`) |

**Типы конвертов `DirectSignalBody` (`v: 2`, внутри `kind: 24242`):**

| Группа | Типы сообщений (`body.type`) |
| --- | --- |
| **Присутствие и профиль** | `presence_ping`, `presence_probe`, `presence_pong` (`status`, `roomId`, `currentGame`), `profile_update` (`nickname`, `avatarColor`, `avatarUrl`, `about`) |
| **Звонки и комната** | `call_invite`, `call_incoming` (совместимость), `call_accept`, `call_reject`, `call_decline`, `call_cancel`, `room_leave`, `room_sync`, `media_state_update` |
| **WebRTC и DM** | `rtc_offer`, `rtc_answer`, `rtc_ice_batch` (`scope: "call" \| "dm"`), `dm_peer_request`, `chat_notify` (`msgId`, `channelKey`, `text`, `attachmentName`, `isImage`) |
| **Мультиустройство и друзья** | `self_device_sync` (`enc: "self_sync"`), `self_friend_sync` (`enc: "self_friend_sync"`), `friend_action` (`request` / `accept` / `reject` / `cancel` / `unfriend`, Lamport + `seenPeerLamport`) |

### 4.2. WebRTC Full-Mesh, STUN/TURN и формат DataChannel
- **Топология:** Full-Mesh до **6 участников** (`MAX_ROOM_PARTICIPANTS = 6`) + параллельные DM-соединения по ключу `peerId::remoteDeviceId` (`CURRENT_DEVICE_ID`), 9с DM-таймаут -> автопереключение на TURN `relay_fallback` -> кнопка «Переподключить».
- **STUN (`meshManager.ts`):** `stun:stun.relay.metered.ca:80`, `stun:stun.l.google.com:19302`, `stun:stun1.l.google.com:19302`, `stun:stun.cloudflare.com:3478`.
- **TURN (`types/app.ts`, вшито по умолчанию, НЕ удалять):** Metered TURN (`turnEnabled: true`, `standard.relay.metered.ca:80`, `80?transport=tcp`, `443`, `turns:...:443?transport=tcp`) + **Force TURN Relay** для 4G/5G/Starlink/CGNAT.
- **Согласование и автореконнект:** Perfect Negotiation (`isPolite` + `rollback`), `earlyIceCandidates`, разделённый `ICE Restart` между `dm` и `call` (устранение гонки `have-local-offer` и пустых `dm`-рестартов в офлайне, sticky `online` recovery, сброс попыток и пересоздание `RTCPeerConnection` при восстановлении сети/релеев).
- **Медиа-трансиверы:** выделенный `voiceSender` (Opus 48 кГц, 10ms, `64/96/128 kbps`, `useinbandfec=1;usedtx=1`, `priority: high`) + изолированные `sendonly` `screenVideoSender` / `screenAudioSender` (жёсткая сетка битрейтов `720p@60: 8/4`, `1080p@60: 15/8`, `2K@60: 20/10 Mbps`, `30 FPS: 4/8/10 Mbps`, `maintain-framerate`, `contentHint: "motion"`, SDP `x-google-*-bitrate` + `b=AS`/`b=TIAS` с сохранением всех PT/RTX).
- **WebRTC DataChannel (`dataChannel.ts`, `sparta-call-data` / `sparta-dm-data`):**
  - Управляющие пакеты — **JSON**: `chat_text`, `file_meta` (`fileId`, `name`, `mimeType`, `size`, `totalChunks`), `file_done`, `stream_meta`.
  - Бинарные фреймы файлов — **ArrayBuffer**: `[36B ASCII UUID fileId][4B uint32 BE chunkIndex][<= 16 384B payload]`. Чанк **16 КБ**, лимит **256 МБ**, backpressure HWM `1 МБ` / LWM `256 КБ`, сборка в `Blob` -> `URL.createObjectURL()`.

### 4.3. Перечень Tauri IPC-команд (36 команд в `lib.rs`) и событий Rust -> JS

| Категория | Tauri IPC-команды (`#[tauri::command]`) |
| --- | --- |
| **Звонок и PTT** | `set_ptt_config`, `start_ptt_key_capture`, `cancel_ptt_key_capture`, `update_call_runtime_state`, `set_screen_share_priority` |
| **Захват, аудио, ОЗУ, игры** | `list_capture_sources`, `start_system_audio_loopback`, `stop_system_audio_loopback`, `get_process_memory_mb`, `optimize_memory`, `get_current_game` |
| **Окна, оверлей, буфер, ссылки** | `focus_main_window`, `is_main_window_foreground`, `configure_game_overlay`, `set_game_overlay_visible`, `emit_game_overlay_state`, `set_incoming_call_window_visible`, `emit_incoming_call_state`, `show_system_notification`, `check_desktop_clipboard`, `read_desktop_clipboard`, `write_desktop_clipboard_text`, `open_external_url` |
| **Постоянное хранилище** | `save_persistent_avatar`, `load_persistent_avatar`, `clear_persistent_avatar`, `load_persistent_app_config`, `save_persistent_app_config`, `load_persistent_history`, `save_persistent_history` |
| **Диагностика и сборка** | `get_hardware_profile`, `get_build_runtime_info`, `check_update_nocache`, `resolve_latest_github_release`, `append_diagnostic_event`, `export_black_box_zip` |
| **События Rust -> JS** | `ptt-state`, `ptt-key-captured`, `tray-action`, `main-window-visibility`, `game-overlay-state`, `game-overlay-monitor-metrics`, `game-overlay-ready`, `incoming-call-state`, `incoming-call-ready`, `incoming-call-action`, `notification-open-chat`, `system-audio-pcm`, `game-activity-changed`, `app:update_available` |

### 4.4. Методы нативного моста Android (`window.__ANDROMEDA_ANDROID__`, 31 метод)

| Категория | Методы `AndromedaJsBridge` (`MainActivity.kt` / `androidBridge.ts`) |
| --- | --- |
| **Среда и разрешения** | `isNativeAndroid`, `isForegroundServiceRunning`, `getForegroundServiceMode`, `isNotificationPermissionGranted`, `requestNotificationPermission`, `isIgnoringBatteryOptimizations`, `requestIgnoreBatteryOptimizations`, `canRequestPackageInstalls` |
| **Фон и уведомления** | `saveBackgroundRelayConfig`, `clearBackgroundRelayConfig`, `startOrUpdateForegroundService`, `stopForegroundService`, `showIncomingCallNotification`, `dismissIncomingCallNotification`, `showMessageNotification`, `consumePendingCallAction` |
| **Звук, экран, ссылки** | `playNativeSound`, `startNativeLoop`, `stopNativeLoop`, `setScreenOrientation`, `openExternalUrl` |
| **MediaStore и OTA** | `beginFileSave`, `appendFileSaveChunk`, `commitFileSave`, `cancelFileSave`, `checkLatestReleaseAsync`, `downloadAndInstallApk` |
| **Диагностика** | `shareDiagnosticFile`, `getDeviceDiagnosticsSnapshot`, `flushNativeDiagnostics`, `readRecentNativeDiagnostics` |
| **События Android -> JS** | `CustomEvent('andromeda-android-call-action')`, `CustomEvent('andromeda-android-fg-service-event')`, `window.__ANDROMEDA_ANDROID_RELEASE_CHECK__`, `window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__`, `window.__ANDROMEDA_ANDROID_FILE_SAVE__` |

### 4.5. События нативной диагностики Android (`AndromedaNativeLogger.kt`, `filesDir/diagnostics/android-native-*.jsonl`)

| Модуль | События в JSONL (строго без `nsec`, `conversationKey` и текстов сообщений) |
| --- | --- |
| **System / MainActivity** | `ANDROID_DEVICE_SNAPSHOT` (модель, SDK, статусы разрешений), `ANDROID_INCOMING_CALL_HANDOFF`, `ANDROID_PERMISSION_RESULT`/`ERROR`, `ANDROID_DIAGNOSTICS_SHARE_ERROR` |
| **AndromedaCallService** | `ANDROID_FG_SERVICE_CREATED`/`STARTED`/`STOPPING`/`STOPPED`, `ANDROID_FG_STATE_CHANGED`, `ANDROID_FG_UI_HANDOFF`, `ANDROID_FG_STICKY_RESTART`, `ANDROID_FG_TASK_REMOVED`, `ANDROID_FG_SERVICE_TIMEOUT` (API 35+), `ANDROID_FG_MEMORY_PRESSURE`, `ANDROID_FG_TYPE_FALLBACK`/`ERROR`, `ANDROID_FG_LOCK_ERROR`, `ANDROID_AUDIO_ROUTING` (динамик/гарнитура/BT/микрофон), `ANDROID_NOTIFICATION_ERROR` |
| **NostrBackgroundWatcher / Nip44Decryptor** | `ANDROID_BG_WATCHER_STARTED`/`STOPPED`, `ANDROID_BG_NETWORK_CHANGED`, `ANDROID_BG_WS_CONNECTED`/`DISCONNECTED`/`PING_FAILED`, `ANDROID_BG_CALL_EVENT`, `ANDROID_BG_PUSH_MESSAGE`, `ANDROID_KEYSTORE_ERROR`, `ANDROID_BG_DECRYPT_ERROR`, `ANDROID_NIP44_DECRYPT_ERROR` |
| **IncomingCallActivity** | `ANDROID_INCOMING_CALL_SHOWN`/`UPDATED`/`ANSWER`/`KEYGUARD`/`REJECTED`/`TIMEOUT`, `ANDROID_INCOMING_CALL_OVERLAY_DENIED`, `ANDROID_INCOMING_CALL_ALERT_ERROR` |
| **SoundPlayer / FileSaver / Updater** | `ANDROID_SOUND_ERROR`, `ANDROID_FILE_SAVE_ERROR`/`SCAN_WARN`, `ANDROID_OTA_UPDATE_STARTED`/`PERMISSION_REQUIRED`/`INSTALLER_LAUNCHED`/`UPDATE_ERROR` |

### 4.6. Конфигурация сборки, capabilities и R8

| Файл | Критические настройки |
| --- | --- |
| `tauri.conf.json` | Одно окно `"main"` (`1240×780`, `decorations: false`, `additionalBrowserArgs` GPU/anti-throttling без отключения SmartScreen), `targets: ["nsis"]` (`compression: "zlib"`, `downloadBootstrapper`, метаданные `publisher`/`copyright`), `createUpdaterArtifacts: true`, `plugins.updater.pubkey` + `latest.json` |
| `capabilities/default.json` | `platforms: ["linux","macOS","windows"]`, `windows: ["main","game-overlay","incoming-call"]`, права `core:window:*`, `core:tray:default`, `updater:default`, `process:default` |
| `capabilities/mobile.json` | `platforms: ["android","iOS"]`, `windows: ["main"]`, права `core:default`, `core:event:default`, `core:window:default` |
| `Cargo.toml` (`[profile.release]`) | `panic = "abort"`, `codegen-units = 1`, `lto = "thin"`, `opt-level = 3`, `strip = false` |
| `release.yml` (Android CI / R8) | Постоянный релизный keystore из GitHub Secrets (`ANDROID_KEYSTORE_BASE64`, без одноразовых ключей), явный `release` (`isDebuggable = false`, `usesCleartextTraffic = "false"`), R8 keep `@JavascriptInterface` + `app.sparta.messenger.**` |

---

## 5. Реестр реализованных фич по подсистемам

| Подсистема | Реализованный функционал |
| --- | --- |
| **Голос и DSP** | Комнаты до 6 чел., Opus 48 кГц (64/96/128 kbps FEC+DTX), локальный **RNNoise AI** (`AudioWorklet`, браузерный NS всегда OFF) + DSP (HPF 80 Hz -> RNNoise -> мягкий Noise Gate `-58 dB` -> компрессор), тест микрофона с 7с записью в ОЗУ (`MicTestCard`), Android джиттер-буфер 75мс (`latencyHint: playback`), VAD (`track.id` + `getSynchronizationSources`), громкость `0–200%`, keepalive 20 Гц + watchdog 1с, Win32 PTT поверх игр, нативные аудиопотоки `AndromedaSoundPlayer.kt` |
| **Видеострим (60 FPS)** | Захват экрана/окна Windows WGC (`Нативное`/720p/1080p/2K/4K, 30/60 FPS, блокировка по DPI, жёсткая сетка битрейтов `720p@60: 8/4`, `1080p@60: 15/8`, `2K@60: 20/10 Mbps`, `maintain-framerate`, `contentHint: "motion"`, live-переключение `setParameters` + SDP, `Auto GPU`/`H.264`/`AV1/VP9`/`VP8`), WASAPI Shared Loopback fallback системного звука, `HIGH_PRIORITY_CLASS` + 1мс таймер + анти-EcoQoS на `sparta.exe` и `msedgewebview2.exe`, плеер с живой телеметрией (`GPU`/`CPU`, `P2P`/`TURN`, RTT), PiP, полноэкранный режим (`sensorLandscape` на Android) |
| **P2P-чат и файлы** | Чат звонка + DM без серверов, Optimistic UI с 0-й мс, прогрев DM DataChannel, гибридная доставка (DataChannel / NIP-44 Nostr с дедупликацией по `msgId`), скриншоты `Ctrl+V`, файлы до 256 МБ, оконный рендер (16→50, +50 вверх), кликабельные URL (`ShellExecuteW`/`ACTION_VIEW`), выделение текста, portal-меню поля ввода на ПК строго из 3 пунктов («Вставить», «Копировать», «Вырезать») + portal-меню копирования сообщений через `clipboardService.ts`, защита от `F5`/`Ctrl+R` в prod, сохранение на Android через `MediaStore`, дисковая + `kind: 4444` кросс-девайсная история |
| **Вызовы и уведомления** | `call_invite` (4с ретрансляция / 30с TTL) + `self_sync` ПК↔телефон; Windows: ленивое окно `#/incoming-call` поверх всех окон + Win32 Toast (`NIF_INFO`); Android: постоянный FGS (`online`/`in_call`), автономный `NostrBackgroundWatcher` + `Nip44Decryptor` при закрытом UI, `IMPORTANCE_HIGH` + lock-screen `IncomingCallActivity` (холодный автоприём) и пуши сообщений с переходом в DM |
| **Игровой оверлей (Win)** | Click-through `game-overlay` (2–6 чел., 4 угла, отступы `8–64px`, режим «все/говорящие», масштаб `80–130%` с автоадаптацией под высоту монитора без `transform: scale`, реальная прозрачность `0–100%`, живые HiDPI GIF-аватарки, 5с тест) |
| **Профиль, друзья, заявки, QR** | Система взаимных заявок (`features/friends/*`, `kind: 30078` + `self_friend_sync`, Lamport CRDT, вкладки «Друзья» / «Входящие» с бейджем / «Исходящие», умный поиск по позывному без регистра и `npub`/hex с карточкой предпросмотра и блокировкой призраков «Такого пользователя не существует», защита от дублей/самозаявок, встречная автодружба, взаимное удаление, офлайн-очередь, 100% совместимость с друзьями v1.4.6), ключи `secp256k1` (`nsec1...`), QR-вход ПК с телефона, сканер QR-ключа на Android, живые GIF/WebP аватарки, SAO-бейджи, `FriendProfileModal`, 3 статуса, автодетектор ПК-игр (`game_activity.rs`) |
| **Мобильная оболочка** | Адаптив `< 768px` (`MobileShell`, 3 вкладки `MobileTabBar` + бейдж входящих заявок, подвкладки «Друзья» / «Входящие» / «Исходящие» без наложений, `MobileProfileView`, `100dvh`, `safe-area`, цели `>= 44px`), скрытие чисто ПК-функций, карточка энергосбережения и разрешений Android |
| **Диагностика «Чёрный ящик»** | Сквозная JSONL-телеметрия WebView + Rust + нативный Kotlin (`AndromedaNativeLogger`: `ANDROID_DEVICE_SNAPSHOT`, `ANDROID_FG_*`, `ANDROID_AUDIO_ROUTING`, `ANDROID_BG_*`, `ANDROID_KEYSTORE_ERROR`, `ANDROID_NIP44_DECRYPT_ERROR`, `ANDROID_INCOMING_CALL_*`, `ANDROID_SOUND_ERROR`, `ANDROID_FILE_SAVE_ERROR`, `ANDROID_OTA_*`), перехват `RTCPeerConnection`/`getStats`/`getDisplayMedia`, `UI_LAG`, `CLIPBOARD_ERROR` (`clipboardService.ts`), `UI_ACTION_ERROR` (UI и мосты без тихих `catch {}`), breadcrumbs, тройной скраббинг, асинхронный ZIP-экспорт (Рабочий стол / Android Share Sheet) и «Скопировать лог для ИИ» |
| **OTA-обновления (0× HTTP 403)** | Безлимитная проверка без зависимости от `api.github.com`: `User-Agent: Andromeda-Updater`, прямой редирект `github.com/Amigos8888/Andromeda/releases/latest` → `/releases/tag/vX.Y.Z` + статический `latest.json` (`resolve_latest_github_release` в Rust `updater_watch.rs`, нативный `AndromedaUpdater.checkLatestRelease` в Kotlin без CORS, `resolveLatestReleaseWithoutApiLimits` во фронтенде; `api.github.com` строго последний резерв); мгновенный пуш `app:update_available` через 6 WSS-релеев Nostr и 25с наблюдатель -> глобальный `WhatsNewModal`; Win — minisign NSIS + graceful hangup, Android — прямая загрузка `.apk` в `cacheDir/updates/` + `FileProvider` |

---

## 6. Подводные камни и платформенные ограничения

1. **WebView2 `ERROR_INVALID_STATE / 0x8007139F` (Windows):** в `tauri.conf.json` в массиве `"windows"` допустимо **ТОЛЬКО одно статическое окно `"main"`**. Добавление `"game-overlay"` или `"incoming-call"` в статический `"windows"` роняет WebView2 при старте — оба окна создаются **исключительно лениво** в `overlay.rs` / `incoming_call.rs` (их имена прописаны в `capabilities/default.json`; в `capabilities/mobile.json` только `["main"]`).
2. **Лимит P2P-файлов 256 МБ в ОЗУ (`dataChannel.ts`):** чанки 16 КБ собираются в оперативной памяти (`ArrayBuffer` / `Uint8Array[]` -> `Blob` + `URL.createObjectURL`). Обязателен `URL.revokeObjectURL` при очистке (лимит 300 сообщений/канал); на Android сохранение вложений идёт чанками по `384 КБ` во временный файл `cacheDir` (защита от 1 МБ лимита Android Binder) и далее в `MediaStore`.
3. **Android 14–16 (API 34–37) и фоновая работа:**
   - Android 15+ ограничивает квоту `FOREGROUND_SERVICE_TYPE_DATA_SYNC` (6 часов) и вызывает `onTimeout(startId, fgsType)` — сервис корректно освобождает ресурсы без краша и логирует `ANDROID_FG_SERVICE_TIMEOUT`.
   - Android 14+ требует `RECORD_AUDIO` перед запуском FGS типа `MICROPHONE` (`buildApi34TypeCandidates` делает безопасный fallback) и может ограничивать `USE_FULL_SCREEN_INTENT` (`NotificationManager.canUseFullScreenIntent()`) и фоновый `startActivity`.
   - `WryActivity.onPause()` замораживает WebView/WebSockets/WebRTC — `MainActivity.onPause()` принудительно вызывает `onResume()` + `resumeTimers()`, а при закрытии UI эстафета передаётся `NostrBackgroundWatcher`.
   - В Tauri 2.13.0 на Android `app.path().app_data_dir()` возвращает `context.dataDir`, а `context.filesDir` — это `dataDir/files`; `diagnostics.rs` и `AndromedaNativeLogger.kt` унифицированы на `filesDir/diagnostics/` (с добором `.jsonl` из `dataDir`/`logs`/`cache` при упаковке ZIP).
4. **Захват экрана и аудио WebRTC:** в `getDisplayMedia` запрещено передавать `min`-ограничения видео и жёсткие `sampleRate`/`channelCount` аудио (иначе `Could not start audio source` на 44.1/96 кГц и Spatial Audio — используется WASAPI Loopback fallback); браузерный `noiseSuppression` всегда `false` (иначе конфликт с RNNoise AI).
5. **Хранилище, порталы и секреты:** до гидратации диска `savePersistentAppConfig` блокирует затирание `profile` значением `null` без `explicitLogout: true`; живые GIF/WebP аватары нельзя пропускать через `<canvas>`; в `ChatPanel.tsx` контейнер имеет `contain: layout style`, поэтому `position: fixed` контекстные меню обязаны рендериться через `createPortal(..., document.body)`.

---

## 7. Жёсткие запреты и регламент (`AGENTS.md` / `.cursorrules`)

- **Заморозка десктопного UI (`>= 768px`):** запрещено переставлять/редизайнить/удалять существующие кнопки и панели. Заголовок **`«Andromeda готова к звонкам»`** в `CallStage.tsx` неприкосновенен; кнопка настроек (**шестерёнка**) ровно **1** — только в `Sidebar.tsx` (не в `ControlDock.tsx`); `ControlDock` отсутствует в DOM при `activeRoomId === null`; в трее (`tray.rs`) ровно **4 пункта** («Открыть Andromeda», «Микрофон», «Наушники», «Выход»).
- **Запрещённые правки:** никогда не добавлять `game-overlay` или `incoming-call` в статический `"windows"` в `tauri.conf.json`; не менять `identifier` (`app.sparta.messenger`), `pubkey` и URL `latest.json`; не удалять вшитые реквизиты Metered TURN в `types/app.ts`; никогда не хранить/не логировать `nsec`, `conversationKey`, пароли или текст переписок.
- **Безопасность Rust и изоляция Android:** строгий запрет `.unwrap()` и `.expect()` во всём `client/src-tauri/src/`; десктопные модули/зависимости изолируются `#[cfg(not(target_os = "android"))]`; все **11** файлов `client/src-tauri/android-native/` обязаны быть синхронизированы **1:1** с `client/src-tauri/gen/android/app/src/main/`.
- **Синхронизация версий и паспорта:** перед релизом единая версия обновляется в `client/package.json`, `client/package-lock.json`, `client/src-tauri/tauri.conf.json`, `client/src-tauri/Cargo.toml`, `client/src-tauri/gen/android/app/tauri.properties` (`versionName`/`versionCode`), `client/src/services/updaterService.ts`, `client/src/features/diagnostics/blackBox.ts`, `.github/workflows/release.yml`, `AGENTS.md`, `.cursorrules`, `FEATURES.md`, `AI_CONTEXT.md` (300–400 строк).
- **Обязательные проверки перед коммитом/релизом — Total QA & Stress Gate (0 ошибок, 0 предупреждений, без `test.skip` и ослабления проверок):**
  1. `npm.cmd run build` (`tsc --noEmit && vite build`) в `client/`
  2. `node client/tests/e2e-friends-and-updater.mjs` и `node client/tests/e2e-stress.mjs` (полный цикл заявок в друзья + синхронизация ПК/Android + апдейтер без HTTP 403 + 6 пресетов 720p/1080p/2K 30/60 FPS, `maintain-framerate`, `H.264`, `getStats()` FPS/Mbps, реконнект сети, Chaos/Monkey, 0 аномалий BlackBox)
  3. `cargo clippy --offline --all-targets -- -W clippy::unwrap_used -W clippy::expect_used -D warnings` и `cargo check --offline --target aarch64-linux-android` в `client/src-tauri/`
  4. `.\gradlew.bat :app:compileUniversalDebugKotlin :app:compileArm64ReleaseKotlin --offline` в `client/src-tauri/gen/android/`
  5. 100% SHA-256 идентичность 11 файлов `android-native/` ↔ `gen/android/app/src/main/` и `AGENTS.md` ↔ `.cursorrules`, плюс финальный контрольный стресс-тест на обновлённой релизной сборке.
- **Автопубликация и регламент GitHub Releases / Release Notes:** после успешного прохождения всех обязательных проверок сборки (TypeScript, Cargo/Clippy, Android Kotlin и синхронизации документов) без дополнительного подтверждения сразу выполнять `git commit`, тег `vX.Y.Z` и `git push` с тегами в `Amigos8888/Andromeda`; строго **3 файла** (`Andromeda-vX.X.X-setup.exe`, `Andromeda-vX.X.X.apk`, `latest.json` UTF-8 без BOM, `isDraft: false`, не копировать `.apk` на Desktop); описания релизов — **только живой русский язык для пользователей** (`✨ Что нового`, `⚡ Улучшено`, `🛠 Исправлено`) со **СТРОГИМ ЗАПРЕТОМ** на обратные кавычки `` ` ``, код, имена файлов, API, протоколы, хеши и технический жаргон.

---

## 8. Локальное окружение сборки и чек-лист верификации

### 8.1. Переменные окружения кэшей (`D:\DevCache\`, запрещено кэшировать на `C:`)
```powershell
$env:CARGO_HOME       = "D:\DevCache\cargo"
$env:RUSTUP_HOME      = "D:\DevCache\rustup"
$env:GRADLE_USER_HOME = "D:\DevCache\gradle"
$env:ANDROID_HOME     = "D:\DevCache\Android\Sdk"
$env:ANDROID_SDK_ROOT = "D:\DevCache\Android\Sdk"
$env:NDK_HOME         = "D:\DevCache\Android\Sdk\ndk\27.2.12479018"
```

### 8.2. Обязательный предрелизный прогон (0 ошибок, 0 предупреждений)
```powershell
# 1. Фронтенд TypeScript + Vite bundle
cd d:\sparta\client; npm.cmd run build

# 2. Rust Desktop Clippy (жёсткий запрет .unwrap() / .expect() и любых предупреждений)
cd d:\sparta\client\src-tauri
cargo clippy --offline --all-targets -- -W clippy::unwrap_used -W clippy::expect_used -D warnings

# 3. Rust Android ARM64 cross-check
cargo check --offline --target aarch64-linux-android

# 4. Android Gradle Kotlin compile (debug + release)
cd d:\sparta\client\src-tauri\gen\android
.\gradlew.bat :app:compileUniversalDebugKotlin :app:compileArm64ReleaseKotlin --offline

# 5. Проверка 100% SHA-256 идентичности 11 файлов android-native/ <-> gen/android/app/src/main/
#    и 100% идентичности AGENTS.md <-> .cursorrules

# 6. Пост-проверка опубликованного GitHub Release (строго 3 ассета, isDraft: false)
gh release view v1.5.0 --json isDraft,assets
```

