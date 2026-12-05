# ТОТАЛЬНЫЙ АРХИТЕКТУРНЫЙ И ТЕХНИЧЕСКИЙ АУДИТ ПРОЕКТА SPARTA (ANDROMEDA v4.1.0)

**Дата аудита:** 2026-12-05  
**Объект проверки:** `D:\sparta` (`client/src-tauri` — 17 модулей Rust / ~370 КБ кода; `client/src` — 76 модулей TypeScript/React; конфигурации Tauri v2, Vite, Cargo, GitHub Actions `.github/workflows/release.yml`, живой дамп Чёрного ящика `diagnostics/session-20261205-005101-21288.jsonl`)  
**Стек:** Tauri `2.13.0` · Rust (`windows 0.62`, `windows-sys 0.59`, `reqwest 0.13`, `rustls 0.23`) · React `18.3.1` · TypeScript `5.8.2` · Zustand `5.0.3` · WebView2 · WebRTC (Metered TURN/STUN) · Nostr (`nostr-tools 2.26.1`)  
**Режим аудита:** Строго Read-Only (исходные файлы проекта не изменялись).

---

## СВОДНАЯ КАРТА НАХОДОК

> **Примечание:** Каждая находка в документе имеет уникальный номер `Раздел.Пункт` и ровно один приоритетный тег: `[КРИТИЧНО]`, `[ОПТИМИЗАЦИЯ]`, `[ДОБАВИТЬ]` или `[УБРАТЬ / УПРОСТИТЬ]`.

| № | Направление аудита | Всего | `[КРИТИЧНО]` | `[ОПТИМИЗАЦИЯ]` | `[ДОБАВИТЬ]` | `[УБРАТЬ / УПРОСТИТЬ]` |
|---:|---|---:|---:|---:|---:|---:|
| 1 | Стабильность и отказоустойчивость | 11 | 11 | 0 | 0 | 0 |
| 2 | Производительность, CPU/GPU и ресурсы | 10 | 6 | 4 | 0 | 0 |
| 3 | Медиа-пайплайн: видео и захват экрана | 7 | 6 | 1 | 0 | 0 |
| 4 | Медиа-пайплайн: аудио, шумодав и эхо | 6 | 5 | 1 | 0 | 0 |
| 5 | Сеть, WebRTC и сигналинг | 7 | 6 | 1 | 0 | 0 |
| 6 | Архитектура и синхронизация состояний | 3 | 3 | 0 | 0 | 0 |
| 7 | «Чёрный ящик» и телеметрия диагностики | 5 | 4 | 1 | 0 | 0 |
| 8 | Дублирование, мёртвый код и мусорные хвосты | 3 | 0 | 0 | 0 | 3 |
| 9 | Интеграция с Windows и системное поведение | 5 | 4 | 0 | 1 | 0 |
| 10 | Безопасность, приватность и защита данных | 6 | 6 | 0 | 0 | 0 |
| 11 | Сборка, релизы, автообновления и зависимости | 3 | 2 | 1 | 0 | 0 |
| 12 | UX / UI: что добавить для уровня топ-клиента | 6 | 0 | 0 | 6 | 0 |
| 13 | UX / UI и функционал: что убрать или упростить | 5 | 0 | 0 | 0 | 5 |
| | **ИТОГО** | **77** | **53** | **9** | **7** | **8** |

### Сильные стороны текущей архитектуры (что важно НЕ сломать)
- **Ноль `unwrap()` / `expect()` / `panic!` / `println!`** в production-коде Rust (все 17 модулей корректно обрабатывают `Result`/`Option`, за исключением тестовых блоков `#[cfg(test)]`).
- **Нативный Rust-пайплайн кодирования** (`native_stream.rs`) с поддержкой DXGI Desktop Duplication, Windows Graphics Capture (WGC), аппаратных MFT (NVENC/AMF/QSV) и бинарного `tauri::ipc::Channel` вместо тяжёлого JS-кодирования.
- **Вынос криптографии Nostr в Web Worker** (`nostrCryptoWorker.ts`) и мультиплексирование фоновых интервалов в единый Web Worker (`backgroundTimer.ts`).
- **Детерминированный Lamport CRDT-протокол дружбы** (`friendProtocol.ts`) с обработкой встречных заявок и оффлайн-очередью.
- **Атомарная запись конфигов и истории** (`storage.rs`: запись во временный файл + rename) и базовая система Чёрного ящика с JSONL-кольцом и ZIP-экспортом.

---

## НАПРАВЛЕНИЕ 1. СТАБИЛЬНОСТЬ И ОТКАЗОУСТОЙЧИВОСТЬ (Edge Cases & Crash Prevention)

### 1.1. [КРИТИЧНО] AB-BA Deadlock при работе с окном игрового оверлея (`OVERLAY_WINDOW_LOCK` <-> Main UI Thread)
- **Где:** `client/src-tauri/src/overlay.rs` (`ensure_overlay_window`, `set_game_overlay_visible`, `close_overlay_window`, строки 291–441), `client/src-tauri/src/lib.rs` (строки 158–179, 620), `client/src-tauri/src/tray.rs` (строка 102).
- **Причина и последствия:** `OVERLAY_WINDOW_LOCK` (`std::sync::Mutex`) удерживается на протяжении всего вызова `WebviewWindowBuilder::build()` и последующего `thread::sleep`. В Tauri v2 на Windows `WebviewWindowBuilder::build()` синхронно диспатчится на главный UI-поток Windows (Win32 message loop). Если в этот момент главный UI-поток вызывает `close_overlay_window` (например, при закрытии приложения, выходе из трея или событии `Destroyed`), главный поток блокируется на `OVERLAY_WINDOW_LOCK.lock()`, а фоновый поток ждёт главный поток — возникает **мёртвый AB-BA deadlock** с полным зависанием процесса. Дополнительно `async fn set_game_overlay_visible` и `close_game_overlay` в `lib.rs` блокируют потоки пула Tokio синхронными `std::sync::Mutex` и `thread::sleep`.
- **План исправления:**
  1. Убрать удержание `OVERLAY_WINDOW_LOCK` во время вызовов Tauri window builder / Win32 show/destroy; использовать атомарный state-machine (`AtomicU8`: `Closed / Creating / Ready / Closing`) или единый выделенный канал команд (`std::sync::mpsc`) к актору управления окном оверлея.
  2. Вынести блокирующие операции в `tauri::async_runtime::spawn_blocking` либо заменить `async fn` на sync-команды с неблокирующей постановкой задачи в очередь.

### 1.2. [КРИТИЧНО] Самоблокировка (Self-Deadlock) в panic-хуке и отсутствие Windows SEH-обработчика нативных крашей
- **Где:** `client/src-tauri/src/storage.rs` (строки 161–183), `client/src-tauri/src/diagnostics.rs` (строки 379–420, 507–515), `client/src-tauri/src/main.rs` (весь файл), `client/src-tauri/Cargo.toml` (строка 67: `panic = "abort"`).
- **Причина и последствия:** Установленный `std::panic::set_hook` вызывает функции логирования (`append_crash_log` / `diagnostics::record_panic`), которые захватывают нерекурсивные `std::sync::Mutex` (`CRASH_LOG_DIR`, `RING_BUFFER`, `LATEST_SYSTEM_LOAD`, `PERF_TRIGGER`, `DIAGNOSTICS_DIR_CACHE`). Если паника произошла в момент удержания любого из этих мьютексов тем же потоком — процесс намертво зависает внутри panic-хука до `abort`, не оставив крэш-лога. Кроме того, при `panic = "abort"` любой нативный краш внутри `unsafe` FFI (DXGI, NVENC MFT, драйвер видеокарты, COM) порождает Windows SEH-исключение (`STATUS_ACCESS_VIOLATION` и др.), которое вообще минует Rust panic hook — процесс молча исчезает без записи в Чёрный ящик.
- **План исправления:**
  1. В panic-хуке использовать исключительно lock-free запись: либо `try_lock()` с немедленным фолбэком на прямую запись в заранее открытый Win32 `HANDLE` файла `crash.log` через `WriteFile` (без аллокаций и мьютексов).
  2. В `main.rs` зарегистрировать `SetUnhandledExceptionFilter` (Windows SEH), записывающий код исключения, адрес, модуль и стек в `crash.log` / `diagnostics` через минимальный стек-буфер (async-signal-safe).

### 1.3. [КРИТИЧНО] Выход из трея (`tray_quit`) обходит всю очистку ресурсов и оставляет 9 «осиротевших» потоков и «призрачную» иконку
- **Где:** `client/src-tauri/src/tray.rs` (строки 101–104), `client/src-tauri/src/lib.rs` (строки 502–525, 616–622, 678), `client/src-tauri/src/ptt.rs` (строки 268–273), `client/src-tauri/src/notifications.rs` (весь модуль).
- **Причина и последствия:** Пункт меню трея «Выйти» вызывает `app_handle.exit(0)` напрямую, минуя `native_stream::stop_native_screen_stream`, `system_audio::stop_system_audio_loopback`, `incoming_call::close`, `notifications` (`Shell_NotifyIconW(NIM_DELETE)`), `UnhookWindowsHookEx` в `ptt.rs:268-273` (недостижимый код, цикл `GetMessageW` никогда не получает `WM_QUIT`), `timeEndPeriod(1)`, отправку Nostr `offline` и сброс буферов Чёрного ящика. В результате в Windows остаётся «призрачная» иконка уведомлений в трее до наведения мыши, драйверу таймера не возвращается `timeEndPeriod`, а друзья видят пользователя онлайн ещё ~110 секунд.
- **План исправления:**
  1. Ввести централизованную функцию `shutdown_all_subsystems(app: &AppHandle)` и единый `AtomicBool` `APP_SHUTTING_DOWN`.
  2. Вызывать её из `RunEvent::ExitRequested` / `tray_quit`: остановить `native_stream` (с `join` до 500 мс), `system_audio`, `overlay`, `incoming_call`, отправить `WM_QUIT` в потоки `ptt` и `notifications` (вызвав `UnhookWindowsHookEx` и `NIM_DELETE`), сделать `diagnostics::flush()`, и только затем вызывать `app_handle.exit(0)`.

### 1.4. [КРИТИЧНО] Ошибочное использование `SetThreadExecutionState` на неверных потоках + шторм создания OS-потоков
- **Где:** `client/src-tauri/src/performance.rs` (строки 679–708), `client/src-tauri/src/lib.rs` (строки 106, 129, 551–614).
- **Причина и последствия:** Win32 API `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` привязан к **конкретному потоку ОС** и автоматически сбрасывается при завершении потока. В текущем коде он вызывается из одноразового `std::thread::spawn` (флаг мгновенно аннулируется при выходе из потока!) либо из произвольного воркера Tokio (поток A выставил `ES_CONTINUOUS | ES_SYSTEM_REQUIRED`, поток B позже вызвал `ES_CONTINUOUS` — в итоге у потока A флаг остаётся навсегда, и **ПК перестаёт уходить в сон даже после окончания звонка**). Кроме того, каждое событие `Focused`/`Resized` главного окна порождает новые OS-потоки, которые параллельно перебирают дерево процессов для выставления приоритетов.
- **План исправления:**
  1. Перенести вызовы `SetThreadExecutionState` строго на **один долгоживущий поток** (например, главный UI-поток или выделенный power/priority-воркер с каналом сообщений).
  2. Дебаунсить обновление приоритетов процессов (не чаще 1 раза в 1–2 с) на этом же едином потоке вместо `std::thread::spawn` на каждый `Focus`/`Resize`.

### 1.5. [КРИТИЧНО] Отсутствие обработки блокировки Windows (`Win+L`), сна/гибернации и выхода из них
- **Где:** `client/src-tauri/src/lib.rs`, `client/src-tauri/src/ptt.rs`, `client/src-tauri/src/performance.rs`, `client/src-tauri/src/native_stream.rs` (строки 2630–2750), `client/src-tauri/src/system_audio.rs`, `client/src/store/slices/callWebRtcSlice.ts` (строки 491–509).
- **Причина и последствия:** Приложение не подписывается на системные Win32-сообщения `WM_WTSSESSION_CHANGE` (`WTS_SESSION_LOCK`/`UNLOCK`) и `WM_POWERBROADCAST` (`PBT_APMSUSPEND`/`PBT_APMRESUMEAUTOMATIC`). Последствия:
  - При `Win+L` во время удержания клавиши PTT событие `WM_KEYUP` теряется — микрофон **намертво залипает открытым**; после пробуждения из сна Windows может тихо выгрузить `WH_KEYBOARD_LL`/`WH_MOUSE_LL` хуки без уведомления.
  - Во время экрана блокировки `DXGI_DD` попадает в спин-цикл `DXGI_ERROR_ACCESS_LOST` каждые 80 мс, а `WGC_MONITOR` продолжает кодировать статичный буфер в 60fps впустую.
  - В `callWebRtcSlice.ts:493-499` таймаут пиров считается по `Date.now()` (wall clock): после выхода из сна (или сдвига часов NTP >70 с) клиент мгновенно выкидывает всех собеседников из комнаты.
  - В `performance.rs` базовые счётчики CPU/PDH после пробуждения дают гигантские ложные скачки загрузки.
- **План исправления:**
  1. В скрытом Win32 message-only окне подписаться на `WTSRegisterSessionNotification` + `WM_POWERBROADCAST`, отправляя в Rust и фронтенд события `system-session-locked` / `system-suspend` / `system-resume`.
  2. На `Lock`/`Suspend`: принудительно отпускать PTT (`ptt-state: false`), ставить на паузу стрим (`native_stream`) и сбрасывать базовые метрики `performance.rs`.
  3. На `Unlock`/`Resume`: переустанавливать `WH_KEYBOARD_LL` (если PTT активен), переинициализировать DXGI/WASAPI при необходимости, вызывать `markPresenceResumeGrace(15_000)`, переподключать Nostr-релеи и инициировать ICE restart для звонков.
  4. Перевести `peerLastHeartbeatAt` в `callWebRtcSlice.ts` на монотонный `performance.now()` и добавить grace-окно после восстановления сети.

### 1.6. [КРИТИЧНО] Невосстанавливаемый отказ видеопотока при TDR/смене GPU (`DXGI_ERROR_DEVICE_REMOVED`) и замороженный стрим при закрытии захваченного окна
- **Где:** `client/src-tauri/src/native_stream.rs` (`GpuNv12Converter` строки 1242–1270, `capture_and_encode_loop` строки 2630–2745, `start_native_screen_stream` строки 2236–2242).
- **Причина и последствия:**
  - При сбросе драйвера GPU (TDR), смене видеоадаптера (Optimus/MUX switch на ноутбуках) или выходе из сна `ID3D11Device` переходит в состояние `DXGI_ERROR_DEVICE_REMOVED`/`RESET`. Текущий код выставляет `gpu_vp_disabled = true` навсегда (строка 2637) и не пересоздаёт `ID3D11Device` — CPU staging-копирование также продолжает падать на мёртвом девайсе бесконечно.
  - В режиме захвата окна (`WgcWindow`) не подписано событие `GraphicsCaptureItem::Closed`: если пользователь закрыл или свернул игру, ветка `NoNewFrame` (строки 2733–2740) продолжает бесконечно кодировать последний замороженный кадр из `nv12_buf` на 60fps.
  - При таймауте запуска (`native_stream.rs:2236-2242`, `system_audio.rs:621-623`) поток захвата отвязывается (detach) в «зомби»-состоянии, продолжая удерживать D3D11/WGC/WASAPI хендлы (а в `system_audio.rs` даже не выставляется `stop_flag = true`!).
- **План исправления:**
  1. При `DXGI_ERROR_DEVICE_REMOVED`/`RESET` выполнить полное пересоздание `ID3D11Device` + `GpuNv12Converter` + `WGC`/`DXGI_DD` + `H264Encoder` (с лимитом до 3 попыток за 30 с, иначе корректная остановка и уведомление UI).
  2. Подписаться на `GraphicsCaptureItem::Closed` (и проверять `IsWindow(hwnd) == 0` / `IsIconic(hwnd)`): при закрытии окна корректно завершать стрим и слать событие `native-stream-ended` с причиной `"window_closed"`; при сворачивании снижать частоту keepalive-кадров до 1 fps и уведомлять зрителя о паузе.
  3. При start timeout обязательно устанавливать `stop_flag.store(true, Release)` и сохранять `JoinHandle` для гарантированного завершения перед новым стартом.

### 1.7. [КРИТИЧНО] Бесконечная тишина в `system_audio.rs` при переключении/отключении аудиоустройства Windows
- **Где:** `client/src-tauri/src/system_audio.rs` (строки 791–875).
- **Причина и последствия:** В цикле чтения WASAPI Loopback при возврате ошибки `AUDCLNT_E_DEVICE_INVALIDATED` (переключение наушников/динамиков по умолчанию, отключение USB-гарнитуры, изменение формата устройства в Windows) из `GetNextPacketSize()` или `GetBuffer()` код просто делает `break` из внутреннего цикла, спит 5 мс и бесконечно повторяет вызов на инвалидированном `IAudioCaptureClient` (инкрементируя `underruns` 200 раз/сек), выдавая зрителям **вечную тишину** без переподключения и без уведомления UI.
- **План исправления:**
  1. Явно проверять `hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == AUDCLNT_E_SERVICE_NOT_RUNNING || hr == AUDCLNT_E_ENDPOINT_CREATE_FAILED`.
  2. При таком коде освобождать текущий `IAudioClient`/`IAudioCaptureClient`, ждать 250 мс и переинициализировать loopback на новом дефолтном устройстве вывода (до 5 попыток с backoff), логируя `WASAPI_DEVICE_REINIT` в Чёрный ящик и при фатальном отказе уведомляя фронтенд.

### 1.8. [КРИТИЧНО] Утечки памяти, видеопамяти, хендлов и дискового пространства на длительных сессиях (4–8 часов)
- **Где:**
  - `client/src/webrtc/dataChannel.ts` (строка 439), `client/src/webrtc/meshManager.ts` (строка 1253), `client/src/features/nostr/historySync.ts` (строки 255–258): утечка `blob:` ObjectURL (никогда не вызывается `URL.revokeObjectURL` при вытеснении сообщений за лимит 300 и для отправленных/полученных файлов до logout).
  - `client/src/webrtc/meshManager.ts` (строки 2422–2441): при каждом новом запуске/остановке стрима вызывается `pc.addTransceiver("audio")` без переиспользования неактивного трансивера -> SDP монотонно разрастается десятками `m=audio` секций.
  - `client/src-tauri/src/native_stream.rs` (строки 550–572, 1472–1478, 2404, 2990): WGC `Direct3D11CaptureFrame` не вызывает `IClosable::Close()` при дренаже кадров (задержка освобождения VRAM-поверхностей), `pool.Recreate()` вызывается до освобождения старого `frame`; `H264Encoder::Drop` не отправляет `MFT_MESSAGE_NOTIFY_END_OF_STREAM`/`END_STREAMING` и не вызывает `IMFShutdown::Shutdown()` -> риск исчерпания аппаратной квоты NVENC-сессий (лимит 5–8 на GeForce GPU), тем более при реинициализации (строки 2404, 2990) новый энкодер создаётся **до** `drop()` старого.
  - `client/src-tauri/src/diagnostics.rs` (строки 1252–1269): ротация пропускает файл текущей сессии `session-*.jsonl` -> за 8 часов активного стрима один файл растёт бесконтрольно.
  - `client/src-tauri/src/storage.rs` (строки 136–159, 688–700): `crash.log` и `messages_by_channel` в `history_*.json` не имеют верхнего лимита размера/каналов.
  - `client/src-tauri/src/updater_watch.rs` (строка 473), `client/src/store/slices/settingsUiSlice.ts` (строки 533–540): `webview.resources_table().add(update)` утекает `ResourceId`, если пользователь отложил обновление или повторная проверка вернула `up_to_date` без вызова `prevUpdate.close()`.
- **План исправления:**
  1. Хранить реестр активных `blob:` URL на канал и вызывать `URL.revokeObjectURL` при вытеснении из `mergeChatMessageChronologically` и при закрытии/очистке.
  2. В `meshManager.ts` искать существующий transceiver с `direction === "inactive"` / помеченный для stream-audio и вызывать `replaceTrack` + `direction = "sendonly"` вместо `addTransceiver`.
  3. В `native_stream.rs`: явно вызывать `frame.Close()` после копирования и перед `pool.Recreate()`; в `H264Encoder::Drop` вызывать `ProcessMessage(NOTIFY_END_OF_STREAM / END_STREAMING)` и `IMFShutdown::Shutdown()`; при реинициализации сначала `drop(encoder)` (`Option::take()`), потом создавать новый.
  4. В `diagnostics.rs` добавить ротацию активного файла при достижении 8–10 МБ; в `storage.rs` ограничить `crash.log` до 512 КБ (keep tail); в `settingsUiSlice.ts` всегда закрывать `prevUpdate.close()` перед обнулением `availableUpdate`.

### 1.9. [КРИТИЧНО] Потеря профиля/ключей в `save_persistent_app_config` и гонки инициализации нативных окон (`notifications.rs`, `incoming_call.rs`, `overlay.rs`)
- **Где:** `client/src-tauri/src/storage.rs` (строки 244–263, 622–631), `client/src-tauri/src/notifications.rs` (строки 212–281), `client/src-tauri/src/incoming_call.rs` (строки 99–153), `client/src-tauri/src/overlay.rs` (строки 181–217).
- **Причина и последствия:**
  - В `storage.rs:244-263` если `config.json` временно пуст/невалиден или передан не-объектный JSON, `save_persistent_app_config` перезаписывает корень через `unwrap_or_default()`, стирая профиль (`nsec`), друзей и настройки без сохранения `.bak`-копии.
  - В `notifications.rs::ensure_runtime` и `incoming_call.rs` нет атомарной сериализации создания окна/потока — два одновременных вызова (например, 2 сообщения подряд) могут создать два скрытых HWND / две дублирующиеся иконки в трее; в `overlay.rs:181-217` поток keepalive при временной ошибке завершается навсегда и не перезапускается.
- **План исправления:**
  1. Перед перезаписью валидного `config.json` поддерживать `config.json.bak`; запрещать перезапись существующего профиля `null`-ом, если явно не передан флаг `explicitLogout: true` (проверять даже при ошибке парсинга старого файла — в этом случае бэкапить битый файл в `config.corrupt.<ts>.json`).
  2. Защитить инициализацию `notifications.rs` через `OnceLock`, а `incoming_call.rs` — через единый мьютекс/канал без удержания лока на `build()`.

### 1.10. [КРИТИЧНО] Undefined Behavior (выравнивание указателей и границы срезов) в `unsafe`-коде `performance.rs`
- **Где:** `client/src-tauri/src/performance.rs` (строки 356, 924–936, 1027–1039).
- **Причина и последствия:** Сырые буферы байтов (`Vec<u8>`) приводятся к `*const u16` / структурам Win32 без проверки выравнивания (`align_of::<u16>()`, `align_of::<PDH_FMT_COUNTERVALUE_ITEM_W>()`) и без проверки выхода `buffer_size` за реальную длину `raw_buf` перед `std::slice::from_raw_parts`. В release-сборке с `lto = "fat"` и `opt-level = 3` (SIMD-векторизация) невыровненный доступ и out-of-bounds read приводят к UB и случайным крэшам `STATUS_ACCESS_VIOLATION`.
- **План исправления:**
  1. Для `PDH_FMT_COUNTERVALUE_ITEM_W` и других структур аллоцировать выровненный буфер (`Vec<u64>` / `Vec<MaybeUninit<...>>`) вместо `Vec<u8>`.
  2. Перед любым `from_raw_parts` проверять `ptr.is_aligned()`, `byte_len <= buf.len()` и `item_count * size_of::<T>() <= byte_len`; для чтения строк из произвольного смещения использовать `std::ptr::read_unaligned`.

### 1.11. [КРИТИЧНО] Выброс всех участников звонка после кратковременного обрыва интернета у самого клиента
- **Где:** `client/src/store/slices/callWebRtcSlice.ts` (строки 460–511), `client/src/store/slices/authProfileSlice.ts` (строки 727–748).
- **Причина и последствия:** Во время обрыва нашего интернета (например, смена Wi-Fi <-> Ethernet или переподключение VPN на 75 секунд) цикл `startRoomHeartbeatLoop` пропускает тики (`if (networkOnline)`). В первую же секунду после восстановления сети `silentMs = Date.now() - lastSeen` превышает `peerHardTimeoutMs` (70 с) ещё **до того**, как ответный `room_pong` успеет вернуться по релеям — клиент немедленно выгоняет всех собеседников из комнаты (`evictRemoteParticipant`), авто-останавливает стрим и запускает 3-минутный таймер одиночества. Кроме того, `navigator.connection` (`change`) в `authProfileSlice.ts:745` вызывает только `resetSessionTurnPreference`, но не переподключает Nostr-релеи и не запускает ICE restart.
- **План исправления:**
  1. При переходе `networkOnline: false -> true` (и при событиях `online` / `connection.change` / `system-resume`) сдвигать `peerLastHeartbeatAt` на «текущее время минус 25 с» (давая минимум 25 с на обмен `room_ping`/`room_pong` и ICE restart) и немедленно рассылать `room_ping` + вызывать `nostrSignaling.reconnectDisconnectedRelaysImmediately()` + `meshManager.handleSignalingRelaysRecovered()`.

---

## НАПРАВЛЕНИЕ 2. ПРОИЗВОДИТЕЛЬНОСТЬ, CPU/GPU И РЕСУРСЫ (Rust <-> WebView2)

### 2.1. [КРИТИЧНО] Лишний CPU Round-Trip видеокадров (~1 ГБ/с) в `native_stream.rs` вместо Zero-Copy GPU->GPU
- **Где:** `client/src-tauri/src/native_stream.rs` (`GpuNv12Converter` строки 1242–1270, `H264Encoder::encode_nv12` строки 1531, 1785–1834).
- **Причина и последствия:** При 2K (2560×1440) 60fps:
  1. D3D11 VideoProcessor конвертирует `BGRA -> NV12` на GPU в VRAM;
  2. Затем `CopyResource` + `Map(D3D11_MAP_READ)` **сталлит конвейер GPU** и перекачивает ~330 МБ/с NV12 из VRAM по PCIe в RAM (`Vec<u8>`);
  3. Затем `MFCreateMemoryBuffer` делает ещё один `memcpy` в буфер Media Foundation;
  4. Затем аппаратный MFT (NVENC/AMF/QSV) снова закачивает те же ~330 МБ/с обратно по PCIe в VRAM!
  Итого ~1 ГБ/с лишнего трафика памяти/PCIe + синхронные stall'ы GPU, отнимающие FPS у запущенной 3D-игры и нагружающие CPU.
- **План исправления:**
  1. Создать `IMFDXGIDeviceManager` (`MFCreateDXGIDeviceManager`), привязать к нему тот же `ID3D11Device` (`ResetDevice`) и передать в аппаратный H.264 MFT через `ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, ...)`.
  2. Оборачивать выходную NV12-текстуру VideoProcessor напрямую в `MFCreateDXGISurfaceBuffer` (с пулом из 3–4 кольцевых NV12-текстур для избежания перезаписи ещё кодируемого кадра).
  3. Оставить CPU staging-путь строго как fallback для софтверного энкодера (`x264`/MS H.264 SW) или драйверов, отвергнувших `SET_D3D_MANAGER`.

### 2.2. [КРИТИЧНО] Активный spin-wait по 1.5 мс на каждый кадр сжигает ~9% ядра CPU при 60fps
- **Где:** `client/src-tauri/src/native_stream.rs` (строки 1839–1854, 3087).
- **Причина и последствия:** Функция пейсинга кадров последние 1.5 мс до дедлайна крутится в активном цикле `yield_now()` / `spin_loop()`. При 60fps это 90 мс/с (9% целого ядра CPU, постоянно бустят частоту процессора и греют ноутбуки) в дополнение к глобальному `timeBeginPeriod(1)`.
- **План исправления:**
  1. Использовать нативный Windows High-Resolution Waitable Timer: `CreateWaitableTimerExW(NULL, NULL, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)` + `SetWaitableTimerEx` + `WaitForSingleObject` (доступен начиная с Windows 10 1803, точность ~0.5 мс при 0% CPU и без необходимости глобального `timeBeginPeriod(1)`).
  2. Оставить короткий spin только на последние 150–200 мкс (либо отказаться от него полностью — для 60fps 0.5 мс джиттера незаметны).

### 2.3. [КРИТИЧНО] Поток системного аудио гоняет Base64-JSON через Tauri Events 50 раз/сек (нагрузка на JS Main Thread)
- **Где:** `client/src-tauri/src/system_audio.rs` (строки 72–80, 207–232, 853–863), `client/src/features/video/systemAudioBridge.ts` (строки 169–205, 332–359).
- **Причина и последствия:** Каждые 20 мс (50 Гц) Rust кодирует PCM-пакет в Base64, сериализует в JSON и отправляет через `app.emit_to("main", "system-audio-pcm", ...)`. На стороне WebView2 каждый пакет проходит JSON-парсинг, `window.atob`, цикл побайтового копирования и создаёт 4 временных типизированных массива — итого **200+ аллокаций/сек в главном потоке UI** и постоянная работа сборщика мусора V8 прямо во время стрима.
- **План исправления:**
  1. Перевести `start_system_audio_loopback` на бинарный `tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>` (`InvokeResponseBody::Raw(bytes)`), по аналогии с `native_stream.rs`, передавая компактный заголовок (8–12 байт: frames, sampleRate, channels, underruns) + сырые `Int16`/`Float32` сэмплы напрямую в `ArrayBuffer`.
  2. Передавать `ArrayBuffer` в `AudioWorkletNode` (перенеся туда ring-buffer из main thread!) через `port.postMessage(buf, [buf])` (zero-copy Transferable).

### 2.4. [КРИТИЧНО] Двойные wildcard PDH GPU-запросы и агрессивные проходы `OpenProcess` каждые 1–5 с в `performance.rs`
- **Где:** `client/src-tauri/src/performance.rs` (строки 823–1058, 1206–1517, 1789–2095).
- **Причина и последствия:** В приложении работают **два независимых** системных сборщика PDH с wildcard-счётчиком `\GPU Engine(*)\Utilization Percentage` (один раз в 1 с для `AppPerfBadge`, второй раз в 10 с для Чёрного ящика), а также перебор всех ~300 процессов Windows через `CreateToolhelp32Snapshot` + `OpenProcess` + 2× `NtQueryInformationProcess` на каждый WebView2-процесс. Более того, при `missing_any == true` (что случается постоянно, если часть PID принадлежит SYSTEM/PPL) период обновления снэпшота деградирует с 5 с до **1 раза в секунду**, создавая ощутимую фоновую нагрузку на ядро Windows и CPU.
- **План исправления:**
  1. Объединить оба PDH-запроса и сканер процессов в **единый разделяемый сервис телеметрии** (один PDH query, один кэшированный список процессов).
  2. Сделать сбор адаптивным: при `showPerfBadge == false` и `window == tray/idle` отключать 1-секундный тикер полностью (переходя на редкий 30–60 с сбор); убрать деградацию интервала до 1 с из-за `missing_any` для недоступных системных PID (помечать `ACCESS_DENIED` PID в отрицательный кэш на 60 с).

### 2.5. [КРИТИЧНО] Приложение активно сжигает CPU/GPU в свернутом виде, в трее и под полноэкранными играми
- **Где:** `client/src-tauri/tauri.conf.json` (строка 26), `client/src/features/diagnostics/blackBox.ts` (строки 703–725), `client/src/components/StreamPlayer.tsx` (строки 83–109, 182), `client/src-tauri/src/performance.rs` (строки 690–693, 1801, 2054), `client/src-tauri/src/game_activity.rs` (строка 56), `client/src-tauri/src/updater_watch.rs` (строка 15), `client/src-tauri/src/ptt.rs` (строка 256).
- **Причина и последствия:**
  - В `tauri.conf.json:26` жёстко отключены ВСЕ механизмы энергосбережения WebView2: `--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess`, `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`.
  - Из-за `CalculateNativeWinOcclusion` свойство `document.hidden` остаётся `false`, когда окно Andromeda полностью перекрыто полноэкранной игрой! В результате:
    1. `blackBox.ts:703-725` во время звонка крутит бесконечный **`requestAnimationFrame` на частоте монитора (144–240 Гц!)** исключительно ради подсчёта `uiFps`!
    2. `StreamPlayer.tsx:83-109, 182` проверяет только `document.hidden`, игнорируя `mainWindowObscured` из стора — **WebCodecs продолжает декодировать и рисовать 2K 60fps на canvas за полноэкранной игрой**, воруя VRAM и ресурсы декодера GPU!
  - В трее продолжают крутиться: `updater_watch` каждые 25 с, `game_activity` каждые 10 с, `performance` каждые 1–10 с, `diagnostics` каждые 60 с, глобальный `WH_MOUSE_LL` (1000–8000 Гц прерываний мыши!), а EcoQoS отключён 24/7 даже вне звонка.
- **План исправления:**
  1. В `StreamPlayer.tsx` и `blackBox.ts` учитывать `mainWindowObscured` (из Rust `main-window-visibility`): при перекрытии/сворачивании окна **ставить на паузу** отрисовку `<canvas>` и, если PiP не открыт, приостанавливать декодирование (отправляя стримеру сигнал `video_pause` или пропуская не-keyframe пакеты до возврата окна).
  2. Заменить постоянный `requestAnimationFrame` в `blackBox.ts` на выборку 1-секундными окнами раз в 10 с (только когда окно на переднем плане).
  3. В `performance.rs` включать `PROCESS_POWER_THROTTLING_EXECUTION_SPEED` (EcoQoS) когда приложение в трее и вне звонка, и снимать его при активном звонке/стриме.

### 2.6. [КРИТИЧНО] Постоянные атомарные перезаписи `config.json` на диск каждые 5–20 с и синхронные записи в `localStorage` при движении ползунков
- **Где:** `client/src/store/slices/authProfileSlice.ts` (строки 773–778), `client/src/store/slices/storeShared.ts` (строки 724–788), `client/src/store/slices/friendsPresenceSlice.ts` (строки 950–970, 1063–1065), `client/src/store/slices/voiceAudioSlice.ts` (строки 67–88, 138–143).
- **Причина и последствия:**
  - Подписчик `subscribeStore` проверяет ссылочное равенство `prev.friends === state.friends`. Но каждый приходящий `status_beacon` или `touchFriendHeartbeat` (каждые 5–20 с на каждого онлайн-друга!) создаёт новый массив `friends` с обновлённым `lastSeenAt`/`currentGame` — это вызывает `writeStorage(STORAGE_KEYS.friends)` + полную сериализацию всего `config.json`, IPC-передачу в Rust и атомарную перезапись файла на SSD сотни раз в час!
  - Перетаскивание слайдера громкости собеседника (`setFriendVolume`) или стрима (`setStreamVolume`) на каждый пиксель (причём дважды из-за одновременных `onInput` и `onChange`) вызывает синхронный `localStorage.setItem` для `peerVolumes` и `friends` и запускает перезапись `config.json`.
- **План исправления:**
  1. Отделить эфемерное состояние друзей (`status`, `lastSeenAt`, `currentGame`, `roomId`, `roomParticipantIds`) в отдельную карту `friendRuntimePresence: Record<string, FriendPresenceRuntime>`, чтобы массив `friends` менялся **только** при добавлении/удалении/смене профиля друга.
  2. Для `setFriendVolume` и `setStreamVolume` обновлять `audioEngine` мгновенно, а запись в `localStorage`/`config.json` дебаунсить на 500–800 мс (или на `onPointerUp`/`onChange`).

### 2.7. [ОПТИМИЗАЦИЯ] Шторм лишних ререндеров React во время звонков и настройки аудио
- **Где:** `client/src/components/CallStage.tsx` (строки 46, 69–76, 397–616), `client/src/components/StreamPlayer.tsx` (строки 418–425), `client/src/components/SettingsModal.tsx` (строки 136, 292–300), `client/src/App.tsx` (строки 55, 88–100), `client/src/components/Sidebar.tsx` (строки 41, 44, 46), `client/src/components/TitleBar.tsx` (строки 26–29).
- **Причина и последствия:**
  - В `CallStage.tsx` таймер `setInterval(setNow, 1000)` и подписка на `speakingPeers` перерендеривают **весь компонент** (все карточки участников, ползунки, линейный поиск `friends.find()`) каждую секунду и на каждый тик речи.
  - На `<input type="range">` в `CallStage.tsx:592-602` и `StreamPlayer.tsx:418-425` повешены **одновременно `onInput` и `onChange`**, вызывающие двойное обновление стора на каждый сдвиг мыши.
  - В 1942-строчном монолите `SettingsModal.tsx` состояние `micLevelDb` обновляется 16 раз/сек и перерендеривает всю модалку.
  - `App.tsx:55` подписан на весь массив `friends` только ради `FriendProfileModal` — каждые 5–20 с перерендеривается корень дерева `App`.
  - `Sidebar.tsx:44` подписан на весь массив `relays` ради счётчика `connectedRelays` — пересортировывает всех друзей при каждом обновлении пинга релея.
  - `TitleBar.tsx:27` вызывает IPC `win.isMaximized()` на каждый пиксель при ресайзе окна.
- **План исправления:**
  1. Вынести таймер звонка (`CallDurationClock`) и карточку участника (`ParticipantTile`, `React.memo`, с точечной подпиской `useAppStore(s => Boolean(s.speakingPeers[key]))`) в отдельные компоненты; убрать дублирующий `onInput` на ползунках (в React `onChange` на `<input type="range">` уже работает как `input`).
  2. Вынести `MicLevelMeter` в самостоятельный компонент (или обновлять `scaleX` напрямую через `ref.current.style.transform` без `setState` 16 раз/сек).
  3. Вынести обёртку `FriendProfileModalHost` из `App.tsx`, заменить подписку `relays` в `Sidebar.tsx` на скалярный селектор `connectedRelaysCount`, и добавить 100 мс дебаунс на `win.onResized` в `TitleBar.tsx`.

### 2.8. [ОПТИМИЗАЦИЯ] Блокирующие синхронные Tauri-команды, 160 МБ RAM-пик на 4K-скриншотах и накладные расходы буфера обмена/файлов
- **Где:** `client/src-tauri/src/lib.rs` (строки 91–130, 192–226), `client/src-tauri/src/clipboard.rs` (строки 54, 305–346), `client/src/webrtc/dataChannel.ts` (строки 246, 433–435), `client/src/features/video/nativeStreamBridge.ts` (строки 147–184).
- **Причина и последствия:**
  - `read_desktop_clipboard` считывает `CF_DIB` (~33 МБ для 4K, а 5120×2160 PrintScreen вообще отклоняется лимитом `32 МБ`), оборачивает в BMP, кодирует в 44 МБ Base64, сериализует в JSON и протаскивает через IPC -> **пик >160 МБ RAM** и фриз WebView2.
  - `dataChannel.ts:246` загружает весь отправляемый файл (до 256 МБ) целиком в `file.arrayBuffer()` + копирует каждый 16 КБ чанк -> пик 512–768 МБ RAM.
  - `nativeStreamBridge.ts:147-184` создаёт 200–600 `ArrayBuffer`/`Uint8Array` аллокаций в секунду при 60fps стриме (давление на GC).
  - Ряд тяжёлых команд в `lib.rs` (`list_capture_sources`, `get_hardware_profile`, `export_black_box_zip`, `read_desktop_clipboard`) выполняются синхронно.
- **План исправления:**
  1. Кодировать `CF_DIB` в PNG прямо на стороне Rust (либо через `tauri::ipc::Response` сырыми байтами без Base64) и поднять лимит DIB до 64 МБ (для 5K/Ultrawide).
  2. В `dataChannel.ts` читать файл порциями через `file.slice(offset, offset + CHUNK).arrayBuffer()` вместо загрузки всего файла в память.
  3. В `nativeStreamBridge.ts` использовать переиспользуемый кольцевой `Uint8Array` / пул чанков; перевести тяжёлые команды в `lib.rs` на `async fn` + `spawn_blocking`.

### 2.9. [ОПТИМИЗАЦИЯ] Некэшируемые дисковые чтения Steam VDF/ACF и PE-заголовков каждые 10 с, а также лишний `SWP_FRAMECHANGED` оверлея
- **Где:** `client/src-tauri/src/game_activity.rs` (строки 590–666, 741–786), `client/src-tauri/src/overlay.rs` (строки 144–155, 200–204).
- **Причина и последствия:**
  - `game_activity.rs` каждые 10 секунд повторно читает с диска `libraryfolders.vdf` / `appmanifest_*.acf` и дважды вызывает `GetFileVersionInfoW` на `.exe` процессов, даже когда список PID не изменился и когда `showGameActivity == false`!
  - `overlay.rs` каждые 2 секунды безусловно вызывает `SetWindowPos(..., SWP_FRAMECHANGED)`, форсируя перекомпозицию DWM и вызывая микрофризы в играх.
- **План исправления:**
  1. Кэшировать `exe_path -> game_name` (LRU/HashMap) и индекс Steam-манифестов с обновлением только при изменении `mtime` каталога `steamapps`; полностью приостанавливать сканер при `showGameActivity == false`.
  2. В `overlay.rs` вызывать `SetWindowPos` без `SWP_FRAMECHANGED` и только если оверлей реально потерял Z-order поверх активного окна.

### 2.10. [ОПТИМИЗАЦИЯ] Раздутый 4.82 МБ бандл `rnnoiseWorklet` с Base64-встроенным WASM
- **Где:** `client/src/features/voice/rnnoiseWorklet.ts`, `client/dist/assets/rnnoiseWorklet-DDie73Yq.js` (4 824 643 байт).
- **Причина и последствия:** WASM-бинарник RNNoise инлайнится в JS-строку (раздувая размер на +33% и требуя парсинга 4.8 МБ JS-кода внутри `AudioWorkletGlobalScope`, что увеличивает вес `.exe`, RAM каждого WebView2-процесса и время старта микрофона).
- **План исправления:** Вынести `.wasm` в отдельный бинарный ассет (`?url` в Vite), загружать через `WebAssembly.compileStreaming(fetch(wasmUrl))` один раз в основном потоке и передавать скомпилированный `WebAssembly.Module` в `AudioWorkletNode` через `processorOptions` (мгновенный старт, ноль дублирования памяти).

---

## НАПРАВЛЕНИЕ 3. МЕДИА-ПАЙПЛАЙН: ВИДЕО И ЗАХВАТ ЭКРАНА (`native_stream.rs` и др.)

### 3.1. [КРИТИЧНО] Нарушение протокола Async MFT (`METransformNeedInput` / `METransformHaveOutput`) — риск дедлока энкодера и +1 кадр задержки
- **Где:** `client/src-tauri/src/native_stream.rs` (строки 1285–1322).
- **Причина и последствия:** В асинхронных аппаратных Media Foundation Transforms (NVENC, AMF, Intel QSV) количество вызовов `ProcessInput` должно строго соответствовать количеству полученных токенов `METransformNeedInput`. В текущем коде если событие `METransformNeedInput` приходит, когда флаг `fed == true`, оно **молча отбрасывается** — счётчик доступных входных слотов MFT навсегда теряется, и энкодер зависает (крутится по таймауту 25 мс на кадр, выдавая 0 кадров!). Кроме того, ранний `break` на `MF_E_NO_EVENTS_AVAILABLE` (`NO_WAIT`) до прихода `METransformHaveOutput` добавляет +16.6 мс задержки, а фатальные ошибки `GetEvent` проглатываются.
- **План исправления:**
  1. Завести явный счётчик `pending_input_tokens: usize` (инкрементировать на КАЖДОМ `METransformNeedInput`, декрементировать только при успешном `ProcessInput`).
  2. Развести `ProcessInput` и `ProcessOutput` в соответствии со спецификацией Async MFT: принимать `METransformHaveOutput` в цикле (в т.ч. без потери пришедших параллельно `NeedInput`), а при ошибках кроме `MF_E_NO_EVENTS_AVAILABLE` / `MF_E_TRANSFORM_NEED_MORE_INPUT` фиксировать отказ и инициировать пересоздание энкодера.

### 3.2. [КРИТИЧНО] Баг мультимониторных конфигураций: обрезка/растяжение и блокировка 2K/4K-пресетов
- **Где:** `client/src/webrtc/screenCapture.ts` (строка 399), `client/src/components/StreamConfigModal.tsx` (строка 48).
- **Причина и последствия:** `captureNativeScreenStream` не передаёт `sourceSize` выбранного монитора/окна, и расчёт разрешения падает обратно на `window.screen.width * devicePixelRatio` — то есть на размеры монитора, на котором открыто окно Andromeda! Если Andromeda открыта на вторичном 1080p-мониторе, а пользователь стримит основной игровой 2K (2560×1440) или Ultrawide (3440×1440) монитор:
  - UI ошибочно скрывает/блокирует пресеты 2K/4K;
  - Поток принудительно даунскейлится до 1080p и при несовпадении соотношения сторон (21:9 -> 16:9) искажается/растягивается.
- **План исправления:**
  1. Пробрасывать реальные физические размеры `(width, height)` выбранного монитора/окна из `list_capture_sources` (в `StreamConfigModal` они уже есть!) напрямую в `StreamQualityConfig.sourceWidth/sourceHeight` и в `captureNativeScreenStream`.
  2. Вычислять доступные пресеты (`720p`/`1080p`/`1440p`/`source`) и сохранять aspect ratio (`fit-inside`, кратность 16/2 для H.264 NV12) строго от размеров **выбранного источника**, а не окна Andromeda.

### 3.3. [КРИТИЧНО] Сломанный захват HDR-мониторов (чёрный экран в DXGI и пересвет/клиппинг в WGC)
- **Где:** `client/src-tauri/src/native_stream.rs` (строки 567, 745, 1624, 2663).
- **Причина и последствия:** Пайплайн жёстко зашит на формат `DXGI_FORMAT_B8G8R8A8_UNORM` и SDR BT.709. На мониторах с включённым Windows HDR:
  - `IDXGIOutput1::DuplicateOutput` возвращает текстуры `DXGI_FORMAT_R16G16B16A16_FLOAT` (scRGB) или `DXGI_FORMAT_R10G10B10A2_UNORM` — вызов `CopyResource` в `B8G8R8A8_UNORM` молча падает, зритель видит чёрный или замороженный экран.
  - В WGC захват в `B8G8R8A8_UNORM` клиппирует яркость >80 нит, делая картинку блёклой/пересвеченной.
- **План исправления:**
  1. Определять HDR-формат через `IDXGIOutput5::DuplicateOutput1` (запрашивая `R16G16B16A16_FLOAT` + `B8G8R8A8_UNORM`) и в WGC использовать `DirectXPixelFormat::R16G16B16A16Float` при обнаружении HDR-монитора (`DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020`).
  2. Добавить лёгкий D3D11 compute/pixel shader (Reinhard/ACES SDR tone-mapping с учётом `SDRWhiteLevel` из `DisplayConfigGetDeviceInfo`) перед конвертацией в NV12, чтобы HDR-игры выглядели естественно у всех зрителей.

### 3.4. [КРИТИЧНО] Изменение FPS на лету ломает CBR-битрейт энкодера, а смена разрешения/звука/приоритета на лету молча игнорируется
- **Где:** `client/src-tauri/src/native_stream.rs` (строки 1264, 2171–2177), `client/src/webrtc/meshManager.ts` (строки 1093–1100), `client/src/store/slices/screenStreamSlice.ts` (строка 64).
- **Причина и последствия:**
  - При переключении FPS на лету (например, 60 -> 30 fps) меняется только интервал захвата в цикле, но **не обновляется `encoder.fps` / `MF_MT_FRAME_RATE` и длительность сэмпла** в MFT. Аппаратный CBR-энкодер продолжает считать, что получает 60 кадров/с, и при 30 fps выдает ровно **вдвое меньше битрейта**, убивая резкость картинки.
  - При изменении разрешения, `includeAudio` или `priority` во время стрима `screenStreamSlice.ts` показывает тост «Стрим обновлён на лету», хотя ни разрешение, ни системный звук, ни приоритет реально не меняются!
- **План исправления:**
  1. При смене FPS или разрешения на лету выполнять чистую реинициализацию `H264Encoder` + `GpuNv12Converter` на следующем кадре (с немедленным IDR-ключевым кадром и обновлёнными `width`/`height`/`fps`).
  2. При изменении `includeAudio` на лету запускать или останавливать `systemAudioBridge` + подключать/отключать аудиотрек стрима.

### 3.5. [КРИТИЧНО] Head-of-Line Blocking из-за надёжного упорядоченного SCTP DataChannel + рассинхрон аудио и видео (150–400 мс)
- **Где:** `client/src/webrtc/meshManager.ts` (строки 1709, 1898), `client/src/features/video/nativeStreamBridge.ts` (строки 457–469, 683–745), `client/src/features/video/systemAudioBridge.ts` (строки 130–200).
- **Причина и последствия:**
  - Видеокадры H.264 передаются через `RTCDataChannel` с параметрами по умолчанию (`ordered: true`, без `maxRetransmits` / `maxPacketLifeTime`). Потеря всего одного UDP-пакета замораживает доставку всех последующих кадров в SCTP на 1–3 RTT (HoL blocking), вызывая лавинообразные фризы и скачок задержки, а адаптация битрейта (`ABR`) реагирует на `bufferedAmount` уже постфактум.
  - Аудио игры идёт отдельным WebRTC SRTP Opus треком (задержка ~40–60 мс + до 340 мс ring-buffer в `systemAudioBridge.ts`), а видео — через SCTP DataChannel + 55–260 мс jitter-буфер в `nativeStreamBridge.ts` **без общей синхронизации меток времени (PTS)** — в динамичных играх выстрелы и голоса расходятся с картинкой на 150–400 мс.
- **План исправления:**
  1. Краткосрочно (без смены транспорта): перевести видео-канал на `ordered: false, maxPacketLifeTime: 180` (или `maxRetransmits: 2`) с номером кадра/фрагмента в заголовке; при пропуске фрагмента дельта-кадра сбрасывать неполный кадр и запрашивать PLI (IDR) у стримера, полностью устранив SCTP HoL-залипания.
  2. Выровнять задержку аудио (уменьшить ring-buffer `systemAudioBridge` до 40–60 мс через AudioWorklet) и добавить опциональное поле `captureTsMs` в метаданные видео для адаптивной синхронизации буфера зрителя.
  3. Стратегически рассмотреть передачу H.264 через WebRTC RTP/SRTP (или `RTCRtpScriptTransform` / нативный Rust `webrtc-rs`), что даст аппаратный NACK/FEC/TWCC/REMB и нативную A/V-синхронизацию RTCP SR.

### 3.6. [КРИТИЧНО] Бесконечный цикл ошибок WebCodecs-декодера без fallback на software-декодирование
- **Где:** `client/src/features/video/nativeStreamBridge.ts` (строки 1363–1399).
- **Причина и последствия:** `VideoDecoder.configure` жёстко задаёт `hardwareAcceleration: "prefer-hardware"`. На старых iGPU (Intel HD 4000/5000, старые ноутбуки, виртуальные GPU), которые аппаратно не тянут H.264 High Profile Level 5.1/5.2 (2K 60fps), `VideoDecoder` бросает `EncodingError` -> клиент просит PLI -> пересоздаёт декодер с тем же `"prefer-hardware"` -> цикл повторяется бесконечно, зритель видит чёрный экран.
- **План исправления:**
  1. Ввести счётчик последовательных ошибок декодирования (например, 3 ошибки за 4 с): при достижении порога автоматически переключать `hardwareAcceleration` на `"prefer-software"` с записью события `WEBCODECS_FALLBACK_SW` в Чёрный ящик и уведомлением в телеметрии плеера.
  2. Перед конфигурированием проверять `await VideoDecoder.isConfigSupported(cfg)` для `"prefer-hardware"` и сразу выбирать `"prefer-software"`, если GPU-декодер не поддерживает профиль/разрешение.

### 3.7. [ОПТИМИЗАЦИЯ] Неоптимальный ресайзинг (`imageSmoothingQuality = "low"` + nearest-neighbor на CPU) и джиттер на 144/165/240 Гц мониторах
- **Где:** `client/src/features/video/nativeStreamBridge.ts` (строки 525, 609–750), `client/src-tauri/src/native_stream.rs` (строки 1857–1945).
- **Причина и последствия:**
  - В `StreamPlayer`/`nativeStreamBridge.ts:525` выставлено `ctx.imageSmoothingQuality = "low"`, что даёт «лесенки» на мелком тексте/интерфейсе игр при масштабировании 2K -> 1080p.
  - CPU-fallback ресайзер в `native_stream.rs:1857-1945` использует алгоритм ближайшего соседа (nearest-neighbor), сильно мыля и искажая текст.
  - На мониторах 144/165/240 Гц при 60fps стриме некратные интервалы `rAF` (6.9 мс / 6.06 мс) порождают микро-статтер (judder 2:3) в jitter-буфере `nativeStreamBridge.ts:609-750`.
- **План исправления:**
  1. Установить `imageSmoothingQuality = "medium"` (или рендерить напрямую в WebGL2-текстуру с линейным/Lanczos-фильтром — быстрее Canvas2D и резче текст).
  2. В `native_stream.rs` для CPU-fallback заменить nearest-neighbor на быстрый bilinear/box-filter (или SIMD-ускоренный скейлер).
  3. Привязать выдачу кадров в `nativeStreamBridge.ts` к `frame.timestamp` относительно `performance.now()` с фазовой подстройкой (PLL), чтобы избежать неравномерного 2:3 judder на 144/240 Гц экранах.

---

## НАПРАВЛЕНИЕ 4. МЕДИА-ПАЙПЛАЙН: АУДИО, ШУМОДАВ И ЭХО

### 4.1. [КРИТИЧНО] Двойное каскадное шумоподавление (Chromium NS + RNNoise AI) и сломанный переключатель «Студийный DSP»
- **Где:** `client/src/webrtc/audioEngine.ts` (строки 1066, 1207, 1394), `client/src/features/voice/MicTestCard.tsx` (строка 304), `client/src/components/SettingsModal.tsx` (строка 1081).
- **Причина и последствия:**
  - При включённом RNNoise AI (`noiseSuppression: true`) приложение **одновременно** включает встроенный WebRTC-шумодав Chromium (`noiseSuppression: true` в `getUserMedia`) и пропускает уже обработанный сигнал через нейросеть RNNoise + Noise Gate + Компрессор. Двойное подавление даёт «металлический/подводный» голос, обрезает согласные и окончания фраз и добавляет лишнюю задержку.
  - В `SettingsModal.tsx:1081` тумблер подписан «Студийный DSP (Noise Gate + Компрессор + 80 Hz)», но его отключение (`noiseGateEnabled: false`) отключает **только** `Noise Gate` (`audioEngine.ts:1394`), оставляя фильтр 80 Гц и компрессор активными — пользователь не может получить чистый необработанный звук микрофона.
- **План исправления:**
  1. При успешной инициализации `RNNoise` AudioWorklet отключать браузерный `noiseSuppression: false` через `track.applyConstraints({ noiseSuppression: false })` (оставляя Chromium NS исключительно как fallback при ошибке загрузки WASM-ворклета).
  2. Добавить реальный байпас High-Pass 80 Hz и Compressor (либо разделить на отдельные переключатели/честную подпись «Noise Gate»), чтобы выключение DSP действительно обходило весь DSP-граф.

### 4.2. [КРИТИЧНО] Возврат эха и цифровой клиппинг при громкости собеседника/стрима выше 100%
- **Где:** `client/src/webrtc/audioEngine.ts` (строки 592–645).
- **Причина и последствия:** При увеличении громкости любого собеседника или стрима в диапазон 101–200% `audioEngine.ts` переключает воспроизведение с `<audio>`-элемента на Web Audio `MediaStreamAudioSourceNode -> GainNode -> ctx.destination`. В Chromium/WebView2 воспроизведение через `AudioContext.destination` **исключается из опорного сигнала WebRTC AEC** (известный баг Chromium #687574) — собеседники начинают слышать собственное эхо! Более того, `masterOutputGain` не имеет выходного лимитера (`DynamicsCompressorNode`), поэтому при усилении 150–200% или одновременной речи 3–5 человек происходит жёсткий цифровой **клиппинг (> 0 dBFS)** с хрипами.
- **План исправления:**
  1. Выходной микс Web Audio (`GainNode` для >100%) маршрутизировать через `MediaStreamAudioDestinationNode` обратно в скрытый `<audio>`-элемент (или loopback `RTCPeerConnection`), чтобы звук **всегда** проходил через системный референс WebRTC AEC Chromium.
  2. Перед выходом обязательно поставить защитный brickwall-лимитер (`DynamicsCompressorNode`: `threshold: -1.5, knee: 3, ratio: 20, attack: 0.002, release: 0.06`), как это уже сделано в `sounds.ts`.

### 4.3. [КРИТИЧНО] Тишина на выводе звука при переключении/переподключении наушников в Windows
- **Где:** `client/src/webrtc/audioEngine.ts` (строки 477–496), `client/src/utils/sounds.ts` (весь файл).
- **Причина и последствия:** Обработчик `handleDeviceChange` (`navigator.mediaDevices.ondevicechange`) в `audioEngine.ts` переподключает **только микрофон**, но вообще не перепроверяет и не применяет `setOutputDevice` / `setSinkId` к `AudioContext`, удалённым `<audio>`-элементам и `soundFX`! Если пользователь выдернул USB-наушники и вставил обратно (WebView2 выдаёт новый `deviceId`) или переключил устройство вывода по умолчанию в Windows, звук собеседников и уведомлений пропадает до ручного перезахода в настройки.
- **План исправления:**
  1. Расширить `handleDeviceChange` в `audioEngine.ts`: при смене устройств пересканировать `audiooutput`, сопоставлять сохранённый `outputDeviceMeta` (`label` + `groupId`, аналогично `inputDeviceMeta`!), и принудительно обновлять `setSinkId` на `AudioContext`, всех удалённых `<audio>`-элементах, `systemAudioBridge` и `soundFX`.
  2. Если выбранное устройство вывода исчезло — автоматически переключаться на `""` (системное по умолчанию) с тостом «Устройство вывода переключено на системное».

### 4.4. [КРИТИЧНО] Пропажа диалогов в играх на 5.1/7.1 гарнитурах, щелчки ресэмплера 44.1->48 кГц, отказ 24-bit ЦАП и риск возврата эха в `system_audio.rs`
- **Где:** `client/src-tauri/src/system_audio.rs` (строки 175–205, 234–354, 432–502).
- **Причина и последствия:**
  - **Surround 5.1/7.1 (строки 260–310):** даунмикс берёт только каналы `0` (FL) и `1` (FR), **полностью выбрасывая Center (диалоги в играх!), LFE и Surround-каналы**. Владельцы игровых 7.1-гарнитур (HyperX, Logitech, Razer) стримят игры без голосов персонажей!
  - **Ресэмплер (строки 315–354):** линейная интерполяция на каждом 10 мс пакете **сбрасывает фазу в `pos = 0.0`** и не имеет anti-aliasing фильтра -> на устройствах 44.1 кГц (или 96/192 кГц) возникают слышимые щелчки с частотой 100 Гц и дрейф темпа.
  - **24-bit PCM:** не поддерживается формат `24-bit int` (3 байта/сэмпл, `WAVE_FORMAT_EXTENSIBLE` с `wBitsPerSample = 24` / `32` + `wValidBitsPerSample = 24`), из-за чего захват падает на аудиофильских USB-ЦАП.
  - **Эхо при рестарте WebView2 AudioService (строки 432–502):** список `excluded_pids` для Process Loopback собирается один раз при старте стрима. Если дочерний процесс `msedgewebview2.exe` (Audio Service) перезапустился или создался позже (например, первый голос пошёл после начала стрима), новый PID не исключён — зрители начинают слышать эхо голосов комнаты!
- **План исправления:**
  1. Реализовать корректный ITU-R BS.775 downmix: для 5.1/7.1 суммировать `L = FL + 0.707*C + 0.707*SL + 0.5*BL`, `R = FR + 0.707*C + 0.707*SR + 0.5*BR` с мягким клиппингом `tanh`/clamp.
  2. Поддерживать непрерывную фазу `frac_pos` и предыдущий сэмпл (`prev_l`, `prev_r`) между пакетами (а лучше — кубическую интерполяцию / `rubato` с anti-aliasing фильтром) и добавить декодер 24-bit packed PCM и `wValidBitsPerSample = 24 in 32`.
  3. Периодически (раз в 3–5 с) сверять PID процесса `msedgewebview2.exe` (`--utility-sub-type=audio.mojom.AudioService`) и при изменении PID автоматически переинициализировать Process Loopback с новым списком исключений.

### 4.5. [КРИТИЧНО] Прерывания звука при изменении любых несвязанных настроек аудио
- **Где:** `client/src/webrtc/audioEngine.ts` (строка 1400, `updateSettings`), `client/src/store/slices/voiceAudioSlice.ts` (строки 90–136).
- **Причина и последствия:** `audioEngine.updateSettings(next)` безусловно вызывает `setOutputDevice(next.outputDeviceId)` (перечисление устройств + `setSinkId` на всех `<audio>`-элементах) даже когда пользователь просто двигает ползунок `noiseGateThresholdDb`, `uiSoundsVolume` или меняет PTT-клавишу. Это вызывает микро-щелчки и кратковременные обрывы звука во время звонка.
- **План исправления:**
  1. Сравнивать `prevSettings.outputDeviceId !== next.outputDeviceId` внутри `audioEngine.updateSettings` и вызывать `setOutputDevice` **только** при фактическом изменении устройства вывода.

### 4.6. [ОПТИМИЗАЦИЯ] Три раздельных `AudioContext`, резкий сброс 250 мс аудио при дрейфе часов и троттлинг 20 Гц VAD-таймера
- **Где:** `client/src/features/video/systemAudioBridge.ts` (строки 85–89, 284), `client/src/utils/sounds.ts` (строки 70–101), `client/src/webrtc/audioEngine.ts` (строка 2007).
- **Причина и последствия:**
  - Приложение держит одновременно до **3 независимых `AudioContext`** (`audioEngine`, `systemAudioBridge`, `soundFX`) + 4-й при открытии `MicTestCard`. `soundFX` держит свой `AudioContext` открытым вечно (даже в трее), удерживая Windows WASAPI endpoint активным.
  - В `systemAudioBridge.ts:284` при переполнении кольцевого буфера из-за расхождения кварцев WASAPI и Web Audio резко сбрасывается 250 мс аудио (слышимый рывок/щелчок).
  - В `audioEngine.ts:2007` цикл 20 Гц VAD/Noise Gate работает через `window.setInterval` (не через `backgroundTimer` / AudioWorklet).
- **План исправления:**
  1. Автоматически вызывать `ctx.suspend()` в `soundFX` через 10 с после последнего звука (и `resume()` перед проигрыванием) — освободит системный аудио-endpoint в трее.
  2. Перенести VAD/Noise Gate на уровень `AudioWorklet` (или `backgroundTimer`), а в `systemAudioBridge` добавить плавный drift-compensation (микро-подстройка скорости ±0.2% или crossfade при переполнении буфера) и watchdog на `ctx.state === "suspended"`.

---

## НАПРАВЛЕНИЕ 5. СЕТЬ, WEBRTC И СИГНАЛИНГ

### 5.1. [КРИТИЧНО] Асимметричный расчёт `computeIsPolite` — Glare-дедлок и отсутствие `sparta-native-video` DataChannel
- **Где:** `client/src/webrtc/meshManager.ts` (строки 1643–1654, 1892–1903).
- **Причина и последствия:** Функция `computeIsPolite(peerId)` сравнивает `nostrPubkey`, если он успел попасть в локальный кэш `nostrSignaling`, иначе откатывается на сравнение строковых `userId`. Если у Пира A уже есть `nostrPubkey` Пира B, а у Пира B ещё нет `nostrPubkey` Пира A, то:
  - Оба могут вычислить `polite = false` -> при одновременном offer оба отбросят чужой offer (**вечный glare-дедлок** без голоса);
  - Или оба вычислят `polite = true` -> **ни одна из сторон не создаст DataChannel `sparta-native-video`** (строка 1898 создаёт канал только у `!isPolite`), и нативный стрим видео никогда не заработает между этими пирами!
- **План исправления:**
  1. Сделать `computeIsPolite` **строго детерминированной и симметричной**: всегда сравнивать канонический `normKey(selfUserId)` vs `normKey(peerUserId)` (либо требовать наличие обоих `nostrPubkey` до старта соединения и сравнивать строго `pubkey`).
  2. Сделать создание `sparta-native-video` устойчивым к переподключениям: если канал не открылся через 2.5 с после `iceConnectionState === "connected"`, разрешить создание `negotiated: true, id: 7` (pre-negotiated SCTP stream ID на обеих сторонах!) — тогда обе стороны гарантированно имеют канал без glare и без дополнительного SDP-раундтрипа!

### 5.2. [КРИТИЧНО] Шторм пересоздания `RTCPeerConnection` (`replaceCallPeerFresh`) при входе 3–6 участников в групповую комнату
- **Где:** `client/src/store/slices/callWebRtcSlice.ts` (`case "room_join"` строки 1087–1133, `case "room_sync"` строки 1198–1217).
- **Причина и последствия:** Когда участник C входит в комнату `{A, B}`:
  1. A получает `room_join` от C, вызывает `replaceCallPeerFresh(C)` и рассылает `room_sync([A, B, C])` и B, и C.
  2. B и C одновременно обнаруживают друг друга в `newlyDiscovered`, вызывают `addCallPeer` и **одновременно** шлют друг другу `room_join`.
  3. Получив встречный `room_join`, и B, и C сбрасывают только что начатое соединение через `replaceCallPeerFresh` (закрывая свежесозданные `RTCPeerConnection` посреди ICE/SDP!), повторно проигрывают звук `playPeerJoined()` и повторно рассылают `room_sync` всем участникам, включая A!
  В комнатах на 4–6 человек это порождает каскадный signaling-шторм и 3–8-секундную задержку установления голоса.
- **План исправления:**
  1. В `case "room_join"` вызывать `replaceCallPeerFresh` **только если `body.sessionId` отличается** от уже известного `peerSessionIds.get(peerNorm)` (реальный перезаход/ghost-сессия) либо существующий `RTCPeerConnection` находится в состоянии `failed`/`closed`. Если `sessionId` совпадает или пир только что создан <3 с назад — переиспользовать текущий `RTCPeerConnection`.
  2. Не рассылать `room_sync` всем остальным участникам, если состав `participants` фактически не изменился.

### 5.3. [КРИТИЧНО] Гонка `handleRemoteIceBatch` с `signalingChain`, вечная очередь невалидных ICE-кандидатов и unawaited `attachLocalScreenToPeer`
- **Где:** `client/src/webrtc/meshManager.ts` (строки 1387–1405, 1908–1915, 1974).
- **Причина и последствия:**
  - `handleRemoteIceBatch` добавляет кандидатов **в обход** `signalingChain` (очереди последовательных SDP-операций): если в этот момент идёт `setRemoteDescription`, кандидаты либо падают с `InvalidStateError` и бесконечно передобавляются обратно в `pendingIce`, либо применяются к старому SDP-поколению.
  - В `createPeerConnection` вызов `attachLocalScreenToPeer` не ожидается (`void`) — при параллельном `negotiationneeded` и `handleRemoteOffer` возникают гонки добавления аудио-трансивера стрима.
- **План исправления:**
  1. Пропускать `handleRemoteIceBatch` через ту же per-peer очередь `enqueueSignaling(key, ...)` (или сбрасывать `pendingIce` с лимитом попыток = 1 при `OperationError` / устаревшем `ufrag`).
  2. Вызывать `attachLocalScreenToPeer` синхронно внутри `createPeerConnection` до первого `createOffer` / внутри `signalingChain`.

### 5.4. [КРИТИЧНО] Медленное обнаружение отвалившегося собеседника (48–90 секунд!) и отсутствие реакции на `iceConnectionState === "failed"`
- **Где:** `client/src/features/rooms/persistentRooms.ts` (строки 8–10), `client/src/store/slices/callWebRtcSlice.ts` (строки 451–511), `client/src/webrtc/meshManager.ts` (обработчики `oniceconnectionstatechange`).
- **Причина и последствия:**
  - Heartbeat-цикл комнаты тикает раз в 20 с, порог выкидывания при мёртвом ICE — 48 с (`peerHeartbeatTimeoutMs`), а жёсткий порог — 70 с (`peerHardTimeoutMs`). Если у собеседника выключили свет или крашнулся клиент, он висит «мёртвой душой» в комнате **от 48 до 90 секунд**, всё это время удерживая карточку, `RTCPeerConnection`, декодер и стрим.
  - Переход `iceConnectionState` в `"failed"` или `"disconnected"` не отправляет немедленный `room_ping` и не ускоряет очистку пира.
- **План исправления:**
  1. Уменьшить `ROOM_HEARTBEAT_INTERVAL_MS` до 10 с, `ROOM_PEER_HEARTBEAT_TIMEOUT_MS` (при `!iceAlive`) до 22 с, а при переходе `iceConnectionState === "disconnected"` немедленно слать внеочередной `room_ping` и пытаться выполнить ICE restart через 4 с.
  2. Если после ICE restart соединение переходит в `"failed"` и нет `room_pong` в течение 12–15 с — немедленно эвиктить пира и освобождать его медиаресурсы.

### 5.5. [КРИТИЧНО] Потеря критических Nostr-сигналов при кратковременном обрыве релеев и переупорядочивание срочных WebRTC-пакетов в очереди воркера
- **Где:** `client/src/services/nostrSignaling.ts` (строки 2055–2072, 2086–2096, 2170–2171, 2223–2274).
- **Причина и последствия:**
  - `broadcastEvent` при 0 открытых WebSocket-сокетах (момент переключения Wi-Fi/VPN) просто возвращает `false` и **безвозвратно теряет** `rtc_offer`, `rtc_answer`, `room_leave`, `call_cancel`.
  - В `flushWorkerFrameBatch` (строка 2170–2171): если `cryptoWorkerFailed` стал `true`, фреймы вырезаются из `pendingWorkerFrames` и выбрасываются (не попадая в `fallbackRawQueue`); при `worker.onerror` (строка 2086) ошибка даже не пишется в Чёрный ящик.
  - В `handleWorkerOutMessage` (строка 2240): `this.workerDispatchQueue.unshift(...urgent)` вставляет **новые** срочные пакеты **перед старыми** срочными! В результате `rtc_ice_batch` или `rtc_answer` из второго батча обгоняют `rtc_offer` из первого батча!
- **План исправления:**
  1. Добавить короткий кольцевой outbox (TTL 10–15 с, до 32 событий) для критичных сигналов (`rtc_offer`, `rtc_answer`, `room_leave`, `call_cancel`, `call_accept`) с авто-досылкой при подключении первого релея.
  2. В `handleWorkerOutMessage` использовать две отдельные FIFO-очереди (`urgentQueue` и `deferredQueue` с указателем головы вместо `shift()`/`unshift()`), чтобы срочные WebRTC-события **всегда** обрабатывались в строгом порядке прихода (FIFO).
  3. При отказе/падении `cryptoWorker` перекладывать фреймы в `fallbackRawQueue` и логировать инцидент в `blackBox`.

### 5.6. [КРИТИЧНО] Remote OOM DoS через DataChannel передачи файлов (`dataChannel.ts`)
- **Где:** `client/src/webrtc/dataChannel.ts` (строки 329–362).
- **Причина и последствия:** При получении JSON-сообщения `file_meta` от удалённого пира клиент без валидации выделяет массив `new Array(meta.totalChunks)` (произвольное число от атакующего -> мгновенный OOM-краш WebView2!), не ограничивает число одновременных `incomingFiles`, не проверяет размер каждого чанка против заявленного `meta.size` и не имеет таймаута очистки незавершённых загрузок.
- **План исправления:**
  1. Жёстко валидировать `meta.size > 0 && meta.size <= 256 * 1024 * 1024`, `meta.totalChunks === Math.ceil(meta.size / CHUNK_SIZE)` (максимум ~16 384 чанков), максимум 3 одновременных входящих файла на пира и лимит суммарной памяти входящих буферов (256 МБ).
  2. Добавить таймаут (60 с без нового чанка) для авто-удаления зависших записей из `incomingFiles`.

### 5.7. [ОПТИМИЗАЦИЯ] Дублирующие легаси-сигналы при каждом звонке (`call_invite` + `call_incoming`, `call_reject` + `call_decline`)
- **Где:** `client/src/store/slices/callWebRtcSlice.ts` (строки 1901–1923, 2148–2169, 2349–2366).
- **Причина и последствия:** На каждый исходящий звонок и каждое отклонение клиент подписывает (secp256k1), шифрует (NIP-44) и рассылает по 6 релеям **два идентичных события подряд** ради совместимости со старой версией `<= v1.3.2` (при текущей `v4.1.0`), удваивая трафик и CPU на криптографию.
- **План исправления:** Оставить приём `call_incoming` / `call_decline` на входящей стороне для совместимости, но на исходящей стороне отправлять только канонические `call_invite` и `call_reject`.

---

## НАПРАВЛЕНИЕ 6. АРХИТЕКТУРА И СИНХРОНИЗАЦИЯ СОСТОЯНИЙ

### 6.1. [КРИТИЧНО] Тихий выход Rust-потока стрима оставляет UI и `AppRuntimeState` навсегда «застрявшими» в состоянии стриминга
- **Где:** `client/src-tauri/src/native_stream.rs` (строки 2565, 2839, 2971, 3096–3108).
- **Причина и последствия:** При фатальной ошибке внутри `capture_and_encode_loop` (потеря окна, отказ энкодера, отказ WGC) поток выходит, **не эмитя событие `native-stream-ended`** во фронтенд, **не очищая `ACTIVE_STREAM`** и **не сбрасывая `AppRuntimeState.streaming = false`**. UI продолжает рисовать бейдж «В эфире» и чёрный экран, приоритет процесса остаётся завышенным, а `log_memory_snapshot("stream_stop")` (строка 3107) вызывается **до** `drop()` D3D11/MFT-объектов, искажая диагностику освобождения памяти.
- **План исправления:**
  1. Внедрить RAII-гард `StreamSessionGuard` в начале `capture_and_encode_loop`: в его `Drop` (гарантированно **после** дропа D3D11/WGC/MFT в отдельной области видимости) сбрасывать `ACTIVE_STREAM`, ставить `streaming = false`, снимать повышенный приоритет, эмитить `native-stream-ended` с полем `reason` и только затем снимать `log_memory_snapshot("stream_stop")`.
  2. На фронтенде подписаться на `native-stream-ended` и автоматически вызывать `stopScreenShare()` + показывать понятный тост с причиной остановки.

### 6.2. [КРИТИЧНО] Гонка `startScreenShare` vs `leaveCall` и необработанные Promise-цепочки при входе в звонок
- **Где:** `client/src/store/slices/screenStreamSlice.ts` (строки 71–88), `client/src/store/slices/callWebRtcSlice.ts` (строки 848–851, 1773–1775, 1884–1934, 1944–1946, 2096–2115, 2200–2202, 2299–2317).
- **Причина и последствия:**
  - Если пользователь нажал «Запустить стрим» и во время асинхронного `await meshManager.startScreenShare(...)` покинул звонок (`leaveCall`), `screenStreamSlice.ts:71-88` не проверяет, что `activeRoomId` всё ещё совпадает — Rust-захват экрана и WASAPI loopback остаются работать в фоне уже **вне звонка**!
  - В `callWebRtcSlice.ts` 7 вызовов `void ...then(...)` не имеют `.catch(...)`. Если `meshManager.enterCallRoom(...)` выбросит исключение (отказ микрофона, конфликт устройства), обещание уходит в unhandled rejection, при этом клиент остаётся застрявшим в `activeRoomId` с бесконечно играющим гудком `dialtone` и без отправленных `call_invite` / `room_join` / `call_accept`.
- **План исправления:**
  1. В `screenStreamSlice.ts` запомнить `const roomBefore = get().activeRoomId` и после `await` проверить `if (get().activeRoomId !== roomBefore) { meshManager.stopScreenShare(); return; }`.
  2. Обернуть все цепочки в `callWebRtcSlice.ts` в `.catch((err) => { blackBox.logError(...); teardownLocalRoomSession(get, set); pushToast(...); })`.

### 6.3. [КРИТИЧНО] Последовательность рассинхронов Rust <-> UI (`PTT`, `tray`, `showGameActivity`, `presenceSweep`, мониторы, `beforeunload`)
- **Где:** `client/src-tauri/src/ptt.rs` (строки 101–105, 195–210), `client/src-tauri/src/tray.rs` (строки 20–43), `client/src-tauri/src/lib.rs` (строки 551–585), `client/src-tauri/src/diagnostics.rs` (`STATIC_HW_CACHE`), `client/src-tauri/src/performance.rs` (`is_system_under_high_load`), `client/src/store/slices/authProfileSlice.ts` (строки 564–569, 701–724, 990–1054, 1133–1140).
- **Причина и последствия:**
  1. **Повторный вход после logout убивает `presenceSweepTicker` навсегда:** `logoutProfile` (`authProfileSlice.ts:999`) вызывает `clearPresenceRuntimeOnLogout()`, останавливающий `presenceSweepTicker`. При повторном входе (`completeOnboarding` / `loginWithSecretKey`) `startPresenceSweepTimer` нигде не запускается повторно -> все друзья, ушедшие в офлайн, остаются «В сети» навечно!
  2. **`set_ptt_config` / `Esc` / `try_send` в `ptt.rs`:** выключение PTT при зажатой клавише не шлёт `ptt-state: false`; нажатие `Esc` во время бинда клавиши не шлёт событие отмены в UI (кнопка остаётся в состоянии «Нажмите клавишу...»); переполненный `try_send` может потерять key-up и залипнуть микрофон.
  3. **Трей и видимость окна:** при разворачивании из свернутого состояния не всегда эмитится `obscured: false`; `tray.rs:20-43` ставит `main_window_visible = true` даже при ошибке `show()`; `state.muted`/`state.deafened` в Rust вообще не обновляют галочки/текст меню трея («Вкл/Выкл микрофон»).
  4. **`showGameActivity` не синхронизируется с Rust:** даже при выключенной галочке «Показывать статус игры» Rust продолжает сканировать процессы и Steam-файлы каждые 10 с.
  5. **`STATIC_HW_CACHE` кэширует мониторы и аудиоустройства навсегда** при первом вызове (подключение второго монитора или наушников не отражается в отчёте Чёрного ящика); `is_system_under_high_load()` отстаёт до 30 с.
  6. **`onBeforeUnload` вызывает асинхронный `void flushPersistentAppConfigNow()`**, который WebView2 обрывает до завершения IPC-вызова.
  7. **`blackBox.setAppStateProvider` (`authProfileSlice.ts:564-569`):** при простой потере фокуса (`onWindowBlur`) выставляется `mainWindowObscured: true`, и Чёрный ящик ошибочно маркирует открытое на втором мониторе окно как `window: "tray"`.
- **План исправления:**
  1. Вызывать `startPresenceSweepTimer(get, set)` внутри `completeOnboarding` и `loginWithSecretKey`.
  2. В `ptt.rs` при `Esc` эмитить `ptt-key-capture-cancelled`, при `set_ptt_config(false)` сбрасывать `ptt-state: false`, а для key-up использовать гарантированную доставку (отдельный `AtomicBool` + `Condvar`/повтор).
  3. Разделить в сторе `mainWindowFocused`, `mainWindowMinimized` и `mainWindowInTray` (получая реальные события из Rust), обновлять пункты меню трея при `update_call_runtime_state`, пробрасывать `set_game_activity_enabled(bool)` в Rust и инвалидировать кэш мониторов при `WM_DISPLAYCHANGE`.

---

## НАПРАВЛЕНИЕ 7. «ЧЁРНЫЙ ЯЩИК» И ТЕЛЕМЕТРИЯ ДИАГНОСТИКИ (Глубокая проверка)

### 7.1. [КРИТИЧНО] Синхронный дисковый I/O на горячих потоках видео/аудио и потеря `ERROR`/`PANIC` при `try_lock()`
- **Где:** `client/src-tauri/src/diagnostics.rs` (строки 379–420, 551–562, 1272–1289).
- **Причина и последствия:** Каждый вызов `diagnostics::record(...)` (в т.ч. из потока захвата/кодирования 60fps видео `native_stream.rs` и 50 Гц аудио `system_audio.rs`) захватывает глобальный `Mutex` и выполняет **синхронный `OpenOptions::append` + `write_all` на диск**. Всплеск дисковой задержки (антивирус, загрузка игры с SSD) напрямую фризит поток стрима! А чтобы «не тормозить», часть путей использует `try_lock()`, из-за чего при конкуренции с фоновой записью **теряются критические события `ERROR` и `PANIC`**.
- **План исправления:**
  1. Перевести `diagnostics.rs` на неблокирующий паттерн MPSC-актора: `record()` мгновенно отправляет компактную структуру `DiagEntry` в ограниченный `crossbeam`/std `SyncSender` (например, 1024 слота, без дискового I/O на вызывающем потоке!).
  2. Выделенный фоновый поток-писатель держит **один открытый `BufWriter<File>`** (вместо `open` на каждую строку), сбрасывает буфер пакетами каждые 250–500 мс и немедленно (`flush()`) при получении события уровня `ERROR`/`PANIC` или `flush_sync()` перед экспортом/выходом.

### 7.2. [КРИТИЧНО] Хардкод пути разработчика `d:\sparta\diagnostics` проверяется на каждой записи в production-релизах
- **Где:** `client/src-tauri/src/diagnostics.rs` (строки 50–53, 1203–1213).
- **Причина и последствия:** В `resolve_diagnostics_dir` захардкожен путь `d:\sparta\diagnostics`, и даже в release-сборке у обычных пользователей Windows проверяется существование пути на диске `D:` (что на некоторых ПК со спящим HDD `D:` или отсутствующим приводом способно вызывать системные паузы/задержки при раскрутке диска).
- **План исправления:** Ограничить проверку локальной папки репозитория строго флагом `#[cfg(debug_assertions)]` (и/или переменной окружения `ANDROMEDA_DIAG_DIR`), а в release-сборках безусловно кэшировать и использовать только `app_data_dir()/diagnostics`.

### 7.3. [КРИТИЧНО] Неточная атрибуция виновных процессов и ресурсов (подтверждено на реальном дампе `session-20261205-005101-21288.jsonl`)
- **Где:** `client/src-tauri/src/performance.rs` (строки 945–954, 1128–1133, 1248–1378), проверено по реальному файлу `D:\sparta\diagnostics\session-20261205-005101-21288.jsonl`.
- **Причина и последствия:** Анализ реального дампа выявил 6 системных искажений, мешающих поставить 100% диагноз по одному отчёту:
  1. **Исчезнувшие виновники CPU (PPL / SYSTEM / Admin):** на строке 14 дампа системная загрузка `sys_cpu` выше суммы всех найденных процессов на **13.4%**, потому что `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` не открывает защищённые процессы (античиты, драйверы, SYSTEM, админские игры) — виновник фриза вообще не попадает в отчёт!
  2. **Перекос весовой формулы рейтинга:** формула включает `(ram_mb / 1024) * 5`, из-за чего простаивающие Chrome/браузеры с большой RAM стабильно вытесняют из топа реальные виновники скачков CPU/GPU.
  3. **Смешивание чужих `msedgewebview2.exe`:** вся RAM **всех** WebView2-приложений в Windows (730 МБ) была приписана GPU-процессу Andromeda PID `22728` (реально 380 МБ).
  4. **6–7-кратный переучёт `Working Set`:** сумма `WorkingSetSize` дочерних процессов WebView2 многократно суммирует общую разделяемую библиотеку `msedge.dll` (~150 МБ × 6 процессов) вместо `PrivateUsage` / `PrivateWorkingSet`.
  5. **Схлопывание всех GPU-движков и адаптеров в один `max()`:** `gpu_pct` сливает 3D, Video Encode (NVENC), Video Decode и Copy (и даже iGPU + dGPU на ноутбуках!) в одно число — невозможно отличить перегрузку 3D-игры от перегрузки NVENC-энкодера!
  6. **Нет счётчиков утечек ОС:** в дампе отсутствуют `HandleCount`, `GDI Objects`, `USER Objects`, `ThreadCount` и `Dedicated VRAM (DXGI QueryVideoMemoryInfo)`.
- **План исправления:**
  1. Считать CPU процессов через `NtQuerySystemInformation(SystemProcessInformation)` — работает **без `OpenProcess`**, видит 100% процессов включая SYSTEM, античиты и админские игры за 1 системный вызов (вместо 300 `OpenProcess`!).
  2. Разделить `gpu_pct` на `gpu_3d_pct`, `gpu_encode_pct`, `gpu_decode_pct`, `gpu_copy_pct` (с привязкой к LUID адаптера) и добавить `vram_used_mb` через `IDXGIAdapter3::QueryVideoMemoryInfo`.
  3. Использовать `PrivateWorkingSet` / `CommitCharge` для RAM, фильтровать WebView2 строго по дереву родительских PID Andromeda (`--user-data-dir`), убрать RAM-коэффициент из сортировки CPU/GPU-виновников и добавить `handles`, `threads`, `gdi_objs`, `user_objs`.

### 7.4. [КРИТИЧНО] Потеря счётчиков дедупликации в `.jsonl`, удаление логов прошлой версии при апдейте и отсутствие ротации активного файла
- **Где:** `client/src-tauri/src/diagnostics.rs` (строки 346–356, 660–702, 1252–1269).
- **Причина и последствия:**
  - События, свернутые дедупликатором (`suppressed_count`), накапливаются в памяти, но счётчик повторов не записывается в `.jsonl` — при чтении дампа непонятно, случилась ошибка 1 раз или 5000 раз.
  - При обновлении версии (`last_logged_version.txt != current_version`) `diagnostics.rs` удаляет старые `.jsonl` и `crash.log` — если приложение упало во время обновления или сразу перед ним, доказательства уничтожаются!
  - Файл текущей сессии никогда не ротируется, пока приложение открыто (может вырасти до десятков/сотен мегабайт за 8 часов).
- **План исправления:**
  1. При сбросе окна дедупликации (или при смене события) писать итоговую запись с полем `"repeat": N` в `.jsonl`.
  2. При смене версии не удалять последний `crash.log` и 1 последний `.jsonl` предыдущей версии (архивировать с пометкой `prev-version`).
  3. Добавить ротацию активного `.jsonl` по достижении 8 МБ (храня до 5 сегментов текущей и прошлых сессий, суммарно <= 40 МБ).

### 7.5. [ОПТИМИЗАЦИЯ] Параллельные/дублирующие системы логирования, тройная скраббинг-обработка при экспорте и лишний `getHardwareProfile` на старте
- **Где:** 70 вызовов `console.log/warn/error` в 13 TS-файлах (`tauriBridge.ts` — 20, `meshManager.ts` — 15, `nostrSignaling.ts` — 11, `audioEngine.ts` — 10, `noiseSuppressor.ts` — 4, др.); `storage::append_crash_log` в 6 Rust-файлах; 3 перекрывающихся монитора памяти/CPU (`diagnostics.rs` 60с, `performance.rs` 10с/30с, `performance.rs` 1с); `client/src/features/diagnostics/blackBox.ts` (строки 530–536, 620–633, 860–930).
- **Причина и последствия:**
  - 70 вызовов `console.*` живут параллельно Чёрному ящику: не попадают в отчёт пользователя (теряется контекст сбоев), но засоряют DevTools и строковые буферы WebView2.
  - `storage::append_crash_log` используется в 6 Rust-модулях как параллельный «тихий» логгер варнингов **без редактирования приватных данных**.
  - В `blackBox.ts:630-633` даже когда JS-дедупликатор уже подавил событие, всё равно уходит IPC `appendBlackBoxLog` в Rust!
  - В `blackBox.ts:620` на каждый лог диспатчится `window.dispatchEvent(new CustomEvent("andromeda:blackbox", ...))`, на который **никто в проекте не подписан**.
  - `exportTextReport` / `exportZipArchive` гоняют мегабайты логов по кругу `Rust -> JS -> Rust` и прогоняют regex-скраббер **3 раза**.
  - `blackBox.ts:530-536` вызывает `getHardwareProfile()` через 1.2 с после старта (нарушая собственный комментарий об отложенной инициализации WASAPI).
- **План исправления:**
  1. Заменить все production-вызовы `console.warn`/`console.error` в 13 TS-файлах на `blackBox.log*`, а в Rust перенаправить предупреждения из `append_crash_log` в `diagnostics::record` (оставив `crash.log` строго для panic/SEH).
  2. Убрать `CustomEvent("andromeda:blackbox")`, не слать `appendBlackBoxLog` для дедуплицированных JS-записей, собирать итоговый `.txt`/`.zip` целиком на стороне Rust за 1 проход скраббера, а `getHardwareProfile()` вызывать лениво (при первом звонке/стриме или перед экспортом отчёта).

---

## НАПРАВЛЕНИЕ 8. ДУБЛИРОВАНИЕ, МЁРТВЫЙ КОД И МУСОРНЫЕ ХВОСТЫ (Anti-Bloat & DRY)

### 8.1. [УБРАТЬ / УПРОСТИТЬ] 230+ строк мёртвого кода WebRTC-видео (`tuneVideoSection`), устаревшие заглушки и мёртвые колбэки в `meshManager.ts` и `blackBox.ts`
- **Где:**
  - `client/src/webrtc/sdpUtils.ts` (строки 116–345): `tuneVideoSection` (~230 строк манипуляции SDP `m=video` — в проекте больше нет WebRTC-видеотреков, видео полностью на Rust + DataChannel!).
  - `client/src/webrtc/meshManager.ts`: `collectDiagnosticSnapshot` (строки 1470–1535 — не используется новым Чёрным ящиком v2), `resolveEffectiveScreenTargets` (строки 259–274), `videoTrack.onended` на пустом `MediaStream` без видеотреков (строки 823–829).
  - `client/src/features/diagnostics/blackBox.ts`: неиспользуемые заглушки и типы `DiagnosticTelemetrySnapshot` (строки 37–67), `setTelemetryCollector` (681–685), `clearActiveVideoTelemetry` (856–858), `flushPendingForExport` (935–937), `buildAiDiagnosticLog` (1055–1057), `CustomEvent("andromeda:blackbox")` (621).
  - `client/src/utils/sounds.ts` (строки 24–26) + `client/src/store/slices/authProfileSlice.ts` (строки 599, 774): пустой no-op `soundFX.setInCall(_inCall)`.
- **Причина и последствия:** Рудименты старого JS-стриминга и Чёрного ящика v1 затрудняют навигацию по коду, увеличивают бандл и создают ложные зависимости (например, `setInCall` дёргается на каждую мутацию Zustand).
- **План исправления:** Удалить перечисленные функции, типы и их вызовы; оставить только актуальный код аудио-SDP (`tuneAudioSection`) и Чёрного ящика v2.

### 8.2. [УБРАТЬ / УПРОСТИТЬ] Дублирование Win32 FFI, парсеров и системных утилит по всем 17 файлам Rust
- **Где:** `client/src-tauri/Cargo.toml` (`windows-sys 0.59` + `windows 0.62`), `native_stream.rs`, `performance.rs`, `diagnostics.rs`, `storage.rs`, `clipboard.rs`, `game_activity.rs`, `overlay.rs`, `incoming_call.rs`, `capture.rs`, `lib.rs`, `state.rs`.
- **Причина и последствия:**
  - Одновременно используются `windows-sys 0.59`, `windows 0.62` **и 14 ручных `extern "system"` блоков** с дублирующимися определениями структур и функций Win32.
  - В 12 местах продублирована идентичная логика: `base64_encode` написан вручную дважды (`storage.rs:816` и `clipboard.rs:182` — причём по-разному!), `GlobalMemoryStatusEx`, `RegGetValueW`, UTF-16 конвертация (`OsStr::encode_wide`, 10+ копий), перечисление процессов/окон/мониторов, форматирование UTC-времени, настройка frameless/topmost окон (`overlay.rs` vs `incoming_call.rs`), двойной BFS обход дерева PID в `performance.rs`.
  - Мёртвые поля и рудименты: `AppRuntimeState.muted`/`deafened` (пишутся в `state.rs`, нигде не читаются), `OVERLAY_INIT_IN_PROGRESS`, фоновый `thread::sleep(2.5s)` при старте в `lib.rs:520`.
- **План исправления:**
  1. Создать единый внутренний модуль `src-tauri/src/win_util.rs` (UTF-16, реестр, память, `base64`, UTC-время, безопасный Win32 HWND-хелпер) и постепенно мигрировать все `windows-sys` / ручные `extern "system"` вызовы на уже подключённый `windows 0.62` (убрав `windows-sys` из прямых зависимостей `Cargo.toml`).
  2. Удалить мёртвые поля/флаги и объединить дублирующиеся обходы процессов.

### 8.3. [УБРАТЬ / УПРОСТИТЬ] Масштабное дублирование логики в TypeScript (DSP микрофона, контекстные меню, форматтеры, скрабберы, валидаторы)
- **Где:**
  - **DSP-пайплайн микрофона (~200 строк):** `client/src/features/voice/MicTestCard.tsx` (строки 270–462) полностью копирует граф High-Pass 80Hz -> RNNoise -> Analyser -> Noise Gate -> Compressor из `client/src/webrtc/audioEngine.ts` (и дублирует баг с двойным шумодавом!).
  - **Контекстное меню полей ввода (~230 строк):** `client/src/components/ChatPanel.tsx` (`ChatComposerForm`, строки 264–609) копирует меню Copy/Cut/Paste, позиционирование и portal-логику из `client/src/components/DesktopInputContextMenu.tsx` (строки 1–358).
  - **Форматтеры длительности (3 копии):** `utils/identity.ts:215` (`formatCallDuration`), `features/nostr/historySync.ts:97` (`formatCallDurationShort`), `features/rooms/persistentRooms.ts:198` (`formatSoloCountdown`).
  - **Детерминированный генератор fallback-тега `#1000..9999` (2 копии):** `utils/identity.ts:184` и `services/nostrSignaling.ts:2798`.
  - **Скраббер секретов и форматирование логов (2 копии):** `diagnostics.rs` и `blackBox.ts`.
  - **CRUD-действия заявок в друзья (3 копии по ~50 строк):** `friendsPresenceSlice.ts:1451-1604` (`acceptFriendRequest`, `rejectFriendRequest`, `cancelOutgoingFriendRequest`).
  - **Миграции энкодеров v1.x и слияние `streamConfig`:** `storage.rs` vs `screenCapture.ts` vs `storeShared.ts`; дублирование merge в `screenStreamSlice.ts:32-69`.
  - **Фантомный `forceRelay`:** прописан в `types/app.ts:64`, `NetworkStatusSummary.tsx:7` и принудительно затирается `false` в 7 местах (`SettingsModal.tsx`, `authProfileSlice.ts`, `settingsUiSlice.ts`, `storeShared.ts`, `meshManager.ts`).
  - **Мобильные CSS-хвосты в Windows-клиенте:** несуществующие классы `safe-area-top safe-area-bottom` и мобильные `min-h-[44px]`/`md:min-h-0` в `InviteModal.tsx:22`, `FriendProfileModal.tsx:105`, `IncomingCallModal.tsx:50`, `OnboardingModal.tsx:104`, `WhatsNewModal.tsx:173`.
- **План исправления:**
  1. Вынести фабрику `createVoiceDspChain(ctx, stream, settings)` в `features/voice/voiceDsp.ts` и переиспользовать её в `audioEngine.ts` и `MicTestCard.tsx`.
  2. Объединить `ChatComposerForm`-меню с `DesktopInputContextMenu.tsx` через атрибут `data-allow-image-paste="true"` + кастомное событие `andromeda:image-paste`.
  3. Свести 3 форматтера времени в `utils/formatTime.ts`, объединить 3 метода заявок в единый `runFriendRequestAction(action, peerPubkey)`, удалить `forceRelay` из `NetworkSettings` и очистить мёртвые мобильные классы.

---

## НАПРАВЛЕНИЕ 9. ИНТЕГРАЦИЯ С WINDOWS И СИСТЕМНОЕ ПОВЕДЕНИЕ

### 9.1. [КРИТИЧНО] Проблема UIPI (Admin-игры блокируют Push-to-Talk) и лишние 1–8 кГц прерывания мыши от `WH_MOUSE_LL`
- **Где:** `client/src-tauri/src/ptt.rs` (строки 140–276).
- **Причина и последствия:**
  - Если игра запущена от имени Администратора (античиты FACEIT, Vanguard, BattlEye, Escape from Tarkov, CS2 admin), а Andromeda запущена от обычного пользователя — Windows UIPI (User Interface Privilege Isolation) **молча блокирует доставку событий** в `WH_KEYBOARD_LL`/`WH_MOUSE_LL`: Push-to-Talk перестаёт работать (или залипает открытым при Alt+Tab), и пользователь даже не понимает почему!
  - `WH_MOUSE_LL` устанавливается **навсегда на старте приложения**, даже если PTT выключен или привязан к клавише клавиатуры! На игровых мышках с частотой опроса 1000–8000 Гц каждое движение курсора синхронно вызывает хук-поток Andromeda, добавляя микро-лаги ввода в играх и нагружая CPU.
- **План исправления:**
  1. Устанавливать `WH_KEYBOARD_LL` **только** когда `pttEnabled == true` (или идёт захват клавиши), а `WH_MOUSE_LL` — **только** когда `pttVkCode` — кнопка мыши (`VK_XBUTTON1/2`, `VK_MBUTTON`).
  2. Добавить нативный fallback-поллинг `GetAsyncKeyState(vk)` (работает поверх Admin-окон или детектировать несоответствие Integrity Level через `GetTokenInformation(TokenIntegrityLevel)` на `GetForegroundWindow()` и показывать в UI понятное предупреждение «Игра запущена от администратора — для PTT запустите Andromeda от имени администратора»).

### 9.2. [КРИТИЧНО] Окно входящего вызова крадёт фокус и сворачивает полноэкранные игры; оверлей открывается не на том мониторе с Multi-DPI сбоем
- **Где:** `client/src-tauri/src/incoming_call.rs` (строки 28, 120, 144), `client/src-tauri/src/overlay.rs` (строки 60–75, 139–146, 242–275).
- **Причина и последствия:**
  - `incoming_call.rs` показывает окно с флагом активации/без `WS_EX_NOACTIVATE` + `SW_SHOWNOACTIVATE`: при входящем звонке во время матча **полноэкранная игра сворачивается на рабочий стол**, а фокус клавиатуры перехватывается окном звонка!
  - `overlay.rs` привязывает позицию оверлея к primary-монитору (или монитору главного окна) вместо монитора текущего `GetForegroundWindow()` (где реально открыта игра), и при переносе между мониторами с разным DPI (100% vs 150%) координаты и масштаб окна съезжают.
- **План исправления:**
  1. В `incoming_call.rs` создавать окно с `.focused(false)`, выставлять `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` и показывать через `ShowWindow(hwnd, SW_SHOWNOACTIVATE)` — пользователь сможет нажать «Принять/Отклонить», но полноэкранная игра не свернётся.
  2. В `overlay.rs` определять целевой монитор через `MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTONEAREST)` (если активна игра/не-Andromeda окно) и пересчитывать физические координаты с учётом `GetDpiForMonitor` этого монитора.

### 9.3. [КРИТИЧНО] Нарушение контракта Win32 Clipboard ownership (`OpenClipboard(NULL)` + `EmptyClipboard()`)
- **Где:** `client/src-tauri/src/clipboard.rs` (строки 80–93, 376–416).
- **Причина и последствия:** Согласно документации Microsoft Win32, вызов `EmptyClipboard()` после `OpenClipboard(NULL)` оставляет владельцем буфера `NULL`, из-за чего `SetClipboardData` на ряде сборок Windows / при активных менеджерах буфера обмена (Ditto, ShareX, RDP clipboard sync) возвращает ошибку или не уведомляет слушателей (`WM_CLIPBOARDUPDATE`).
- **План исправления:** Передавать в `OpenClipboard(hwnd)` валидный `HWND` главного окна Tauri (`main_window.hwnd()`) или скрытого message-only окна, созданного в процессе.

### 9.4. [КРИТИЧНО] Слишком широкие права (`capabilities/default.json`) для вторичных окон и отключённый CSP (`"csp": null`)
- **Где:** `client/src-tauri/capabilities/default.json` (строка 6), `client/src-tauri/tauri.conf.json` (строки 29–31).
- **Причина и последствия:**
  - В `capabilities/default.json` права `updater:default`, `process:default`, `core:tray:default`, `core:window:allow-close` выданы сразу всем трём окнам (`"windows": ["main", "game-overlay", "incoming-call"]`), хотя вторичным окнам нужны лишь чтение/эмит пары событий.
  - В `tauri.conf.json:30` установлено `"csp": null` — Content Security Policy полностью отключён! При любой XSS-уязвимости (например, в сторонней зависимости или URL) скрипт получает полный доступ к Tauri IPC, секретному ключу `nsec` и системным командам.
- **План исправления:**
  1. Разбить capabilities на `main.json` (полный набор прав только для `"main"`) и `secondary.json` (только `core:event:default` для `"game-overlay"` и `"incoming-call"`).
  2. Настроить строгий CSP в `tauri.conf.json`: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; media-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'`.

### 9.5. [ДОБАВИТЬ] Автозапуск с Windows (`HKCU\...\Run`), нативные WinRT Toast-уведомления и корректный `ForegroundLock` при восстановлении из трея
- **Где:** `client/src-tauri/src/notifications.rs`, `client/src-tauri/src/tray.rs` (строки 20–43), `client/src-tauri/src/lib.rs`, `client/src/components/SettingsModal.tsx`.
- **Причина и последствия:**
  - В приложении **отсутствует настройка автозапуска при старте Windows** (с опцией «Запускать свёрнутым в трей») — критичная базовая функция для мессенджера.
  - `notifications.rs` использует устаревший WinXP API `Shell_NotifyIconW` (`NIF_INFO`), который создаёт **вторую дублирующую иконку в системном трее** и конфликтует с Windows Focus Assist / «Не беспокоить».
  - `tray::restore_main_window` вызывает `set_focus()`, который часто блокируется Windows Foreground Lock Timeout (иконка мигает на панели задач вместо вывода окна наверх); события в `lib.rs` рассылаются глобальным `app.emit(...)` во все 3 окна вместо адресного `app.emit_to("main", ...)`.
- **План исправления:**
  1. Добавить Tauri-команду `set_autostart_enabled(enabled, start_minimized)` (запись в `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` с аргументом `--minimized`) и переключатель во вкладке «Система».
  2. Перевести системные уведомления на нативный Windows Toast API (`Windows::UI::Notifications::ToastNotificationManager` через уже подключённый крейт `windows 0.62`, с AUMID `app.sparta.messenger`), избавившись от второй иконки в трее и получив поддержку Focus Assist и кнопок ответа.
  3. В `tray.rs` корректно поднимать окно (`ShowWindow(SW_RESTORE)` + временный `AttachThreadInput` или `AllowSetForegroundWindow(ASFW_ANY)`) и заменить глобальные `app.emit` на адресный `app.emit_to`.

---

## НАПРАВЛЕНИЕ 10. БЕЗОПАСНОСТЬ, ПРИВАТНОСТЬ И ЗАЩИТА ДАННЫХ

### 10.1. [КРИТИЧНО] Захардкоженные учётные данные TURN-сервера Metered.ca в открытом коде и JS-бандле
- **Где:** `client/src/types/app.ts` (строки 293–294: `DEFAULT_TURN_USERNAME = "162a94bdeef2d2fea750a067"`, `DEFAULT_TURN_CREDENTIAL = "eIlaKVtLBOCkjaW9"`).
- **Причина и последствия:** Постоянные креды платного/лимитированного TURN-аккаунта Metered.ca лежат в открытом виде в Git-репозитории и в собранном `dist/assets/*.js`. Любой бот-парсер GitHub или сторонний пользователь может бесплатно гонять терабайты трафика через ваш TURN, мгновенно исчерпав месячную квоту и оставив всех пользователей Andromeda за строгим NAT без связи!
- **План исправления:**
  1. Немедленно **ротировать/отозвать** скомпрометированные статические учётные данные в панели Metered.ca.
  2. Перейти на короткоживущие временные креды (Time-Limited HMAC TURN credentials / лёгкий Cloudflare Worker с rate-limiting по PoW/Nostr-подписи), запрашиваемые клиентом при старте звонка с кэшем TTL ~1–6 часов.

### 10.2. [КРИТИЧНО] Приватный ключ `nostrSecretKeyHex` и история переписки хранятся на диске открытым текстом в ДВУХ местах
- **Где:** `client/src-tauri/src/storage.rs` (строки 205, 581–641, 776–800), `client/src/store/slices/storeShared.ts` (строки 458–460, 656–658), `client/src/store/slices/authProfileSlice.ts` (строки 1005–1052).
- **Причина и последствия:** Приватный ключ `nostrSecretKeyHex` (полный контроль над аккаунтом и расшифровкой всей истории Nostr `kind: 4444`!), креды TURN и вся локальная переписка сохраняются **открытым текстом (plaintext JSON)** одновременно:
  1. В `%APPDATA%\app.sparta.messenger\config.json` и `history_<prefix>.json`;
  2. В LevelDB-файлах WebView2 `localStorage` (`%LOCALAPPDATA%\app.sparta.messenger\EBWebView\Default\Local Storage\leveldb`).
  Любой инфостилер, бэкап-скрипт или процесс с правами пользователя мгновенно крадёт `nsec`. Более того, при `logoutProfile()` файлы `history_<prefix>.json` и журналы LevelDB остаются на диске не очищенными.
- **План исправления:**
  1. Убрать хранение `nostrSecretKeyHex` и `turnCredential` из `localStorage` полностью — хранить их исключительно на стороне Rust в зашифрованном виде через **Windows DPAPI** (`CryptProtectData` / `CryptUnprotectData`, привязка к текущему пользователю Windows, без дополнительных зависимостей через `windows 0.62`), либо шифровать локальную БД истории ключом, защищённым DPAPI.
  2. При `logoutProfile()` удалять зашифрованный секрет и предлагать опцию «Удалить локальный кэш переписки с этого ПК».

### 10.3. [КРИТИЧНО] Спуфинг уведомлений об обновлении через Nostr и возможность DoS-амплификации GitHub
- **Где:** `.github/workflows/release.yml` (строки 265–278), `client/src/services/nostrSignaling.ts` (строки 1509–1543, 2883–2910), `client/src/services/nostrCryptoWorker.ts` (строки 297–302), `client/src/store/slices/settingsUiSlice.ts` (строки 476, 515).
- **Причина и последствия:** В CI событие `app:update_available` (`kind: 24242`, `#t: ["andromeda-app-update"]`) подписывается **случайным одноразовым ключом** (`generateSecretKey()`), а клиент принимает такие события **от любого `event.pubkey` без проверки белого списка**! Любой злоумышленник в сети Nostr может отправить поддельное событие с версией `v99.99.99` -> каждый запущенный клиент Andromeda немедленно начнёт дергать GitHub (DDoS-амплификация и исчерпание rate-limit GitHub API). К тому же каждый клиент сам переотправляет `publishAppUpdateAvailable` при нахождении обновления, устраивая релейный шторм.
- **План исправления:**
  1. Создать постоянный ключ подписи релизных анонсов в GitHub Secrets (`NOSTR_RELEASE_BOT_NSEC`), зашить его **публичный ключ** (`OFFICIAL_RELEASE_ANNOUNCER_PUBKEY`) в `nostrProtocol.ts` и `nostrCryptoWorker.ts`, и **отбрасывать** любые `app:update_available` от других `pubkey`.
  2. Убрать клиентскую публикацию `nostrSignaling.publishAppUpdateAvailable` из `settingsUiSlice.ts:476, 515` (анонсы должен слать исключительно CI-бот).

### 10.4. [КРИТИЧНО] Подмена публичного ключа друга (MITM / `knownPubkeys` poisoning), публично расшифровываемые статусы и спуфинг звонков/киков из комнат
- **Где:** `client/src/features/nostr/nostrProtocol.ts` (строки 51–57), `client/src/services/nostrSignaling.ts` (строки 3026, 3131), `client/src/store/slices/friendsPresenceSlice.ts` (строки 991–1061), `client/src/store/slices/callWebRtcSlice.ts` (строки 254–284, 808–875, 1273–1281, 1445–1509).
- **Причина и последствия:**
  1. **Ключи `"id"` и `status_beacon` публично вычисляемы:** `bootstrapEncryptionKey(userId)` и `statusEncryptionKey(userId)` — это просто `SHA256("sparta:v2:...:nick#1234")`. Любой, кто знает публичный позывной `Nick#1234`, может **расшифровать все статусы пользователя** (в какую игру играет, в какой комнате сидит, с кем именно), а также любые прямые сигналы режима `"id"` (приглашения, SDP с IP-адресами, сообщения).
  2. **Отравление `knownPubkeys` и `friends[].nostrPubkey` (MITM):** в `nostrSignaling.ts:3026, 3131` и `friendsPresenceSlice.ts:1036` при получении любого сигнала/маяка с `userId` друга его `nostrPubkey` **безусловно перезаписывается** на `event.pubkey` отправителя без проверки совпадения с уже закреплённым (pinned) ключом друга! Злоумышленник отправляет поддельный `status_beacon` с `userId: "Friend#1234"` -> захватывает `knownPubkeys` жертвы -> все последующие NIP-44 сообщения и WebRTC-ключи шифруются на ключ атакующего!
  3. **Отсутствие авторизации входящих сигналов:** в `callWebRtcSlice.ts` любой незнакомец из сети Nostr может отправить `room_closed` / `room_full` с подсмотренным в `status_beacon` `roomId` и **мгновенно выкинуть пользователей из активного звонка**, либо спамить фейковыми входящими звонками (`call_invite`) и сообщениями (`chat_notify`) мимо списка друзей!
- **План исправления:**
  1. **TOFU / Key Pinning:** если в `friends` уже зафиксирован `nostrPubkey` для данного `userId`, строго запретить его перезапись на другой `event.pubkey` и **отбрасывать** любые сигналы/маяки с несовпадающим `pubkey`!
  2. Для подтверждённых друзей **запретить** деградацию на `encMode: "id"` — принимать и отправлять сигналы строго в режиме `nip44` по pinned `nostrPubkey`.
  3. В `callWebRtcSlice.ts`: принимать `call_invite` и `chat_notify` только от подтверждённых друзей (по `fromPubkey`), а `room_closed` / `room_full` / `room_sync` — только от текущих участников комнаты либо от того пира, которому мы сами отправили `room_join` в последние 15 с.

### 10.5. [КРИТИЧНО] Пробелы в редактировании Чёрного ящика (утечка IP, имени пользователя Windows, `crash.log` без очистки) и утечка `nsec` в DOM / историю буфера Windows (`Win+V`)
- **Где:** `client/src-tauri/src/diagnostics.rs` (строки 162–323), `client/src/features/diagnostics/blackBox.ts` (строки 104–117), `client/src-tauri/src/storage.rs` (строки 157, 180), `client/src/components/SettingsModal.tsx` (строки 767–819), `client/src/components/LogoutConfirmModal.tsx` (строки 20–32).
- **Причина и последствия:**
  - Скраббер Чёрного ящика не маскирует: IPv4/IPv6 адреса (которые могут попадать из ICE/WebRTC ошибок и URL), имя учётной записи Windows в путях (`C:\Users\<ИМЯ>\...`), поля `api_key`/`apiKey`/`secret_key`, а также экранированные кавычки `\"` внутри JSON-строк; файл `crash.log` вообще пишется без скраббинга.
  - В `SettingsModal.tsx:767-819` реальный `nsec` рендерится в `value={nsec}` элемента `<input>` даже в скрытом состоянии; при копировании `nsec` в `SettingsModal` и `LogoutConfirmModal` ключ навсегда попадает в **облачную историю буфера обмена Windows (`Win+V`)** и синхронизируется с серверами Microsoft!
- **План исправления:**
  1. Добавить в скраббер `diagnostics.rs` маскирование путей `C:\Users\[^\\]+` -> `C:\Users\<USER>`, публичных IPv4/IPv6, `api_?key|secret|token|credential|password` (с учётом `\"`) и пропускать записи `crash.log` через тот же скраббер.
  2. Не класть `nsec` в DOM `<input value>`, пока пользователь явно не нажал «Показать ключ»; при копировании секретного ключа в `clipboard.rs` выставлять Windows-форматы `ExcludeClipboardContentFromMonitorProcessing` и `CanIncludeInClipboardHistory = 0` (DWORD `0`) + автоочистку буфера через 45 секунд!

### 10.6. [КРИТИЧНО] Небезопасная валидация `open_external_url`, опасные `mimeType` в DataChannel (`text/html`/`image/svg+xml`) и утечка IP через внешние `avatarUrl`
- **Где:** `client/src-tauri/src/lib.rs` (строки 429–473), `client/src/utils/chatLinks.ts` (строки 45–50), `client/src/webrtc/dataChannel.ts` (строка 438), `client/src/utils/avatar.ts` (строки 204, 249–256), `client/src/features/profile/avatarUploader.ts` (строки 125, 333–402), `client/src/features/friends/friendProtocol.ts` (строки 402–405, 477–480).
- **Причина и последствия:**
  - `open_external_url` в `lib.rs` проверяет лишь `starts_with("http://") || starts_with("https://")` без полноценного парсинга URL и запрета пробелов/кавычек/управляющих символов перед передачей в `ShellExecuteW`.
  - В `dataChannel.ts:438` `new Blob(chunks, { type: meta.mimeType })` доверяет произвольному `mimeType` от удалённого пира (например, `text/html` или `image/svg+xml` со скриптом внутри), что при открытии `blob:`-ссылки в сочетании с `"csp": null` создаёт вектор XSS.
  - `isValidAvatarUrl` (`avatar.ts:253`) разрешает незашифрованный `http://` и произвольные сторонние домены (чужой пользователь может указать URL своего сервера-трекера в `avatarUrl` и узнать реальный IP-адрес всех друзей, открывших чат/список). Кроме того, `avatarUploader.ts` молча загружает сырые GIF/WebP без очистки EXIF-метаданных на 5 публичных хостингов последовательно (до 75 с ожидания при блокировке!).
- **План исправления:**
  1. В `lib.rs` валидировать URL строгим парсером (запрет пробелов, `"`, `'`, `\`, `<`, `>`, не-ASCII управляющих символов, только валидный хост `http`/`https`).
  2. В `dataChannel.ts` применять whitelist безопасных MIME-типов для превью (`image/png`, `image/jpeg`, `image/webp`, `image/gif`), а для всех остальных принудительно выставлять `application/octet-stream` (только скачивание).
  3. Запретить `http://` в `isValidAvatarUrl` (только `https://` и `data:image/(png|jpeg|webp|gif);base64,`), вызывать `isValidAvatarUrl` в `friendProtocol.ts:402,477`, использовать `referrerPolicy="no-referrer"` на `<img>`, предупреждать пользователя при загрузке аватара на публичный хостинг и выполнять параллельную гонку (`Promise.any`) по 2–3 живым хостам вместо последовательных 75 с таймаутов.

---

## НАПРАВЛЕНИЕ 11. СБОРКА, РЕЛИЗЫ, АВТООБНОВЛЕНИЯ И DEPENDENCIES

### 11.1. [КРИТИЧНО] Агрессивный 25-секундный опрос GitHub и три конкурирующих механизма проверки обновлений
- **Где:** `client/src-tauri/src/updater_watch.rs` (строки 15, 130–205, 494–555), `client/src/store/slices/settingsUiSlice.ts` (строки 51–53, 246–281, 456–519), `client/src/services/updaterService.ts` (строки 20, 22–24, 140–189).
- **Причина и последствия:**
  - `updater_watch.rs` опрашивает GitHub **каждые 25 секунд 24/7** (~3456 HTTPS-запросов в сутки от КАЖДОГО запущенного клиента!) — даже когда приложение свёрнуто в трей или пользователь в игре! При росте аудитории GitHub начнёт массово банить клиентов по IP (`429 Too Many Requests`).
  - Параллельно `settingsUiSlice.ts` запускает второй таймер (+6 с и каждые 15 мин) + третьим каналом приходят Nostr-пуши.
  - В `updaterService.ts:140-189` браузерный `fetch` шлёт запрещённый CORS-заголовок `User-Agent`, из-за чего каждый fallback-запрос гарантированно падает на CORS-preflight и делает 2 сетевых раундтрипа.
  - В `settingsUiSlice.ts:456-459` логическая ошибка в `shouldAutoOpen` (`!silent || (opt && X) || X` всегда равно `!silent || X`) игнорирует `options?.autoOpenModal`, назойливо открывая окно обновления поверх звонка при тихой проверке.
  - `FALLBACK_APP_VERSION = "4.1.0"` захардкожен вручную в `updaterService.ts:20` (4-е место, где нужно руками менять версию).
- **План исправления:**
  1. Увеличить интервал фонового поллера в `updater_watch.rs` с **25 секунд до 30–60 минут** (с поддержкой `ETag` / `If-None-Match` и экспоненциального backoff при 403/429), убрать дублирующий 15-минутный таймер в `settingsUiSlice.ts`, оставив мгновенную доставку через подписанный CI-ботом Nostr push.
  2. Убрать заголовок `User-Agent` из browser `fetch()` в `updaterService.ts`, исправить условие `shouldAutoOpen`, не открывать модалку обновления во время активного звонка (`activeRoomId !== null` — показывать только зелёную точку на шестерёнке!), и пробрасывать `FALLBACK_APP_VERSION` через Vite `define: { __APP_VERSION__: JSON.stringify(pkg.version) }`.

### 11.2. [КРИТИЧНО] Отсутствие проверок качества (Quality Gates) и подписи кода в CI/CD релизном пайплайне
- **Где:** `.github/workflows/release.yml` (строки 10–42, 131–145).
- **Причина и последствия:**
  - Релизный workflow сразу собирает и публикует инсталлятор **без запуска `npm run typecheck`, `cargo test`, `cargo clippy -- -D warnings`** и без проверки синхронности версий (`git tag` == `package.json` == `Cargo.toml` == `tauri.conf.json`).
  - Описание релиза (Release Notes) захардкожено прямо в YAML-файле `.github/workflows/release.yml:131-145` (риск выпустить новую версию со старым текстом патчноута).
  - Установщик `.exe` не имеет Windows Authenticode подписи (приводит к красному экрану Windows Defender SmartScreen у пользователей и ложным срабатываниям антивирусов).
- **План исправления:**
  1. Добавить шаг `quality-gate` перед сборкой: `npm ci`, `npm run typecheck`, `cargo test --manifest-path client/src-tauri/Cargo.toml`, `cargo clippy -- -D warnings` и скрипт проверки совпадения версий во всех 3 манифестах и git-теге.
  2. Читать Release Notes автоматически из `CHANGELOG.md` (секция текущей версии) вместо хардкода в `release.yml`.
  3. Добавить опциональный шаг подписи через Azure Trusted Signing / SignPath (бесплатно для open-source) или документированный сертификат в секретах.

### 11.3. [ОПТИМИЗАЦИЯ] Раздувание бинарника и установщика: двойной TLS-стек (`rustls`+`ring` + `schannel`), 5 версий `windows-sys`, фантомная зависимость `@noble/hashes` и сжатие NSIS `zlib`
- **Где:** `client/src-tauri/Cargo.toml`, `client/src-tauri/Cargo.lock`, `client/src-tauri/tauri.conf.json` (строка 51), `client/package.json`, `client/src/features/nostr/nostrProtocol.ts:1`, `client/src/features/profile/avatarUploader.ts:1`.
- **Причина и последствия:**
  - В бинарник `sparta.exe` компилируются **одновременно два полных TLS-стека**: `rustls 0.23.46` + `ring 0.17.14` (из `Cargo.toml`) И нативный Windows `schannel 0.1.30` (из `tauri-plugin-updater`) — лишние ~1.5–2 МБ веса бинарника и удвоение времени сборки.
  - В `Cargo.lock` тянутся **5 разных версий `windows-sys`** (`0.45.0`, `0.52.0`, `0.59.0`, `0.61.2`, `0.101.0`) плюс `windows 0.62.2`.
  - В `tauri.conf.json:51` для NSIS выставлено `"compression": "zlib"` вместо `"lzma"` — установщик тяжелее на **~30–40%**.
  - В `package.json` пакет `@noble/hashes` вообще не объявлен (импортируется как фантомная транзитивная зависимость `nostr-tools`), а диапазоны `@tauri-apps/api: "^2.4.0"` и `@tauri-apps/cli: "^2.4.0"` отстают от фактически установленной `2.13.0` (`^2.13.0`).
- **План исправления:**
  1. В `Cargo.toml` перевести `reqwest` на `features = ["json", "native-tls"]` (использует уже встроенный Windows Schannel) и удалить прямую зависимость `rustls` + `ring` (~2 МБ экономии + поддержка корпоративных прокси-сертификатов Windows).
  2. Постепенно отказаться от прямой зависимости `windows-sys = "0.59"` в пользу `windows = "0.62"`.
  3. В `tauri.conf.json` сменить `"compression": "zlib"` на `"lzma"` (в связке с выносом `.wasm` RNNoise и удалением `rustls`/`ring` вес установщика снизится на 4–6 МБ).
  4. Явно добавить `@noble/hashes` в `package.json` и выровнять версии `@tauri-apps/api` / `@tauri-apps/cli` до `^2.13.0`.

---

## НАПРАВЛЕНИЕ 12. UX / UI: ЧТО ДОБАВИТЬ ДЛЯ УРОВНЯ ТОП-КЛИЕНТА

### 12.1. [ДОБАВИТЬ] Информативный индикатор качества связи (RTT + Packet Loss + Jitter + Режим P2P/TURN) и индикатор дропов стрима
- **Где:** `client/src/components/CallStage.tsx` (строка 466), `client/src/components/StreamPlayer.tsx` (строки 332–371), `client/src/components/ControlDock.tsx`.
- **Причина и последствия:** Сейчас в `CallStage` отображается лишь лаконичный текст `P2P · 32ms` без потерь пакетов, джиттера и цветовой градации качества, а в `StreamPlayer` поле `droppedFrames` уже есть в `StreamTelemetry`, но **нигде не показывается пользователю** (как и предупреждение, когда ABR снизил битрейт/FPS из-за просадки сети или перегрузки GPU). Пользователь видит лаги и не понимает, проблема у него или у стримера.
- **План добавления:**
  1. Добавить в `ControlDock` / `CallStage` компактную 3-полосную иконку сигнала (зелёный/жёлтый/красный) с всплывающей карточкой по наведению: RTT (мс), Packet Loss (%), Jitter (мс), тип маршрута (Direct P2P / TURN Relay), аудиокодек и битрейт.
  2. В `StreamPlayer` (в оверлее статистики / по кнопке «Статистика для гиков») выводить `FPS / Target FPS`, `Bitrate (ABR)`, `Dropped Frames`, `Encoder (NVENC/AMF/CPU)`, `Decoder (HW/SW)` и плашку предупреждения при >5% дропов.

### 12.2. [ДОБАВИТЬ] Глобальные горячие клавиши (Mute / Deafen / Toggle Stream) и быстрое переключение аудиоустройств прямо из `ControlDock` / `Sidebar`
- **Где:** `client/src-tauri/src/ptt.rs`, `client/src/components/ControlDock.tsx`, `client/src/components/Sidebar.tsx` (строки 492–555).
- **Причина и последствия:** В приложении есть глобальный хоткей **только для Push-to-Talk**, но нет глобальных горячих клавиш для «Замутить микрофон» и «Отключить звук (Deafen)» прямо во время игры! Кроме того, чтобы переключить микрофон или наушники, приходится открывать полноэкранную модалку настроек — нет выпадающего меню рядом с кнопками микрофона/наушников, как в Discord/TeamSpeak. А вне звонка в нижней карточке `Sidebar` нет быстрых кнопок Mute/Deafen, чтобы зайти в комнату уже замученным.
- **План добавления:**
  1. Расширить модуль `ptt.rs` до общего `hotkeys.rs` с поддержкой биндов (с модификаторами `Ctrl`/`Alt`/`Shift`) для `Toggle Mute`, `Toggle Deafen` и `Push-to-Talk`.
  2. Добавить компактные кнопки `Mute / Deafen` в профиль внизу `Sidebar` и маленькую стрелку `^` на кнопках микрофона и наушников в `ControlDock` для смены устройства в 2 клика без открытия Настроек.

### 12.3. [ДОБАВИТЬ] Автоскрытие панели управления в полноэкранном `StreamPlayer`, поддержка 60fps PiP и живые миниатюры превью в `StreamConfigModal`
- **Где:** `client/src/components/StreamPlayer.tsx` (строки 238, 330–490), `client/src/components/StreamConfigModal.tsx`, `client/src-tauri/src/capture.rs`.
- **Причина и последствия:**
  - В полноэкранном режиме просмотра стрима верхняя и нижняя панели `StreamPlayer` остаются на виду / мешают, пока курсор не уведут за край; нет автоскрытия по простою мыши (2.5 с) и хоткеев `Space`/`F`/`M` (fullscreen/mute).
  - Картинка-в-картинке (`Picture-in-Picture`) жёстко ограничена `canvas.captureStream(30)` (строка 238), хотя стрим идёт в 60fps.
  - В `StreamConfigModal` список окон и мониторов — это только текстовые строки (при нескольких окнах Chrome/игр непонятно, какое именно окно выбирается).
- **План добавления:**
  1. Добавить таймер автоскрытия контролов (2.5 с без движения мыши -> `opacity-0 cursor-none`) в полноэкранном `StreamPlayer` и выбор 60fps в `captureStream(targetFps)` для PiP.
  2. В `capture.rs` добавить лёгкий одноразовый захват миниатюры (thumbnail 240×135 JPEG через DWM/BitBlt) при открытии `StreamConfigModal` для наглядного выбора монитора/окна.

### 12.4. [ДОБАВИТЬ] Просмотр и отмена исходящих заявок в друзья + подтверждение удаления друга
- **Где:** `client/src/features/friends/FriendRequestsPanel.tsx`, `client/src/features/friends/FriendSearchBox.tsx` (строки 305–314), `client/src/components/Sidebar.tsx` (строки 422–429).
- **Причина и последствия:**
  - В сторе уже полностью реализованы `outgoingFriendRequests` и `cancelOutgoingFriendRequest` (`friendsPresenceSlice.ts:1553`), но **UI их нигде не показывает**! Пользователь не видит, кому отправил заявки, и не может их отменить (в `FriendSearchBox:306` кнопка «Запрос отправлен» просто `disabled`).
  - В `Sidebar.tsx:422-429` кнопка корзины (`Trash2`) стоит вплотную к кнопке чата и **удаляет друга в 1 клик без подтверждения** — высокий риск случайного удаления и разрыва дружбы.
- **План добавления:**
  1. В `FriendRequestsPanel.tsx` добавить секцию «Исходящие заявки» с кнопкой «Отменить» (`cancelOutgoingFriendRequest`), а в `FriendSearchBox.tsx` заменить `disabled`-кнопку на «Отменить запрос».
  2. Убрать иконку удаления `Trash2` с hover-строки в `Sidebar` (перенести «Удалить из друзей» внутрь `FriendProfileModal` либо добавить диалог подтверждения).

### 12.5. [ДОБАВИТЬ] Удобный многострочный чат, разделители дат, `Escape` в лайтбоксе и «Сохранить дамп» на экране краша (`ErrorBoundary`)
- **Где:** `client/src/components/ChatPanel.tsx` (строки 542–551, 1072–1100, 1169–1180), `client/src/components/ErrorBoundary.tsx` (строки 57–78).
- **Причина и последствия:**
  - Поле ввода чата — однострочный `<input type="text">` (нельзя вставить перенос строки через `Shift+Enter`, длинный текст не переносится).
  - В ленте чата нет разделителей дней («Сегодня», «Вчера», «4 декабря»), а просмотрщик изображений (`lightboxUrl`) не закрывается клавишей `Escape` и не имеет кнопки «Скачать» / «Копировать».
  - На экране фатального краша `ErrorBoundary` есть только «Перезагрузить интерфейс» — нет остановки нативного стрима перед reload и нет кнопки «Экспортировать Чёрный ящик» для отправки баг-репорта.
- **План добавления:**
  1. Заменить `<input>` в `ChatComposerForm` на auto-resize `<textarea>` (`Enter` — отправка, `Shift+Enter` — перенос строки), добавить разделители дат между сообщениями разных дней и обработку `Escape` + кнопку скачивания в лайтбоксе.
  2. В `ErrorBoundary` добавить кнопку «Сохранить диагностику (.zip)» и перед `window.location.reload()` вызывать `stopNativeScreenStream()` + `stopSystemAudioLoopback()`.

### 12.6. [ДОБАВИТЬ] Прозрачная обратная связь при сбоях устройств, блокировке PTT и обрыве стрима/звука
- **Где:** `client/src/components/CallStage.tsx`, `client/src/store/slices/screenStreamSlice.ts`, `client/src/webrtc/audioEngine.ts`.
- **Причина и последствия:** Сейчас при падении энкодера, отключении микрофона, блокировке PTT игрой с правами администратора или обрыве WASAPI Loopback проблемы либо уходят молча в лог, либо приводят к тишине/чёрному экрану без объяснения пользователю.
- **План добавления:** Добавить компактный неблокирующий статус-баннер вверху `CallStage` (с кнопкой действия «Повторить» / «Выбрать устройство» / «Запустить от админа») для критичных состояний: потеря микрофона, отказ аппаратного энкодера, PTT заблокирован UIPI, реконнект релеев.

---

## НАПРАВЛЕНИЕ 13. UX / UI И ФУНКЦИОНАЛ: ЧТО УБРАТЬ ИЛИ УПРОСТИТЬ

### 13.1. [УБРАТЬ / УПРОСТИТЬ] Кнопка-плацебо «Приоритет энкодера: Плавность / Качество» в 3 местах интерфейса
- **Где:** `client/src/components/StreamPlayer.tsx` (строки 451–473), `client/src/components/StreamConfigModal.tsx` (строки 401–431), `client/src/features/video/VideoScreenSettingsTab.tsx` (строки 606–636), `client/src/types/app.ts` (`StreamQualityConfig.priority`).
- **Причина и последствия:** Переключатель «Плавность / Качество» занимает ценное место сразу в 3 экранах интерфейса (включая живую панель управления плеера!), но **вообще не передаётся в Rust (`native_stream.rs`)** — нажатие на него абсолютно ничего не меняет в кодировании, кроме показа ложного тоста «Стрим обновлён на лету»!
- **План удаления:** Полностью убрать `priority` из UI всех трёх компонентов, из `StreamQualityConfig` и из `screenCapture.ts` (либо позже привязать реальные профили задержки/B-кадров/CQ только когда они действительно будут реализованы в Rust).

### 13.2. [УБРАТЬ / УПРОСТИТЬ] Вводящая в заблуждение карточка «Очистить ОЗУ» (`EmptyWorkingSet`) в Настройках > Система
- **Где:** `client/src/components/SettingsModal.tsx` (строки 1854–1888), `client/src-tauri/src/performance.rs` (`optimize_memory`), `client/src-tauri/src/lib.rs` (команда `optimize_memory`).
- **Причина и последствия:** Кнопка «Очистить ОЗУ» вызывает Win32 `EmptyWorkingSet` только на основном процессе `sparta.exe` (~40 МБ), никак не затрагивая дочерние процессы `msedgewebview2.exe` (~350–450 МБ), поэтому показания `AppPerfBadge` практически не меняются. Более того, `EmptyWorkingSet` не освобождает память на самом деле, а лишь выталкивает рабочие страницы в standby/pagefile, провоцируя последующие **hard page faults и микрофризы** при обращении к коду!
- **План удаления:** Удалить карточку «Очистить ОЗУ» из `SettingsModal.tsx` и команду `optimize_memory` (оставив автоматическое закрытие окон `game-overlay` / `incoming-call` вне звонка — это реальная экономия 300+ МБ RAM, без плацебо).

### 13.3. [УБРАТЬ / УПРОСТИТЬ] Неработающая секция «Веб-камера» и дублирующий список мониторов во вкладке «Видео и экран»
- **Где:** `client/src/features/video/VideoScreenSettingsTab.tsx` (секция списка мониторов и секция веб-камеры строки 778–878), `client/src/store/slices/storeShared.ts` (строка 110: `"sparta:preferredCameraId:v1"`).
- **Причина и последствия:**
  - В приложении **нет видеозвонков с веб-камеры** (камера нигде не захватывается и не отправляется в WebRTC!), однако в «Настройки > Видео и экран» висит полноценный блок выбора и проверки веб-камеры, сохраняющий нигде не читаемый ключ `sparta:preferredCameraId:v1`. Это вводит пользователей в заблуждение, заставляя искать кнопку включения камеры в звонке.
  - Карточка со списком мониторов в `VideoScreenSettingsTab` только для чтения дублирует реальный выбор источника из `StreamConfigModal`, перегружая страницу.
- **План удаления:** Удалить блок веб-камеры (и ключ `sparta:preferredCameraId:v1`) до момента реального внедрения видеозвонков, а карточку «Видео и экран» упростить до дефолтных пресетов стрима (разрешение, FPS, энкодер).

### 13.4. [УБРАТЬ / УПРОСТИТЬ] Перегруженный `StreamConfigModal` (убрать ручной битрейт и выбор вендора энкодера под «Расширенные»)
- **Где:** `client/src/components/StreamConfigModal.tsx`.
- **Причина и последствия:** Перед запуском трансляции экран пользователя перегружен техническими параметрами: ручной ползунок битрейта, выбор энкодера (`Auto/NVENC/AMF/QSV/CPU`), приоритет энкодера (плацебо), пресеты разрешения, FPS, захват звука. 95% пользователей достаточно выбрать **Источник (монитор/окно) + Разрешение (720p/1080p/2K/Исходное) + FPS (30/60) + Звук игры (вкл/выкл)**.
- **План упрощения:** Оставить на главном экране `StreamConfigModal` только 4 базовых элемента, а ручной битрейт и выбор энкодера спрятать в сворачиваемую секцию «Расширенные параметры (для опытных)».

### 13.5. [УБРАТЬ / УПРОСТИТЬ] Разбить 1942-строчный монолит `SettingsModal.tsx` на независимые вкладки и упростить вкладку «Сеть и релеи»
- **Где:** `client/src/components/SettingsModal.tsx` (1942 строки).
- **Причина и последствия:** В одном файле смешаны состояние, эффекты и разметка сразу 5 вкладок (`Profile`, `Audio`, `Overlay`, `Network`, `System`), локальные таймеры аудиометра, рендер аватаров, управление TURN/Nostr и диагностикой — это вызывает лишние ререндеры и резко усложняет поддержку. Во вкладке «Сеть и релеи» открыто редактирование сырых TURN URL/логина/пароля и списка 6 Nostr-релеев, что пугает обычного пользователя и провоцирует случайную поломку связи.
- **План упрощения:**
  1. Вынести каждую вкладку в отдельный файл в `client/src/features/settings/` (`ProfileSettingsTab.tsx`, `AudioSettingsTab.tsx`, `OverlaySettingsTab.tsx`, `NetworkSettingsTab.tsx`, `SystemDiagnosticsTab.tsx`) по образцу уже выделенных `AboutAppTab.tsx` и `VideoScreenSettingsTab.tsx`.
  2. Во вкладке «Сеть» оставить сверху понятную статус-карточку `NetworkStatusSummary` + кнопку «Проверить соединение», а ручной список релеев и пользовательские TURN-серверы скрыть под спойлером «Расширенные настройки сети».

---

## ДОРОЖНАЯ КАРТА ВНЕДРЕНИЯ (РЕКОМЕНДУЕМЫЙ ПОРЯДОК БЕЗ ПОЛОМКИ РАБОТАЮЩЕЙ ЛОГИКИ)

1. **Фаза 1 — Безопасность, краши и дедлоки (P0 Hotfixes, 2–3 дня):**
   - Отозвать/вынести захардкоженные креды TURN (`10.1`), защитить `nsec` через Windows DPAPI + убрать из `localStorage` + `CanIncludeInClipboardHistory = 0` (`10.2`, `10.5`), включить CSP и разделить `capabilities` (`9.4`), ввести Key Pinning + проверку отправителя `app:update_available`/`room_closed`/`call_invite` (`10.3`, `10.4`), усилить валидацию `open_external_url` и `dataChannel` (`5.6`, `10.6`).
   - Исправить AB-BA deadlock `overlay.rs` (`1.1`), self-deadlock в panic hook + добавить SEH (`1.2`), починить `tray_quit` shutdown (`1.3`), UB в `performance.rs` (`1.10`), потерю `config.json` (`1.9`), симметричный `computeIsPolite` (`5.1`) и `startPresenceSweepTimer` после re-login (`6.3`).
2. **Фаза 2 — Стабильность медиа и сети + Zero-Copy производительность (3–5 дней):**
   - Починить Async MFT token accounting (`3.1`), `DXGI_ERROR_DEVICE_REMOVED` recovery + `GraphicsCaptureItem::Closed` + `StreamSessionGuard` (`1.6`, `6.1`), мультимониторный `sourceSize` (`3.2`), HDR tone-mapping (`3.3`), live FPS/resolution/audio реинициализацию (`3.4`), WebCodecs SW fallback (`3.6`).
   - Внедрить Zero-Copy `IMFDXGIDeviceManager` + `MFCreateDXGISurfaceBuffer` (`2.1`), High-Res Waitable Timer вместо 1.5 мс spin-wait (`2.2`), бинарный `Channel` для `system_audio.rs` (`2.3`) + 5.1/7.1 downmix + нормальный ресэмплер + реинит при `AUDCLNT_E_DEVICE_INVALIDATED` (`1.7`, `4.4`).
   - Убрать двойной шумодав + починить AEC/клиппинг >100% + `handleDeviceChange` для вывода (`4.1`, `4.2`, `4.3`, `4.5`); добавить обработку `Win+L`/сна (`1.5`), исправить шторм `room_join` (`5.2`), ускорить эвикцию отвалившихся пиров (`5.4`) и остановить декодер `StreamPlayer` / 240Hz rAF при `mainWindowObscured` (`2.5`).
3. **Фаза 3 — Чёрный ящик v3, DRY-чистка и сборка (2–3 дня):**
   - Перевести `diagnostics.rs` на неблокирующий MPSC-писатель + ротацию активного файла + `NtQuerySystemInformation` + разбиение GPU 3D/Encode/Decode + убрать путь `d:\sparta\diagnostics` в release (`7.1`–`7.5`).
   - Увеличить интервал `updater_watch.rs` с 25 с до 30–60 мин + убрать `rustls`/`ring` в пользу Schannel + NSIS `lzma` + Quality Gates в `release.yml` (`11.1`–`11.3`).
   - Вырезать мёртвый код (`tuneVideoSection`, `forceRelay`, плацебо `priority`, `EmptyWorkingSet`, неиспользуемую веб-камеру) и объединить дублирующиеся модули (`8.1`–`8.3`, `13.1`–`13.5`).
4. **Фаза 4 — Полировка Windows UX до уровня топ-клиента (2–3 дня):**
   - Автозапуск с Windows + нативные WinRT Toasts + `WS_EX_NOACTIVATE` для окна входящего звонка + условный `WH_MOUSE_LL` + предупреждение UIPI (`9.1`, `9.2`, `9.5`).
   - Индикатор потерь/джиттера/дропов, глобальные хоткеи Mute/Deafen, быстрый свитчер устройств в `ControlDock`, автоскрытие полноэкранного плеера, превью мониторов/окон, исходящие заявки в друзья и подтверждение удаления друга (`12.1`–`12.6`).
