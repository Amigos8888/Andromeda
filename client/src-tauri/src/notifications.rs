use tauri::AppHandle;

#[cfg(windows)]
mod win_toast {
    use serde::Serialize;
    use std::sync::{
        mpsc::{self, SyncSender},
        OnceLock,
    };
    use std::thread;
    use tauri::{AppHandle, Emitter};
    use windows::core::{HSTRING, IInspectable};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    const APP_AUMID: &str = "app.sparta.messenger";

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OpenChatPayload {
        channel_key: String,
    }

    enum ToastCommand {
        Show {
            title: String,
            body: String,
            channel_key: String,
            silent: bool,
        },
        Shutdown,
    }

    static TOAST_TX: OnceLock<SyncSender<ToastCommand>> = OnceLock::new();
    static AUMID_REGISTERED: OnceLock<()> = OnceLock::new();

    fn escape_xml(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        for ch in input.chars() {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&apos;"),
                // Отфильтровываем недопустимые XML 1.0 управляющие символы
                c if (c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r') => {}
                c => out.push(c),
            }
        }
        out
    }

    fn truncate_chars(text: &str, max_chars: usize) -> String {
        let mut chars = text.chars();
        let taken: String = chars.by_ref().take(max_chars).collect();
        if chars.next().is_some() {
            format!("{taken}…")
        } else {
            taken
        }
    }

    /// Регистрирует AUMID `app.sparta.messenger` в HKCU, чтобы Windows 10/11 корректно отображала
    /// нативные WinRT Toast-уведомления (с поддержкой Focus Assist и без создания второй иконки в трее, Audit 9.5).
    fn ensure_aumid_registered() {
        AUMID_REGISTERED.get_or_init(|| {
            let subkey = format!(r"Software\Classes\AppUserModelId\{APP_AUMID}");
            let _ = crate::win_util::registry::write_hkcu_string(&subkey, "DisplayName", "Andromeda");
            if let Ok(exe_path) = std::env::current_exe() {
                let exe_str = exe_path.to_string_lossy();
                let _ = crate::win_util::registry::write_hkcu_string(
                    &subkey,
                    "IconUri",
                    &format!("{exe_str},0"),
                );
            }
        });
    }

    fn build_toast_xml(title: &str, body: &str, silent: bool) -> String {
        let safe_title = escape_xml(&truncate_chars(title.trim(), 96));
        let safe_body = escape_xml(&truncate_chars(body.trim(), 240));
        let audio_tag = if silent {
            r#"<audio silent="true"/>"#
        } else {
            r#"<audio src="ms-winsoundevent:Notification.IM"/>"#
        };
        format!(
            r#"<toast activationType="foreground"><visual><binding template="ToastGeneric"><text>{safe_title}</text><text>{safe_body}</text></binding></visual>{audio_tag}</toast>"#
        )
    }

    fn show_winrt_toast(
        app: &AppHandle,
        title: &str,
        body: &str,
        channel_key: String,
        silent: bool,
    ) -> Result<(), String> {
        ensure_aumid_registered();

        let xml_str = build_toast_xml(title, body, silent);
        let doc = XmlDocument::new().map_err(|e| format!("XmlDocument::new failed: {e}"))?;
        doc.LoadXml(&HSTRING::from(xml_str))
            .map_err(|e| format!("XmlDocument::LoadXml failed: {e}"))?;

        let toast = ToastNotification::CreateToastNotification(&doc)
            .map_err(|e| format!("CreateToastNotification failed: {e}"))?;

        let app_clone = app.clone();
        let ch_clone = channel_key;
        let handler = TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
            crate::tray::restore_main_window(&app_clone);
            if !ch_clone.is_empty() {
                let _ = app_clone.emit_to(
                    "main",
                    "notification-open-chat",
                    OpenChatPayload {
                        channel_key: ch_clone.clone(),
                    },
                );
            }
            Ok(())
        });
        let _ = toast.Activated(&handler);

        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_AUMID))
            .map_err(|e| format!("CreateToastNotifierWithId failed: {e}"))?;
        notifier
            .Show(&toast)
            .map_err(|e| format!("ToastNotifier::Show failed: {e}"))?;
        Ok(())
    }

    fn ensure_worker(app: &AppHandle) -> &'static SyncSender<ToastCommand> {
        TOAST_TX.get_or_init(|| {
            let (tx, rx) = mpsc::sync_channel::<ToastCommand>(32);
            let app_handle = app.clone();
            let _ = thread::Builder::new()
                .name("andromeda-winrt-toast".into())
                .spawn(move || {
                    let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
                    while let Ok(cmd) = rx.recv() {
                        match cmd {
                            ToastCommand::Show {
                                title,
                                body,
                                channel_key,
                                silent,
                            } => {
                                if let Err(err) =
                                    show_winrt_toast(&app_handle, &title, &body, channel_key, silent)
                                {
                                    crate::diagnostics::record(
                                        "APP",
                                        "WARN",
                                        &format!("WinRT Toast warning: {err}"),
                                    );
                                }
                            }
                            ToastCommand::Shutdown => break,
                        }
                    }
                    if com_ok {
                        unsafe {
                            CoUninitialize();
                        }
                    }
                });
            tx
        })
    }

    pub fn show(
        app: &AppHandle,
        title: String,
        body: String,
        channel_key: String,
        silent: bool,
    ) -> bool {
        let tx = ensure_worker(app);
        tx.try_send(ToastCommand::Show {
            title,
            body,
            channel_key,
            silent,
        })
        .is_ok()
    }

    pub fn shutdown() {
        if let Some(tx) = TOAST_TX.get() {
            let _ = tx.try_send(ToastCommand::Shutdown);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn toast_xml_escapes_special_chars_and_handles_silent() {
            let xml = build_toast_xml("A <B> & \"C\"", "Привет 'мир'", true);
            assert!(xml.contains("A &lt;B&gt; &amp; &quot;C&quot;"));
            assert!(xml.contains("Привет &apos;мир&apos;"));
            assert!(xml.contains(r#"<audio silent="true"/>"#));
        }
    }
}

#[cfg(windows)]
pub fn shutdown_notifications() {
    win_toast::shutdown();
}

#[cfg(not(windows))]
pub fn shutdown_notifications() {}

#[cfg(windows)]
pub fn show_system_notification(
    app: &AppHandle,
    title: String,
    body: String,
    channel_key: String,
    silent: bool,
) -> bool {
    win_toast::show(app, title, body, channel_key, silent)
}

#[cfg(not(windows))]
pub fn show_system_notification(
    _app: &AppHandle,
    _title: String,
    _body: String,
    _channel_key: String,
    _silent: bool,
) -> bool {
    false
}
