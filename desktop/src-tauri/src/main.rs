#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use whale_pet_lib::models::{RuntimeConfig, DEFAULT_BRIDGE_PORT, DEFAULT_PUSH_PORT};

fn parse_args() -> RuntimeConfig {
    let bridge_token = std::env::var("DSH_WHALE_PET_TOKEN").unwrap_or_default();
    std::env::remove_var("DSH_WHALE_PET_TOKEN");
    let mut cfg = RuntimeConfig {
        bridge_port: DEFAULT_BRIDGE_PORT,
        push_port: DEFAULT_PUSH_PORT,
        parent_pid: 0,
        bridge_token,
    };

    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--bridge-port") => {
                if let Some(val) = args.next() {
                    if let Some(port) = val.to_str().and_then(|s| s.parse::<u16>().ok()) {
                        if port > 0 {
                            cfg.bridge_port = port;
                        }
                    }
                }
            }
            Some("--push-port") => {
                if let Some(val) = args.next() {
                    if let Some(port) = val.to_str().and_then(|s| s.parse::<u16>().ok()) {
                        if port > 0 {
                            cfg.push_port = port;
                        }
                    }
                }
            }
            Some("--parent-pid") => {
                if let Some(val) = args.next() {
                    if let Some(pid) = val.to_str().and_then(|s| s.parse::<u32>().ok()) {
                        cfg.parent_pid = pid;
                    }
                }
            }
            _ => {}
        }
    }

    cfg
}

fn main() {
    let config = parse_args();
    whale_pet_lib::run(config);
}
