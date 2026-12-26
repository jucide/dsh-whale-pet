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

    let args: Vec<String> = std::env::args().collect();
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--bridge-port" if i + 1 < args.len() => {
                if let Ok(port) = args[i + 1].parse::<u16>() {
                    if port > 0 {
                        cfg.bridge_port = port;
                    }
                }
                i += 2;
            }
            "--push-port" if i + 1 < args.len() => {
                if let Ok(port) = args[i + 1].parse::<u16>() {
                    if port > 0 {
                        cfg.push_port = port;
                    }
                }
                i += 2;
            }
            "--parent-pid" if i + 1 < args.len() => {
                if let Ok(pid) = args[i + 1].parse::<u32>() {
                    cfg.parent_pid = pid;
                }
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }

    cfg
}

fn main() {
    let config = parse_args();
    whale_pet_lib::run(config);
}
