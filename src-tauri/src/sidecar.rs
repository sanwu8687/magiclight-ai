use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const SIDECAR_PORT: u16 = 17890;

#[derive(Default)]
pub struct SidecarState {
    child: Mutex<Option<Child>>,
}

fn is_port_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

fn find_sidecar_script(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("sidecar").join("dist").join("server.mjs"));
        candidates.push(res_dir.join("_up_").join("sidecar").join("dist").join("server.mjs"));
        candidates.push(res_dir.join("dist").join("server.mjs"));
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("sidecar").join("dist").join("server.mjs"));
            // Handle dev build under src-tauri/target/{debug,release}
            let mut cur = exe_dir.to_path_buf();
            for _ in 0..5 {
                candidates.push(cur.join("sidecar").join("dist").join("server.mjs"));
                match cur.parent() {
                    Some(p) => cur = p.to_path_buf(),
                    None => break,
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("sidecar").join("dist").join("server.mjs"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("sidecar").join("dist").join("server.mjs"));
        }
    }

    candidates.into_iter().find(|p| p.is_file())
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn find_node_binary(script_path: &Path) -> PathBuf {
    let bin_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };
    if let Some(dist_dir) = script_path.parent() {
        let bundled = dist_dir.join(bin_name);
        if bundled.is_file() {
            return bundled;
        }
    }
    PathBuf::from("node")
}

fn open_sidecar_log_file(app: &AppHandle) -> Option<fs::File> {
    let log_dir = app.path().app_local_data_dir().ok()?;
    fs::create_dir_all(&log_dir).ok()?;
    let log_path = log_dir.join("sidecar.log");
    OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .ok()
}

fn append_sidecar_log_error(app: &AppHandle, message: &str) {
    if let Ok(log_dir) = app.path().app_local_data_dir() {
        let _ = fs::create_dir_all(&log_dir);
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join("sidecar.log"))
        {
            let _ = writeln!(file, "{}", message);
        }
    }
}

pub fn spawn_if_needed(app: &AppHandle) {
    if is_port_listening(SIDECAR_PORT) {
        return;
    }

    let Some(raw_script_path) = find_sidecar_script(app) else {
        let msg = "[MagicLight Sidecar] dist/server.mjs not found; skipping auto-spawn";
        eprintln!("{}", msg);
        append_sidecar_log_error(app, msg);
        return;
    };
    let script_path = strip_verbatim_prefix(raw_script_path);

    // Working directory is sidecar/ when script is <...>/sidecar/dist/server.mjs
    let work_dir = strip_verbatim_prefix(
        script_path
            .parent()
            .and_then(|d| d.parent())
            .map(|d| d.to_path_buf())
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))),
    );

    let node_bin = strip_verbatim_prefix(find_node_binary(&script_path));
    let (stdout_cfg, stderr_cfg) = match open_sidecar_log_file(app) {
        Some(mut file) => {
            let _ = writeln!(
                file,
                "[MagicLight Sidecar] spawning {} {}",
                node_bin.display(),
                script_path.display()
            );
            match file.try_clone() {
                Ok(err_file) => (Stdio::from(file), Stdio::from(err_file)),
                Err(_) => (Stdio::null(), Stdio::from(file)),
            }
        }
        None => (Stdio::null(), Stdio::null()),
    };

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script_path)
        .current_dir(&work_dir)
        .env("PORT", SIDECAR_PORT.to_string())
        .env("MAGICLIGHT_SIDECAR_AUTOSTART", "1")
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    match cmd.spawn() {
        Ok(child) => {
            if let Some(state) = app.try_state::<SidecarState>() {
                if let Ok(mut guard) = state.child.lock() {
                    *guard = Some(child);
                }
            }
        }
        Err(err) => {
            let msg = format!(
                "[MagicLight Sidecar] failed to start node {}: {}",
                script_path.display(),
                err
            );
            eprintln!("{}", msg);
            append_sidecar_log_error(app, &msg);
        }
    }
}

pub fn shutdown_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Ok(mut guard) = state.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}
