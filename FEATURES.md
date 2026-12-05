# ANDROMEDA — Полный технический паспорт и живая карта функций (`FEATURES.md`)

> **ОБЯЗАТЕЛЬНЫЙ ДОКУМЕНТ ДЛЯ КАЖДОЙ СЕССИИ РАЗРАБОТКИ.**
> Перед планированием или написанием нового кода изучите этот паспорт, чтобы не дублировать работающие возможности и не нарушить технические инварианты.
> Перед каждым релизом обновляйте этот документ в соответствии с реальным состоянием кодовой базы.
> **Актуальная версия:** `v4.1.0` (**100% Windows Desktop x64**, репозиторий `Amigos8888/Andromeda`, локальный путь `d:\sparta\`).

---

## 1. Технологический стек и ядро

### 1.1. Оболочка, рантайм и сборка
| Слой | Технология | Фактическая версия в проекте | Назначение |
| --- | --- | --- | --- |
| Десктопный каркас | **Tauri v2** (`tauri`, `@tauri-apps/api`, `@tauri-apps/cli`) | `2.13.0` | Нативная оболочка Windows (WebView2), IPC-команды, бинарные каналы `Channel`, сборка NSIS |
| Бэкенд / Нативное ядро | **Rust** (`edition = "2021"`, `rustc` / `cargo`) | `1.100.1` | Нативный стриминг (WGC/DXGI + Media Foundation H.264 + WASAPI Process Loopback), «Чёрный ящик v2», хранилище `AppData`, игровой оверлей, Win32 PTT, системный трей, детектор игр, приоритет/ОЗУ |
| Фронтенд UI | **React** (`react`, `react-dom`) | `18.3.1` | Десктопный интерфейс Windows (`>= 960×620`) |
| Язык и сборщик | **TypeScript** / **Vite** (`@vitejs/plugin-react`) | `5.9.3` / `6.4.6` (`4.7.0`) | Строгая типизация (`strict`, `noUnusedLocals`), code-splitting (`React.lazy` + `Suspense` + `manualChunks`), `esbuild` минификация без sourcemaps, сборка `AudioWorklet` |
| Стилизация | **Tailwind CSS** / **PostCSS** / **Autoprefixer** | `3.4.19` / `8.5.34` / `10.4.20` | Тёмная минималистичная тема, десктопная геометрия |
| Состояние | **Zustand** | `5.1.0` | Модульный реактивный стор: единая точка входа `client/src/store/useAppStore.ts` + 7 логических слайсов в `client/src/store/slices/` |

### 1.2. Ключевые библиотеки фронтенда (`client/package.json`)
- **`nostr-tools` `2.26.1`** — ключи `secp256k1`, подпись/проверка событий (`pure`), кодирование `nsec`/`npub` (`nip19`), E2E-шифрование **NIP-44 v2** (`nip44`).
- **`@shiguredo/rnnoise-wasm` `2025.1.5`** — локальное нейросетевое шумоподавление RNNoise в `AudioWorklet` без внешних серверов.
- **`lucide-react` `0.475.0`** — векторные иконки интерфейса.
- **`@tauri-apps/plugin-updater` `2.14.1`** и **`@tauri-apps/plugin-process` `2.4.0`** — проверка, криптопроверка (minisign), скачивание и перезапуск OTA-обновлений на Windows.

### 1.3. Ключевые крейты Rust (`client/src-tauri/Cargo.toml`)
- **Ядро и плагины:** `tauri 2.13.0` (`tray-icon`, `image-png`), `serde 1.0.229`, `serde_json 1.0.154`, `tauri-plugin-single-instance 2.5.5`, `tauri-plugin-updater 2.14.1`, `tauri-plugin-process 2.4.0`, `rustls 0.23.46` (`ring` провайдер инициализируется на старте), `reqwest 0.13.5` (`json`, `rustls-no-provider`).
- **Windows API (нативный стриминг и звук):**
  - `windows 0.62` + `windows-core 0.62` — WinRT `Windows.Graphics.Capture`, `Direct3D11`, `DXGI Desktop Duplication`, `MediaFoundation` (аппаратные MFT H.264 NVENC/AMF/QSV + Software fallback, `ICodecAPI`), `WASAPI Process Loopback` (`ActivateAudioInterfaceAsync`, `AUDIOCLIENT_ACTIVATION_PARAMS`), `PropertiesSystem`.
  - `windows-sys 0.59.0` — Win32 UI, `Dwm`, `Gdi`, `Clipboard`, `ProcessStatus`, `Threading`, `Shell`, `WindowsAndMessaging`.
- **Release-профиль:** `panic = "abort"`, `codegen-units = 1`, `lto = "fat"`, `opt-level = 3`, `strip = true`, `crate-type = ["rlib"]`.
- **Безопасность Rust:** строгий запрет `.unwrap()` / `.expect()` во всём `client/src-tauri/src/` (`cargo clippy --all-targets -- -W clippy::unwrap_used -W clippy::expect_used -D warnings`).

---

## 2. Сетевые протоколы и криптография

### 2.1. Бессерверный сигналинг Nostr и шифрование NIP-44 v2
- **Архитектура:** полностью бессерверная; все сигналы, профили, заявки и контакты идут через **6 публичных релеев Nostr**:
  1. `wss://nostr.mom`
  2. `wss://nos.lol`
  3. `wss://relay.angor.io`
  4. `wss://relay.nostr.net`
  5. `wss://nostr.bitcoiner.social`
  6. `wss://offchain.pub`
- **Идентификация и шифрование:** ключи `secp256k1` (`nsec1...` / `npub1...` / 64-hex `pubkey`), конвертное шифрование **NIP-44 v2** (`nostr-tools/nip44`) с кэшем `conversationKey` и обязательной проверкой подписи `verifyEvent()`.
- **Event Kinds:**
  - `kind: 0` — профиль пользователя (`name`, `display_name`, `picture`, `about`, `andromeda_id`, `andromeda_color`) + тег `["t", "andromeda-id:<lower>"]`.
  - `kind: 3` + `kind: 30000` (`["d", "andromeda-friends"]`) — резервная копия контактов при восстановлении аккаунта.
  - `kind: 30078` (NIP-78) — каталог профилей `andromeda-directory-v1` (умный поиск без регистра, блокировка «призраков») + постоянные парные рёбра заявок в друзья `andromeda-fr-v1:<peerPk>` (Lamport CRDT: `request`/`accept`/`reject`/`cancel`/`unfriend`).
  - `kind: 4444` (`["t", "andromeda-history-v1"]`) — зашифрованная резервная история чатов и журнала звонков на собственный ключ.
  - `kind: 24242` — эфемерный транспорт: WebRTC-сигналинг (`rtc_offer`, `rtc_answer`, `rtc_ice_batch`, `dm_peer_request`), звонки и постоянные комнаты (`call_invite` с 4с ретрансляцией / TTL 30с, `call_accept`, `call_reject`, `call_cancel`, `room_join`, `room_leave`, `room_sync`, `room_ping`, `room_pong`, `room_closed`, `room_full`, `media_state_update`), уведомления ЛС (`chat_notify`), онлайн-статусы (`presence_ping`, `presence_probe`, `presence_pong`, `roomParticipantCount`/`roomParticipantIds`, текущая ПК-игра `currentGame`), канал мгновенных обновлений `andromeda-app-update`, Blossom auth.
  - `kind: 27235` — NIP-98 HTTP-авторизация для резервных серверов аватаров.
- **Мгновенный реконнект и keep-alive (`nostrSignaling.ts`):**
  - Дедупликация списка релеев по нормализованному URL и ступенчатое открытие сокетов (`100 мс` шаг на старте, `90 мс` при resume) для исключения стартового `UI_LAG`; Web Worker keep-alive каждые `20 сек` (`backgroundTimer.ts`), двухфазный ping-зонд (`12 сек`) и порог зомби-сокета `65 сек`; логирование подключений, обрывов и попыток переподключения в `[NOSTR]`.

### 2.2. WebRTC Full-Mesh, STUN/TURN и DataChannel
- **Топология:** Full-Mesh до **6 участников** (`MAX_ROOM_PARTICIPANTS = 6`) + параллельные DM-соединения по каноническому ключу `peerKey(peerId)`.
- **NAT Traversal:** публичные STUN-серверы + вшитый резервный **Metered TURN** (`turnEnabled: true` в `types/app.ts`) со 100% автоматическим по-пировым переключением на TURN Relay (`iceTransportPolicy: "relay"`) при таймауте ICE 8.5с или первом `ice_failed` (`WEBRTC_CALL_TURN_FALLBACK` / `WEBRTC_DM_TURN_FALLBACK`) и сессионной in-memory памятью `sessionTurnPreferred` (сбрасывается при смене сети `WEBRTC_NETWORK_CHANGE` / `online`); по умолчанию всегда `iceTransportPolicy: "all"` (прямой P2P без потерь битрейта), ручной переключатель Starlink/CGNAT удалён (`forceRelay` всегда сбрасывается в `false`).
- **Каналы передачи данных:**
  - `sparta-call-data` / `sparta-dm-data` (`dataChannel.ts`) — JSON-команды и бинарные чанки файлов по 16 КБ (до 256 МБ, HWM 1 МБ / LWM 256 КБ).
  - `sparta-native-video` (`meshManager.ts`, `nativeStreamBridge.ts`) — выделенный упорядоченный бинарный канал доставки H.264 Annex-B кадров от нативного Rust-энкодера (24-байтовый заголовок `AVCH` + чанки по 15 КБ, GOP-aware backpressure: сброс дельта-кадров при `bufferedAmount > 2.5 МБ` и полный сброс GOP с мгновенным запросом IDR keyframe при `> 4.5 МБ`).

---

## 3. Аудио- и нативный Rust-видеодвижок

### 3.1. Голосовой тракт, Opus и RNNoise AI WASM
- **Кодек:** **Opus** `48 kHz`, `10 ms` ptime, `64 / 96 / 128 kbps`, `useinbandfec=1; usedtx=1`, выделенный `voiceSender` (`priority: "high"`).
- **DSP-конвейер (`audioEngine.ts`, `rnnoiseWorklet.ts`, `MicTestCard.tsx`):**
  - `getUserMedia(noiseSuppression: false)` → `High-Pass 80 Hz` → **`RNNoise AI` (`AudioWorkletNode`, 480 сэмплов @ 48 кГц)** → `Noise Gate (-58 dB)` → `Компрессор (-24 dB, ratio 2.5)`.
  - Браузерный `noiseSuppression` всегда отключён.
- **Устойчивость и телеметрия (`[VOICE]`):**
  - Громкость пиров и стрима `0–200%`, VAD (`track.id` + `getSynchronizationSources`), keepalive 20 Гц, watchdog 1с (`startBackgroundInterval`), отслеживание горячего отключения/переключения гарнитуры в Windows (`devicechange` / `rawTrack.onended`) со стабилизированным автовосстановлением микрофона (экспоненциальный backoff `400 → 1000 → 2000 мс`, проверка `enumerateDevices()` с fallback на системное устройство `deviceId: undefined` при `noiseSuppression: false`), логирование инициации/приёма/завершения звонков и сетевой статистики голоса (RTT, джиттер, потери пакетов).
- **Push-to-Talk (`ptt.rs`, `SettingsModal.tsx`):** нативный Win32-хук клавиатуры и `Mouse4`/`Mouse5` поверх полноэкранных игр; обновлённая карточка **«Режим рации (Push-to-Talk)»** с голубой иконкой клавиатуры, понятной подписью и кастомным тумблером с плавным раскрытием настроек клавиши и задержки отпускания.

### 3.2. Нативный Rust-движок трансляции экрана и игр (`native_stream.rs`, `system_audio.rs`, `nativeStreamBridge.ts`)
- **Полное удаление браузерного захвата:** старый WebView-захват полностью вырезан.
- **Захват экрана/окна (`native_stream.rs`, `capture.rs`):**
  - Выбор конкретного окна игры (`hwnd`, `pid`) или всего монитора (`hmonitor`) в `StreamConfigModal.tsx`.
  - Основной путь — **Windows Graphics Capture (WGC)** (`IGraphicsCaptureItemInterop` + `Direct3D11CaptureFramePool::CreateFreeThreaded`, буфер глубиной 3 кадра для монитора и 2 для окна); для мониторов предусмотрен стартовый и автоматический **runtime-фолбэк на DXGI Desktop Duplication** (`IDXGIOutput1::DuplicateOutput` с кросс-адаптерным поиском монитора на Optimus iGPU+dGPU и автовосстановлением при `DXGI_ERROR_ACCESS_LOST`) только при реальной ошибке захвата WGC или падении общего `actual_fps` (с учётом heartbeat) ниже 20 FPS дольше 3 секунд (при целевых >= 30 FPS); высокоточный дедлайн-таймер `16.67 ms` с анти-слипанием отправки (`last_frame_sent_at`), дублированием кэшированного `nv12_buf` на статике и автоматическим пропуском следующего захвата при `convert_ms + encode_ms > 20 ms` для исключения накопления задержки в `D3D11 VideoProcessor`.
  - Аппаратный **`D3D11 VideoProcessor`** (`ID3D11VideoDevice` / `ID3D11VideoContext1`) для масштабирования и конвертации **BGRA → NV12** в стандарте **BT.709 Full Range (0–255)** (с автоматическим резервом на CPU BT.709 Full Range конвертер) с автоматическим ограничением выходного разрешения до `1920x1080` для AMD AMF и источников выше `1080p` (если пользователь явно не форсировал `2k`/`4k` на незагруженном P2P 1-на-1) под выбранное разрешение (`720p` / `1080p` / `2k` / `4k` / `native`) и частоту (`60` / `30` FPS).
- **Аппаратное кодирование H.264 High с автофолбэком:**
  - Поиск и запуск GPU-энкодера через Windows Media Foundation `MFTEnumEx` (**NVENC** / **AMF** / **QuickSync**, поддержка асинхронных MFT `MF_TRANSFORM_ASYNC_UNLOCK`, совместимо с GTX 1060 и выше), автоматический откат на **Software H.264 MFT** при недоступности аппаратного энкодера.
  - Профиль **`eAVEncH264VProfile_High`** (CABAC + 8x8 transform, безопасный фолбэк на `Main`), цветовые метаданные `BT.709` + `MFNominalRange_0_255` в медиатипах MFT, `ICodecAPI`: CBR + сглаживание пиков VBV (`AVEncCommonMaxBitRate = target_bps`, `AVEncCommonBufferSize = target_bps / 2` на 0.5 сек), `AVEncCommonQuality = 90`, `AVLowLatencyMode = true` + `MF_LOW_LATENCY`, `AVEncMPVGOPSize = 120`, `0` B-кадров, кэширование и подклейка SPS/PPS перед каждым IDR-кадром.
  - **Адаптивный битрейт (ABR):** обратная связь от WebRTC каждые 2 сек (`update_native_stream_network_feedback`) с EMA по `rtt`, учётом `is_relay` (потолок `<= 4_500 kbps` на TURN против `20_000 kbps` на P2P) и числа зрителей `viewer_count` (деление бюджета при `>= 2` зрителях с полом `2_000 kbps`), порогом буфера `ABR_BUFFERED_CONGESTED_BYTES = 450_000` байт, 6-секундной выдержкой после backpressure перед повышением и подавлением пустых логов при `new_bitrate == old_bitrate`.
- **Изолированный звук игры (`system_audio.rs`, `systemAudioBridge.ts`):**
  - **WASAPI Process Loopback** (`ActivateAudioInterfaceAsync` + `AUDIOCLIENT_ACTIVATION_PARAMS`):
    - При захвате окна игры (`target_pid`): режим `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` — захватывается только дерево процесса игры (`echo_risk=none`).
    - При захвате монитора: режим `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` с определением всех PID `msedgewebview2.exe` текущего экземпляра Andromeda (`collect_andromeda_webview2_tree`, `IAudioSessionManager2`) и логированием `excluded_webview2_pids=[...]` и `echo_risk=...` в `[RUST-AUDIO]`.
  - Передача 48 кГц стерео PCM16 через `system-audio-pcm` в `AudioWorklet` и далее в `screenAudioSender` (Opus 192 kbps).
- **Транспорт и декодирование (`nativeStreamBridge.ts`, `StreamPlayer.tsx`):**
  - Бинарная потоковая передача из Rust через Tauri v2 `Channel<InvokeResponseBody>` (32-байтовый заголовок `ANDV` + Annex-B H.264) → чанкирование `AVCH` по `RTCDataChannel` → аппаратный WebCodecs `VideoDecoder` (`prefer-hardware`, явный `colorSpace`: `bt709` + `fullRange: true`) с FIFO джиттер-буфером `frameQueue` глубиной до `5` кадров, аппаратным VSync-циклом `requestAnimationFrame` (`repeated_render > 22 ms`), фиксированным `dpr = 1` и `imageSmoothingQuality = 'low'` для снижения GPU WebView2, обязательным закрытием всех `VideoFrame` и `decoder.close()` в `dispose()`, двухступенчатым контролем очереди (мягкий пропуск `!isKeyframe` при `decodeQueueSize >= 10` без `decoder.reset()`, и критический `decoder.reset()` + `"ANDR_IDR"` только при `decodeQueueSize > 32` дольше `1000 ms` с cooldown `>= 5000 ms`), 5с телеметрией `[NATIVE-RENDER]`, тихим 15 FPS `local-preview` и авто-стопом стрима при выходе последнего собеседника (`peers === 1`).

---

## 4. Пользовательские функции Windows Desktop

### 4.1. Постоянные голосовые комнаты (до 6 чел.), входящие вызовы и игровой оверлей
- **Постоянные комнаты (`features/rooms/persistentRooms.ts`, `callWebRtcSlice.ts`, `meshManager.ts`):** вместимость до **6 участников** (`MAX_ROOM_PARTICIPANTS = 6`). Комната создаётся при входе первого участника и остаётся активной, пока в ней есть хотя бы 1 человек (независимо от того, вышли остальные, закрыли окно или потеряли сеть).
- **Единая кнопка «Подключиться» (`CallStage.tsx`, `Sidebar.tsx`, `FriendProfileModal.tsx`):** пока комната активна и в ней `< 6` участников, для пользователей вне комнаты отображается только одна кнопка **«Подключиться»** (`joinRoom`), без лишних кнопок вроде «Вернуться в разговор». При каждом подключении создаётся полностью новый `RTCPeerConnection` с актуальными ICE/TURN Metered и заново захватываются потоки (с защитой от гонок и утечек в `native_stream.rs`, `nativeStreamBridge.ts`, `systemAudioBridge.ts`).
- **Локальный выход, 3-минутный таймаут одиночества и 20с Heartbeat:** красная трубка («Выйти») выполняет только локальный выход (`room_leave`), освобождая микрофон, WASAPI и `native_stream.rs`, не закрывая комнату для остальных. Как только в комнате остаётся ровно 1 участник, запускается 180-секундный таймер (отменяется при входе 2-го участника; при истечении закрывает комнату с причиной `solo_timeout` и уведомлением «Разговор завершён, так как в комнате никого не осталось»). При `0` участников комната и таймеры удаляются мгновенно. Heartbeat `room_ping`/`room_pong` каждые 20 сек выявляет сетевые обрывы и очищает зависшие ghost-сессии (`replaceCallPeerFresh`). События `room_created`, `user_left`, `solo_timer_started`, `solo_timer_cancelled`, `user_rejoined`, `room_closed_solo_timeout` пишутся в «Чёрный ящик v2».
- Заголовок `«Andromeda готова к звонкам»` в `CallStage.tsx` зафиксирован; `ControlDock` отсутствует в DOM вне звонка (`activeRoomId === null`).
- Ленивое плавающее окно входящего вызова (`#/incoming-call`, `incoming_call.rs`) при свёрнутом/неактивном главном окне.
- Ленивый игровой оверлей (`#/overlay`, `overlay.rs`, `GameOverlay.tsx`): click-through поверх игр, HiDPI-масштабирование без `transform: scale`, 5-секундный тест.
- Системный трей (`tray.rs`): ровно 4 пункта («Открыть Andromeda», «Микрофон», «Наушники», «Выход»).

### 4.2. Профиль, друзья, настройки захвата экрана и P2P-чат
- **Профиль и ключ восстановления (`SettingsModal.tsx`, `identity.ts`):** настройка аватара (живые GIF/WebP/фото), никнейма, описания «О себе», цвета, а также просмотр и копирование секретного ключа восстановления `nsec` и выход из профиля (без лишнего блока QR-кода и дублирующих кнопок диагностики).
- **Друзья и заявки (`Sidebar.tsx`, `FriendSearchBox.tsx`, `FriendRequestsPanel.tsx`, `friendsPresenceSlice.ts`):** неинтерактивный `<div>` бейдж статуса Nostr-релеев (`N/6`) в шапке сайдбара со стилизованным hover-тултипом **«Сеть Andromeda»** («Подключено X из Y серверов сигналинга», без случайного открытия настроек); компактный переключатель из **2 вкладок на всю ширину** — **«Друзья»** и **«Заявки»** (со счётчиком-бейджем входящих заявок и кнопками «Принять» / «Отклонить»); умный поиск `Ник#цифры` / `npub` / hex; автоподтверждение встречных заявок; офлайн-очередь; 3-уровневый детектор игр (`game_activity.rs`).
- **Настройки видео и экрана (`VideoScreenSettingsTab.tsx`):** сверху карточка **«Обнаруженные мониторы»** со списком экранов и кнопкой «Обновить»; под ней компактная двухколоночная карточка «Захват экрана и качество трансляции» (слева — вертикальная стопка по возрастанию `HD (720p)`, `Full HD (1080p)`, `2K (1440p)`, `4K (2160p)` и отдельно снизу компактная по ширине кнопка «Нативное» с бейджем `Рек.` и разрешением монитора; справа — `Частота кадров (FPS)`, `Приоритет энкодера` и системный звук WASAPI Loopback); ниже — карточка **«Аппаратное ускорение видео (GPU)»** с умным статусом обнаруженных видеоадаптеров (`Дискретная`/`Встроенная`, бейджи `Активна` / `В режиме ожидания`, или одна строка CPU с бейджем `CPU (Совместимость)` при программном фолбэке, режим «Авто» активен под капотом), громкость просмотра трансляций и проверка веб-камеры.
- **Чат (`ChatPanel.tsx`, `DesktopInputContextMenu.tsx`, `clipboardService.ts`, `clipboard.rs`):** Optimistic UI с 0-й мс, скриншоты `Ctrl+V` (Win32 `CF_DIB`), файлы до 256 МБ, кастомное portal-меню из 3 пунктов («Вставить», «Копировать», «Вырезать»), Win32 системные Toast-уведомления (`notifications.rs`).

### 4.3. Универсальный «Чёрный ящик v2» (`diagnostics.rs`, `blackBox.ts`, `performance.rs`, `ErrorBoundary.tsx`)
- **Единый хронологический формат и 9 слоёв:** `[APP]`, `[UPDATER]`, `[VOICE]`, `[NOSTR]`, `[FRIENDS]`, `[RUST-CAPTURE]`, `[RUST-AUDIO]`, `[WEBRTC-NET]`, **`[PERF]`**, включая сквозные датчики нативного стриминга (`convert_ms`/`encode_ms`/`overload_skips`), `excluded_webview2_pids` + `echo_risk`, шаги ABR, дельту `packet_loss`, 5с срезы `Native video rx` + `[NATIVE-RENDER]`, `CloseEvent.code`/`reason` в `[NOSTR]` и системный монитор нагрузки `SystemLoadTracker` (Win32 API + PDH `\GPU Engine(*)\Utilization Percentage`: `sys_cpu_pct`, `sys_gpu_pct`, `sys_ram`, процессы Andromeda + `msedgewebview2.exe` с выделенным GPU-подпроцессом, `eco_qos`, Топ-5 приложений, авто-алерты `EFFICIENCY_MODE_ACTIVE` / `ANDROMEDA_WEBVIEW2_HIGH_LOAD` / `SYSTEM_RESOURCE_BOTTLENECK`, прикрепление снапшота к каждой записи `ERROR` и немедленный замер при `ERROR`/`reset_request_idr`).
- **Закрытие слепых зон, фризы UI и ОЗУ:** `ErrorBoundary` отправляет пойманные ошибки React и `componentStack` в `[APP]`; окна `#/overlay` и `#/incoming-call` инициализируют глобальные перехватчики `blackBox.start()` без дубля стартового снимка; `PerformanceObserver(longtask >= 250 мс, 1/5с)` фиксирует фризы главного потока (`UI_LAG`); `performance.rs` + `diagnostics.rs` логируют суммарный Working Set `sparta.exe` + `msedgewebview2.exe` и обеспечивают постоянную анти-EcoQoS защиту (при старте, при смене фокуса/сворачивании и каждые 15с во время звонка/стрима); ранний `crash.log` синхронизирован на `%APPDATA%\app.sparta.messenger\crash.log`.
- **Оптимизация хранения и отсутствие спама:** 15-минутный кольцевой буфер (до 4000 записей), 5-секундная дедупликация `(xN)`, прунинг диска на старте сессии и раз в каждые 50 записей, строгая изоляция и очистка при смене версии (`ensure_version_sync_locked` + `last_logged_version.txt`), экспоненциальный backoff апдейтера `25с → 1м → 5м` при офлайне без спама `WARN` и отсутствие дублей старта стрима/WASAPI.
- **Расширенный System Snapshot (мгновенно на старте без 900 мс задержки):** версия Andromeda (`4.1.0`), Windows, `Runtime: WebView2 | Tauri | Arch`, CPU/RAM, версии видеодрайверов GPU из реестра без пробуждения dGPU, статус `HAGS` (`HwSchMode`), подключённые мониторы (`WxH@Hz (DPI%)`); опрос активных WASAPI аудиоустройств выполняется строго лениво при экспорте отчёта.
- **Живой индикатор нагрузки на железо (`AppPerfBadge.tsx` + `performance.rs`):** компактная статичная плашка над профилем в `Sidebar.tsx` (`CPU X% • GPU Y% • Z МБ`, `tabular-nums`, без точек, тултипов и blur), считающая строго процессы самой Andromeda (`sparta.exe` + её `msedgewebview2.exe`) с обновлением 1 раз в секунду через Tauri-событие `app-perf-stats` (авто-пауза при сворачивании в трей или выключении в настройках «Система и диагностика» -> «Показывать нагрузку на железо в панели», `showPerfBadge`).
- **Единая автоочистка секретов и экспорт:** синхронизированный скраббер Rust + Frontend вырезает `nsec1...`, `Bearer`-токены, `token`, `privateKey`, `sharedSecret`, `conversationKey`, `bootstrapKey`, `turnCredential`, `password` и тексты переписок. В настройках («Система и диагностика») доступна единственная кнопка:
  - **«Выгрузить архив (.zip)»** (полный пакет с `blackbox-report.txt`, сессионным `.jsonl` и `crash.log` на Рабочий стол + открытие в Проводнике).

### 4.4. Автообновления Windows и безопасная миграция v1.x (`updater_watch.rs`, `updaterService.ts`, `storage.rs`, `storeShared.ts`, `AboutAppTab.tsx`, `WhatsNewModal.tsx`)
- Безлимитная проверка релизов (`User-Agent: Andromeda-Updater`, прямой редирект `/releases/latest` → `latest.json` → резервный GitHub API с логированием HTTP-кодов и лимитов 403/429 в `[UPDATER]`, backoff фонового вотчера `25с → 1м → 5м` при офлайне) с ранней инициализацией `rustls` (`ring`).
- Безопасная одноразовая миграция и очистка несовместимых данных от v1.x в `localStorage` (`sparta:migration:v201`) и `config.json` (`schemaVersion: 4`, резервная копия `config.json.v1.bak`, карантин повреждённого файла) с полным сохранением валидного профиля и списка друзей.
- Двухшаговая установка NSIS (`download` → корректный выход из звонка и флашинг `config.json` → `install` → `relaunch`), мгновенный пуш `app:update_available` через Nostr.
- Релизный пайплайн `.github/workflows/release.yml` собирает и публикует строго **2 ассета Windows Desktop**: `Andromeda-v4.1.0-setup.exe` + `latest.json` (`windows-x86_64`).
