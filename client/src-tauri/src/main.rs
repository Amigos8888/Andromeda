#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    sparta_lib::install_early_crash_logger();
    sparta_lib::install_windows_seh_handler();
    sparta_lib::run();
}
