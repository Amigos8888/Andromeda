# ANDROMEDA — Живая карта функций и архитектуры проекта (`FEATURES.md`)

> **ОБЯЗАТЕЛЬНЫЙ ДОКУМЕНТ ДЛЯ КАЖДОЙ СЕССИИ РАЗРАБОТКИ.**
> Перед планированием или написанием нового кода изучите этот каталог, чтобы не дублировать уже работающие возможности и не нарушить технические инварианты.
> Перед каждым релизом обновляйте этот документ в соответствии с реальным состоянием кодовой базы.
> Актуальная версия: **`v1.3.0`** (Windows + Android).

---

## 1. Голосовые звонки WebRTC, RNNoise AI и аудиодвижок

- **Что делает:**
  - Полнодуплексные P2P голосовые комнаты до **6 участников** (`MAX_ROOM_PARTICIPANTS = 6`) с индивидуальной громкостью собеседников (`0%–200%`), мьютом, глушением (`Deafen`), детектором речи (зелёная подсветка говорящего в комнате и игровом оверлее) и тихим автореконнектом (`ICE Restart`) при моргании сети или смене Wi-Fi ↔ 4G/5G.
  - Нейросетевое шумоподавление **RNNoise AI** (`@shiguredo/rnnoise-wasm` в локальном `AudioWorkletNode`, 480 сэмплов @ 48 кГц) внутри единого мягкого студийного тракта `High-Pass 80 Hz -> RNNoise AI -> Плавный Noise Gate -> Компрессор (-24 dB, knee 24, ratio 2.5)`.
  - На **Android** используется нативная частота дискретизации трека (`track.getSettings().sampleRate` без принудительного `48 kHz`), `latencyHint: "playback"`, встроенный кольцевой джиттер-буфер (`75 мс`) внутри `AudioWorklet` для устранения микропауз/щелчков, отключение конфликтующего системного AGC (`autoGainControl: false`) и мягкий порог Noise Gate (`hold 550 мс`).
  - Карточка самопроверки микрофона в настройках с единой акцентной зелёной кнопкой **«Записать 7 сек»**, живой шкалой уровня сигнала, прослушиванием из ОЗУ («Повторить» / «Записать заново») и чекбоксом «Слышать себя» с предупреждением о наушниках.
- **Где реализовано:**
  - `client/src/webrtc/meshManager.ts`, `client/src/webrtc/audioEngine.ts`, `client/src/webrtc/sdpUtils.ts`
  - `client/src/features/voice/rnnoiseWorklet.ts`, `client/src/features/voice/noiseSuppressor.ts`, `client/src/features/voice/MicTestCard.tsx`
  - `client/src/components/CallStage.tsx`, `client/src/components/ControlDock.tsx`, `client/src/components/IncomingCallModal.tsx`, `client/src/components/InviteModal.tsx`
  - `client/src/utils/sounds.ts`
- **Ключевые технические ограничения:**
  - Браузерный WebRTC `noiseSuppression` **ВСЕГДА выключен** (`noiseSuppression: false` в `getUserMedia`), чтобы не дублировать RNNoise AI.
  - Выделенный `voiceSender` (отдельный `sendrecv` transceiver #1 с `priority: "high"`, `networkPriority: "high"`, Opus `useinbandfec=1;usedtx=1`) строго изолирован от трансиверов демонстрации экрана.
  - Сохранять `ensureLocalMicReady`, буферизацию `earlyIceCandidates`, Perfect Negotiation (`isPolite` + `rollback`), тихий keepalive-осциллятор (`20 Hz`, `0.00001`), 1-сек watchdog `AudioContext` и привязку удалённого VAD к `track.id` + `RTCRtpReceiver.getSynchronizationSources()`.
  - `ControlDock` полностью удалён из DOM на экране ожидания (`activeRoomId === null`) и рендерится только внутри активного звонка/комнаты.

---

## 2. Демонстрация экрана 60 FPS (CBR-Lock) и плеер стрима

- **Что делает:**
  - Захват монитора или окна Windows (WGC) в разрешении до нативного/2K/4K при 30/60 FPS с передачей системного звука и умной блокировкой неподдерживаемых разрешений.
  - Железная фиксация битрейта **CBR-Lock** (`20–25 Мбит/с` для 1080p+/60 FPS, `12–15 Мбит/с` для 720p/30 FPS) через параметры sender + SDP `a=fmtp` + watchdog 1.5 сек.
  - Повышение приоритета процесса на Windows (`HIGH_PRIORITY_CLASS` + отключение EcoQoS) во время активного стрима и откат после остановки.
  - Плеер просмотра чужого стрима (Windows + Android) с телеметрией (разрешение, FPS, Mbps, кодек, бейдж `GPU`/`CPU`, `P2P`/`TURN`, RTT), отдельной громкостью стрима (`0–200%`), PiP и полноэкранным режимом (на Android — `100dvh`, `object-contain`, `safe-area`, автоматический разворот `sensorLandscape` и скрытие системных панелей).
- **Где реализовано:**
  - `client/src/webrtc/screenCapture.ts`, `client/src/webrtc/meshManager.ts`, `client/src/webrtc/sdpUtils.ts`
  - `client/src/components/StreamConfigModal.tsx`, `client/src/components/StreamPlayer.tsx`
  - `client/src-tauri/src/capture.rs`, `client/src-tauri/src/performance.rs`
- **Ключевые технические ограничения:**
  - Сохранять `scaleResolutionDownBy: 1.0`, `degradationPreference: "maintain-framerate"`, `resizeMode: "none"`, `contentHint = "motion"`, отдельные `sendonly` трансиверы `screenVideoSender` / `screenAudioSender` и GPU-флаги `additionalBrowserArgs` в `client/src-tauri/tauri.conf.json`.
  - Трансляция экрана ПК скрыта на Android, но просмотр чужих стримов полностью доступен на Android.

---

## 3. P2P-чат, личные сообщения (DM) и передача файлов

- **Что делает:**
  - Прямой текстовый чат и обмен файлами/скриншотами (`Ctrl+V`, drag-and-drop) внутри активного звонка и в личных сообщениях (DM) с друзьями поверх WebRTC DataChannel без серверов.
  - Прогресс передачи файлов, просмотр изображений, счётчики непрочитанных сообщений, открытие карточки друга по клику на аватар/ник в шапке.
- **Где реализовано:**
  - `client/src/webrtc/dataChannel.ts`, `client/src/webrtc/meshManager.ts`
  - `client/src/components/ChatPanel.tsx`, `client/src/features/mobile/MobileShell.tsx`
- **Ключевые технические ограничения:**
  - История каждого канала ограничена 300 сообщениями (`MAX_MESSAGES_PER_CHANNEL = 300`) с обязательным `URL.revokeObjectURL()` для предотвращения утечек памяти.
  - Тексты переписок никогда не записываются в диагностические логи «чёрного ящика».

---

## 4. Игровой оверлей поверх полноэкранных игр (только Windows)

- **Что делает:**
  - Полупрозрачное click-through окно поверх игр с живыми GIF/фото аватарками и зелёной подсветкой говорящих участников (2–6 человек), выбираемым углом экрана, отступами `X/Y`, режимом «все / только говорящие», прозрачностью `30%–100%`, **плавным ползунком масштаба `70%–150%` (шаг `5%`, по умолчанию `100%`, кнопка сброса `100%`)** с мгновенным превью капсулы в настройках и 5-секундным тестовым режимом.
- **Где реализовано:**
  - `client/src-tauri/src/overlay.rs`
  - `client/src/components/GameOverlay.tsx` (маршрут `#/overlay`), `client/src/components/SettingsModal.tsx`, `client/src/store/useAppStore.ts`, `client/src/types/app.ts`
- **Ключевые технические ограничения:**
  - **КРИТИЧНО:** в `client/src-tauri/tauri.conf.json` в массиве `"windows"` должно быть **ТОЛЬКО одно статическое окно `"main"`**. Никогда не добавлять `"game-overlay"` в статический список (иначе WebView2 падает на Windows с `0x8007139F`).
  - Окно `game-overlay` создаётся лениво в `overlay.rs` с копированием `additionalBrowserArgs` от `"main"`, Win32-флагами `WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`, keepalive каждые 2 сек и динамическим расчётом высоты по числу участников и `scalePercent` + запас `+24px` снизу.
  - На Android модуль изолирован через `#[cfg(not(target_os = "android"))]` с no-op заглушками и скрыт в UI.

---

## 5. Глобальный Push-to-Talk поверх игр (только Windows)

- **Что делает:**
  - Нативный низкоуровневый Win32-хук клавиатуры и боковых кнопок мыши (`Mouse4`/`Mouse5`), работающий в полноэкранных DirectX/Vulkan играх, с захватом произвольной клавиши и настраиваемой задержкой отпускания (`0–400 мс`).
- **Где реализовано:**
  - `client/src-tauri/src/ptt.rs`, `client/src-tauri/src/state.rs`
  - `client/src/components/SettingsModal.tsx`, `client/src/components/ControlDock.tsx`, `client/src/webrtc/audioEngine.ts`
- **Ключевые технические ограничения:**
  - Изолировано под `#[cfg(not(target_os = "android"))]` и скрыто на Android / экранах `< 768px`.

---

## 6. Авторизация, ключи Nostr / NIP-44, QR-вход и синхронизация ПК ↔ телефон

- **Что делает:**
  - Бессерверный сигналинг и шифрование NIP-44 v2 (`secp256k1`) через 6 проверенных публичных релеев Nostr (`kind: 0` профиль, `kind: 3` + `kind: 30000` резерв контактов, `kind: 24242` эфемерный сигналинг, статусы и `self_sync` между ПК и телефоном на одном `npub`).
  - **Мгновенный реконнект и keep-alive релеев:** при возврате окна/приложения в `visible` (`visibilitychange`) и появлении сети (`window.online`) отвалившиеся релеи переподключаются немедленно без длинного backoff; каждые 25 сек отправляется keep-alive проверка, чтобы Android WebView не рвал WebSocket-соединения.
  - **Стартовый экран с 2 вкладками** (`OnboardingModal.tsx`): «Создать новый профиль» и «Войти по ключу» (ручной ввод/вставка `nsec` + кнопка **«Войти по QR-коду»**):
    - **На Android:** «Войти по QR-коду» открывает **только сканер камеры** (`facingMode: "environment"`, без галереи; `BarcodeDetector` + `jsqr`), считывает QR-код ключа `nsec` и сразу сохраняет аккаунт в `app_data_dir()` и входит.
    - **На Windows:** «Войти по QR-коду» генерирует одноразовый QR-код `andromeda://auth?pk=<ephemeral_pk>` (таймер обновления 60 сек) и ждёт зашифрованный ответ NIP-44 от телефона через Nostr-релеи.
  - **Подключение ПК с авторизованного телефона:** в настройках профиля на Android (рядом с «Показать QR») кнопка **«Подключить ПК (сканировать QR)»** открывает камеру, считывает `andromeda://auth?pk=<ephemeral_pk>`, шифрует текущий `nsec` стандартом NIP-44 для `<ephemeral_pk>`, публикует событие в Nostr и показывает «Вход на ПК выполнен», после чего ПК автоматически входит в аккаунт.
  - **Компактный статус сети:** карточка «Состояние сети» (индикатор, активные релеи, средний пинг, статус TURN), а подробные списки релеев и параметры TURN (вшитый Metered TURN + режим Starlink/CGNAT) скрыты под закрытым по умолчанию спойлером «Расширенные настройки сети».
- **Где реализовано:**
  - `client/src/services/nostrSignaling.ts`, `client/src/features/nostr/multiDeviceSync.ts`, `client/src/features/nostr/NetworkStatusSummary.tsx`, `client/src/features/nostr/qrAuthProtocol.ts`
  - `client/src/components/OnboardingModal.tsx`, `client/src/features/profile/NsecQrModal.tsx`, `client/src/features/profile/QrCameraScannerModal.tsx`, `client/src/features/profile/PcQrLoginModal.tsx`, `client/src/features/profile/qrCodeEncoder.ts`
  - `client/src/utils/identity.ts`, `client/src/components/LogoutConfirmModal.tsx`
- **Ключевые технические ограничения:**
  - В коде, логах и коммитах **строго запрещено** хранить приватные ключи `nsec1...`.
  - Сканер QR работает **исключительно через камеру** (никакой загрузки фото из галереи).
  - Вшитые реквизиты Metered TURN в `client/src/types/app.ts` запрещено удалять.

---

## 7. Профиль, живые GIF-аватарки, SAO-бейджи, игровая активность и вечное хранилище AppData

- **Что делает:**
  - Карточка друга (`FriendProfileModal.tsx`) с крупным аватаром/GIF, копируемым ID (`Ник#0000`), SAO-бейджем на отдельной строке, статусом, текущей ПК-игрой, био «О себе» и кнопками «Написать» / «Позвонить».
  - Загрузка живых GIF / анимированных WebP (до 3 МБ без потери анимации) и статичных фото (обрезка до `256×256`) через цепочку Blossom/NIP-96 с локальным кэшированием в `app_data_dir()/avatars/` и синхронизацией `kind: 0`.
  - 100% автоматический детектор запущенных ПК-игр на Windows (Steam, папки игр + PE-метаданные, DirectX/Vulkan/OpenGL, исключён `Wallpaper Engine`) с тумблером показа статуса друзьям.
  - Гарантированное сохранение всех данных и ключей при обновлениях в постоянной системной папке `app.path().app_data_dir()` (`config.json`, резервный снимок `config.json.bak`, `avatars/`) с `#[serde(default)]`, `deep_merge_json`, защитой от перезаписи профиля до гидратации (`diskConfigHydrated` + `explicitLogout`), сбросом перед OTA-обновлением и атомарной записью `.tmp` + `sync_all()` + `MoveFileExW` / `fs::rename`.
- **Где реализовано:**
  - `client/src-tauri/src/storage.rs`, `client/src-tauri/src/game_activity.rs`
  - `client/src/features/profile/avatarUploader.ts`, `localAvatarCache.ts`, `FriendProfileModal.tsx`, `GameActivityCard.tsx`, `CreatorBadge.tsx`, `saoBadges.ts`
  - `client/src/utils/avatar.ts`, `client/src/store/useAppStore.ts`
- **Ключевые технические ограничения:**
  - Живые GIF и анимированные WebP запрещено пропускать через `<canvas>`.
  - SAO-бейджи привязаны строго к публичным 64-hex ключам `pubkey`.
  - В блоке аватара оставлены только «Загрузить аватар / GIF» и «Удалить аватар» (без поля прямой ссылки).

---

## 8. Универсальный «Чёрный ящик» телеметрии (`session-*.jsonl`) и экспорт для ИИ

- **Что делает:**
  - Автономная запись событий и аномалий сессии в JSONL (`app_log_dir()/diagnostics/` на Windows, `app_cache_dir()/diagnostics/` на Android, зеркало в `d:\sparta\diagnostics\` на машине разработчика; ротация до 5 файлов / 15 МБ).
  - Вся телеметрия и перехватчики защищены строгими `try/catch` и ограниченными кольцевыми буферами в ОЗУ.
  - **Самодостаточный контекст в каждой строке:** `v` (версия из `getVersion()`), `os` (`"windows"` | `"android"`), `hw` (краткая строка GPU/CPU/RAM), `appState` (`{ window: "fg"|"bg"|"tray", call: "idle"|"calling"|"in_call"|"streaming" }`), и при активном звонке/стриме — живой срез `rtc` (`iceState`, `candidateType`, `rttMs`, `packetLossPct`, `resolution`, `fps`, `bitrateKbps`, `framesDropped`, `qualityLimitationReason`).
  - **Глобальные перехватчики:** обёртки над `RTCPeerConnection` и `navigator.mediaDevices.getDisplayMedia` (автофиксация разрешения/FPS захвата, `track.onended`, обрывов ICE и событий `STREAM_DEGRADED` при падении FPS, скачке `framesDropped`, потерях > 5% или `qualityLimitationReason` = `"cpu"`/`"bandwidth"`), глобальные `window.onerror` / `unhandledrejection` с коротким стеком, а также Rust `std::panic::set_hook` с записью паник бэкенда прямо в текущий `session-*.jsonl`.
  - **Breadcrumbs (последние 12 действий):** клики UI, переключения вкладок, старт/стоп звонка и стрима, смена аудиоустройств, фон/трей, смена сети — прикладываются к каждой ошибке/аномалии.
  - **Фильтры шума:** трекер `UI_LAG` (`requestAnimationFrame`) полностью ставится на паузу при `document.hidden === true` и сбрасывает таймер при возврате в foreground; одинаковые ошибки за 2 сек группируются в одну запись с полем `"count"`.
  - **Выгрузка:** кнопка **«Выгрузить чёрный ящик (.zip)»** (на Windows — на Рабочий стол + Проводник, на Android — Share Sheet) и кнопка **«Скопировать лог для ИИ»** (копирует `HARDWARE_PROFILE` и последние 25 ошибок/аномалий текущей сессии с `breadcrumbs` и `rtc` в буфер обмена).
- **Где реализовано:**
  - `client/src/features/diagnostics/blackBox.ts`
  - `client/src-tauri/src/diagnostics.rs`, `client/src-tauri/src/storage.rs`
  - `client/src/components/SettingsModal.tsx`, `client/src/features/mobile/MobileProfileView.tsx`
- **Ключевые технические ограничения:**
  - Двойной скраббер секретов (TS + Rust) вырезает `nsec1...`, пароли, токены и тексты чата до записи на диск и до копирования в буфер обмена.

---

## 9. Автообновления по воздуху (OTA Windows + Android) и окно обновлений

- **Что делает:**
  - Фоновая проверка обновлений через 3 сек после запуска и каждые 15 минут + ручная кнопка «Проверить обновления».
  - Единый манифест `latest.json` (строго UTF-8 без BOM) для Windows (`tauri-plugin-updater` с minisign-подписью) и Android (`androidUpdater.ts` + `AndromedaUpdater.kt` через `FileProvider` с резервом на GitHub API).
  - Модальное окно «Доступно обновление Andromeda» (`UpdateModal.tsx`) с безопасным чтением UTF-8 и автоматической очисткой лишних символов разметки (`###`, `**`, `` ` ``) для аккуратного отображения списков «Что добавлено:» и «Что исправлено:».
- **Где реализовано:**
  - `client/src/services/updaterService.ts`, `client/src/components/UpdateModal.tsx`, `client/src/components/TitleBar.tsx`, `client/src/components/SettingsModal.tsx`
  - `client/src/features/mobile/androidUpdater.ts`, `client/src/features/mobile/MobileProfileView.tsx`, `client/src/features/mobile/MobileShell.tsx`
  - `client/src-tauri/android-native/AndromedaUpdater.kt`, `.github/workflows/release.yml`
- **Ключевые технические ограничения:**
  - Не менять `identifier` (`app.sparta.messenger`), `pubkey` и URL `https://github.com/Amigosnoir/sparta/releases/latest/download/latest.json` в `tauri.conf.json`.
  - В `latest.json` каждая платформа в `platforms` обязана иметь строковое поле `signature` (требование десериализатора `tauri-plugin-updater` v2).

---

## 10. Мобильная оболочка, Android Foreground Service, трей и оптимизация ОЗУ

- **Что делает:**
  - Адаптивная оболочка для `< 768px` / Android (`MobileShell.tsx`, `MobileTabBar.tsx`, `MobileProfileView.tsx`) с `100dvh`, `adjustResize`, сенсорными целями `>= 44px`, `safe-area` и нулевым горизонтальным скроллом.
  - Нативный Android Foreground Service (`AndromedaCallService.kt`, `microphone|mediaPlayback|connectedDevice`, `PARTIAL_WAKE_LOCK`, `WifiLock`, постоянное уведомление с таймером и кнопками «Микрофон» / «Отключиться`) и защита `MainActivity.onPause()` от засыпания WebView/WebRTC/Nostr-релеев в фоне.
  - Единый фиксированный размер окна `SettingsModal` на всех вкладках (`max-w-[840px] h-[640px] max-h-[88vh]` на ПК, `h-[90dvh]` на Android) с неподвижной шапкой и футером и прокручиваемым контентом внутри.
  - Системный трей Windows (`tray.rs`: ровно 4 пункта — «Открыть Andromeda», «Микрофон», «Наушники», «Выход»), `single-instance` и ручная оптимизация ОЗУ (`trim_working_set` в `performance.rs`).
- **Где реализовано:**
  - `client/src/features/mobile/*`, `client/src-tauri/android-native/*`
  - `client/src-tauri/src/tray.rs`, `client/src-tauri/src/performance.rs`, `client/src-tauri/src/lib.rs`
  - `client/src/components/TitleBar.tsx`, `client/src/components/Sidebar.tsx`, `client/src/components/SettingsModal.tsx`
- **Ключевые технические ограничения:**
  - Все 5 нативных файлов Android зеркалируются в Git-отслеживаемой папке `client/src-tauri/android-native/` (так как `gen/` находится в `.gitignore`).
  - Не возвращать удалённый пункт «Оптимизировать ОЗУ» в меню трея; кнопка настроек (шестерёнка) остаётся единственной в нижней панели `Sidebar.tsx`; заголовок «Andromeda готова к звонкам» в `CallStage.tsx` неизменен.
