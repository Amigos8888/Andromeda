# ANDROMEDA — Архитектурный паспорт проекта (`AI_CONTEXT.md`)

> **Принцип «Актуальный срез, а не летопись»:** описывает только текущее состояние кода без истории прошлых версий и логов коммитов. При любой новой фиче или релизе обновляется на месте с удержанием объёма строго в пределах **300–400 строк**.

---

## 1. Метаданные, платформа и стек SDK

| Параметр | Текущее значение |
| --- | --- |
| **Проект / Репозиторий** | **Andromeda** (`Amigos8888/Andromeda`, корень `d:\sparta\`) — бессерверный P2P-мессенджер (голос, нативный Rust-стрим игр 60 FPS, чат/файлы) |
| **Актуальная версия** | **`5.0.0`**, `identifier`: **`app.sparta.messenger`** |
| **Целевая платформа** | **Исключительно Windows Desktop x64** (`WebView2`, NSIS `Andromeda-v5.0.0-setup.exe`) |
| **Каркас и Rust-ядро** | Tauri v2 **`2.13.0`** (`tauri`, `@tauri-apps/api ^2.13.0`, `@tauri-apps/cli ^2.13.0`) · Rust **`1.100.1`** (`edition = 2021`, `serde`, `serde_json`, `reqwest 0.13` + `tauri-plugin-updater` на системном Windows Schannel **`native-tls`** без `rustls`/`ring`, NSIS **`lzma`**) |
| **Нативные Windows API** | Единый стек **`windows 0.62`** + `windows-core 0.62` (WGC, D3D11, DXGI, Media Foundation H.264 MFT, WASAPI Process Loopback, WinRT `ToastNotificationManager`, Win32 UI/Shell/Clipboard/Hooks/Registry/DPAPI — без прямой зависимости `windows-sys`) |
| **Плагины Tauri** | `tauri-plugin-single-instance 2.5.5`, `tauri-plugin-updater 2.14.1` (`native-tls`), `tauri-plugin-process 2.4.0` |
| **Фронтенд UI / Стейт** | React **`18.3.1`**, TypeScript **`5.9.3`**, Vite **`6.4.6`**, Tailwind CSS **`3.4.19`**, Zustand **`5.1.0`**, `lucide-react 0.475.0` |
| **Крипто и аудио** | `nostr-tools 2.26.1` (`secp256k1`, `nip19`, `nip44` v2), `@noble/hashes ^2.0.1`, `@shiguredo/rnnoise-wasm 2025.1.5` (`AudioWorklet`) |
| **Кэши сборки (Windows)** | Строго `D:\DevCache\` (`CARGO_HOME=D:\DevCache\cargo`, `RUSTUP_HOME=D:\DevCache\rustup`) |
| **OTA-манифест и CI** | `https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json` · `.github/workflows/release.yml` (`quality-gate`: `typecheck` + `cargo test` + `cargo clippy -D warnings` + синхронность версий + парсинг `CHANGELOG.md`; строго 2 ассета Windows, `generate_release_notes: false`) |

---

## 2. Архитектурные схемы и дерево модулей

### 2.1. Потоки данных (Сигналинг, WebRTC, Нативный Rust-стрим и «Чёрный ящик v2»)
```text
[React Desktop UI (>=960x620)] <--> [Zustand useAppStore (7 slices)]
   |--> services/nostrSignaling.ts (6 WSS релеев, NIP-44 v2, kinds 0/3/30000/30078/4444/24242/27235)
   |--> webrtc/meshManager.ts (Full-Mesh <=6 + DM peerKey, STUN + Metered TURN)
   |       |--> webrtc/audioEngine.ts (HPF 80Hz -> RNNoise WASM Worklet -> Gate -> Comp; VAD)
   |       |--> webrtc/screenCapture.ts + features/video/nativeStreamBridge.ts + systemAudioBridge.ts
   |       |       <== Tauri Channel<InvokeResponseBody::Raw> (ANDV H.264) ==> [native_stream.rs]
   |       |       <== Tauri event system-audio-pcm (WASAPI Process Loopback) ==> [system_audio.rs]
   |       |       ==> RTCDataChannel "sparta-native-video" (AVCH 15KB chunks) ==> WebCodecs VideoDecoder
   |       |--> webrtc/dataChannel.ts (JSON control + 16KB binary frames, <=256MB, Blob URL)
   |--> services/tauriBridge.ts <== Tauri IPC (45 команд) ==> [Rust src-tauri/src/*.rs]
   |--> services/clipboardService.ts (Win32 async spawn_blocking + CLIPBOARD_ERROR в Чёрный ящик)

[Нативный конвейер трансляции в Rust]
  WGC (Window 2-buf / Monitor 3-buf) -> runtime/startup fallback DXGI Desktop Duplication (Optimus cross-adapter + precise 16.67ms pacing + пропуск следующего слота при convert+encode > 20ms)
    -> D3D11 VideoProcessor BGRA->NV12 BT.709 Full Range (0–255) (+ CPU Full Range fallback, авто-кап <=1920x1080 для AMD AMF и источников >1080p без явного 2K P2P, 30/60 FPS)
    -> Media Foundation H.264 High MFT (NVENC / AMF / QSV -> Software fallback, CBR до 20 Mbps P2P / <=4.5 Mbps TURN / деление бюджета на viewer_count + VBV 0.5s + Quality 90 + LowLatency + GOP 120 + ABR)
    -> Tauri Channel Raw (32B ANDV header + Annex-B H.264 + SPS/PPS on IDR)
  WASAPI Process Loopback (INCLUDE target game PID | EXCLUDE Andromeda/WebView2 AudioService tree, excluded_webview2_pids + echo_risk)
    -> 48 kHz Stereo PCM16 -> system-audio-pcm -> AudioWorklet -> Opus 192 kbps screenAudioSender

[Сквозной «Чёрный ящик v2» (Rust + Frontend)]
  9 слоёв: [APP] [UPDATER] [VOICE] [NOSTR] [FRIENDS] [RUST-CAPTURE] [RUST-AUDIO] [WEBRTC-NET] [PERF]
  Кольцевой буфер 15 мин (<=4000 записей) + 5с дедупликация (xN) + скраббер nsec/токенов/паролей + SystemLoadTracker (CPU/GPU PDH/RAM/EcoQoS/Топ-5, прикрепление к ERROR)
  Экспорт: единственная кнопка «Выгрузить архив (.zip)» во вкладке настроек «Система и диагностика»
```

### 2.2. Дерево репозитория
```text
d:\sparta\
├── README.md, AI_CONTEXT.md, AGENTS.md, .cursorrules, FEATURES.md, .github/workflows/release.yml
└── client/
    ├── package.json, package-lock.json, vite.config.ts, tailwind.config.js
    ├── src/
    │   ├── main.tsx (lazy-роуты: #/ App, #/overlay GameOverlay, #/incoming-call IncomingCallWindow; все в ErrorBoundary)
    │   ├── App.tsx (React.lazy + Suspense + условное монтирование модалок и ChatPanel), index.css, types/{app,signaling}.ts
    │   ├── store/useAppStore.ts + slices/{types,storeShared,authProfileSlice,friendsPresenceSlice,
    │   │                                  voiceAudioSlice,callWebRtcSlice,screenStreamSlice,chatHistorySlice,settingsUiSlice}.ts
    │   ├── webrtc/{meshManager,audioEngine,screenCapture,sdpUtils,dataChannel}.ts
    │   ├── services/{nostrSignaling,nostrCryptoWorker,tauriBridge,updaterService,clipboardService}.ts
    │   ├── utils/{avatar,identity,sounds,chatLinks,webglGpu,appGuards,backgroundTimer}.ts
    │   ├── components/{TitleBar,Sidebar,CallStage,ControlDock,ChatPanel,DesktopInputContextMenu,StreamPlayer,
    │   │               StreamConfigModal,SettingsModal,OnboardingModal,LogoutConfirmModal,IncomingCallModal,
    │   │               InviteModal,GameOverlay,UserAvatar,ErrorBoundary}.tsx
    │   └── features/{friends,rooms,voice,video,overlay,profile,nostr,settings,diagnostics,updater}/
    ├── tests/{e2e-stress.mjs,e2e-friends-and-updater.mjs,e2e-persistent-rooms.mjs} (Playwright E2E для Windows Desktop)
    └── src-tauri/
        ├── tauri.conf.json, Cargo.toml, capabilities/default.json
        └── src/ (17 Rust-модулей, включая native_stream.rs)
```

### 2.3. Zustand-слайсы (`client/src/store/slices/`, точка входа `useAppStore.ts`)

| Модуль | Зона ответственности |
| --- | --- |
| `types.ts` | Интерфейсы `AppStoreState`, всех 7 слайсов, `ToastNotice`, `StoreGet`, `StoreSet` |
| `storeShared.ts` | `STORAGE_KEYS`, одноразовая миграция/очистка несовместимых данных v1.x (`sparta:migration:v201`), стартовая гидратация, дебаунс-запись `config.json` (`diskConfigHydrated`, `explicitLogout`) |
| `authProfileSlice.ts` | `initializeApp`, онбординг/вход по `nsec`, выход с очисткой, `kind: 0` профиль/био/аватар, гидратация диска, подписки на события Tauri |
| `friendsPresenceSlice.ts` | Взаимные заявки в друзья (Lamport CRDT `friendEdges`, офлайн-очередь `pendingFriendActions`, встречные заявки, взаимное удаление), умный поиск без «призраков», контакты (`kind: 3/30000/30078`), `presence` маяки/sweep (`startBackgroundInterval`, `110с` + `15с` grace, нормализация `friendId` в lower-case и 5с стартовое подавление `Presence mismatch`), логирование `[FRIENDS]` |
| `voiceAudioSlice.ts` | `AudioSettings`, `RNNoise AI`/DSP, `mute`/`deafen`, громкость пиров (`0–200%`) и стрима, Win32 `PTT`, `speakingPeers`, логирование `[VOICE]` |
| `callWebRtcSlice.ts` | Постоянные комнаты до 6 чел. (`startCall`, `joinRoom`, `inviteToCall`, `accept/decline`, `leaveCall`), 180с solo timeout (`soloTimerEndsAt`, `room_closed` `"solo_timeout"`), 20с `room_ping`/`room_pong` heartbeat + очистка ghost-сессий, мгновенная очистка при `0` участников, авто-стоп стрима при `peers === 1`, события Чёрного ящика (`room_created`, `user_left`, `solo_timer_started`, `solo_timer_cancelled`, `user_rejoined`, `room_closed_solo_timeout`) |
| `screenStreamSlice.ts` | Конфигурация, старт/стоп и live-переключение параметров нативного Rust-стрима (`Window`/`Monitor`), `remoteScreens`, `focusedStreamPeerId`, логирование `[RUST-CAPTURE]` |
| `chatHistorySlice.ts` | DM и чат комнаты, Optimistic UI, прогрев DM DataChannel, гибридная доставка (P2P / NIP-44), дисковая история `history_*.json`, `kind: 4444`, логирование доставки `[FRIENDS]` |
| `settingsUiSlice.ts` | `networkSettings`, `overlaySettings` + 5с тест, модалки/тосты, тихие проверки и установка OTA Windows Desktop, логирование `[UPDATER]` |

### 2.4. Ключевые фронтенд-модули (`webrtc/`, `services/`, `features/`, `utils/`)

| Слой / Модуль | Ответственность |
| --- | --- |
| `webrtc/meshManager.ts` | Full-Mesh `RTCPeerConnection` (постоянные комнаты <=6 + DM `peerKey(peerId)`), чистое пересоздание пира при каждом `joinRoom`/`replaceCallPeerFresh` (очистка ghost-сессий и старых ICE-батчей) с актуальным STUN + Metered TURN, `isCallPeerConnected`, Perfect Negotiation + `max-bundle` BUNDLE-защита + блокировка рестартов при `signalingState !== "stable"`, 100% авто TURN-фолбэк (8.5с / `ice_failed`), канал `"sparta-native-video"` (AVCH 15 КБ), авто-стоп стрима при уходе последнего пира, ABR-петля, 5с `[WEBRTC-NET]` и 15с `[VOICE]` |
| `webrtc/audioEngine.ts` | DSP-тракт (`HPF 80Hz -> RNNoise Worklet -> Noise Gate -> Comp`), VAD (`track.id` + `getSynchronizationSources`), keepalive 20 Гц + watchdog 1с (`startBackgroundInterval`), стабилизированное автовосстановление микрофона при `rawTrack.onended` / `devicechange` с экспоненциальным backoff (`400мс → 1000мс → 2000мс`) и проверкой `enumerateDevices()` + fallback на системное устройство (`deviceId: undefined`, `noiseSuppression: false`), лог `[VOICE]` |
| `webrtc/screenCapture.ts` + `sdpUtils.ts` | Сетка битрейтов по пресетам (`720p@60`: 4–8, `1080p/FullHD+@60`: 6–20, `2K@60`: 8–20, `4K@60`: 10–20 Mbps; TURN <= 4.5 Mbps), запуск нативного стрима `captureNativeScreenStream` (`isRelay`/`viewerCount`) + `startNativeSystemAudioTrack(targetPid)`, `hasActiveMediaSection`/`hasBundleGroup` и 100% сохранение payload types + `rtx` в `sdpUtils.ts`, метрики `PeerVoiceAndNetMetrics` |
| `features/video/nativeStreamBridge.ts` | Парсер 32-байтовых заголовков `ANDV`, чанкер `AVCH` (24B + 15 КБ), `NativeH264CanvasDecoder` (WebCodecs `VideoDecoder` `prefer-hardware` с явным `colorSpace: bt709` + `fullRange: true`, FIFO `frameQueue` до `5` кадров, аппаратный VSync `requestAnimationFrame` с `repeated_render > 22 ms`, жёстко `dpr = 1` и `imageSmoothingQuality = 'low'` для снижения GPU WebView2, полное закрытие `VideoFrame` и `decoder.close()` в `dispose()`, двухступенчатый контроль очереди: мягкий пропуск `!isKeyframe` при `decodeQueueSize >= 10` без `reset()` и критический `decoder.reset()` + `"ANDR_IDR"` только при `decodeQueueSize > 32` дольше `1000 ms` с cooldown `>= 5000 ms`, 5с лог `[NATIVE-RENDER]`, 15 FPS `local-preview`), `window.__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__` |
| `features/video/systemAudioBridge.ts` | Мост WASAPI Process Loopback PCM16 (`system-audio-pcm`) -> `AudioWorklet` кольцевой стерео-буфер 16384 сэмпла -> `MediaStreamTrack` |
| `webrtc/dataChannel.ts` | `P2PDataChannelSession`: JSON-пакеты управления и бинарные чанки 16 КБ с backpressure (HWM 1 МБ / LWM 256 КБ), лимит 256 МБ |
| `services/nostrSignaling.ts` | Пул 6 WSS-релеев с дедупликацией по нормализованному URL и ступенчатым открытием сокетов (`100 мс` шаг на старте / `90 мс` при resume для снятия `UI_LAG`), кэш `conversationKey` NIP-44, каталог `andromeda-directory-v1` и парные рёбра `andromeda-fr-v1`, Web Worker keep-alive 20с / ping-зонд 12с / zombie 65с, `presence_ping`/`pong`, канал обновлений `andromeda-app-update`, логи `[NOSTR]` |
| `services/tauriBridge.ts` + `updaterService.ts` + `clipboardService.ts` | Типизированные обёртки 45 IPC-команд + `Channel` стрима; безлимитный OTA (`User-Agent: Andromeda-Updater`, `/releases/latest` -> `latest.json` -> резервный API с логом HTTP 403/429 в `[UPDATER]`); неблокирующий Win32 буфер обмена (`spawn_blocking`) |
| `features/friends/*`, `features/rooms/*` | `friendProtocol.ts` (`Ник#цифры`/`npub`/hex, NIP-78, Lamport CRDT), `FriendSearchBox.tsx`, `FriendRequestsPanel.tsx`; `rooms/persistentRooms.ts` (группировка активных комнат `<6`, тайминги 180с/20с, формат отсчёта, диагностика `[VOICE]`) |
| `features/voice/*` | `voiceDsp.ts` (общая фабрика DSP-графа HPF 80Hz -> RNNoise AI -> Gate -> Compressor для `audioEngine.ts` и `MicTestCard.tsx`), `rnnoiseWorklet.ts` + `noiseSuppressor.ts`, `MicTestCard.tsx` (7с тест в ОЗУ), `ConnectionQualityBadge.tsx` (3-полосный индикатор RTT/Loss/Jitter/P2P-TURN), `IncomingCallWindow.tsx` (`#/incoming-call`) |
| `features/profile/*` | `avatarUploader.ts`, `localAvatarCache.ts`, `presenceStatus.ts`, `saoBadges.ts` + `CreatorBadge.tsx`, `FriendProfileModal.tsx`, `GameActivityCard.tsx` |
| `features/diagnostics/blackBox.ts` | `UniversalBlackBoxV2`: 15-мин кольцевой буфер, 5с дедупликация `(xN)`, 9 слоёв (вкл. `[PERF]`), детектор фризов `PerformanceObserver(longtask >= 250мс, 1/5с)` (`UI_LAG`), перехват `window.onerror`/`unhandledrejection` и `ErrorBoundary`, синхронизированный скраббер секретов, экспорт `.zip` («Выгрузить архив (.zip)»), `window.__ANDROMEDA_BLACKBOX__` |
| `features/video/VideoScreenSettingsTab.tsx`, `settings/*`, `overlay/*`, `updater/*`, `nostr/*` | Вкладка «Видео и экран» (без веб-камеры и дубликата мониторов: карточка захвата `720p/1080p/2K/4K`, умный статус GPU/CPU), модульные вкладки `settings/{ProfileSettingsTab,AudioSettingsTab,OverlaySettingsTab,NetworkSettingsTab,SystemDiagnosticsTab,AboutAppTab,settingsNavigation}`, `overlayMetrics.ts`, `WhatsNewModal.tsx`, `nostrProtocol.ts`, `historySync.ts`, `NetworkStatusSummary.tsx` |
| `utils/*` | `avatar.ts`, `formatTime.ts` (единые форматтеры длительности звонка, отсчёта и разделителей дат), `identity.ts`, `sounds.ts`, `chatLinks.ts`, `webglGpu.ts`, `appGuards.ts`, `backgroundTimer.ts` |

### 2.5. UI-компоненты и замороженная геометрия (`client/src/components/`, 16 файлов)

| Компонент | Зона экрана и инварианты |
| --- | --- |
| `TitleBar.tsx` | Верхняя полоса ПК (`data-tauri-drag-region`): логотип `Λ Andromeda` + кнопки `_`, `□`, `×` (в трей); без кнопок OTA |
| `Sidebar.tsx` | Левая панель (`240px`, `React.memo` + `useMemo`): шапка (`v5.0.0`, неинтерактивный бейдж релеев `N/6`), умный поиск `FriendSearchBox` + 2 вкладки (`Друзья` / `Заявки` с входящими и исходящими заявками), список друзей (подтверждение удаления, кнопка «Подключиться»), `AppPerfBadge` (`CPU X% • GPU Y% • Z МБ`, 1 Гц) + **единственная шестерёнка** настроек |
| `CallStage.tsx` | Центр: вне звонка — **неприкосновенный** заголовок `«Andromeda готова к звонкам»`, ID, активные комнаты и быстрые звонки; в звонке — 3-полосный `ConnectionQualityBadge`, неблокирующие статус-баннеры (UIPI / микрофон / стрим / релеи), сетка до 6 карточек (`speaking-ring`, `P2P/TURN · RTT`, громкость `0–200%`) и таймер 3-мин автовыхода |
| `ControlDock.tsx` | Нижний док: **отсутствует в DOM** при `activeRoomId === null`; порядок кнопок фиксирован: Микрофон (`PTT` + быстрый выбор микрофона) · Наушники (+ быстрый выбор выхода) · «Стрим экрана» · «Выйти» (без шестерёнки!) |
| `ChatPanel.tsx` + `DesktopInputContextMenu.tsx` | Правая панель (`320px`, сворачиваемая): многострочный авто-`<textarea>` (`Enter`/`Shift+Enter`), разделители дат, лайтбокс с `Escape`/Скачать/Копировать, единое глобальное portal-меню (вкл. вставку изображений `CF_DIB` через событие `andromeda:image-paste`), оконный рендер |
| `StreamPlayer.tsx` | Плеер стрима: чистый видеокадр, телеметрия + счётчик дропов + панель «Статистика», автоскрытие контролов (2.5 с) и курсора в fullscreen, хоткеи (`F`/`M`), 60 FPS PiP, громкость `0–200%`, live `60/30 FPS` |
| `SettingsModal.tsx` | Тонкая оболочка (~200 строк) с `React.lazy` для 7 модульных вкладок в `features/settings/` и `features/video/`: `Профиль` (DPAPI `nsec` без рендера в DOM), `Звук` (PTT + глобальные хоткеи `Mute`/`Deafen` + подсказка UIPI), `Видео`, `Оверлей`, `Сеть` (сырые URL релеев и TURN под спойлером + «Проверить соединение»), `Система` (автозапуск Windows `--minimized` + `AppPerfBadge` + Чёрный ящик `.zip`, без «Очистить ОЗУ»), `О приложении` |
| `StreamConfigModal.tsx` | Упрощённый выбор источника с миниатюрами 240×135 (`Экраны`/`Окна`), разрешение, `60/30 FPS`, звук игры; ручной битрейт и выбор энкодера спрятаны под спойлер «Расширенные параметры» |
| `OnboardingModal.tsx` | Вход (`profile === null`): 2 вкладки («Создать аккаунт», «Войти по ключу `nsec`») |
| `GameOverlay.tsx` | Маршрут `#/overlay`: click-through поверх игр, `transition: none`, HiDPI без `transform: scale`, честная прозрачность `rgba` |
| `IncomingCallModal.tsx`, `InviteModal.tsx`, `LogoutConfirmModal.tsx`, `UserAvatar.tsx`, `ErrorBoundary.tsx` | Входящий вызов, приглашение до 6 чел., подтверждение выхода, GIF/фото аватар, `ErrorBoundary` с кнопкой «Сохранить диагностику (.zip)» и остановкой нативных потоков перед reload |

### 2.6. Rust-модули ядра (`client/src-tauri/src/`, 19 файлов, 100% Windows `windows 0.62`)

| Модуль | Ответственность |
| --- | --- |
| `lib.rs` / `main.rs` | Запрет release-сборки без `custom-protocol`, `--minimized` автозапуск, Tauri v2, IPC-команды (вкл. автозапуск `HKCU\...\Run`, глобальные хоткеи, UIPI, миниатюры окон), `SystemLoadTracker`, защита от EcoQoS, единый `shutdown_all_subsystems`, `open_external_url` (`ShellExecuteW`) |
| `win_util.rs` | Общие Win32-утилиты на `windows 0.62`: UTF-16 (`to_wide_null`/`from_wide_null`), реестр (`HKLM`/`HKCU`), память (`GlobalMemoryStatusEx`), RFC 4648 `base64`, UTC-время, атомарная запись (`MoveFileExW`), lock-free append, HWND-хелперы (`bring_window_to_foreground` с `SW_RESTORE` + `AttachThreadInput`, `detect_foreground_uipi_mismatch`) |
| `native_stream.rs` | Нативный движок стриминга: WGC (3 буфера для монитора / 2 для окна) + фолбэк DXGI Desktop Duplication (`actual_fps < 20` > 3с, Optimus, реинит при `ACCESS_LOST`) + дедлайн-таймер `16.67 ms` с анти-слипанием, дублированием `nv12_buf` на статике и пропуском следующего захвата при `convert_ms + encode_ms > 20 ms`, `D3D11 VideoProcessor` BGRA→NV12 **BT.709 Full Range (0–255)** с авто-ограничением выхода до `<= 1920x1080` для `EncoderKind::Amf` и источников `> 1080p` (если не форсирован 2K на незагруженном P2P 1-на-1), MF H.264 High MFT (VBV `0.5с`, Quality 90, LowLatency, GOP 120, 0 B-кадров, SPS/PPS), ABR (EMA `rtt`, потолок `<= 4500 kbps` на TURN / `20000 kbps` на P2P, деление бюджета на `viewer_count >= 2` с полом `2000 kbps`, `ABR_BUFFERED_CONGESTED_BYTES = 450_000`, интервал повышения после backpressure `6000 ms`, без ложных `WARN` при `new == old`), `ANDV` `Channel`, 5с `[RUST-CAPTURE]` |
| `system_audio.rs` | WASAPI Process Loopback (`ActivateAudioInterfaceAsync`): `INCLUDE_TARGET_PROCESS_TREE` для окна игры (`echo_risk=none`) или `EXCLUDE_TARGET_PROCESS_TREE` по активному аудио-/корневому PID дерева `msedgewebview2.exe` текущего экземпляра Andromeda (`collect_andromeda_webview2_tree`, `IAudioSessionManager2`), логи `WASAPI Process Loopback active` с `excluded_webview2_pids=[...]` и `echo_risk=...` в `[RUST-AUDIO]`, 48 кГц стерео PCM16 -> `system-audio-pcm` |
| `capture.rs` | Перечисление мониторов (`hmonitor`) и окон Windows (`hwnd`, `pid`, с фильтрацией собственного PID `Andromeda`) |
| `diagnostics.rs` | Универсальный «Чёрный ящик v2» (9 слоёв, вкл. `[PERF]`): 15-мин кольцевой буфер, 5с дедупликация `(xN)`, мгновенный 1x стартовый снимок `[APP]` (Windows, `Runtime`, CPU/RAM, драйверы GPU из реестра, `HAGS`, мониторы), прикрепление последнего снапшота `SystemLoadTracker` к каждой записи `ERROR` и немедленный триггер `[PERF]` при `ERROR` / `reset_request_idr`, мониторинг ОЗУ (старт/стоп стрима и раз в 60с), прунинг диска, скраббер секретов, `export_black_box_zip`, изоляция `last_logged_version.txt`, паники Rust |
| `storage.rs` | Атомарная запись (`.tmp` + `sync_all` + `MoveFileExW`): `config.json` (`schemaVersion: 4`, миграция v1.x + `config.json.v1.bak` + карантин `config.json.corrupt`) + `.bak`, `history_<prefix>.json` + `.bak`, `avatars/`, единый путь `%APPDATA%\app.sparta.messenger\crash.log` + panic-hook |
| `clipboard.rs` | Асинхронный (`spawn_blocking`) Win32-буфер (`text_only`, `PNG`, `CF_DIB`/`CF_DIBV5` → BMP, `CF_UNICODETEXT`) и UTF-16 запись с 8 ретраями |
| `overlay.rs` | Ленивое создание `game-overlay` (`WebviewWindowBuilder`, копирование `additional_browser_args` из `"main"`) с защитой гонок через `Mutex` + `AtomicBool` и переиспользованием существующего окна (`show`/`hide` + `enforce_click_through_flags` без `Err`), Win32 `TOPMOST\|TRANSPARENT\|TOOLWINDOW\|NOACTIVATE`, keepalive 2с, HiDPI |
| `incoming_call.rs` | Ленивое плавающее окно `#/incoming-call` поверх всех окон при свёрнутом/неактивном главном окне (копирование `additional_browser_args` из `"main"`) |
| `notifications.rs` | Нативные Windows 10/11 Toast-уведомления через WinRT `ToastNotificationManager` + `XmlDocument` (AUMID `app.sparta.messenger`, без второй иконки трея) + переход в чат по клику `Activated` |
| `tray.rs` | Системный трей ровно на 4 пункта («Открыть Andromeda», «Микрофон», «Наушники», «Выход») + надёжный подъем окна `bring_window_to_foreground` |
| `ptt.rs` | Условные Win32-хуки (`WH_KEYBOARD_LL` только при PTT/хоткеях/захвате, `WH_MOUSE_LL` только при привязке кнопки мыши), глобальные хоткеи `Toggle Mute`/`Toggle Deafen` с модификаторами `Ctrl`/`Alt`/`Shift`, детектор UIPI (`ptt-uipi-warning`) |
| `performance.rs` | `HIGH_PRIORITY_CLASS` + 1мс таймер `timeBeginPeriod(1)` + `SetThreadExecutionState` + `disable_eco_qos_for_process_tree` (старт, `Focused`/сворачивание, каждые 15с в звонке/стриме), `collect_andromeda_webview2_tree` (обход дерева + `NtQueryInformationProcess`), `SystemLoadTracker` (Win32 `CreateToolhelp32Snapshot`/`GetProcessTimes`/`GetProcessMemoryInfo`/`GlobalMemoryStatusEx`/`GetProcessInformation` + PDH `\GPU Engine(*)\Utilization Percentage`): `[PERF]` каждые 10с в звонке/стриме, 30с в простое, мгновенно при `ERROR`/`reset_request_idr`, Топ-5 приложений, авто-алерты `EFFICIENCY_MODE_ACTIVE` / `ANDROMEDA_WEBVIEW2_HIGH_LOAD` / `SYSTEM_RESOURCE_BOTTLENECK` |
| `game_activity.rs` | 3-уровневый детектор игр раз в 10с (Steam VDF/ACF, PE-метаданные, DX/Vulkan/OpenGL; исключён Wallpaper Engine) -> `game-activity-changed` |
| `updater_watch.rs` | Рантайм-сводка `get_build_runtime_info`, безлимитный `resolve_latest_github_release` (`/releases/latest` → `latest.json` → резервный API с логом HTTP 403/429 в `[UPDATER]`), `check_update_nocache`, фоновый наблюдатель с экспоненциальным backoff `25с → 1м → 5м` при офлайне без спама `WARN` |
| `state.rs` | Потокобезопасные атомики рантайма (`in_call`, `streaming`, `muted`, `deafened`, PTT) |

---

## 3. Хранилища и модели данных

| Хранилище | Путь (Windows) | Формат, атомарность и содержимое |
| --- | --- | --- |
| **Конфиг `config.json`** | `%APPDATA%\app.sparta.messenger\config.json` (+ `.bak`) | JSON (`schemaVersion: 4`), отказоустойчивый разбор + миграция v1.x, `deep_merge_json`, `#[serde(default)]`, атомарная запись. Хранит `profile`, `friends[]`, `friendEdges`, `pendingFriendActions`, `audioSettings`, `networkSettings`, `streamConfig`, `streamVolume`, `peerVolumes`, `selfStatus`, `overlaySettings`, `showGameActivity` |
| **История `history_*.json`** | `%APPDATA%\app.sparta.messenger\history_<pubkey16>.json` (+ `.bak`) | JSON (`schemaVersion: 1`), лимиты: `300` сообщений/канал, `200–300` `callLogs`, `1500–2000` `syncedEventIds`, `lastSyncedSec` |
| **Кэш аватаров `avatars/`** | `%APPDATA%\app.sparta.messenger\avatars\avatar_<pk16>.{gif,webp,png,jpg}` | Бинарный кэш до 4 МБ (GIF/WebP до 3 МБ без `<canvas>`, статика `256×256`), выдаётся как `data:` URL |
| **Диагностика `diagnostics/`** | `app_log_dir()/diagnostics/` (+ `d:\sparta\diagnostics\`) | JSONL `session-<UTC>-<pid>.jsonl` (5 файлов / 15 МБ) + `last_logged_version.txt` + 15-мин кольцевой буфер в памяти + экспорт `.txt` / `.zip` на Рабочий стол |
| **WebView `localStorage`** | Быстрый кэш старта (`storeShared.ts`, `blackBox.ts`) | Ключи: `sparta:{profile:v2, friends:v2, friendEdges:v1, pendingFriendActions:v1, audio:v1, network:v2, stream:v2, streamVolume:v1, peerVolumes:v1, selfStatus:v1, overlay:v1, showGameActivity:v1, presenceLastSeen:v1, diag:last_logged_version}` |

### 3.1. Структуры ключевых сущностей (`types/app.ts`, `types/signaling.ts`)
- `UserProfile`: `{ userId ("Ник#0000"), nickname, avatarColor, avatarUrl?, about?, nostrSecretKeyHex, nostrPubkey, createdAt }`
- `FriendEntry`: `{ userId, nickname, avatarColor, avatarUrl?, about?, currentGame?, nostrPubkey?, status ("offline"|"online"|"in_call"|"dnd"), roomId, roomParticipantCount?, roomParticipantIds?, known, lastSeenAt, volume (0..200) }`
- `AudioSettings`: `{ inputDeviceId, outputDeviceId, opusBitrateKbps (64|96|128), noiseSuppression, echoCancellation, autoGainControl, noiseGateEnabled, noiseGateThresholdDb (-58), pttEnabled, pttVkCode, pttKeyLabel, pttReleaseDelayMs, muteHotkeyVk, muteHotkeyMods, muteHotkeyLabel, deafenHotkeyVk, deafenHotkeyMods, deafenHotkeyLabel, uiSoundsVolume (100), uiSoundsMuted }`
- `NetworkSettings`: `{ relays[6], turnEnabled (true), turnUrls, turnUsername, turnCredential }`
- `StreamQualityConfig`: `{ resolution ("native"|"1080p"|"2k"|"4k"|"720p"), fps (30|60), bitrateMbps (2..20, default 20), encoder ("auto"|"nvenc"|"amf"|"qsv"|"software"), includeAudio, sourceKind?, sourceId?, sourceName?, hwnd?, hmonitor?, targetPid?, sourceWidth?, sourceHeight? }`
- `OverlaySettings`: `{ enabled, corner, offsetX (8..64), offsetY (8..64), displayMode ("all"|"speaking"), scale, scalePercent (80..130), opacity (0..100) }`
- `ChatMessage`: `{ id, channelKey ("call"|friendUserId), senderId, senderName, senderColor, senderAvatarUrl?, text, timestamp, attachment?: { fileId, name, mimeType, size, url?, progress, status }, callLog?: { direction, outcome, durationSec } }`

---

## 4. Сетевые протоколы, WebRTC и Tauri IPC

### 4.1. Nostr Event Kinds и 6 публичных релеев
**Релеи (`DEFAULT_NOSTR_RELAYS`):** `wss://nostr.mom`, `wss://nos.lol`, `wss://relay.angor.io`, `wss://relay.nostr.net`, `wss://nostr.bitcoiner.social`, `wss://offchain.pub` (Web Worker keep-alive 20с, ping-зонд 12с / zombie 65с, мгновенный реконнект при `online`/`visibilitychange`).

| Kind | Шифрование / Теги | Назначение |
| --- | --- | --- |
| **`0`** | Открытый JSON + `["t","andromeda-id:<lower>"]` | Профиль (`name`, `display_name`, `picture`, `about`, `andromeda_id`, `andromeda_color`) |
| **`3`** | Открытый | Список контактов (`p`-теги друзей) |
| **`30000`** | `["d", "andromeda-friends"]` | Резервная копия друзей с метаданными (`userId`, `nickname`, `avatarColor`, `nostrPubkey`) |
| **`30078`** | NIP-78 (`andromeda-directory-v1` / NIP-44 `andromeda-fr-v1:<peerPk>`) | Каталог позывных без регистра + постоянные парные рёбра заявок в друзья (`request`/`accept`/`reject`/`cancel`/`unfriend`, Lamport CRDT) |
| **`4444`** | Self **NIP-44 v2**, `["t", "andromeda-history-v1"]` | Резервная синхронизация истории чатов и `call_log`, `since`, расшифровка 6/тик + батч 60мс |
| **`24242`** | Эфемерный **NIP-44 v2** / `enc: id` | WebRTC (`rtc_offer`, `rtc_answer`, `rtc_ice_batch`, `dm_peer_request`), постоянные комнаты и звонки (`call_invite` 4с / TTL 30с, `call_accept/reject/cancel`, `room_join`, `room_leave`, `room_sync`, `room_ping`/`room_pong` 20с, `room_closed`, `room_full`, `media_state_update`), ЛС (`chat_notify`), `presence` (маяк 18с, оффлайн 110с + 15с grace, `roomParticipantCount`/`roomParticipantIds`, `presence_ping`/`pong` + `currentGame`), `friend_action`, `andromeda-app-update`, Blossom auth |
| **`27235`** | NIP-98 HTTP Auth | Авторизация загрузки аватаров на резервные медиа-серверы (`nostr.build`, `cdn.satellite.earth`) |

### 4.2. WebRTC Full-Mesh, Нативный видеоканал и DataChannel
- **Топология:** Full-Mesh до **6 участников** (`MAX_ROOM_PARTICIPANTS = 6`) + параллельные DM-соединения по ключу `peerKey(peerId)`; по умолчанию всегда `iceTransportPolicy: "all"` (прямой P2P с полным битрейтом), 8.5с таймаут или первый `ice_failed` -> автоматический по-пировый переход на TURN `relay` (`WEBRTC_CALL_TURN_FALLBACK` / `WEBRTC_DM_TURN_FALLBACK`) с in-memory памятью `sessionTurnPreferred` (сбрасывается при `WEBRTC_NETWORK_CHANGE`/`online`).
- **STUN/TURN:** публичные STUN + вшитый **Metered TURN** (`turnEnabled: true` в `types/app.ts`, НЕ удалять); ручной Force TURN Relay убран из UI, `forceRelay` принудительно сбрасывается в `false`.
- **Согласование:** Perfect Negotiation (`isPolite` + `rollback`), `earlyIceCandidates`, разделённый `ICE Restart` между `dm` и `call`, sticky `online` recovery.
- **Голос и звук стрима:** выделенный `voiceSender` (Opus 48 кГц, 10ms, `64/96/128 kbps`, `useinbandfec=1;usedtx=1`, `priority: high`) + отдельный `sendonly` `screenAudioSender` (WASAPI Process Loopback стерео Opus 192 kbps).
- **Нативный видеоканал (`sparta-native-video`):** упорядоченный `RTCDataChannel`, 24B заголовок `AVCH` + 15 КБ чанки Annex-B H.264 + обратный сигнал `ANDR_IDR`, GOP-aware сброс дельт при `bufferedAmount > 2.5 МБ` и полный сброс GOP с запросом IDR (`force_native_stream_keyframe`) при `> 4.5 МБ`, обратная связь ABR в Rust каждые 2 сек.
- **Чат/файлы (`sparta-call-data` / `sparta-dm-data`):** JSON (`chat_text`, `file_meta`, `file_done`, `stream_meta`) + бинарные фреймы `[36B UUID][4B chunkIndex BE][<=16KB payload]`, лимит 256 МБ, HWM 1 МБ / LWM 256 КБ.

### 4.3. Перечень Tauri IPC-команд (45 команд в `lib.rs`) и событий Rust -> JS

| Категория | Tauri IPC-команды (`#[tauri::command]`) |
| --- | --- |
| **Нативный стрим (Rust)** | `start_native_screen_stream`, `stop_native_screen_stream`, `update_native_stream_config`, `update_native_stream_network_feedback`, `force_native_stream_keyframe`, `list_available_video_encoders` |
| **Звонок, PTT, захват, аудио** | `set_ptt_config`, `start_ptt_key_capture`, `cancel_ptt_key_capture`, `update_call_runtime_state`, `set_screen_share_priority`, `list_capture_sources`, `start_system_audio_loopback`, `stop_system_audio_loopback`, `get_process_memory_mb`, `optimize_memory`, `get_current_game` |
| **Окна, оверлей, буфер, ссылки** | `focus_main_window`, `is_main_window_foreground`, `configure_game_overlay`, `set_game_overlay_visible`, `emit_game_overlay_state`, `set_incoming_call_window_visible`, `emit_incoming_call_state`, `show_system_notification`, `check_desktop_clipboard`, `read_desktop_clipboard`, `write_desktop_clipboard_text`, `open_external_url` |
| **Постоянное хранилище** | `save_persistent_avatar`, `load_persistent_avatar`, `clear_persistent_avatar`, `load_persistent_app_config`, `save_persistent_app_config`, `load_persistent_history`, `save_persistent_history` |
| **Чёрный ящик v2 и OTA** | `get_hardware_profile`, `get_build_runtime_info`, `check_update_nocache`, `resolve_latest_github_release`, `append_black_box_log`, `get_black_box_report`, `export_black_box_txt`, `export_black_box_zip`, `report_webview2_perf_metrics`, `set_perf_badge_enabled` |
| **События Rust -> JS** | `ptt-state`, `ptt-key-captured`, `tray-action`, `main-window-visibility`, `game-overlay-state`, `game-overlay-monitor-metrics`, `game-overlay-ready`, `incoming-call-state`, `incoming-call-ready`, `incoming-call-action`, `notification-open-chat`, `system-audio-pcm`, `game-activity-changed`, `app:update_available`, `app-perf-stats` |

### 4.4. Бинарные протоколы нативного стриминга (`ANDV` и `AVCH`)

#### Поток Rust → Frontend (`Tauri Channel<InvokeResponseBody::Raw>`, заголовок `ANDV` — 32 байта)
| Смещение | Размер | Тип (LE) | Поле | Описание |
| --- | --- | --- | --- | --- |
| `0..4` | 4 B | ASCII | `magic` | Константа `"ANDV"` (`0x41 0x4E 0x44 0x56`) |
| `4..6` | 2 B | `u16` | `width` | Фактическая чётная ширина закодированного кадра (px) |
| `6..8` | 2 B | `u16` | `height` | Фактическая чётная высота закодированного кадра (px) |
| `8..12` | 4 B | `u32` | `seq` | Монотонный порядковый номер видеокадра |
| `12..20` | 8 B | `u64` | `ts_us` | Временная метка захвата в микросекундах |
| `20` | 1 B | `u8` | `flags` | Бит `0` (`0x01`): `1` = IDR keyframe (с префиксом SPS/PPS), `0` = delta |
| `21` | 1 B | `u8` | `encoder_id` | `1`=NVENC, `2`=AMF, `3`=QSV, `4`=Software H.264 MFT |
| `22` | 1 B | `u8` | `capture_id` | `1`=WGC Window, `2`=WGC Monitor, `3`=DXGI Desktop Duplication |
| `23` | 1 B | `u8` | `reserved` | Зарезервировано (`0`) |
| `24..28` | 4 B | `u32` | `bitrate_kbps` | Текущий целевой битрейт адаптивного энкодера (кбит/с) |
| `28..32` | 4 B | `u32` | `dropped_frames` | Накопленный счётчик сброшенных кадров за сессию |
| `32..N` | `N-32` | bytes | `payload` | Сырой Annex-B H.264 bitstream (start-codes `00 00 00 01`) |

#### Поток Peer → Peer (`RTCDataChannel "sparta-native-video"`, заголовок `AVCH` — 24 байта)
| Смещение | Размер | Тип (LE) | Поле | Описание |
| --- | --- | --- | --- | --- |
| `0..4` | 4 B | ASCII | `magic` | Константа `"AVCH"` (`0x41 0x56 0x43 0x48`) |
| `4..8` | 4 B | `u32` | `frameId` | Идентификатор кадра на канале (`seq`) |
| `8..10` | 2 B | `u16` | `chunkIndex` | Индекс фрагмента (`0 .. chunkCount - 1`), чанк до 15 КБ |
| `10..12` | 2 B | `u16` | `chunkCount` | Общее число фрагментов данного кадра |
| `12..14` | 2 B | `u16` | `width` | Ширина кадра для реконфигурации WebCodecs `VideoDecoder` |
| `14..16` | 2 B | `u16` | `height` | Высота кадра |
| `16` | 1 B | `u8` | `flags` | Бит `0` (`0x01`): ключевой кадр IDR |
| `17` | 1 B | `u8` | `encoderId` | Идентификатор энкодера отправителя для бейджа в `StreamPlayer` |
| `18..20` | 2 B | `u16` | `reserved` | Зарезервировано (`0`) |
| `20..24` | 4 B | `u32` | `timestampMs` | Метка времени кадра (мс) |
| `24..M` | `<=15360` | bytes | `chunk` | Фрагмент Annex-B H.264 |

### 4.5. Схема слоёв «Чёрного ящика v2» (`diagnostics.rs` + `blackBox.ts`)

| Тег слоя | Источники | Фиксируемые события и инварианты |
| --- | --- | --- |
| **`[APP]`** | `diagnostics.rs`, `blackBox.ts`, `ErrorBoundary.tsx`, `clipboardService.ts`, `overlay.rs`, `incoming_call.rs`, `tray.rs`, `game_activity.rs`, `lib.rs` | Мгновенный стартовый снимок (версия `5.0.0`, Windows, `Runtime`, CPU, RAM, драйверы GPU, `HAGS`, мониторы с Гц/DPI; WASAPI лениво при экспорте), `Memory: app/webview2/total`, `UI_LAG` (`longtask >= 250мс`, 1/5с), `ErrorBoundary`, `window.onerror`/`unhandledrejection`, паники Rust, системные предупреждения, IPC и буфер обмена |
| **`[UPDATER]`** | `updater_watch.rs`, `updaterService.ts`, `settingsUiSlice.ts` | Старт/результат проверки обновлений, HTTP-статусы (`403`/`429`), скачивание, установка; backoff `25с→1м→5м` без спама `WARN` при офлайне |
| **`[VOICE]`** | `audioEngine.ts`, `voiceAudioSlice.ts`, `callWebRtcSlice.ts`, `meshManager.ts`, `blackBox.ts` | Звонки, микрофон/вывод, RNNoise AI, `devicechange` + backoff-восстановление (`400→1000→2000мс`) с fallback на default, `MIC_CAPTURE_ERROR`/`REMOTE_VAD_ATTACH_ERROR`/`settings_toggle_ptt_capture`, `MIC_AUTO_RECOVERY` (`WARN`), 15с статистика голоса |
| **`[NOSTR]`** | `nostrSignaling.ts` | Подключение к 6 уникальным релеям со ступенчатым стартом (`100 мс`) и `latencyMs`, обрывы сокетов с `CloseEvent.code`/`reason`, таймауты и переподключения |
| **`[FRIENDS]`** | `friendsPresenceSlice.ts`, `chatHistorySlice.ts` | Поиск по позывному (`Ник#цифры`), заявки, офлайн-очередь, доставка ЛС (`p2p`/`nostr`/`queued` без текста сообщений!), `PRESENCE_MISMATCH` (подавляется первые 5с после старта) |
| **`[RUST-CAPTURE]`** | `native_stream.rs`, `nativeStreamBridge.ts`, `screenStreamSlice.ts` | Метод захвата (`WGC_WINDOW`/`WGC_MONITOR`/`DXGI_DD`), фолбэки, авто-кап разрешения AMF/1080p, шаги ABR (только при `new != old`, потолок TURN `4500 kbps`, буфер `450 КБ`), дедуплицированные `Encode error` и IDR, 5с срезы FPS/битрейта/`dropped_frames`/`overload_skips`/`convert_ms`/`encode_ms` |
| **`[RUST-AUDIO]`** | `system_audio.rs`, `screenCapture.ts` | Привязка WASAPI Process Loopback (`process_loopback_include` / `process_loopback_exclude_self`, `excluded_webview2_pids=[...]`, `echo_risk=...`) |
| **`[WEBRTC-NET]`** | `meshManager.ts`, `screenCapture.ts`, `nativeStreamBridge.ts` | Тип ICE-маршрута, авто-восстановления ICE/TURN как `WARN`, ошибки `dc.send`/`onclose`/`onerror`, 5с срезы отправки (`rttMs`, `jitterMs`, дельта `packet_loss`, `outboundKbps`), TX backpressure, 5с срезы `Native video rx` + `[NATIVE-RENDER]`, мягкий пропуск дельт (`>=10`) и критический `reset()`+IDR (`>32` > 1с, cooldown 5с) |
| **`[PERF]`** | `performance.rs`, `diagnostics.rs`, `blackBox.ts` | Сквозной системный мониторинг нагрузки (10с звонок/стрим, 30с простой, мгновенно при `ERROR`/`reset_request_idr`): `sys_cpu_pct`, `sys_gpu_pct` (PDH), `sys_ram`, Andromeda + `msedgewebview2.exe` (вкл. GPU-подпроцесс), `eco_qos`, Топ-5 приложений, авто-алерты `EFFICIENCY_MODE_ACTIVE` / `ANDROMEDA_WEBVIEW2_HIGH_LOAD` / `SYSTEM_RESOURCE_BOTTLENECK`; прикрепление снапшота к каждой `ERROR` |

### 4.6. Конфигурация сборки и capabilities

| Файл | Критические настройки |
| --- | --- |
| `tauri.conf.json` | Версия `5.0.0`, одно статическое окно `"main"` (`1240×780`, `decorations: false`, `additionalBrowserArgs` GPU/anti-throttling), `targets: ["nsis"]` (`compression: "lzma"`, `downloadBootstrapper`), `createUpdaterArtifacts: true`, `plugins.updater.pubkey` + `latest.json` |
| `capabilities/default.json` | `platforms: ["windows"]`, `windows: ["main"]`, права `core:window:*`, `core:tray:default`, `updater:default`, `process:default` (вторичные окна `game-overlay` и `incoming-call` в отдельном `capabilities/secondary.json` только с `core:event:default`) |
| `Cargo.toml` (`[profile.release]`) | `panic = "abort"`, `codegen-units = 1`, `lto = "fat"`, `opt-level = 3`, `strip = true`, `crate-type = ["rlib"]` |
| `.github/workflows/release.yml` | Исключительно `build-windows` + `publish-release` (строго 2 ассета: `Andromeda-v5.0.0-setup.exe` + `latest.json` с `windows-x86_64`), русские релиз-ноты без жаргона |

---

## 5. Реестр реализованных фич по подсистемам

| Подсистема | Реализованный функционал |
| --- | --- |
| **Голос и DSP** | Комнаты до 6 чел., Opus 48 кГц (64/96/128 kbps FEC+DTX), локальный **RNNoise AI** (`AudioWorklet`, браузерный NS всегда OFF), HPF 80 Hz + Noise Gate `-58 dB` + компрессор, 7с тест микрофона (`MicTestCard`), VAD, громкость `0–200%`, keepalive 20 Гц + watchdog 1с (`startBackgroundInterval`), стабилизированное восстановление при `devicechange` (`400→1000→2000мс` + `enumerateDevices` fallback), Win32 PTT поверх игр |
| **Нативный стрим (Rust)** | Захват окна игры или монитора (WGC + DXGI Desktop Duplication + дедлайн 16.67 мс + пропуск следующего слота при `convert+encode > 20 мс`), `D3D11 VideoProcessor` BGRA→NV12 **BT.709 Full Range (0–255)** с авто-ограничением `<= 1920x1080` для AMD AMF и источников `> 1080p` (если не форсирован 2K на P2P без нагрузки), H.264 **High Profile** MFT (NVENC/AMF/QSV/Software, VBV `0.5с`, Quality 90, LowLatency, GOP 120, 0 B-кадров), ABR (EMA `rtt`, `ABR_BUFFERED_CONGESTED_BYTES = 450 КБ`, 6с интервал роста после backpressure, `2–20 Мбит/с` P2P / `<= 4.5 Мбит/с` TURN / деление бюджета на `viewer_count >= 2`), WASAPI Process Loopback с исключением дерева `msedgewebview2.exe`, WebCodecs `prefer-hardware` (`dpr = 1`, `imageSmoothingQuality = 'low'`, FIFO `frameQueue` до `5`, двухступенчатый контроль очереди `>= 10` soft-drop / `> 32` > 1с `reset()`+IDR с cooldown `>= 5с`, полное закрытие `VideoFrame`/`decoder.close()`), 15 FPS `local-preview`, авто-стоп при уходе последнего собеседника, плеер с телеметрией и PiP |
| **P2P-чат и файлы** | Чат звонка + DM без серверов, Optimistic UI, прогрев DM DataChannel, гибридная доставка (DataChannel / NIP-44 с дедупликацией по `msgId`), скриншоты `Ctrl+V` (Win32 `CF_DIB`), файлы до 256 МБ, оконный рендер, кликабельные URL (`ShellExecuteW`), portal-меню поля ввода (3 пункта) |
| **Друзья и профиль** | Взаимные заявки (2 вкладки на всю ширину: `Друзья` / `Заявки` со счётчиком входящих и кнопками «Принять» / «Отклонить`, Lamport CRDT, офлайн-очередь), умный поиск без «призраков», статусы (`В сети`/`Не беспокоить`/`Невидимый`), живые GIF/WebP-аватарки (Blossom/NIP-96 + локальный кэш), SAO-бейджи, 3-уровневый детектор ПК-игр, ключ восстановления `nsec` с показом/копированием |
| **Windows Shell и Оверлей** | Кастомный `TitleBar`, системный трей (4 пункта), `SingleInstance`, потокобезопасное ленивое окно `#/overlay` (HiDPI click-through без гонок пересоздания) и `#/incoming-call`, Win32 Toast-уведомления, `HIGH_PRIORITY_CLASS` + 1мс таймер + постоянная анти-EcoQoS защита (старт, `Focused`/сворачивание, каждые 15с в звонке/стриме), оптимизация ОЗУ |
| **Чёрный ящик v2 и OTA** | 9 слоёв (`[APP]`, `[UPDATER]`, `[VOICE]`, `[NOSTR]`, `[FRIENDS]`, `[RUST-CAPTURE]`, `[RUST-AUDIO]`, `[WEBRTC-NET]`, `[PERF]`), 15-мин буфер, 5с дедупликация `(xN)`, мгновенный стартовый снимок, `SystemLoadTracker` (CPU/GPU PDH/RAM/EcoQoS/Топ-5, прикрепление к `ERROR`, авто-алерты узких мест), `UI_LAG`, скраббинг секретов, кнопка **«Выгрузить архив (.zip)»**; безлимитный Windows OTA с backoff `25с→1м→5м` |

---

## 6. Критические инварианты и запреты

1. **Платформа:** проект навсегда **100% Windows Desktop**. Запрещены любые сборки/конфиги/упоминания иных платформ и браузерного захвата экрана.
2. **Геометрия UI:** заголовок `«Andromeda готова к звонкам»` в `CallStage.tsx` неизменен; единственная шестерёнка настроек — в `Sidebar.tsx`; `ControlDock` не монтируется вне звонка (`activeRoomId === null`); трей строго 4 пункта.
3. **Окна `tauri.conf.json`:** в статическом `"windows"` ТОЛЬКО `"main"`; `"game-overlay"` и `"incoming-call"` создаются строго лениво в Rust.
4. **Идентификатор, OTA и TURN:** никогда не менять `identifier: "app.sparta.messenger"`, `pubkey`, URL `latest.json` и вшитые креденшелы Metered TURN (`turnEnabled: true`).
5. **Звук:** `noiseSuppression: false` в `getUserMedia` всегда (работает только RNNoise AI); WASAPI Process Loopback всегда исключает PID `Andromeda`.
6. **Безопасность Rust и секреты:** ноль `.unwrap()` / `.expect()` в `client/src-tauri/src/` (строгий `cargo clippy`); приватный `nsec` никогда не попадает в логи, отчёты, сетевые пакеты и не показывается в QR без подтверждения пользователя.
7. **Релизные заметки и `README.md`:** в `.github/workflows/release.yml` писать простым человеческим русским языком без обратных кавычек, имён файлов и технического жаргона; строго 2 ассета (`Andromeda-vX.Y.Z-setup.exe` + `latest.json`). `README.md` предназначен исключительно для конечных пользователей на живом русском языке без версий/технических терминов и запрещён к изменению при выпуске патчей и смене версий.

---

## 7. Матрица автопроверок и E2E-покрытие (`client/tests/`)

### 7.1. Сценарии Playwright E2E (100% Windows Desktop, `>= 1280×800`)
| Скрипт | Проверяемые подсистемы и контракты |
| --- | --- |
| `tests/e2e-stress.mjs` | Полный цикл звонка 2 клиентов WebRTC P2P, голос и `getStats()`, чат комнаты/DM, передача файлов DataChannel, сетевые сбои (Chaos/offline/ICE restart), проверка геометрии UI («Andromeda готова к звонкам», 1 шестерёнка, скрытый `ControlDock`), нативный стрим через `__ANDROMEDA_NATIVE_STREAM_TEST_HARNESS__` (строгая проверка 0 вызовов браузерного захвата), генератор QR-кода ключа (`npub` сразу + `nsec` заблокирован без чекбокса подтверждения), Универсальный «Чёрный ящик v2» (все 8 тегов, 5с дедупликация `(xN)`, скраббинг `nsec1...`, копирование отчёта) |
| `tests/e2e-friends-and-updater.mjs` | Умный поиск по позывному (`Ник#цифры`, без регистра, блокировка «призраков»), отправка/приём/отклонение/отмена/удаление друзей, автоподтверждение встречных заявок, офлайн-очередь, проверка автообновлений Windows Desktop без лимитов GitHub API (редирект `/releases/latest` -> `latest.json`, отсутствие HTTP 403) |
| `tests/e2e-persistent-rooms.mjs` | Постоянные комнаты до 6 чел.: локальный `leave-room` без закрытия комнаты, единая кнопка «Подключиться», чистое переподключение (`RTCPeerConnection`), очистка ghost-сессий, heartbeat `room_ping`/`room_pong` + сетевой обрыв, отмена и срабатывание 3-мин solo timeout («Разговор завершён, так как в комнате никого не осталось»), 6 событий Чёрного ящика |

### 7.2. Обязательные команды проверки перед релизом
1. **Глобальный аудит репозитория:** 0 вхождений удалённых платформ и устаревшего WebView-захвата (исключая `AGENTS.md`, `.cursorrules`, артефакты сборки и lock-файлы).
2. **Фронтенд (TypeScript + Vite):** `cd client && npm run build` (`tsc --noEmit && vite build`) — строго 0 ошибок.
3. **Rust Clippy (строгий режим):** `cargo clippy --manifest-path client/src-tauri/Cargo.toml --all-targets -- -W clippy::unwrap_used -W clippy::expect_used -D warnings` — строго 0 предупреждений и 0 ошибок.
4. **Rust Release Build:** `cargo build --manifest-path client/src-tauri/Cargo.toml --release` — чистая релизная сборка Windows x64.
5. **E2E-тесты Playwright:** `node client/tests/e2e-stress.mjs` и `node client/tests/e2e-friends-and-updater.mjs` — 100% PASS.
6. **Неприкосновенность правил:** `git diff -- AGENTS.md .cursorrules` обязан быть пустым; объём `AI_CONTEXT.md` удерживается строго в пределах **300–400 строк**.
