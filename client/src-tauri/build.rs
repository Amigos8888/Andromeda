use std::process::Command;

fn detect_rustc_version() -> String {
    let output = Command::new("rustc").arg("--version").output();
    if let Ok(out) = output {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            // Формат: "rustc 1.100.1 (hash date)" -> "1.100.1"
            let mut parts = text.split_whitespace();
            let _ = parts.next();
            if let Some(ver) = parts.next() {
                let cleaned = ver.trim();
                if !cleaned.is_empty() {
                    return cleaned.to_string();
                }
            }
        }
    }
    "unknown".to_string()
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let rustc_ver = detect_rustc_version();
    println!("cargo:rustc-env=ANDROMEDA_RUSTC_VERSION={rustc_ver}");
    tauri_build::build()
}
