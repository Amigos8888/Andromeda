# ANDROMEDA — Память проекта, правила модульности и запреты

> **ОБЯЗАТЕЛЬНО К ПРОЧТЕНИЮ ПЕРЕД КАЖДЫМ ЗАДАНИЕМ.**
> Этот документ (и его точная копия `.cursorrules`) является единым источником правил для всех будущих сессий ИИ и разработчиков в репозитории `d:\sparta\`.
> Актуальная версия реестра: **`v1.3.3`**.

---

## 0. Постоянные регламенты разработки и публикации релизов (ОБЯЗАТЕЛЬНО)

### Раздел А — Работа с картой функций (`FEATURES.md`)
- Перед планированием или написанием любого нового кода агент **обязан первым делом прочитать `d:\sparta\FEATURES.md`**, чтобы не дублировать уже существующий функционал и не ломать текущую архитектуру.
- Перед каждым релизом агент **обязан обновить `d:\sparta\FEATURES.md`**, добавив туда все новые функции, точные версии технологий и обновив блок **«Краткая сводка для ИИ-ассистента»**.

### Раздел Б — Регламент публикации релизов на GitHub (ПОСТОЯННОЕ ПРАВИЛО)
- **Правило строго 3 файлов в GitHub Releases:** в каждый опубликованный релиз `v<версия>` разрешено загружать **только 3 файла** и ни одного лишнего (никаких `.msi`, `.nsis.zip`, отдельных `.sig`, дубликатов `.exe`, временных черновиков/drafts):
  1. `Andromeda-v<версия>-setup.exe`
  2. `Andromeda-v<версия>.apk`
  3. `latest.json`
  - **Обязательная пост-проверка:** сразу после публикации выполнить `gh release view v<версия>` и проверить список ассетов — при наличии любого лишнего файла немедленно удалить его (`gh release delete-asset`), а сам релиз обязан быть опубликован (`isDraft: false`).
- **Запрещено копировать `.apk` на Рабочий стол:** никогда не копировать собранный `.apk` на Рабочий стол (`Desktop`) — файл сразу публикуется только в GitHub Releases из артефакта сборки или временной директории.
- **Кодировка UTF-8 без кракозябр:** `latest.json` и файл описания релиза `release-notes.md` обязаны создаваться и загружаться строго в **UTF-8 без BOM** (`[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` или Node.js `fs.writeFileSync(..., "utf8")`), чтобы никогда не появлялись символы `Ð§Ñ‚Ð¾...`.
- **Правило красивого оформления описания релиза на GitHub (body страницы GitHub Releases):** оформлять на понятном русском языке строго в единой структурированной форме с эмодзи-заголовками и буллитами:
  - `### ✨ Что нового (Добавлено)`
  - `### 🛠 Исправлено`
  - `### ⚡ Улучшено и оптимизировано`
  - `### 📦 Состав релиза` (краткое перечисление `Andromeda-v<версия>-setup.exe`, `Andromeda-v<версия>.apk` и `latest.json` для автообновления по воздуху)
- **Формат поля `notes` внутри `latest.json` (для встроенного блока «Обновление приложения» в `SettingsModal.tsx` и Android `MobileProfileView.tsx`):** писать **только простым, понятным русским языком для обычных пользователей** в виде списков **«Что добавлено:»** и **«Что исправлено:»** с обычными маркерами `•`. **Запрещено** писать в `latest.json` технические коды, хэши коммитов, имена файлов/компонентов (`SettingsModal.tsx`, `NIP-44`, `UTF-8`, `aarch64`) и сырые символы Markdown (`###`, `**`, `` ` ``).

---

## 1. Заморозка расположения старых функций и кнопок (СТРОГИЙ ЗАПРЕТ НА ПЕРЕСТАНОВКУ UI)

- При добавлении новых функций или улучшении существующих **категорически запрещено** менять расположение, порядок, вкладки, структуру и дизайн уже существующих кнопок, настроек, панелей и элементов интерфейса.
- Все существующие функции должны оставаться **ровно на своих привычных местах**, зафиксированных в разделе 5 («Реестр реализованных функций»).
- Новые элементы разрешено только аккуратно добавлять в свободное место или строго туда, куда прямо указал пользователь.
- **Запрещено** делать редизайн, переименовывать существующие вкладки/кнопки, удалять рабочие кнопки или «оптимизировать» вёрстку существующих экранов без прямого приказа пользователя.
- **Одна кнопка настроек:** кнопка шестерёнки находится **только** в нижней панели профиля слева (`Sidebar.tsx`) — НЕ добавлять дублирующую кнопку настроек в нижнюю панель звонка (`ControlDock.tsx`).
- **Главный экран вне звонка:** текст заголовка **`«Andromeda готова к звонкам»`** в `CallStage.tsx` запрещено менять без прямого указания пользователя.

---

## 2. Правило модульной архитектуры («код по полочкам»)

- Каждая функциональная область должна быть логически и физически изолирована в своей профильной папке `client/src/features/<module>/` и не смешиваться в одном файле с другими доменами:
  - `client/src/features/voice/` — голосовой чат, микрофон, нейросетевое шумоподавление RNNoise AI (`rnnoiseWorklet.ts`, `noiseSuppressor.ts`), проверка микрофона (`MicTestCard.tsx`), DSP-фильтры, Noise Gate, Push-to-Talk;
  - `client/src/features/video/` — демонстрация экрана, захват видео и системного звука, плеер и телеметрия;
  - `client/src/features/overlay/` — игровой оверлей (`game-overlay`), синхронизация состояния и виджет поверх игр;
  - `client/src/features/profile/` — профиль, живые GIF/WebP аватарки, карточка друга (`FriendProfileModal.tsx`), блок игровой активности (`GameActivityCard.tsx`), SAO-бейджи (`saoBadges.ts`, `CreatorBadge.tsx`), ключи `nsec`, QR-код входа с телефона (`NsecQrModal.tsx`, `qrCodeEncoder.ts`), выход/вход, постоянное хранение в `AppData`;
  - `client/src/features/nostr/` — релеи Nostr, шифрование NIP-44, контакты (`kind: 3` / `kind: 30000`), синхронизация ПК+телефон (`multiDeviceSync.ts`), компактный статус сети (`NetworkStatusSummary.tsx`), статусы, игровая активность, P2P-чат;
  - `client/src/features/mobile/` — определение Android и узкого экрана (`< 768px`), мобильная оболочка с нижней панелью вкладок (`MobileShell.tsx`, `MobileTabBar.tsx`, `MobileProfileView.tsx`, `platform.ts`), нативный JS-мост Android (`androidBridge.ts`) и OTA-обновлятель APK (`androidUpdater.ts`);
  - `client/src/features/diagnostics/` — автономный «Чёрный ящик» (`blackBox.ts`), телеметрия железа/WebRTC/FPS и выгрузка `.zip`;
  - `client/src/features/updater/` — проверка, загрузка и установка OTA-обновлений с GitHub Releases.
- **Запрещено без необходимости перемещать уже работающие старые файлы** (`client/src/components/`, `client/src/webrtc/`, `client/src/services/`, `client/src/utils/`), чтобы не ломать импорты и не вносить регрессии.
- **Все новые функции и крупные доработки** обязательно оформлять как отдельные изолированные модули/компоненты внутри соответствующей папки `client/src/features/<module>/` и подключать в существующий UI минимальным кодом интеграции.
- **Изоляция правок:** при редактировании одного модуля (например, `profile/`) категорически запрещено изменять файлы других модулей (`voice/`, `video/`, `overlay/`, `nostr/` и т.д.), если это не требуется задачей напрямую.

---

## 3. Правило против дублирования и случайного удаления (выполнять перед каждым запросом)

1. **Сначала читай память и реальный код:** перед любыми правками всегда читай `AGENTS.md` и проверяй актуальные файлы в `client/src/` и `client/src-tauri/src/`.
2. **Стоп-проверка на дубликаты:** если пользователь просит добавить функцию, которая **уже реализована** в реестре ниже или в коде — **НЕ пиши её заново и НЕ создавай дубликат**; сообщи пользователю, где именно она уже находится, и уточни, нужно ли её доработать.
3. **Точечная доработка без потерь:** если пользователь просит изменить существующую функцию — аккуратно доработай текущий модуль на его месте, не удаляя и не ломая соседнюю логику.
4. **Синхронное обновление реестра после релиза:** после каждого успешного релиза обязательно дописывай новые функции в раздел 5 («Реестр реализованных функций») одновременно в `AGENTS.md` и `.cursorrules` (оба файла должны оставаться полностью идентичными).

---

## 4. Неприкосновенные модули и правила безопасного кода (ЗАПРЕЩЕНО УДАЛЯТЬ И ЛОМАТЬ)

- **Голосовые звонки WebRTC, RNNoise AI и комнаты до 6 человек (`MAX_ROOM_PARTICIPANTS = 6`):**
  - Запрещено ломать голосовой handshake в `meshManager.ts` и `audioEngine.ts`: `ensureLocalMicReady`, выделенный `voiceSender` (отдельный `sendrecv` transceiver #1 с `priority: "high"`, `networkPriority: "high"`, Opus `useinbandfec=1;usedtx=1`), буферизация `earlyIceCandidates`, Perfect Negotiation (`isPolite` + `rollback`), DOM-смонтированные `<audio autoPlay playsInline>` с `audioEngine.resumeContextIfNeeded()`.
  - **Нейросетевое шумоподавление RNNoise AI (`@shiguredo/rnnoise-wasm`):** браузерный WebRTC `noiseSuppression` ВСЕГДА выключен (`noiseSuppression: false` в `getUserMedia` на Windows и Android, чтобы не дублировать шумодав). Вместо него работает локальный WASM `AudioWorkletNode` (`rnnoiseWorklet.ts` + `noiseSuppressor.ts`, 480 сэмплов @ 48 кГц с нулевыми аллокациями в `process()` и ресемплингом для устройств не 48 кГц) внутри единого мягкого студийного DSP-тракта (`High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate: порог по умолчанию -58 dB, hold 400 мс, release 260 мс, гистерезис 4 dB, мягкий пол затухания 0.08 / -22 dB при активном RNNoise -> Мягкий компрессор -24 dB / knee 24 / ratio 2.5`), общего для звонка и `MicTestCard.tsx` (включая 7-секундную запись и воспроизведение в ОЗУ). При отсутствии `AudioWorklet`/WASM выполняется безопасный пропуск без фолбэка на браузерный WebRTC NS.
  - **Защита голоса в полноэкранных играх (`audioEngine.ts`):** во время звонка сохранять тихий keepalive-осциллятор (`20 Hz`, `0.00001`), 1-сек watchdog `AudioContext.state !== "running"`, автовосстановление трека микрофона (`track.onended` / `track.onmute` / `devicechange` → `voiceSender.replaceTrack`) без разрыва звонка и перезапуск `<audio>.play()` при фокусе/переподключении ICE.
  - **Гарантированный детектор речи собеседников (`audioEngine.ts` + `meshManager.ts`):** анализатор удалённого аудио привязан к `track.id` (пересоздаётся при повторных `ontrack`, ICE-restart и `addtrack`/`removetrack`), использует `await ctx.resume()` перед `MediaStreamAudioSourceNode` + `AnalyserNode(fftSize=256)` с тихим `vadSinkGain(0.00001)` + `RTCRtpReceiver.getSynchronizationSources()` `audioLevel`, порог `RMS >= 0.012`, удержание `250 мс`.
  - **Железобетонный тихий автореконнект P2P (`meshManager.ts` + `audioEngine.ts`):** отслеживает `pc.iceConnectionState`, `pc.connectionState`, `window.online` и `navigator.connection.onchange`; при `disconnected > 2.5с` или немедленно при `failed` запускает тихий `pc.restartIce()` + `offer({ iceRestart: true })` (с откатом зависшего `have-local-offer`) без выброса из комнаты; защита от шторма — не чаще `1` раза в `4с` на пира, до `5` попыток с экспоненциальным backoff и автосбросом при `connected`; после восстановления проверяет `AnalyserNode` и `<audio>.play()` (`verifyRemoteVoicePlayback`) и пишет события `WEBRTC_ICE_RESTART_*` в «Чёрный ящик».
- **Демонстрация экрана CBR-Lock 60 FPS (`screenCapture.ts`, `sdpUtils.ts`, `meshManager.ts`, `performance.rs`, `StreamPlayer.tsx`):**
  - Жёсткая фиксация разрешения (`applyLockedTrackConstraints`: `width/height: { exact }`, `frameRate: { ideal, min }`, `resizeMode: "none"`, `contentHint = "motion"`, с fallback на `ideal`), `scaleResolutionDownBy: 1.0`, `degradationPreference: "maintain-framerate"`.
  - Фиксатор битрейта CBR-Lock + SDP `a=fmtp` (`x-google-min/start/max-bitrate`) + 1.5-сек watchdog `screenWatchdogTimer`: `1080p/Native/2K/4K @ 60 FPS` → `min 20 / max 25 Мбит/с`; `720p` или `30 FPS` → `min 12 / max 15 Мбит/с`.
  - Во время стрима на Windows включается `HIGH_PRIORITY_CLASS` и отключается EcoQoS (`set_screen_share_priority` в `performance.rs`), при остановке стрима/выходе из звонка всё штатно откатывается.
  - Полная изоляция `screenVideoSender` и `screenAudioSender` (отдельные `sendonly` трансиверы) от голосового `voiceSender`.
  - В `tauri.conf.json` сохранять флаги `additionalBrowserArgs` (включая `--enable-hardware-overlays --disable-frame-rate-limit --disable-gpu-vsync` и GPU/anti-throttling флаги), а в `StreamPlayer.tsx` — GPU-композитирование `<video>` (`translateZ(0)`, `will-change: transform`, фикс зелёного экрана и бейджи `GPU`/`CPU`).
- **Вшитые реквизиты TURN-сервера Metered (`client/src/types/app.ts`):**
  - `DEFAULT_TURN_URLS`: `turn:standard.relay.metered.ca:80, turn:standard.relay.metered.ca:80?transport=tcp, turn:standard.relay.metered.ca:443, turns:standard.relay.metered.ca:443?transport=tcp`
  - `DEFAULT_TURN_USERNAME`: `162a94bdeef2d2fea750a067`
  - `DEFAULT_TURN_CREDENTIAL`: `eIlaKVtLBOCkjaW9`
  - `turnEnabled: true` по умолчанию. Запрещено удалять или очищать эти реквизиты.
- **Сеть Nostr (`client/src/services/nostrSignaling.ts`, `client/src/features/nostr/multiDeviceSync.ts`, `client/src/types/app.ts`):**
  - Шифрование NIP-44 v2 (`secp256k1`), метаданные профиля `kind: 0` (включая `about`, без перезаписи кастомного био старой строкой `"Andromeda P2P Messenger"`), резервный список контактов `kind: 3` + `kind: 30000` (`["d", "andromeda-friends"]`), эфемерный сигналинг `kind: 24242` (включая `currentGame` в presence) и 6 проверенных релеев (`wss://nostr.mom`, `wss://nos.lol`, `wss://relay.angor.io`, `wss://relay.nostr.net`, `wss://nostr.bitcoiner.social`, `wss://offchain.pub`).
  - **Многоустройственная защита (ПК + Android на одном `npub`):** эхо-сигналы от собственного `pubkey` и собственного `CURRENT_DEVICE_ID` строго игнорируются; синхронизация ответа/отклонения вызова между своими устройствами идёт по самошифрованному каналу `enc: "self_sync"`, а WebRTC Offer/Answer/ICE пинятся на `fromDeviceId` / `toDeviceId` без конфликтов.
- **Игровой оверлей (`game-overlay`) — КРИТИЧНО ДЛЯ ЗАПУСКА НА WINDOWS:**
  - В `client/src-tauri/tauri.conf.json` в массиве `"windows"` должно быть **ТОЛЬКО одно статическое окно `"main"`**.
  - **НИКОГДА не добавлять `"game-overlay"` в статический `"windows"` в `tauri.conf.json`** (иначе WebView2 на Windows падает при старте с `ERROR_INVALID_STATE / 0x8007139F`).
  - Окно `game-overlay` создаётся исключительно **лениво и динамически** в `client/src-tauri/src/overlay.rs` через `WebviewWindowBuilder::new(...)` внутри `async fn set_game_overlay_visible` с копированием `additionalBrowserArgs` от `"main"`, только во время активного звонка (когда главное окно не в фокусе/свёрнуто) или 5-сек теста, и закрывается при выходе из звонка.
  - В `overlay.rs` применяются нативные Win32-стили `WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` + `SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)` с фоновым keepalive каждые 2 сек (аккуратно останавливается при закрытии), расчёт высоты по фактическому числу участников + запас `+24px` снизу и позиционирование строго в экранных координатах `monitor.position()`. В `GameOverlay.tsx` сохранять `transition: none` на контейнере раскладки.
  - В `client/src-tauri/capabilities/default.json` сохранять `"platforms": ["linux", "macOS", "windows"]` и `"windows": ["main", "game-overlay", "incoming-call"]`; для Android использовать отдельный `client/src-tauri/capabilities/mobile.json` (`"platforms": ["android", "iOS"]`, `"windows": ["main"]`). Никогда не добавлять `"game-overlay"` или `"incoming-call"` в статический `"windows"` в `tauri.conf.json`.
  - Десктопные модули/плагины Rust (`overlay.rs`, `tray.rs`, `ptt.rs`, `game_activity.rs`, `single-instance`, `updater`, `process`, Windows API) и зависимости в `Cargo.toml` всегда изолировать через `#[cfg(not(target_os = "android"))]` с безопасными no-op заглушками для Android.
  - В `client/src/main.tsx` оба маршрута (`<App />` и `<GameOverlay />`) всегда обёрнуты в `<ErrorBoundary>`.
- **Заморозка десктопа (`>= 768px`) и полнофункциональный Android (`< 768px` / `android-native/`):**
  - На экранах `>= 768px` (на ПК) дизайн, расположение кнопок и поведение десктопной версии неизменны.
  - На Android и экранах `< 768px` чисто десктопные функции (Игровой оверлей, Демонстрация экрана ПК, Win32 Push-to-Talk, Автозапуск с Windows, Windows RAM-тример, детектор процессов Windows, десктопный OTA) скрыты, при этом просмотр чужих стримов (включая полноэкранный поворот в альбомную ориентацию `sensorLandscape`), RNNoise AI + мягкий DSP, 7-сек запись проверки микрофона, чистая карточка профиля друга, статусы запущенных ПК-игр друзей, тихий `ICE Restart` при смене Wi-Fi ↔ 4G/5G, автономный «Чёрный ящик» (ZIP + Android Share Sheet) и встроенное OTA-обновление APK с GitHub Releases работают полностью.
  - **Фоновая работа звонка и релеев Nostr на Android (`client/src-tauri/android-native/` ↔ `gen/android/app/src/main/`):** двухрежимный нативный Foreground Service `AndromedaCallService.kt` (`DATA_SYNC` в режиме ожидания `online` со статусным уведомлением `Andromeda • В сети` / `Подключено релеев: N/6 • Ожидание звонков и сообщений`, и `MICROPHONE | MEDIA_PLAYBACK` в режиме активного звонка `in_call` с таймером и интерактивными кнопками «Микрофон» / «Завершить звонок» прямо в шторке), удержание `PARTIAL_WAKE_LOCK` + `WifiLock`, мягкий запрос `POST_NOTIFICATIONS` на Android 13+, карточка отключения экономии батареи (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`) в `MobileProfileView.tsx`, логирование `ANDROID_FG_SERVICE_*` в «Чёрный ящик» и защита `MainActivity.onPause()` / `onStop()` (`activeWebView?.onResume(); activeWebView?.resumeTimers()`), чтобы WebView, WebRTC микрофон и сокеты 6 релеев Nostr не засыпали при сворачивании. Все 5 нативных Android-файлов (`AndroidManifest.xml`, `file_paths.xml`, `MainActivity.kt`, `AndromedaCallService.kt`, `AndromedaUpdater.kt`) зеркалируются в Git-отслеживаемую папку `client/src-tauri/android-native/`.
- **Профиль, живые GIF-аватарки, SAO-бейджи, `nsec` и гарантированное сохранение конфига:**
  - Живые `.gif` и анимированные `.webp` (до `3 МБ`) НЕ пропускать через `<canvas>` (иначе пропадёт анимация); статичные фото (`PNG`/`JPG`/статичный `WebP`) обрезать до `256×256` (~70 КБ).
  - **Постоянное атомарное хранилище (`storage.rs` + `useAppStore.ts`):** все настройки пользователя, ключи `nsec`/`npub`, профиль, контакты, аудиоустройства, уровни громкости, RNNoise/DSP, сеть, оверлей и аватар хранятся в постоянной системной папке `app.path().app_data_dir()` (`config.json`, резервный снимок `config.json.bak` и `avatars/`, с автоматической миграцией из старой `app_config_dir()` и `localStorage` при обновлении Windows/Android), с безопасным `#[serde(default)]`, рекурсивным `deep_merge_json`, защитой от перезаписи профиля до стартовой гидратации (`diskConfigHydrated` + `explicitLogout`), принудительным сохранением перед OTA-обновлением и атомарной записью через `.tmp` + `sync_all()` + `MoveFileExW` (Windows) / `fs::rename` (Android/Unix).
  - **СТРОГИЙ ЗАПРЕТ НА СЕКРЕТЫ:** в репозитории, коде, логах и коммитах НИКОГДА не хранить приватные ключи `nsec1...`, пароли или ключи подписи. SAO-бейджи (`saoBadges.ts`) привязаны исключительно к публичным 64-hex ключам `pubkey`.
  - Выход с подтверждением, показ/копирование `nsec1...` и повторный вход по `nsec1...` / 64-hex с восстановлением `kind: 0` и `kind: 3` без перезаписи пустым профилем.
- **Автономная диагностика «Чёрный ящик» (`diagnostics.rs` + `blackBox.ts`) и правило аппаратной адаптивности:**
  - Сессионные JSONL-логи пишутся в `app_log_dir()/diagnostics/` (Windows) или `app_cache_dir()/diagnostics/` (Android) с ротацией (максимум 5 файлов и не более 15 МБ), а на машине разработчика дублируются в `d:\sparta\diagnostics\` (папка добавлена в `.gitignore`). Присланные друзьями/пользователями архивы и логи складываются в `d:\sparta\diagnostics\friends\`. На Android `export_black_box_zip` собирает `.zip` в `cacheDir/diagnostics/` и открывает системный Share Sheet (`shareDiagnosticFile`).
  - **Обязательный формат первой строки лога — `"type": "HARDWARE_PROFILE"`:** содержит `os`, `cpu`, `ramGb`, список видеоадаптеров (`gpus` через WinAPI + WebGL `UNMASKED_RENDERER_WEBGL`), разрешение и частоту монитора (`screen`), названия аудиоустройств и `appVersion`. Приватные ключи `nsec`, пароли и тексты переписок строго вырезаются скраббером в TS и Rust.
  - **ОБЯЗАТЕЛЬНОЕ ПРАВИЛО АППАРАТНОЙ АДАПТИВНОСТИ ПРИ РАЗБОРЕ ЛОГОВ:** при анализе «чёрных ящиков» из `d:\sparta\diagnostics\` и `d:\sparta\diagnostics\friends\` всегда сопоставляй аномалии (`"ANOMALY": true`, падения FPS, задержки энкодера, обрывы WebRTC/ICE, глюки `AudioWorklet`) с паспортом железа `"HARDWARE_PROFILE"` (слабый CPU, встроенная графика iGPU vs дискретная dGPU, малый объём ОЗУ, 44.1 кГц аудиоустройства, частота монитора). Внедряй целевые адаптивные фолбэки для слабого железа так, чтобы **НИКОГДА не ухудшать качество, битрейт и производительность на мощных ПК**.
- **OTA-автообновления и совместимость:**
  - НЕ менять `identifier` (`app.sparta.messenger`) и URL обновлений (`https://github.com/Amigosnoir/sparta/releases/latest/download/latest.json`) в `tauri.conf.json`.
  - Сохранять тихую проверку обновлений через `3 секунды` после запуска и каждые `15 минут`.
  - **Чистый 3-файловый релиз на GitHub Releases:** каждый релиз `vX.X.X` содержит строго 3 файла — `Andromeda-vX.X.X-setup.exe`, `Andromeda-vX.X.X.apk` и единый `latest.json` (с `platforms["windows-x86_64"]` + minisign `signature` и `platforms["android-aarch64"]` с `version`, `url`, строковым `signature` для совместимости с `tauri-plugin-updater` и `size`). `androidUpdater.ts` читает `latest.json` первым с резервным фолбэком на GitHub API.
- **Безопасный код в Rust (`client/src-tauri/src/`):**
  - **ЗАПРЕЩЕНО** использовать `.unwrap()` и `.expect()` во всём Rust-коде `client/src-tauri/src/` (проверять через `cargo clippy -- -W clippy::unwrap_used -W clippy::expect_used -D warnings`). Использовать только безопасную обработку `Result` / `Option` (`if let Some(...)`, `if let Ok(...)`, `.unwrap_or_default()`, `.map_err(...)`).
  - Сохранять panic-hook запись в `app_config_dir()/crash.log` (`storage.rs`) и корректную фокусировку в `tauri-plugin-single-instance`.
- **Сборка и CI:**
  - Всегда проверять `npm.cmd run build` (`tsc --noEmit && vite build`), `cargo clippy --offline --all-targets -- -W clippy::unwrap_used -W clippy::expect_used -D warnings` и `cargo check --offline --target aarch64-linux-android` с 0 ошибок и 0 предупреждений перед коммитом.
  - Обновлять единую версию одновременно в `client/package.json`, `client/package-lock.json`, `client/src-tauri/tauri.conf.json`, `client/src-tauri/Cargo.toml`, `client/src/services/updaterService.ts`, `client/src/features/diagnostics/blackBox.ts` и `.github/workflows/release.yml`.
  - **Локальные кэши разработки перенесены на `D:\DevCache\`** (для экономии места на системном диске `C:`): все сборки Rust и Android обязаны использовать `ANDROID_HOME=D:\DevCache\Android\Sdk`, `ANDROID_SDK_ROOT=D:\DevCache\Android\Sdk`, `NDK_HOME=D:\DevCache\Android\Sdk\ndk\27.2.12479018`, `GRADLE_USER_HOME=D:\DevCache\gradle`, `CARGO_HOME=D:\DevCache\cargo`, `RUSTUP_HOME=D:\DevCache\rustup` и пути в `PATH` (`D:\DevCache\cargo\bin`, `D:\DevCache\Android\Sdk\platform-tools`, `D:\DevCache\Android\Sdk\cmdline-tools\latest\bin`); не воссоздавать `.cargo`, `.rustup`, `.gradle` или `Android\Sdk` на диске `C:`.

---

## 5. Реестр уже реализованных функций и их расположения (на момент `v1.3.3`)

### 5.1. Верхняя системная панель окна (`TitleBar.tsx`)
- **Слева:** логотип `Λ` и заголовок `Andromeda` (область перетаскивания окна `data-tauri-drag-region`).
- **Справа:**
  - Кнопки управления окном: Свернуть (`_`), Развернуть/Восстановить (`□`), Свернуть в системный трей (`×`). (Кнопки и баннеры обновлений из шапки полностью убраны — обновления доступны строго внутри настроек.)

### 5.2. Левая боковая панель (`Sidebar.tsx`, фиксированная ширина `240px`)
- **Шапка слева:** логотип `Λ`, название `ANDROMEDA`, текущая версия `vX.X.X`, индикатор подключения к релеям Nostr (`N/6`, клик открывает настройки).
- **Блок «Друзья — онлайн/всего»:**
  - Кнопка обновления статусов друзей (`RefreshCw`).
  - Кнопка `+` («Добавить друга по ID» в формате `Никнейм#0000`, синхронизация `kind: 3`).
  - Список друзей (сортировка: `в звонке` → `в сети` → `не беспокоить` → `не в сети`): клик по аватару/нику открывает карточку профиля друга (`FriendProfileModal.tsx`); живой GIF/фото аватар (`UserAvatar.tsx`), SAO-бейдж (`CreatorBadge.tsx`), точка статуса, подпись игровой активности (`Играет в <Game>`), счётчик непрочитанных ЛС, кнопки «Позвонить / Пригласить в звонок», «Личный P2P-чат», «Удалить из списка».
- **Нижняя панель собственного профиля (слева снизу):**
  - Клик по аватару или имени открывает всплывающее меню:
    - 3 статуса: **«В сети»** (зелёный), **«Не беспокоить»** (красный, тихий режим без звуков), **«Невидимый / Офлайн»** (серый).
    - Разделитель и красная кнопка **«Выйти из профиля»** (открывает `LogoutConfirmModal.tsx`).
  - Клик по `Ник#1234` копирует ID в буфер обмена; отображается SAO-бейдж и текущая запущенная игра Windows.
  - Единственная кнопка настроек (**шестерёнка** `Settings`, открывает `SettingsModal.tsx`); при наличии доступного обновления на шестерёнке загорается аккуратный зелёный бейдж-индикатор.

### 5.3. Главная зона и голосовая комната (`CallStage.tsx`, `StreamPlayer.tsx`, `ControlDock.tsx`)
- **Экран вне звонка (`CallStage.tsx`):**
  - Заголовок **`«Andromeda готова к звонкам»`** (неприкосновенен).
  - Карточка постоянного ID пользователя с кнопкой «Копировать».
  - Список друзей в сети (с SAO-бейджами и текущей игрой) для быстрого звонка в 1 клик.
- **Экран активного звонка (до 6 участников, `CallStage.tsx`):**
  - Верхняя полоса комнаты: таймер звонка, кнопка «Пригласить» (`InviteModal.tsx`), кнопка открытия чата звонка с бейджем непрочитанных.
  - Сетка карточек участников: живая GIF/фото аватарка, SAO-бейдж, зелёная обводка при речи (`speaking-ring` / `speaking-card` по `track.id` + `getSynchronizationSources()`), статус `В эфире`, метка транспорта `P2P / TURN · RTT`, значки выключенного микрофона/наушников, индивидуальный ползунок громкости собеседника (`0–200%`), кнопка просмотра/скрытия стрима.
- **Просмотр демонстрации экрана (`StreamPlayer.tsx`):**
  - Переключатель активных стримов участников и своего предпросмотра (скрытый предпросмотр ставится на паузу).
  - Живая телеметрия: разрешение, FPS, битрейт Mbps, кодек (`H264`/`AV1`/`VP9`/`VP8`) + цветной бейдж `GPU`/`CPU`, транспорт `P2P`/`TURN` и RTT.
  - Кнопка «Скрыть» (свернуть окно просмотра стрима без выхода из трансляции).
  - Нижняя панель плеера: для чужого стрима — отдельная громкость звука стрима (`0–200%`); для своего стрима — переключение `60 / 30 FPS` и «Плавность / Качество» на лету; справа — `Picture-in-Picture` (PiP) и полноэкранный режим с GPU-композитированием (`translateZ(0)`, `will-change: transform`, фикс зелёного экрана; на Android/телефоне полноэкранный режим занимает `fixed inset-0 h-[100dvh] w-screen bg-black` с `object-contain`, `safe-area`, автоматическим переворотом в альбомную ориентацию `sensorLandscape`, скрытием системных панелей и авторазворотом при физическом повороте телефона).
- **Нижняя панель управления звонком (`ControlDock.tsx`):**
  - Полностью скрыта и удалена из DOM на стартовом экране ожидания («Andromeda готова к звонкам», когда `activeRoomId === null`), без пустого отступа снизу.
  - Появляется только внутри активного звонка/комнаты; порядок кнопок строго зафиксирован: **Микрофон** (с бейджем активной клавиши `PTT`), **Наушники (Deafen)**, **«Стрим экрана» / «Стоп стрим»** (открывает `StreamConfigModal.tsx`, скрыта на Android), красная кнопка **«Выйти»**.

### 5.4. Боковая панель чата (`ChatPanel.tsx`, справа `320px`, сворачиваемая)
- P2P DataChannel чат для активного звонка и личных сообщений (DM) с друзьями без сервера (история канала ограничена 300 сообщениями с автоматическим `URL.revokeObjectURL` и очисткой буферов при обрыве канала).
- Клик по аватару/нику в шапке DM открывает `FriendProfileModal.tsx`.
- Живые GIF/фото аватарки собеседников и SAO-бейджи в шапке и в ленте сообщений.
- Отправка текста, вставка скриншотов через `Ctrl+V`, drag-and-drop файлов и просмотр изображений.

### 5.5. Окно настроек Andromeda (`SettingsModal.tsx`, единый фиксированный размер `max-w-[840px] h-[640px]` на ПК / `h-[90dvh]` на Android, левое меню из 4 вкладок + нижняя полоса OTA)
1. **Вкладка «Звук и уведомления» (`tab === "audio"`):**
   - Выбор микрофона (с кнопкой обновления списка устройств) и наушников/динамиков.
   - Карточка **«Проверка микрофона (RNNoise AI + DSP)»** (`MicTestCard.tsx`): акцентная зелёная кнопка **«Записать 7 сек»** справа в шапке (без отдельной кнопки «Проверить микрофон»), обратный отсчёт `7... 6... 5...`, живой индикатор уровня сигнала с подсказкой `Нажмите «Записать 7 сек», чтобы увидеть уровень и прослушать запись`, запись в ОЗУ через единый мягкий тракт `High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate -> Мягкий Компрессор`, автоматическое проигрывание, плашка **«Тестовая запись готова (в памяти)»** с кнопками **«Повторить»** и **«Записать заново»**, а также нижняя строка с чекбоксом **«Слышать себя»** и предупреждением про наушники; автоостановка и очистка `ObjectURL`/микрофона при уходе со вкладки.
   - Карточка **«Звуки интерфейса Andromeda»**: быстрая кнопка **«Отключить все звуки интерфейса»**, ползунок громкости звуков приложения (`0%–100%`, по умолчанию `80%`) и кнопка **«Проверить звук»** (включая «Go Live» звук старта трансляции экрана в `sounds.ts`).
   - Выбор битрейта голоса Opus (`64 / 96 / 128 kbps`, 48 kHz, 10ms, FEC + DTX).
   - Блок **«Обработка голоса (DSP)»**: **«Нейросетевое шумоподавление (RNNoise AI)»** (переключается на лету без разрыва звонка, браузерный WebRTC NS всегда выключен), Эхоподавление (AEC), Авторегулировка усиления (AGC), **«Студийный DSP (Noise Gate + Компрессор + 80 Hz)»** с живым индикатором уровня и ползунком порога (`-75..-20 dB`, по умолчанию `-58 dB`).
   - Блок **«Режим Push-to-Talk»** (нативный Win32-хук `ptt.rs` поверх игр, захват клавиш и Mouse4/Mouse5, задержка отпускания `0–400 мс`).
   - Блок **«Кодировщик трансляции (GPU / CPU)»**: Авто (GPU), GPU H.264, GPU AV1/VP9, CPU VP8.
2. **Вкладка «Игровой оверлей» (`tab === "overlay"`):**
   - Главный тумблер **«Включить игровой оверлей»** (по умолчанию `true`) и кнопка **«Тест оверлея (5 сек)»** с обратным отсчётом.
   - Интерактивная схема монитора с 4 кликабельными углами (`Слева сверху` по умолчанию, `Справа сверху`, `Слева снизу`, `Справа снизу`) и ползунками отступов `X` и `Y` (`8px–64px`).
   - Режим отображения участников: **«Показывать всех в комнате»** / **«Только говорящих сейчас»**.
   - Плавный ползунок размера виджета (**`80% – 130%`**, шаг `1%`, центр `100%`, кнопка быстрого сброса `100%`, с автоматической адаптацией к разрешению активного монитора `clamp(screenHeight / 1080, 0.85, 1.75)`), выровненный по одной высоте и ширине ползунок реальной прозрачности фона (**`0%–100%`**, шаг `1%`, прямой альфа-канал `rgba`) и живое HiDPI мини-превью капсулы без `transform: scale`.
3. **Вкладка «Релеи Nostr и TURN» (`tab === "network"`):**
   - Компактная статус-карточка **«Состояние сети»** (`NetworkStatusSummary.tsx`): зелёный индикатор, число активных релеев онлайн со средним пингом (`N/6 релеев онлайн · ~XX мс`) и статус резервного TURN (`Резервный TURN включён`).
   - Сворачиваемый спойлер **«Расширенные настройки сети»** (по умолчанию закрытый), внутри которого находятся подробные блоки «Бессерверный сигналинг Nostr» (живые индикаторы, поле релеев, «По умолчанию»), «Резервный TURN-сервер» (вшитый Metered TURN, URLs, Username, Credential, Force TURN Relay для Starlink/CGNAT, «По умолчанию») и кнопка **«Сохранить настройки сети»**.
4. **Вкладка «Профиль и ОЗУ» (`tab === "profile"`):**
   - Постоянный ID (`Ник#1234`) с кнопкой копирования и публичный ключ `secp256k1`.
   - Карточка живого превью профиля и загрузки аватара: только кнопки **«Загрузить аватар / GIF»** (`GIF`, анимированный `WebP`, `PNG`, `JPG` до 3 МБ; цепочка серверов Blossom/NIP-96: `blossom.primal.net/upload` `kind: 24242` → `nostr.build/api/v2/nip96/upload` `kind: 27235` → `cdn.satellite.earth` → резервные узлы; локальное кэширование в `app_data_dir()` + Nostr `kind: 0`) и **«Удалить аватар»** (поле прямой ссылки полностью убрано).
   - Поле никнейма, поле **«О себе»** (сохраняется в Nostr `kind: 0`), палитра цвета аватарки и кнопка **«Сохранить профиль»**.
   - Карточка **«Ключ восстановления аккаунта»**: скрытое поле `nsec1...`, кнопки **«Показать / Скрыть»**, **«Скопировать ключ»**, кнопка **«Показать QR»** (`NsecQrModal.tsx` с автоскрытием через 60 сек), а на Android рядом кнопка **«Подключить ПК (сканировать QR)»** (только камера без галереи, шифрование NIP-44 на одноразовый ключ ПК) и красная кнопка **«Выйти из профиля»**.
   - Карточка **«Игровая активность»** (`GameActivityCard.tsx`, только на ПК): 100% автоматическое определение текущей игры (`Играет в ...`) и тумблер **«Показывать статус запущенной игры друзьям»** (`showGameActivity`), без ручного добавления окон.
   - Карточка **«Ядро Rust / Tauri v2»**: текущее и пиковое ОЗУ оболочки, кнопка **«Очистить ОЗУ»** и карточка **«Диагностика («Чёрный ящик»)»** с кнопками **«Скопировать лог для ИИ»** (`HARDWARE_PROFILE` + последние 25 ошибок/аномалий и `breadcrumbs`) и **«Выгрузить чёрный ящик (.zip)»**.
- **Нижний блок «Обновление приложения» в модальном окне настроек (единственное место обновления на ПК):** текущая версия `vX.X.X`, статус тихой фоновой проверки, кнопка «Проверить обновления», а при выходе новой версии — бейдж новой версии, чистый список изменений без сырого Markdown, живой прогресс-бар и одна кнопка **«Обновить до vX.X.X»** в один клик (перезапуск через `tauri-plugin-process`).

### 5.6. Модальные окна и отдельные маршруты
- **Экран авторизации / создания аккаунта (`OnboardingModal.tsx`):** показывается, когда `profile === null`; ровно 2 основные вкладки — **«Создать новый аккаунт»** (генерация ключей + ник с пустым `placeholder=""` + цвет) и **«Войти по ключу»** (`nsec1...` / 64-hex с кнопкой **«Вставить ключ из буфера обмена»** и заметной кнопкой **«Войти по QR-коду»**: на Android — только сканер камеры `QrCameraScannerModal.tsx` без галереи, на Windows — одноразовый QR `andromeda://auth?pk=...` с 60-сек таймером и NIP-44 в `PcQrLoginModal.tsx`).
- **Карточка профиля друга (`FriendProfileModal.tsx`):** крупный аватар/GIF, ник с корректным `truncate`, копируемый чистый тег `Ник#0000` (без технического блока `npub`), вынесенный на отдельную строку SAO-бейдж (`CreatorBadge.tsx`, без перекрытия с ником), статус / текущая игра / время последней активности (`lastSeenAt`), описание «О себе» из Nostr `kind: 0`, кнопки «Написать» и «Позвонить».
- **Подтверждение выхода (`LogoutConfirmModal.tsx`):** предупреждение о сохранении `nsec`, быстрое копирование ключа и кнопка «Да, выйти».
- **Настройка трансляции экрана (`StreamConfigModal.tsx`):** список экранов/окон Windows (WGC, `capture.rs`), умный выбор разрешения (`Нативное` первым, автоблокировка неподдерживаемых 1080p/2K/4K по физическому DPI монитора), выбор кодировщика GPU/CPU, выбор `60 / 30 FPS`, приоритет «Плавность / Качество», фиксатор битрейта **CBR-Lock** (`15–35 Мбит/с`) и галочка системного звука с автоматическим fallback без падения.
- **Входящий звонок (`IncomingCallModal.tsx` + ленивое окно Windows `IncomingCallWindow.tsx` / `incoming_call.rs` + Android `IMPORTANCE_HIGH`):** живой аватар звонящего, мягкий зацикленный рингтон (с учётом DND, громкости UI и мгновенной остановкой), 30-сек таймаут, `self_sync` между ПК и телефоном; при свёрнутом/неактивном окне Windows лениво создаётся плавающее окно `#/incoming-call` поверх всех окон; на Android в фоне показывается высокоприоритетное уведомление с рингтоном, вибрацией, Full-Screen Intent и кнопками «Ответить» / «Сбросить».
- **Окно «Что нового» при обновлении в настройках (`features/updater/WhatsNewModal.tsx`):** открывается строго из настроек (ПК `SettingsModal.tsx` и Android `MobileProfileView.tsx`) при проверке или запуске доступного обновления, подтягивает `notes` из `latest.json`, показывает прогресс и кнопки «Установить сейчас» / «Позже».
- **Приглашение в звонок (`InviteModal.tsx`):** добавление друзей онлайн в активную комнату до 6 человек.
- **Игровой оверлей (`GameOverlay.tsx`, маршрут `#/overlay`):** прозрачное click-through окно поверх игр с живыми HiDPI GIF-аватарками (`>= 128×128`), честной прозрачностью `0%–100%`, адаптацией к разрешению монитора без `transform: scale` и зелёной подсветкой говорящего без обрезки 2..6 участников.

### 5.7. Системный трей Windows и ядро Rust (`client/src-tauri/src/`)
- **Меню трея (`tray.rs`):** ровно 4 пункта — **«Открыть Andromeda»**, **«Микрофон (Вкл / Выкл)»**, **«Наушники (Вкл / Выкл)»**, **«Выход»** (пункт «Оптимизировать ОЗУ» удалён по требованию пользователя и не должен возвращаться).
- **Модули Rust:**
  - `lib.rs` / `main.rs` — инициализация Tauri v2, `single-instance`, `updater`, `process`, фоновый сканер игр, регистрация всех команд и событий фокуса главного окна.
  - `overlay.rs` — ленивое создание/позиционирование/Win32 topmost+click-through+keepalive/расчёт высоты без обрезки/закрытие окна `game-overlay`.
  - `incoming_call.rs` — ленивое создание/позиционирование поверх всех окон и закрытие компактного плавающего окна входящего вызова `incoming-call` (Windows, изолировано под `#[cfg(not(target_os = "android"))]`).
  - `storage.rs` — panic-hook логгер `crash.log`, постоянное хранение аватаров (`save_persistent_avatar`, `load_persistent_avatar`, `clear_persistent_avatar`) и атомарный конфиг `config.json` (`load_persistent_app_config`, `save_persistent_app_config` с `#[serde(default)]`, `deep_merge_json`, `.tmp` + `sync_all()` + `MoveFileExW` / `fs::rename`) в `app_data_dir()` с миграцией из `app_config_dir()`.
  - `ptt.rs` — глобальный нативный Win32-хук клавиатуры и боковых кнопок мыши для Push-to-Talk поверх игр.
  - `capture.rs` — перечисление мониторов и окон Windows для захвата экрана.
  - `performance.rs` — повышение приоритета процесса (`HIGH_PRIORITY_CLASS` + отключение EcoQoS во время стрима, `ABOVE_NORMAL` в звонке) и оптимизация рабочего набора ОЗУ (`trim_working_set`).
  - `game_activity.rs` — полностью автоматический 3-уровневый детектор любых игр Windows раз в `10` сек: (1) Steam (`HKCU\Software\Valve\Steam\RunningAppID` + `libraryfolders.vdf` + `appmanifest_<AppID>.acf`), (2) сканирование игровых папок/лаунчеров с чтением PE-метаданных (`ProductName`/`FileDescription`) и фильтрацией античитов/хелперов + Minecraft Java, (3) детектор полноэкранных окон и DX11/DX12/Vulkan/OpenGL процессов (инди-игры/репаки со строгим белым списком исключений, включая `wallpaper32.exe`/`wallpaper64.exe`/Wallpaper Engine AppID `431960` + Alt+Tab sticky PID), событие `"game-activity-changed"`, Android-заглушка возвращает `None`.
  - `diagnostics.rs` — кроссплатформенный автономный «Чёрный ящик» (JSONL с `HARDWARE_PROFILE`, ротация 5 файлов / 15 МБ, скраббинг секретов, чистый Rust ZIP-экспортер `export_black_box_zip`: на Windows на Рабочий стол + открытие в Проводнике, на Android в `app_cache_dir()/diagnostics/` для Share Sheet).
  - `state.rs` — потокобезопасное состояние рантайма звонка, стрима и PTT.
  - `android-native/` — Git-зеркало нативного Android-слоя (`AndroidManifest.xml`, `res/xml/file_paths.xml`, `MainActivity.kt`, `AndromedaCallService.kt`, `AndromedaUpdater.kt`).

### 5.8. Карта существующих файлов проекта (`client/src/`)
- **Точки входа и стили:** `main.tsx`, `App.tsx`, `index.css`
- **Глобальное состояние и типы:** `store/useAppStore.ts`, `types/app.ts`, `types/signaling.ts`
- **WebRTC (голос, видео, P2P чат):** `webrtc/meshManager.ts`, `webrtc/audioEngine.ts`, `webrtc/screenCapture.ts`, `webrtc/sdpUtils.ts`, `webrtc/dataChannel.ts`
- **Сервисы:** `services/nostrSignaling.ts`, `services/tauriBridge.ts`, `services/updaterService.ts`
- **Модули `features/`:**
  - `features/voice/rnnoiseWorklet.ts`, `features/voice/noiseSuppressor.ts`, `features/voice/MicTestCard.tsx`, `features/voice/IncomingCallWindow.tsx`
  - `features/overlay/overlayMetrics.ts`
  - `features/updater/WhatsNewModal.tsx`
  - `features/profile/avatarUploader.ts`, `features/profile/localAvatarCache.ts`, `features/profile/presenceStatus.ts`, `features/profile/NsecQrModal.tsx`, `features/profile/PcQrLoginModal.tsx`, `features/profile/QrCameraScannerModal.tsx`, `features/profile/qrCodeEncoder.ts`, `features/profile/saoBadges.ts`, `features/profile/CreatorBadge.tsx`, `features/profile/FriendProfileModal.tsx`, `features/profile/GameActivityCard.tsx`
  - `features/nostr/multiDeviceSync.ts`, `features/nostr/NetworkStatusSummary.tsx`, `features/nostr/qrAuthProtocol.ts`
  - `features/diagnostics/blackBox.ts`
  - `features/mobile/platform.ts`, `features/mobile/MobileShell.tsx`, `features/mobile/MobileTabBar.tsx`, `features/mobile/MobileProfileView.tsx`, `features/mobile/androidBridge.ts`, `features/mobile/androidUpdater.ts`
- **Утилиты:** `utils/avatar.ts`, `utils/identity.ts`, `utils/sounds.ts`
- **UI-компоненты:** `TitleBar.tsx`, `Sidebar.tsx`, `CallStage.tsx`, `ControlDock.tsx`, `ChatPanel.tsx`, `StreamPlayer.tsx`, `StreamConfigModal.tsx`, `SettingsModal.tsx`, `OnboardingModal.tsx`, `LogoutConfirmModal.tsx`, `IncomingCallModal.tsx`, `InviteModal.tsx`, `GameOverlay.tsx`, `UserAvatar.tsx`, `ErrorBoundary.tsx`

### 5.9. Мобильный интерфейс и полнофункциональная Android-версия (`< 768px`, `features/mobile/`, `src-tauri/android-native/`)
- **Адаптивная навигация (`MobileShell.tsx`, `MobileTabBar.tsx`):** на экранах `< 768px` вместо одновременного показа боковой и правой панелей работает нижняя панель вкладок **«Друзья»**, **«Чаты / Звонок»**, **«Профиль / Настройки»** с `100dvh`, `overflow-x-hidden` и `windowSoftInputMode="adjustResize"`; нажатие на друга открывает чистую карточку профиля друга (`FriendProfileModal.tsx`) и полноэкранный чат/звонок с крупной кнопкой **«← Назад»**.
- **Сенсорная эргономика и отступы:** кнопки управления звонком и действиями увеличены до `>= 44×44px` (`min-h-[44px]` / `48×48px`), подключены `viewport-fit=cover` и безопасные отступы смартфона (`env(safe-area-inset-top)`, `env(safe-area-inset-bottom)`).
- **Скрытие чисто десктопных функций на Android / `< 768px`:** скрыты «Игровой оверлей», «Демонстрация экрана ПК», Win32 Push-to-Talk, «Автозапуск с Windows», Windows RAM-тример и локальный детектор процессов Windows; при этом на Android полностью работают RNNoise AI + мягкий DSP, 7-сек запись проверки микрофона (`MicTestCard.tsx`), отображение игр друзей с ПК, тихий автореконнект P2P (`ICE Restart` при смене Wi-Fi ↔ 4G/5G), просмотр чужих стримов с полноэкранным переворотом (`sensorLandscape` + `object-contain`), автономная диагностика «Чёрный ящик» (ZIP + Android Share Sheet) и встроенное OTA-обновление APK с GitHub Releases (`AndromedaUpdater.kt` + `androidUpdater.ts`).
- **Нативный фоновый сервис и WebView keep-alive (`AndromedaCallService.kt`, `MainActivity.kt`, `AndroidManifest.xml`, `MobileProfileView.tsx`):** двухрежимный Foreground Service работает и в режиме ожидания в сети (`DATA_SYNC`: `Andromeda • В сети` / `Подключено релеев: N/6 • Ожидание звонков и сообщений`), и в активном звонке (`MICROPHONE | MEDIA_PLAYBACK`: `Andromeda • Идёт разговор` с живым таймером и кнопками «Микрофон» / «Завершить звонок» прямо в шторке без открытия окна, возвращаясь в режим `online` после выхода из звонка); удерживаются `PARTIAL_WAKE_LOCK` + `WifiLock`, `MainActivity.onPause()` / `onStop()` держат WebView и JS-таймеры активными, в настройках профиля Android доступна карточка «Фоновая работа на Android» (отключение экономии батареи + разрешение уведомлений), а все переключения службы пишутся в «Чёрный ящик».
- **Изоляция Rust-ядра под Android (`src-tauri/`):** зависимости в `Cargo.toml` разделены на кроссплатформенные и `[target.'cfg(not(target_os = "android"))'.dependencies]`; десктопные модули `overlay.rs`, `tray.rs`, `ptt.rs`, `capture.rs`, `performance.rs`, `game_activity.rs`, `state.rs` и `lib.rs` изолированы через `#[cfg(not(target_os = "android"))]` с безопасными заглушками для Android; `storage.rs` и `diagnostics.rs` работают нативно на обеих платформах; добавлен `capabilities/mobile.json`.
