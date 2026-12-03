# ANDROMEDA — Полный технический паспорт и живая карта функций (`FEATURES.md`)

> **ОБЯЗАТЕЛЬНЫЙ ДОКУМЕНТ ДЛЯ КАЖДОЙ СЕССИИ РАЗРАБОТКИ.**
> Перед планированием или написанием нового кода изучите этот паспорт, чтобы не дублировать работающие возможности и не нарушить технические инварианты.
> Перед каждым релизом обновляйте этот документ в соответствии с реальным состоянием кодовой базы.
> **Актуальная версия:** `v1.3.8` (Windows x64 + Android ARM64 `aarch64`, репозиторий `Amigosnoir/sparta`, локальный путь `d:\sparta\`).

---

## 1. Технологический стек и ядро

### 1.1. Оболочка, рантайм и сборка
| Слой | Технология | Фактическая версия в проекте | Назначение |
| --- | --- | --- | --- |
| Кроссплатформенный каркас | **Tauri v2** (`tauri`, `@tauri-apps/api`, `@tauri-apps/cli`) | `2.13.0` | Нативная обёртка Windows (WebView2) и Android (WebView), IPC-команды, события, сборка NSIS и APK |
| Бэкенд / Нативное ядро | **Rust** (`edition = "2021"`, `rustc` / `cargo`) | `1.100.1` | Хранилище `AppData`, «Чёрный ящик» + ZIP, игровой оверлей, Win32 PTT, WGC-перечисление, системный трей, детектор игр, приоритет/ОЗУ |
| Фронтенд UI | **React** (`react`, `react-dom`) | `18.3.1` | Интерфейс Windows и адаптивной мобильной оболочки Android |
| Язык и сборщик | **TypeScript** / **Vite** (`@vitejs/plugin-react`) | `5.9.3` / `6.4.6` (`4.7.0`) | Строгая типизация, сборка бандла и ES-воркера `AudioWorklet` |
| Стилизация | **Tailwind CSS** / **PostCSS** / **Autoprefixer** | `3.4.19` / `8.5.34` / `10.4.20` | Тёмная минималистичная тема, адаптив `< 768px`, `100dvh`, `safe-area` |
| Состояние | **Zustand** | `5.1.0` | Модульный реактивный стор: единая точка входа `client/src/store/useAppStore.ts` + 7 логических слайсов в `client/src/store/slices/` |
| Android-платформа | **Kotlin** / **AGP** / **Gradle** / **Android NDK** | Kotlin `2.2.10`, AGP `9.5.2`, Gradle `9.9.2`, NDK `27.2.12479018` | `minSdk 24` (Android 7.0+), `compileSdk 37`, `targetSdk 37`, ABI `arm64-v8a` (`aarch64-linux-android`) |
| AndroidX-библиотеки | `webkit`, `appcompat`, `activity-ktx`, `material`, `lifecycle-process` | `1.14.0`, `1.7.1`, `1.10.1`, `1.12.0`, `2.10.0` | Нативный WebView, `AndromedaCallService`, `FileProvider`-установщик APK, жизненный цикл |

### 1.2. Ключевые библиотеки фронтенда (`client/package.json`)
- **`nostr-tools` `2.26.1`** — ключи `secp256k1`, подпись/проверка событий (`pure`), кодирование `nsec`/`npub` (`nip19`), E2E-шифрование **NIP-44 v2** (`nip44`).
- **`@shiguredo/rnnoise-wasm` `2025.1.5`** — локальное нейросетевое шумоподавление RNNoise в `AudioWorklet` без внешних серверов.
- **`jsqr` `1.4.0`** — кроссплатформенное декодирование QR-кодов с камеры (фолбэк рядом с нативным `BarcodeDetector`).
- **`lucide-react` `0.475.0`** — векторные иконки интерфейса.
- **`@tauri-apps/plugin-updater` `2.14.1`** и **`@tauri-apps/plugin-process` `2.4.0`** — проверка, криптопроверка (minisign), скачивание и перезапуск OTA-обновлений на Windows.

### 1.3. Ключевые крейты Rust (`client/src-tauri/Cargo.toml`)
- **Кроссплатформенные (Windows + Android):** `tauri 2.13.0`, `serde 1.0.229` (`derive`), `serde_json 1.0.154`.
- **Только десктоп (`cfg(not(target_os = "android"))`):** `tauri` (`tray-icon`, `image-png`), `tauri-plugin-single-instance 2.5.5`, `tauri-plugin-updater 2.14.1`, `tauri-plugin-process 2.4.0`.
- **Только Windows (`cfg(windows)`):** `windows-sys 0.59.0` (`Win32_Foundation`, `Win32_Graphics_Dwm`, `Win32_Graphics_Gdi`, `Win32_Media_Audio`, `Win32_System_Com`, `Win32_System_LibraryLoader`, `Win32_System_ProcessStatus`, `Win32_System_Threading`, `Win32_UI_Shell`, `Win32_UI_WindowsAndMessaging`).
- **Release-профиль оптимизации:** `panic = "abort"`, `codegen-units = 1`, `lto = true`, `opt-level = "s"`, `strip = true`.
- **Безопасность Rust:** строгий запрет `.unwrap()` / `.expect()` во всём `client/src-tauri/src/` (проверяется `cargo clippy -- -W clippy::unwrap_used -W clippy::expect_used -D warnings`).

---

## 2. Сетевые протоколы и криптография

### 2.1. Бессерверный сигналинг Nostr и шифрование NIP-44 v2
- **Архитектура:** полностью бессерверная (legacy-бэкенд `server/` полностью удалён); все сигналы, профили, списки друзей и синхронизация устройств идут через **6 проверенных публичных релеев Nostr**:
  1. `wss://nostr.mom`
  2. `wss://nos.lol`
  3. `wss://relay.angor.io`
  4. `wss://relay.nostr.net`
  5. `wss://nostr.bitcoiner.social`
  6. `wss://offchain.pub`
- **Идентификация и шифрование:** пара ключей `secp256k1` (`nsec1...` / 64-hex `pubkey`), конвертное шифрование **NIP-44 v2** (`nostr-tools/nip44`) с кэшем парных ключей (`getCachedConversationKey`, убирающим повторные вычисления secp256k1), асинхронной пакетной расшифровкой истории по 6 событий за тик (`enqueueHistorySyncDecrypt`) и обязательной проверкой подписи `verifyEvent()`.
- **Используемые виды событий Nostr (Event Kinds):**
  - `kind: 0` — профиль пользователя (`name`, `display_name`, `picture` с GIF/WebP/PNG аватаром, `about` с сохранением кастомного био, `andromeda_id`, `andromeda_color`).
  - `kind: 3` + `kind: 30000` (`["d", "andromeda-friends"]`) — синхронизируемый список друзей и резервная копия контактов при восстановлении аккаунта на новом устройстве.
  - `kind: 4444` (`["t", "andromeda-history-v1"]`) — постоянные зашифрованные `NIP-44` на собственный ключ (`self-encryption`) события кросс-девайсной синхронизации истории сообщений и журнала звонков (входящие, исходящие, пропущенные, отклонённые с длительностью) между ПК и Android под одним `pubkey` / `nsec`, с инкрементальным запросом `since`, дедупликацией по `event.id`/`msgId`/`callId` и локальным сохранением (`historySync.ts`).
  - `kind: 24242` — эфемерный транспорт:
    - WebRTC-сигналинг (`rtc_offer`, `rtc_answer`, `rtc_ice_batch`, `dm_peer_request`, приглашения/вызовы/отклонения с 4-сек ретрансляцией `call_invite` во время дозвона и тегами `["t", "andromeda-call"]` / `["t", "andromeda-call-end"]` / `["room", roomId]`), а также уведомления о личных сообщениях (`chat_notify` с тегом `["t", "andromeda-msg"]`) для мгновенной доставки и фоновой расшифровки `NIP-44` на Android при закрытом UI;
    - онлайн-статусы (`presence`, маяк раз в `18 сек`, порог неактивности `48 сек`, 5-сек sweep, локальный оптимистичный кеш `lastSeen` с окном `30 сек` без стартового мигания в оффлайн, моментальный широковещательный `presence_ping` при подключении первого же релея с фильтром `since` 30 сек и мгновенным ответом `presence_pong`, реактивное обновление статуса на любое входящее событие пира/DataChannel), текущая ПК-игра (`currentGame`) и `lastSeenAt`;
    - синхронизация нескольких устройств на одном `npub` (`enc: "self_sync"`, постоянный уникальный `CURRENT_DEVICE_ID` в `localStorage`, фильтрация собственного эхо, привязка `dmPeers`, `earlyIceCandidates` и `iceBatches` к `peerId::remoteDeviceId`);
    - одноразовая QR-авторизация ПК с телефона (`["t", "andromeda-qr-auth"]`);
    - Blossom-авторизация загрузки аватаров (`blossom.primal.net/upload`).
  - `kind: 27235` — NIP-98 HTTP-авторизация для резервных медиа-серверов (`nostr.build/api/v2/nip96/upload`, `cdn.satellite.earth`).
- **Мгновенный реконнект, переподписка и keep-alive (`nostrSignaling.ts`):**
  - При `window.online`, смене сети (`navigator.connection.change`) и возврате окна в `visible` (`visibilitychange`) отвалившиеся релеи переподключаются мгновенно, на уже открытых сокетах принудительно обновляются подписки (`INBOX`, `STATUS`, `HISTORY_SYNC`), сразу выполняется `publishOwnStatus`, `probeAllFriends` и очистка устаревших статусов (`runPresenceStalenessSweep`).
  - Каждые `20 сек` выполняется keep-alive проверка (`RELAY_ZOMBIE_TIMEOUT_MS = 50 сек`), чтобы мобильные сети и Android WebView не держали зависшие WebSocket-соединения.
  - На Android при активном Foreground Service `visibilitychange` (`hidden`) **не разрывает** Nostr-релеи, а `online` восстанавливает их даже в свёрнутом состоянии.
- **QR-авторизация ПК ↔ телефон (`qrAuthProtocol.ts`, `PcQrLoginModal.tsx`, `QrCameraScannerModal.tsx`, `NsecQrModal.tsx`):**
  - **На Windows (экран входа):** генерируется одноразовая пара ключей `secp256k1` и QR-код `andromeda://auth?pk=<ephemeral_pk>` (автообновление каждые 60 сек) с подпиской на `kind: 24242` (`#p` + `#t: andromeda-qr-auth`).
  - **На Android (настройки профиля):** кнопка «Подключить ПК (сканировать QR)» открывает камеру (`facingMode: "environment"`, без галереи), считывает `andromeda://auth?pk=...`, шифрует `nsec` стандартом NIP-44 для `<ephemeral_pk>` и публикует в Nostr — ПК входит автоматически.
  - **На Android (экран входа):** кнопка «Войти по QR-коду» открывает камеру, считывает QR ключа `nsec1...`, валидирует его и сразу сохраняет аккаунт в `app_data_dir()`.

### 2.2. WebRTC P2P Mesh, STUN/TURN, DataChannel и телеметрия `getStats()`
- **Топология:** Full-Mesh P2P до **6 участников** в голосовой комнате (`MAX_ROOM_PARTICIPANTS = 6`) + отдельные параллельные прямые P2P-сессии (`scope: "dm"`, индексация `peerId::remoteDeviceId`) для личных сообщений вне звонка (позволяет ПК и телефону на одном аккаунте одновременно поддерживать независимые звонки и DataChannel в обе стороны).
- **NAT Traversal (STUN + вшитый Metered TURN):**
  - Публичные STUN-серверы + вшитый резервный **Metered TURN** (`turn:standard.relay.metered.ca:80`, `80?transport=tcp`, `443`, `turns:...:443?transport=tcp`, включён по умолчанию в `client/src/types/app.ts`) + опция **Force TURN Relay** для Starlink / жёсткого CGNAT.
- **Согласование и автореконнект (`meshManager.ts`):**
  - Perfect Negotiation (`isPolite`, откат `rollback` при glare), буферизация ранних ICE-кандидатов (`earlyIceCandidates`) и батчинг ICE по ключу `peerId::remoteDeviceId`, таймер fallback-оффера (`1.5с`) для polite DM-пиров и 9-секундный таймаут «Установка P2P-канала...» с автоматическим переключением на TURN-релей (`relay_fallback`) и ручной кнопкой «Переподключить» (`failed`).
  - **Тихий автореконнект (`ICE Restart` — обновлено в `v1.3.7`):** при `disconnected` применяется `2.8с` debounce (чтобы WebRTC мог сам восстановить маршрут без лишнего offer/answer и всплесков RTT), немедленно при `failed`, при `window.online` и смене `navigator.connection` (Wi-Fi ↔ 4G/5G) запускается `pc.restartIce()` + `offer({ iceRestart: true })` без выхода из комнаты; монотонный счётчик `iceRestartGeneration` и мгновенная очистка всех таймеров при `iceConnectionState === connected/completed` полностью исключают гонку `WEBRTC_ICE_RESTART_EXHAUSTED` после `RECOVERED`. При установке OTA-обновления во время звонка выполняется двухшаговый `download` → `leaveCall()` + 350 мс → `install`.
- **WebRTC DataChannel (`dataChannel.ts`):**
  - Упорядоченный надёжный канал (`sparta-call-data` / `sparta-dm-data`) для текстовых сообщений, скриншотов (`Ctrl+V`) и передачи файлов по чанкам (`FILE_CHUNK_SIZE = 16 КБ`, лимит `MAX_P2P_FILE_BYTES = 256 МБ`) с отображением прогресса.
  - Лимит истории в памяти — `300` сообщений на канал (`MAX_MESSAGES_PER_CHANNEL = 300`) с обязательным `URL.revokeObjectURL()`.
- **Перехват `RTCPeerConnection` и `getStats()` (`blackBox.ts`):**
  - Глобальная обёртка над `window.RTCPeerConnection` регистрирует все соединения и собирает живые срезы `getStats()` (тип кандидата `P2P`/`TURN`, RTT, потери пакетов `packetLossPct`, разрешение/FPS/битрейт видео, `framesDropped`, `qualityLimitationReason`).
  - Автоматически фиксирует аномалии `STREAM_DEGRADED` при падении FPS, скачке `framesDropped`, потерях > 5% или `qualityLimitationReason` = `"cpu"` / `"bandwidth"`.

---

## 3. Аудио- и видеодвижок

### 3.1. Голосовой тракт, Opus, RNNoise AI WASM и Android-оптимизация
- **Кодек и приоритет (`sdpUtils.ts`, `meshManager.ts`):**
  - **Opus** `48 kHz`, `10 ms` ptime, выбираемый битрейт `64 / 96 / 128 kbps`, принудительные `useinbandfec=1; usedtx=1`.
  - Выделенный `voiceSender` (отдельный `sendrecv` transceiver #1 с `priority: "high"`, `networkPriority: "high"`) полностью изолирован от трансиверов трансляции экрана.
- **Нейросетевой DSP-конвейер (`audioEngine.ts`, `rnnoiseWorklet.ts`, `noiseSuppressor.ts`, `MicTestCard.tsx`):**
  - Единая цепочка (общая для звонка и 7-секундной проверки микрофона):
    `getUserMedia(noiseSuppression: false)` → `High-Pass 80 Hz` → **`RNNoise AI` (`@shiguredo/rnnoise-wasm`, `AudioWorkletNode`, кадры 480 сэмплов @ 48 кГц с нулевыми аллокациями в `process()` и линейным ресемплером для устройств не 48 кГц)** → `Плавный Noise Gate` (порог `-58 dB`, гистерезис `4 dB`, мягкий пол затухания `0.08` / `-22 dB`, release `260 мс`) → `Мягкий компрессор (-24 dB, knee 24, ratio 2.5)`.
  - Браузерный WebRTC `noiseSuppression` **всегда отключён** на Windows и Android, чтобы не конфликтовать с RNNoise AI.
  - **Специальная оптимизация для Android:** нативная частота дискретизации трека (`track.getSettings().sampleRate` без принудительных `48 kHz`), `AudioContext({ latencyHint: "playback" })`, встроенный в `AudioWorklet` кольцевой **джиттер-буфер `75 мс`** (гасит рывки и щелчки в мобильном WebView), отключение конфликтующего системного AGC (`autoGainControl: false`) и увеличенный `hold 550 мс` у Noise Gate.
- **VAD, громкость и защита от пропадания звука:**
  - Индивидуальная громкость каждого собеседника и звука чужого стрима **`0% – 200%`** (`GainNode` до `2.0`).
  - Детектор речи (VAD) привязан к `track.id` (пересоздаётся при повторных `ontrack` / ICE Restart), использует `AnalyserNode(fftSize = 256)` с `vadSinkGain(0.00001)` + `RTCRtpReceiver.getSynchronizationSources()` `audioLevel`, порог `RMS >= 0.012`, удержание `250 мс`.
  - В активном звонке работают тихий keepalive-осциллятор (`20 Hz`, `0.00001`), 1-сек watchdog `AudioContext.state`, автовосстановление трека микрофона (`track.onended` / `track.onmute` / `devicechange` → `voiceSender.replaceTrack`) без разрыва звонка и защита от паузы `AudioContext` при сворачивании на Android (пока работает Foreground Service).
- **Звуки интерфейса и системные аудиопотоки (`sounds.ts`, `AndromedaSoundPlayer.kt` — обновлено в `v1.3.5`):**
  - Убрано искусственное программное занижение уровня (`-28 dBFS`): звуки нормализованы к полному номинальному уровню (`0 dBFS`) через защитный `DynamicsCompressorNode` (без клиппинга), по умолчанию ползунок UI-звуков установлен на `100%` (`DEFAULT_AUDIO_SETTINGS.uiSoundsVolume = 100`), а вывод на ПК привязан к выбранному устройству (`setSinkId`) и Windows Audio Session.
  - На Android нативный синтезатор **`AndromedaSoundPlayer.kt`** (`AudioTrack` PCM16 + мягкий `tanh`-лимитер) жёстко маршрутизирует каждую категорию в аппаратный поток ОС: эффекты UI → `USAGE_MEDIA` (`STREAM_MUSIC`, в звонке `USAGE_VOICE_COMMUNICATION`), сообщения → `USAGE_NOTIFICATION` (`STREAM_NOTIFICATION`), входящий рингтон → `USAGE_NOTIFICATION_RINGTONE` (`STREAM_RING`), гудок дозвона → `USAGE_VOICE_COMMUNICATION` (`STREAM_VOICE_CALL`), плюс динамический `MainActivity.volumeControlStream`.
- **Push-to-Talk поверх игр (только Windows, `ptt.rs`):**
  - Нативный низкоуровневый Win32-хук клавиатуры и боковых кнопок мыши (`Mouse4`/`Mouse5`) с захватом произвольной клавиши и задержкой отпускания `0–400 мс`.

### 3.2. Видеодвижок демонстрации экрана 60 FPS и системный звук (обновлено в `v1.3.7`)
- **Захват видео и системного звука (`screenCapture.ts`, `systemAudioBridge.ts`, `system_audio.rs`, `capture.rs`, `StreamConfigModal.tsx`):**
  - Захват монитора или окна Windows (WGC) в разрешениях **720p / 1080p / 2K / 4K / Нативное** при **30 или 60 FPS** с автоблокировкой разрешений выше физического DPI монитора и debounce-защитой кнопки «Выбрать окно и начать стрим» (`startingStream` + `screenShareStartInFlight`).
  - В `getDisplayMedia` удалены конфликтующие `min`-ограничения видео и жёсткие `sampleRate`/`channelCount` аудио (исключена ошибка `Could not start audio source` на 44.1/96 кГц и Spatial Audio драйверах); при отсутствии системного аудиотрека (или захвате отдельного окна) прозрачно подключается нативный **WASAPI Shared Loopback** из Rust (`system_audio.rs` → `AudioWorklet` в `systemAudioBridge.ts`, 48 кГц стерео) без прерывания видеотрека.
  - Фиксация трека (`applyLockedTrackConstraints`: `width/height: { ideal, max }`, `frameRate: { ideal, max }`, `resizeMode: "none"`, адаптивный `contentHint = "detail" | "motion"`), жёсткий порог масштабирования `scaleResolutionDownBy <= 2.0` и защита нижнего порога разрешения (`protectResolutionFloor` → `maintain-resolution` не даёт WebRTC обвалить картинку до `320x200`).
- **Плавный старт (Ramp-Up) и аппаратное ускорение (`sdpUtils.ts`, `meshManager.ts`, `performance.rs`, `tauri.conf.json`):**
  - Плавный разгон битрейта на старте (`0–2с: 45%`, `2–4.5с: 75%`, `4.5с+: 100%`) с раздельными потолками для `30 FPS` vs `60 FPS`, мягким потолком при TURN `relay` и прописью `b=AS`/`b=TIAS` + `x-google-min/start/max-bitrate` на **все** основные видеокодеки SDP (включая все профили H.264), исключающей стартовый провал FPS.
  - Отдельные `sendonly` трансиверы (`screenVideoSender` / `screenAudioSender`) не влияют на голосовой канал.
  - Выбор кодека/энкодера (`Auto GPU`, `GPU H.264`, `GPU AV1/VP9`, `CPU VP8`), WebView2 GPU-флаги (`additionalBrowserArgs`), повышение приоритета Windows до `HIGH_PRIORITY_CLASS` + отключение EcoQoS на время стрима.
- **Плеер просмотра (`StreamPlayer.tsx`, Windows + Android):**
  - Живая телеметрия (разрешение, FPS, Mbps, кодек + цветной бейдж `GPU`/`CPU`, `P2P`/`TURN`, RTT), громкость стрима `0–200%`, PiP, переключение `60/30 FPS` и «Плавность/Качество» на лету.
  - На Android полноэкранный режим занимает `fixed inset-0 h-[100dvh] w-screen bg-black` (`object-contain`, `safe-area`, автоматический разворот `sensorLandscape` и скрытие системных панелей).

---

## 4. Полный реестр пользовательских функций (Windows и Android)

### 4.1. Голосовые комнаты, входящие вызовы (Windows + Android) и приглашения (обновлено в `v1.3.4`)
- **Функционал:**
  - Звонки 1-на-1 и комнаты до 6 человек, таймер звонка, зелёная подсветка говорящего, мьют/Deafen, приглашение друзей в текущий звонок.
  - **Сигналинг входящих вызовов (`Nostr kind: 24242` + `self_sync`):** события `call_invite` (с именем и аватаром звонящего + периодической 4-сек ретрансляцией во время 30-сек дозвона и тегами `andromeda-call`/`room`), `call_accept`, `call_reject`, `call_cancel` (`andromeda-call-end`) с 30-секундным таймаутом (`CALL_INVITE_TTL_MS = 30_000`) и обратной совместимостью с `v1.3.2`; принятие или отклонение звонка на одном устройстве мгновенно прекращает звонок и закрывает уведомление/окно на втором устройстве (`self_sync`).
  - **Windows (ПК):** при свёрнутом, закрытом в трей или неактивном основном окне лениво создаётся компактное плавающее окно входящего вызова (`#/incoming-call`, `incoming_call.rs` + `IncomingCallWindow.tsx`) поверх всех окон с аватаром, именем, пульсирующей индикацией, обратным отсчётом 30с, мягким зацикленным рингтоном (`sounds.ts` с мгновенным обрывом нот при ответе/сбросе) и кнопками «Принять» / «Отклонить».
  - **Android (в фоне, на экране блокировки и при закрытом UI — обновлено в `v1.3.4`):**
    - При сворачивании или **смахивании приложения из списка недавних** `AndromedaCallService.kt` не останавливается (выход из службы происходит только при явном выходе из аккаунта), а переключается на автономный нативный Kotlin WebSocket-наблюдатель **`NostrBackgroundWatcher.kt`** (чистый RFC 6455 поверх TLS `SSLSocketFactory` без внешних Gradle-зависимостей, конфиг без секретов в `SharedPreferences` `andromeda_bg_prefs`).
    - При поступлении сигнала вызова в фоне/при закрытом UI служба пробуждает экран через `WakeLock`, показывает высокоприоритетное уведомление `IMPORTANCE_HIGH` с рингтоном, вибрацией и **Full-Screen Intent** на нативную lock-screen активность **`IncomingCallActivity.kt`** (`setShowWhenLocked(true)`, `setTurnScreenOn(true)`, `KeyguardManager.requestDismissKeyguard`, таймер 30 сек, крупные кнопки **«Ответить»** и **«Сбросить»**).
    - Нажатие **«Ответить»** разблокирует/открывает `MainActivity`, переводит службу в `in_call` и через `pendingAndroidAutoAnswer` автоматически подключает входящий вызов при холодном старте WebView; нажатие **«Сбросить»** отклоняет/блокирует повтор для этой комнаты без открытия UI.
- **Файлы:** `client/src/components/CallStage.tsx`, `ControlDock.tsx`, `IncomingCallModal.tsx`, `InviteModal.tsx`, `client/src/features/voice/IncomingCallWindow.tsx`, `client/src-tauri/src/incoming_call.rs`, `client/src/utils/sounds.ts`, `client/src-tauri/android-native/{AndroidManifest.xml,AndromedaCallService.kt,MainActivity.kt,NostrBackgroundWatcher.kt,IncomingCallActivity.kt}`.
- **Ограничения:** заголовок `«Andromeda готова к звонкам»` в `CallStage.tsx` неизменен; `ControlDock` полностью отсутствует в DOM вне активного звонка (`activeRoomId === null`); окно `"incoming-call"` НИКОГДА не добавлять в статический `"windows"` в `tauri.conf.json` (создаётся строго лениво в `incoming_call.rs`, разрешение IPC добавлено в `capabilities/default.json`); `NostrBackgroundWatcher` никогда не хранит `nsec`.

### 4.2. Фоновая работа Android в свёрнутом и закрытом виде + уведомления в шторке (только Android — обновлено в `v1.3.5`)
- **Функционал:**
  - Нативный двухрежимный Foreground Service (`AndromedaCallService.kt`, `START_STICKY`) с разрешениями `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `FOREGROUND_SERVICE_MICROPHONE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `FOREGROUND_SERVICE_CONNECTED_DEVICE`, `FOREGROUND_SERVICE_PHONE_CALL`, `MANAGE_OWN_CALLS`, `USE_FULL_SCREEN_INTENT`, `POST_NOTIFICATIONS` (мягкий запрос при старте на Android 13+), `WAKE_LOCK`, `VIBRATE` и `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`.
  - Удержание `PowerManager.PARTIAL_WAKE_LOCK` + `WifiManager.WifiLock`, защита `MainActivity.onPause()` / `onStop()` (`activeWebView?.onResume(); activeWebView?.resumeTimers()`) при сворачивании и бесшовный переход на `NostrBackgroundWatcher.kt` в `onTaskRemoved()` / `MainActivity.onDestroy()` при закрытии UI.
  - **Фоновые уведомления о сообщениях (`CHANNEL_ID_MESSAGES`, `IMPORTANCE_HIGH`, `BigTextStyle`, `Nip44Decryptor.kt`):** даже когда UI закрыт или смахнут, `NostrBackgroundWatcher` принимает события `["t", "andromeda-msg"]`, расшифровывает `chat_notify` чистым Kotlin-реализатором **NIP-44 v2** (`Nip44Decryptor.kt` — HKDF-SHA256 + HMAC-SHA256 + ChaCha20) по парным ключам друзей, защищённым в `AndroidKeyStore` (`AES/GCM/NoPadding`, без хранения `nsec`), и публикует push-уведомление со звуком (`USAGE_NOTIFICATION`), вибрацией, именем и текстом (или «Отправил(а) изображение / файл»); тап открывает `MainActivity` (`ACTION_OPEN_DM_CHAT`) прямо в нужном личном чате.
  - Тихое постоянное уведомление в шторке (`setOngoing(true)`), обновляемое в реальном времени через JS-мост или `NostrBackgroundWatcher`:
    - **Режим 1 — `online` (`DATA_SYNC`):** заголовок `Andromeda • В сети`, текст `Подключено релеев: N/6 • Ожидание звонков и сообщений` (или `Фоновый приём звонков` при выгруженном UI).
    - **Режим 2 — `in_call` (`MICROPHONE | MEDIA_PLAYBACK`):** заголовок `Andromeda • Идёт разговор` (имена собеседников + живой таймер длительности), интерактивные кнопки в шторке: **«Микрофон (Вкл/Выкл)»** и **«Завершить звонок»**.
  - Карточка **«Фоновая работа на Android»** в настройках профиля Android (`MobileProfileView.tsx`): статус оптимизации батареи, кнопка **«Отключить экономию батареи»** и кнопка разрешения уведомлений.
  - События `ANDROID_FG_SERVICE_STARTED`, `ANDROID_FG_STATE_CHANGED`, `ANDROID_FG_SERVICE_ERROR` автоматически пишутся в «Чёрный ящик».
- **Файлы:** `client/src-tauri/android-native/{AndroidManifest.xml,file_paths.xml,AndromedaCallService.kt,AndromedaUpdater.kt,AndromedaFileSaver.kt,AndromedaSoundPlayer.kt,MainActivity.kt,NostrBackgroundWatcher.kt,IncomingCallActivity.kt,Nip44Decryptor.kt}` (зеркалированы в `client/src-tauri/gen/android/app/src/main/`), `client/src/features/mobile/androidBridge.ts`, `MobileProfileView.tsx`, `client/src/store/useAppStore.ts`, `client/src/services/nostrSignaling.ts`, `client/src/webrtc/audioEngine.ts`.
- **Ограничения:** все 10 нативных файлов Android обязаны синхронно обновляться в `client/src-tauri/android-native/` и `gen/android/app/src/main/`; на Android 15+ реализован `onTimeout(startId, fgsType)`.

### 4.3. Друзья, статусы, профиль, живые GIF-аватарки, SAO-бейджи и игровая активность
- **Функционал:**
  - Список друзей (сортировка: в звонке → в сети → не беспокоить → не в сети), общий модуль статусов `presenceStatus.ts` (`В сети`, `Не беспокоить`, `Невидимый`).
  - Карточка друга (`FriendProfileModal.tsx`): крупный GIF/фото аватар, копируемый тег `Ник#0000`, SAO-бейдж (`CreatorBadge.tsx` / `saoBadges.ts`) на отдельной строке, текущая ПК-игра, `lastSeenAt`, био «О себе», кнопки «Написать» и «Позвонить».
  - Загрузка живых GIF / анимированных WebP (до 3 МБ без прогона через `<canvas>`) и фото (обрезка до `256×256`) через Blossom/NIP-96 (`blossom.primal.net` → `nostr.build` → `cdn.satellite.earth`) с локальным кэшем `app_data_dir()/avatars/`.
  - Автоматический 3-уровневый детектор запущенных ПК-игр на Windows (`game_activity.rs`: Steam registry/VDF/ACF, PE-метаданные, DirectX/Vulkan/OpenGL, исключён `Wallpaper Engine`) с тумблером показа друзьям (`GameActivityCard.tsx`).
- **Файлы:** `client/src/features/profile/*`, `client/src/utils/avatar.ts`, `client/src/components/Sidebar.tsx`, `client/src/components/UserAvatar.tsx`, `client/src-tauri/src/game_activity.rs`.

### 4.4. P2P-чат, системные уведомления, передача файлов, синхронизация истории и MediaStore Android (Windows + Android — обновлено в `v1.3.8`)
- **Функционал:**
  - Чат комнаты и личные сообщения (DM) без серверов, `Ctrl+V` скриншоты, drag-and-drop файлов до 256 МБ, просмотр изображений, счётчики непрочитанных, **мгновенный ввод и Optimistic UI отправка с 0-й мс** (изолированный `ChatComposerForm`, фоновый прогрев P2P `RTCDataChannel` для онлайн-друзей с очередью `350 мс`, гибридная доставка через WebRTC DataChannel или полный `NIP-44` Nostr с дедупликацией по `msgId` и очередью досылки при реконнекте), оконный рендер последних 40 сообщений с плавной подгрузкой ранних вверх и сохранением позиции скролла, батчевое слияние `kind: 4444` (60 мс + `requestIdleCallback`), статус TURN-фолбэка и кнопка **«Переподключить»** при 9-секундном таймауте канала.
  - **Выделение текста, кликабельные ссылки и кастомное меню копирования (`chatLinks.ts`, `appGuards.ts`, `lib.rs`, `MainActivity.kt`):**
    - Текст сообщений свободно выделяется (`chat-selectable-text` / `select-text`) на Windows и Android; URL `http://` / `https://` автоматически рендерятся кликабельными с открытием во внешнем системном браузере (`open_external_url` / Win32 `ShellExecuteW` на Windows, `openExternalUrl` / `Intent.ACTION_VIEW` на Android).
    - Глобальный перехват `contextmenu` полностью убирает стандартное браузерное меню («Обновить», «Печать» и др.), а в production-сборке заблокированы `F5`, `Ctrl+R`, `Ctrl+Shift+R`, `Cmd+R` на любой раскладке (EN/RU) для защиты от случайного сброса звонка. Правый клик (Windows) или долгий тап (Android) по сообщению открывает компактное меню **«Копировать текст»** и **«Копировать ссылку»** (при клике по URL) с уведомлением «Скопировано».
  - **Системные уведомления о сообщениях со звуком и текстом (Windows + Android):**
    - На Windows — нативные системные Toast-уведомления через Win32 `Shell_NotifyIconW` (`NIF_INFO`, `client/src-tauri/src/notifications.rs`) даже при свёрнутом в трей окне; клик (`NIN_BALLOONUSERCLICK`) восстанавливает Andromeda и открывает чат отправителя (`notification-open-chat`).
    - На Android — канал `CHANNEL_ID_MESSAGES` (`IMPORTANCE_HIGH`, `BigTextStyle`, звук `USAGE_NOTIFICATION`, вибрация) как из активного процесса, так и автономно в фоне (`NostrBackgroundWatcher` + `Nip44Decryptor`); дедупликация по `msgId` между DataChannel и Nostr `chat_notify`, уважение режима DND и настройки выключения звуков.
  - **Кросс-девайсная синхронизация и дисковое хранение истории сообщений и журнала звонков (ПК ↔ Android — обновлено в `v1.3.8`):** личные/чатовые тексты, метаданные вложений и журнал звонков (входящие, исходящие, пропущенные, отклонённые с длительностью) сохраняются атомарно на диске в `app_data_dir()/history_<pubkey_prefix>.json` (с резервным `.bak`, через `.tmp` + `MoveFileExW` / `fs::rename` и IPC `load_persistent_history`/`save_persistent_history`, с одноразовой автоматической миграцией старого ключа `sparta:history:v1:<pubkey>` из `localStorage` и его очисткой), шифруются `NIP-44` и синхронизируются через `Nostr kind: 4444` с инкрементальной выборкой `since`, асинхронной пакетной расшифровкой (6 событий/тик), дедупликацией по `event.id` и хронологическим отображением в ленте чата и блоке «История звонков» на Android.
  - **Нативное сохранение файлов и фото на Android (`AndromedaFileSaver.kt`):** вместо неработающего `<a download href="blob:...">` в WebView кнопка «Скачать» на Android передаёт файл чанками по `384 КБ` в фоновый поток (`Executors.newSingleThreadExecutor`) и сохраняет через **Android MediaStore API / Scoped Storage** (`Pictures/Andromeda` для изображений, `Downloads/Andromeda` для остальных файлов, с legacy-фолбэком для API ≤ 28), имеет защиту от повторных нажатий (debounce), индикатор прогресса и toast-уведомление.
- **Файлы:** `client/src/components/ChatPanel.tsx`, `client/src/utils/chatLinks.ts`, `client/src/utils/appGuards.ts`, `client/src/webrtc/dataChannel.ts`, `client/src-tauri/src/notifications.rs`, `client/src/features/nostr/historySync.ts`, `client/src/features/mobile/MobileShell.tsx`, `client/src/features/mobile/androidBridge.ts`, `client/src-tauri/android-native/{AndromedaFileSaver.kt,AndromedaCallService.kt,NostrBackgroundWatcher.kt,Nip44Decryptor.kt,MainActivity.kt}`.
- **Ограничения:** тексты сообщений никогда не попадают в диагностические логи; временные `blob:` URL очищаются перед сохранением истории.

### 4.5. Игровой оверлей поверх полноэкранных игр (только Windows — улучшено в `v1.3.2`)
- **Функционал:** полупрозрачное click-through окно (`WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) с живыми GIF-аватарками и зелёной подсветкой говорящих (2–6 человек), 4 угла монитора, отступы `X/Y`, режим «все / только говорящие», **рабочий ползунок прозрачности фона `0%–100%`** (прямой альфа-канал `rgba(..., alpha)` в превью и в реальном окне `game-overlay` без потери чёткости текста/аватарки), **адаптивный размер под разрешение активного монитора** (`resolutionFactor = clamp(screenHeight / 1080, 0.85, 1.75)`) + **плавный ползунок масштаба `80%–130%`** (центр `100%`, шаг `1%`, выровнен по одной линии и ширине с прозрачностью), **HiDPI-чёткость без `transform: scale`** (нативные динамические `px` / CSS-переменные, `-webkit-font-smoothing: antialiased`, `text-rendering: optimizeLegibility`, аватарки `>= 128×128`) и 5-секундный тест.
- **Файлы:** `client/src-tauri/src/overlay.rs`, `client/src/features/overlay/overlayMetrics.ts`, `client/src/components/GameOverlay.tsx` (`#/overlay`), `client/src/components/SettingsModal.tsx`, `client/src/components/UserAvatar.tsx`.
- **Ограничения:** **КРИТИЧНО** — никогда не добавлять `"game-overlay"` в статический массив `"windows"` в `tauri.conf.json` (создаётся строго лениво в `overlay.rs`, иначе WebView2 падает с `0x8007139F`); физический размер окна в `overlay.rs` рассчитывается с учётом `resolution_factor` и `scale_factor` активного монитора без обрезки краёв.

### 4.6. Авторизация, настройки, вечное хранилище `AppData`, трей и мобильная оболочка
- **Функционал:**
  - Экран входа (`OnboardingModal.tsx`): 2 вкладки («Создать новый аккаунт», «Войти по ключу» с вставкой из буфера и кнопкой «Войти по QR-коду»), подтверждение выхода (`LogoutConfirmModal.tsx`).
  - Единый фиксированный размер окна `SettingsModal.tsx` на всех 4 вкладках (`max-w-[840px] h-[640px] max-h-[88vh]` на ПК, `h-[90dvh]` на Android); компактная карточка «Состояние сети» (`NetworkStatusSummary.tsx`) + скрытый по умолчанию спойлер «Расширенные настройки сети».
  - Атомарное хранилище `config.json` + `config.json.bak` + `history_<pubkey_prefix>.json` + `avatars/` в `app_data_dir()` (`storage.rs`, `.tmp` + `sync_all()` + `MoveFileExW` / `fs::rename`, `#[serde(default)]`, `deep_merge_json`, `diskConfigHydrated` + `explicitLogout`, одноразовая миграция истории из `localStorage`).
  - Адаптивная оболочка Android (`MobileShell.tsx`, `MobileTabBar.tsx`, `MobileProfileView.tsx`, `platform.ts`): 3 вкладки («Друзья», «Чаты / Звонок», «Профиль / Настройки»), `100dvh`, `adjustResize`, цели `>= 44px`, скрытие чисто десктопных функций.
  - Системный трей Windows (`tray.rs`: ровно 4 пункта — «Открыть Andromeda», «Микрофон», «Наушники», «Выход`), `single-instance`, ручная оптимизация ОЗУ (`trim_working_set`).
- **Файлы:** `client/src/components/SettingsModal.tsx`, `OnboardingModal.tsx`, `LogoutConfirmModal.tsx`, `TitleBar.tsx`, `client/src/features/mobile/*`, `client/src-tauri/src/storage.rs`, `tray.rs`, `performance.rs`, `lib.rs`.

### 4.7. Автономный «Чёрный ящик» телеметрии и экспорт для ИИ (Windows + Android — обновлено в `v1.3.7`)
- **Функционал:** запись событий/аномалий в `session-*.jsonl` (ротация 5 файлов / 15 МБ), 1-я строка `HARDWARE_PROFILE` (OS/CPU/RAM/GPU/экран/аудио), контекст `v`/`os`/`hw`/`appState`/`rtc` в каждой строке (с мгновенным сбросом `rtc.video` при остановке стрима `clearActiveVideoTelemetry()`, фильтрацией `active: false` и точным `peers[].rttMs` + `peers[].transportType` `host`/`srflx`/`relay` из `RTCIceCandidatePairStats` даже в обычных голосовых звонках), последние 12 `breadcrumbs`, дедупликация шума (2 сек), пауза `UI_LAG` в фоне, Rust `panic::set_hook`, двойной скраббер секретов (TS + Rust). Кнопки **«Выгрузить чёрный ящик (.zip)»** (асинхронная упаковка через `tauri::async_runtime::spawn_blocking` без фризов UI; Рабочий стол + Проводник на ПК / Share Sheet на Android) и **«Скопировать лог для ИИ»** (`HARDWARE_PROFILE` + последние 25 ошибок/аномалий).
- **Файлы:** `client/src/features/diagnostics/blackBox.ts`, `client/src-tauri/src/diagnostics.rs`.

### 4.8. Автообновления по воздуху OTA строго внутри настроек и окно «Что нового» (Windows + Android — обновлено в `v1.3.8`)
- **Функционал:** тихая фоновая проверка через 3 сек после старта и каждые 15 мин без внешних кнопок, верхних баннеров и авто-всплывающих окон. При выходе новой версии загорается акцентный бейдж-индикатор на шестерёнке в `Sidebar.tsx` (Windows) и на вкладке «Профиль / Настройки» в `MobileTabBar.tsx` (Android). При нажатии кнопки проверки или установки обновления в настройках (`SettingsModal.tsx` на ПК и `MobileProfileView.tsx` на Android) открывается адаптивное модальное окно **«Что нового»** (`WhatsNewModal.tsx`) с версией и списком изменений, динамически загружаемым из поля `body` GitHub Releases API для целевой версии (`fetchReleaseNotesForVersion` + `sanitizeReleaseNotes`, с резервом на `latest.json` и понятный офлайн-текст — без дублирования текста между `release.yml` и `updaterService.ts`), живым прогресс-баром и кнопками **«Установить сейчас»** и **«Позже»**; единый CI-конвейер `.github/workflows/release.yml` (`generate_release_notes: false`) автоматически собирает и публикует все 3 артефакта (`Andromeda-vX.X.X-setup.exe`, `Andromeda-vX.X.X.apk` и UTF-8 без BOM `latest.json` с `windows-x86_64` minisign и `android-aarch64` с `size`).
- **Файлы:** `client/src/services/updaterService.ts`, `client/src/features/updater/WhatsNewModal.tsx`, `client/src/components/SettingsModal.tsx`, `client/src/components/Sidebar.tsx`, `client/src/features/mobile/androidUpdater.ts`, `client/src/features/mobile/MobileTabBar.tsx`, `client/src/features/mobile/MobileProfileView.tsx`, `client/src-tauri/android-native/AndromedaUpdater.kt`, `.github/workflows/release.yml`.
- **Ограничения:** не менять `identifier` (`app.sparta.messenger`), `pubkey` и URL `latest.json` в `tauri.conf.json`; каждая платформа в `latest.json` обязана иметь строковое поле `signature`; не открывать `WhatsNewModal` автоматически при запуске (только по действию пользователя внутри настроек).

---

## 5. Краткая сводка для ИИ-ассистента (AI Context Block)

> Скопируйте блок ниже целиком и вставьте в начало любого нового чата, чтобы ИИ мгновенно знал архитектуру, стек и правила Andromeda.

```text
ПРОЕКТ: Andromeda v1.3.8 (d:\sparta\, GitHub: Amigosnoir/sparta) — ультралёгкий кроссплатформенный (Windows x64 + Android ARM64) бессерверный P2P-мессенджер для голосовых звонков, 60 FPS демонстрации экрана и P2P-чата.
СТЕК: Tauri 2.13.0 + Rust 1.100.1 (edition 2021, windows-sys 0.59, запрет .unwrap()/.expect()) + React 18.3.1 + TypeScript 5.9.3 + Vite 6.4.6 + Tailwind 3.4.19 + Zustand 5.1.0 (модульные слайсы в client/src/store/slices/) + Android Kotlin 2.2.10 (minSdk 24, targetSdk 37, AGP 9.5.2, Gradle 9.9.2).
СЕТЬ И КРИПТО: 100% бессерверный Nostr (nostr-tools 2.26.1, 6 релеев, NIP-44 v2 с кэшем conversationKey и пакетной расшифровкой 6 событий/тик + батч-слиянием 60мс, secp256k1, kind:0 профиль, kind:3/30000 контакты, kind:4444 self-NIP-44 синхронизация истории чатов и журнала звонков ПК↔Android, kind:24242 сигналинг/статусы/self_sync/QR-авторизация/chat_notify ["t","andromeda-msg"]; локальный оптимистичный кеш lastSeen 30с + моментальный presence_ping на первом релее с since 30с и мгновенным presence_pong + триггер активности на любой входящий сигнал, маяк 18с, оффлайн 48с) + WebRTC Full-Mesh до 6 чел. (2.8с debounce на ICE disconnected, iceRestartGeneration без гонки EXHAUSTED после RECOVERED, graceful hangup звонка перед OTA install) + фоновый pre-warm и параллельные DM-сессии по ключу peerId::remoteDeviceId с гибридной Optimistic UI доставкой (P2P DataChannel файлы до 256 МБ / Nostr NIP-44 с дедупликацией по msgId).
АУДИО, ЗВУКИ И ВИДЕО (v1.3.7+): Opus 48kHz 64–128 kbps FEC/DTX; браузерный NS всегда ВЫКЛ — локальный RNNoise AI (@shiguredo/rnnoise-wasm 2025.1.5 в AudioWorkletNode) + DSP с асинхронным yieldAudioInitFrame; звуки интерфейса нормализованы к 0 dBFS с DynamicsCompressorNode и setSinkId (на Android нативный AndromedaSoundPlayer.kt с жёсткими потоками ОС); стрим экрана Windows WGC с плавным ramp-up битрейта (0–2с/2–4.5с/4.5с+), раздельными потолками 30/60 FPS, защитой нижнего порога разрешения (scaleResolutionDownBy <= 2.0, без падения в 320x200), адаптивным contentHint (detail/motion), SDP x-google-*-bitrate на все видеокодеки и нативным WASAPI Shared Loopback fallback системного звука (system_audio.rs + systemAudioBridge.ts).
ЧАТ, ССЫЛКИ И ЗАЩИТА ОКНА: Ввод и отправка текста в ChatPanel.tsx (изолированный ChatComposerForm + мемоизированный ChatMessageRow + двухфазный рендер 16→50 сообщений с подгрузкой +50 и contain: layout style) активны с 0-й мс без фризов; передача файлов до 256 МБ; текст выделяется (select-text), URL http(s):// кликабельны и открываются во внешнем браузере (Win32 ShellExecuteW / Android ACTION_VIEW); глобальный перехват contextmenu + блокировка F5/Ctrl+R/Cmd+R в production (appGuards.ts); кастомное меню «Копировать текст» / «Копировать ссылку».
УВЕДОМЛЕНИЯ, ДИАГНОСТИКА И ANDROID ФОН: На Windows — нативные системные уведомления Shell_NotifyIconW/NIF_INFO (notifications.rs). На Android — постоянный Foreground Service (AndromedaCallService.kt) + NostrBackgroundWatcher.kt + Nip44Decryptor.kt (AndroidKeyStore AES/GCM, без nsec) + IncomingCallActivity.kt + AndromedaFileSaver.kt; все 10 нативных файлов зеркалируются в client/src-tauri/android-native/. «Чёрный ящик»: асинхронная ZIP-выгрузка (spawn_blocking), мгновенный сброс rtc.video при остановке стрима и точные peers[].rttMs / transportType (host/srflx/relay) даже в обычных голосовых звонках.
КЛЮЧЕВЫЕ МОДУЛИ: client/src/store/useAppStore.ts + store/slices/{types,storeShared,authProfileSlice,friendsPresenceSlice,voiceAudioSlice,callWebRtcSlice,screenStreamSlice,chatHistorySlice,settingsUiSlice}.ts, webrtc/{meshManager,audioEngine,screenCapture,sdpUtils,dataChannel}.ts, services/{nostrSignaling,tauriBridge,updaterService}.ts, utils/{sounds,chatLinks,appGuards,avatar,identity}.ts, components/ChatPanel.tsx, features/{voice,video/systemAudioBridge,overlay,profile,nostr/historySync,nostr/multiDeviceSync,mobile,updater,diagnostics}/, src-tauri/src/{lib,storage,overlay,incoming_call,notifications,system_audio,tray,ptt,capture,performance,game_activity,diagnostics}.rs.
ВХОДЯЩИЕ ВЫЗОВЫ И ОБНОВЛЕНИЯ: На Windows при свёрнутом/неактивном окне лениво открывается плавающее окно #/incoming-call (incoming_call.rs + IncomingCallWindow.tsx) с рингтоном; на Android — IMPORTANCE_HIGH уведомление + IncomingCallActivity.kt (в т.ч. при закрытом UI/блокировке); 4с ретрансляция call_invite во время 30с дозвона + self_sync ПК↔телефон. Обновления строго в настройках (бейдж у шестерёнки / «Профиль») с окном «Что нового» (WhatsNewModal.tsx), динамически подтягивающим описание из GitHub Releases API (updaterService.ts). Оверлей HiDPI без transform:scale (80–130%, 0–100% opacity, clamp(h/1080, 0.85, 1.75)).
ДИАГНОСТИКА И ХРАНЕНИЕ: Атомарные config.json + history_<pubkey_prefix>.json (с .bak и одноразовой миграцией из localStorage) + avatars/ в app_data_dir(); «Чёрный ящик» session-*.jsonl (HARDWARE_PROFILE, перехват RTCPeerConnection/getStats/getDisplayMedia, breadcrumbs, скраббер секретов, экспорт .zip + «Скопировать лог для ИИ»).
ЖЁСТКИЕ ПРАВИЛА (AGENTS.md / .cursorrules):
1) Сначала читать FEATURES.md и AGENTS.md; не ломать и не переставлять десктопный UI (>= 768px), заголовок «Andromeda готова к звонкам», единственную шестерёнку в Sidebar и 4 пункта трея.
2) НИКОГДА не добавлять "game-overlay" или "incoming-call" в статический "windows" в tauri.conf.json (только ленивое создание в Rust).
3) НИКОГДА не удалять вшитые реквизиты Metered TURN в types/app.ts и не коммитить секреты/nsec.
4) Сборка и кэши Rust/Android/Gradle строго на D:\DevCache\; проверка перед релизом: tsc, vite build, cargo clippy (0 warnings, без unwrap/expect), cargo check --target aarch64-linux-android, 100% идентичность android-native/ и gen/android/app/src/main/.
5) РЕЛИЗЫ GITHUB И RELEASE NOTES: автосборка CI (.github/workflows/release.yml, generate_release_notes: false) строго 3 файлов (Andromeda-vX.X.X-setup.exe, Andromeda-vX.X.X.apk, latest.json в UTF-8 без BOM), НЕ копировать .apk на Desktop; ВСЕ описания релизов писать только простым живым русским языком для обычных пользователей с заголовками ✨ Что нового / 🛠 Исправлено / ⚡ Улучшено, со СТРОГИМ ЗАПРЕТОМ на обратные кавычки, код, имена файлов, API, протоколы, хеши коммитов и технический жаргон.
```
