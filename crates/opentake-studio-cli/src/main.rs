use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use opentake_domain::{
    Clip, ClipType, MediaManifestEntry, MediaSource, TextStyle, Track,
};
use opentake_project::{export_fcpxml, export_xmeml, Project};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

fn default_fps() -> i32 {
    25
}
fn default_width() -> i32 {
    1080
}
fn default_height() -> i32 {
    1920
}

#[derive(Debug, Deserialize)]
struct TakeSpec {
    #[allow(dead_code)]
    id: String,
    path: String,
    duration_sec: f64,
    #[serde(default)]
    trim_in_sec: f64,
    #[serde(default)]
    trim_out_sec: Option<f64>,
    #[serde(default)]
    width: Option<i32>,
    #[serde(default)]
    height: Option<i32>,
    #[serde(default)]
    has_audio: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct GroupSpec {
    gid: String,
    label: String,
    main_take: TakeSpec,
    #[serde(default)]
    standby_takes: Vec<TakeSpec>,
}

#[derive(Debug, Deserialize)]
struct TimelineSpec {
    #[serde(default = "default_fps")]
    fps: i32,
    #[serde(default = "default_width")]
    width: i32,
    #[serde(default = "default_height")]
    height: i32,
    groups: Vec<GroupSpec>,
}

#[derive(Debug, Serialize)]
struct BuildResult {
    ok: bool,
    bundle: String,
    total_frames: i32,
    clips: usize,
}

#[derive(Debug, Serialize)]
struct ExportResult {
    ok: bool,
    output: String,
    format: String,
    bytes: usize,
}

fn ensure_asset(
    proj: &mut Project,
    path_map: &mut HashMap<String, String>,
    take: &TakeSpec,
    fps: i32,
    default_w: i32,
    default_h: i32,
) -> String {
    let key = take.path.replace('\\', "/");
    if let Some(existing_id) = path_map.get(&key) {
        return existing_id.clone();
    }
    let id = Uuid::new_v4().to_string();
    let file_name = Path::new(&take.path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("{}.mp4", id));
    let entry = MediaManifestEntry {
        id: id.clone(),
        name: file_name,
        kind: ClipType::Video,
        source: MediaSource::External {
            absolute_path: take.path.clone(),
        },
        duration: take.duration_sec.max(0.1),
        generation_input: None,
        source_width: Some(take.width.unwrap_or(default_w)),
        source_height: Some(take.height.unwrap_or(default_h)),
        source_fps: Some(fps as f64),
        has_audio: Some(take.has_audio.unwrap_or(true)),
        color: None,
        proxy: None,
        folder_id: None,
        cached_remote_url: None,
        cached_remote_url_expires_at: None,
    };
    proj.manifest.entries.push(entry);
    path_map.insert(key, id.clone());
    id
}

fn compute_clip_frames(take: &TakeSpec, fps: i32) -> (i32, i32, i32) {
    let total_src = ((take.duration_sec.max(0.1)) * fps as f64).round() as i32;
    let total_src = total_src.max(1);
    let trim_start = ((take.trim_in_sec.max(0.0)) * fps as f64).round() as i32;
    let trim_start = trim_start.min(total_src - 1);
    let trim_end = match take.trim_out_sec {
        Some(out_sec) if out_sec > take.trim_in_sec => {
            let out_frame = (out_sec * fps as f64).round() as i32;
            (total_src - out_frame).max(0)
        }
        _ => 0,
    };
    let dur = (total_src - trim_start - trim_end).max(1);
    (dur, trim_start, trim_end)
}

fn build_timeline_from_spec(spec: &TimelineSpec, output_bundle: &Path) -> Result<BuildResult, String> {
    let fps = spec.fps.max(1);
    let width = spec.width.max(16);
    let height = spec.height.max(16);

    let mut proj = Project::new(output_bundle);
    proj.timeline.fps = fps;
    proj.timeline.width = width;
    proj.timeline.height = height;
    proj.timeline.settings_configured = true;

    let mut path_map: HashMap<String, String> = HashMap::new();
    let mut track_v1 = Track::new("track-v1", ClipType::Video);
    let max_standby = spec
        .groups
        .iter()
        .map(|g| g.standby_takes.len())
        .max()
        .unwrap_or(0);
    let mut standby_tracks: Vec<Track> = (0..max_standby)
        .map(|i| {
            let mut t = Track::new(format!("track-v{}", i + 2), ClipType::Video);
            t.muted = true;
            t
        })
        .collect();
    let mut track_t1 = Track::new("track-t1", ClipType::Text);

    let mut cursor_frame: i32 = 0;
    let mut total_clips: usize = 0;

    for group in &spec.groups {
        let main_asset_id = ensure_asset(
            &mut proj,
            &mut path_map,
            &group.main_take,
            fps,
            width,
            height,
        );
        let (dur_frames, trim_start, trim_end) = compute_clip_frames(&group.main_take, fps);
        let mut main_clip = Clip::new(
            format!("clip-{}-main", group.gid),
            main_asset_id,
            cursor_frame,
            dur_frames,
        );
        main_clip.trim_start_frame = trim_start;
        main_clip.trim_end_frame = trim_end;
        track_v1.clips.push(main_clip);
        total_clips += 1;

        for (idx, st) in group.standby_takes.iter().enumerate() {
            let st_asset_id = ensure_asset(&mut proj, &mut path_map, st, fps, width, height);
            let (st_dur, st_trim_in, st_trim_out) = compute_clip_frames(st, fps);
            let mut st_clip = Clip::new(
                format!("clip-{}-standby-{}", group.gid, idx + 1),
                st_asset_id,
                cursor_frame,
                st_dur,
            );
            st_clip.trim_start_frame = st_trim_in;
            st_clip.trim_end_frame = st_trim_out;
            st_clip.volume = 0.0;
            standby_tracks[idx].clips.push(st_clip);
            total_clips += 1;
        }

        if !group.label.trim().is_empty() {
            let mut txt_clip = Clip::new(
                format!("clip-{}-label", group.gid),
                "",
                cursor_frame,
                dur_frames,
            );
            txt_clip.media_type = ClipType::Text;
            txt_clip.source_clip_type = ClipType::Text;
            txt_clip.text_content = Some(group.label.clone());
            txt_clip.text_style = Some(TextStyle::default());
            track_t1.clips.push(txt_clip);
            total_clips += 1;
        }

        cursor_frame += dur_frames;
    }

    proj.timeline.tracks.push(track_v1);
    for t in standby_tracks {
        if !t.clips.is_empty() {
            proj.timeline.tracks.push(t);
        }
    }
    if !track_t1.clips.is_empty() {
        proj.timeline.tracks.push(track_t1);
    }

    proj.save().map_err(|e| format!("Failed to save project bundle: {e}"))?;

    Ok(BuildResult {
        ok: true,
        bundle: output_bundle.to_string_lossy().to_string(),
        total_frames: cursor_frame,
        clips: total_clips,
    })
}

fn export_bundle(bundle: &Path, format: &str, output: &Path) -> Result<ExportResult, String> {
    let proj = Project::open(bundle).map_err(|e| format!("Failed to open project bundle: {e}"))?;
    let content = match format.to_lowercase().as_str() {
        "fcpxml" => export_fcpxml(&proj.timeline, &proj.manifest, Some(bundle)),
        "xmeml" | "xml" => export_xmeml(&proj.timeline, &proj.manifest, Some(bundle)),
        other => return Err(format!("Unsupported export format: {other}")),
    };
    if let Some(parent) = output.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create output dir: {e}"))?;
        }
    }
    fs::write(output, content.as_bytes()).map_err(|e| format!("Failed to write export file: {e}"))?;
    Ok(ExportResult {
        ok: true,
        output: output.to_string_lossy().to_string(),
        format: format.to_lowercase(),
        bytes: content.len(),
    })
}

fn parse_arg<'a>(args: &'a [String], flag: &str) -> Result<&'a str, String> {
    let idx = args
        .iter()
        .position(|a| a == flag)
        .ok_or_else(|| format!("Missing required flag {flag}"))?;
    args.get(idx + 1)
        .map(String::as_str)
        .ok_or_else(|| format!("Flag {flag} requires a value"))
}

fn run(args: &[String]) -> Result<String, String> {
    if args.len() < 2 {
        return Err("Usage: opentake-studio-cli <build-timeline|export> ...".into());
    }
    match args[1].as_str() {
        "build-timeline" => {
            let input_path = PathBuf::from(parse_arg(args, "--input")?);
            let output_path = PathBuf::from(parse_arg(args, "--output")?);
            let raw = fs::read_to_string(&input_path)
                .map_err(|e| format!("Failed to read {}: {e}", input_path.display()))?;
            let spec: TimelineSpec = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid timeline spec JSON: {e}"))?;
            let res = build_timeline_from_spec(&spec, &output_path)?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        "export" => {
            let bundle_path = PathBuf::from(parse_arg(args, "--bundle")?);
            let format = parse_arg(args, "--format")?;
            let output_path = PathBuf::from(parse_arg(args, "--output")?);
            let res = export_bundle(&bundle_path, format, &output_path)?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        cmd => Err(format!("Unknown subcommand: {cmd}")),
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    match run(&args) {
        Ok(json_out) => println!("{json_out}"),
        Err(err) => {
            eprintln!("{{\"ok\":false,\"error\":{}}}", serde_json::to_string(&err).unwrap_or_else(|_| "\"unknown\"".into()));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_reopen_and_export_fcpxml_and_xmeml() {
        let tmp = env::temp_dir().join(format!("opentake_studio_cli_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();

        let media1 = tmp.join("take1.mp4");
        let media2 = tmp.join("take2.mp4");
        fs::write(&media1, b"fake-mp4-1").unwrap();
        fs::write(&media2, b"fake-mp4-2").unwrap();

        let spec = TimelineSpec {
            fps: 25,
            width: 1080,
            height: 1920,
            groups: vec![
                GroupSpec {
                    gid: "G1".into(),
                    label: "G1｜镜1-3｜开场冲突".into(),
                    main_take: TakeSpec {
                        id: "t1".into(),
                        path: media1.to_string_lossy().to_string(),
                        duration_sec: 10.0,
                        trim_in_sec: 0.0,
                        trim_out_sec: Some(8.0),
                        width: Some(1080),
                        height: Some(1920),
                        has_audio: Some(true),
                    },
                    standby_takes: vec![TakeSpec {
                        id: "t2".into(),
                        path: media2.to_string_lossy().to_string(),
                        duration_sec: 10.0,
                        trim_in_sec: 0.0,
                        trim_out_sec: None,
                        width: Some(1080),
                        height: Some(1920),
                        has_audio: Some(true),
                    }],
                },
            ],
        };

        let bundle = tmp.join("EP01.opentake");
        let res = build_timeline_from_spec(&spec, &bundle).expect("build failed");
        assert!(res.ok);
        assert_eq!(res.total_frames, 200); // 8.0s * 25fps
        assert_eq!(res.clips, 3); // V1 + V2 + T1

        // Reopen with official Project::open to verify schema compatibility
        let opened = Project::open(&bundle).expect("reopen failed");
        assert_eq!(opened.timeline.fps, 25);
        assert_eq!(opened.timeline.tracks.len(), 3);
        assert_eq!(opened.timeline.tracks[0].clips[0].trim_end_frame, 50);

        let fcpxml_path = tmp.join("out.fcpxml");
        let r1 = export_bundle(&bundle, "fcpxml", &fcpxml_path).expect("fcpxml export failed");
        assert!(r1.bytes > 100);
        let fcpxml_str = fs::read_to_string(&fcpxml_path).unwrap();
        assert!(fcpxml_str.contains("<fcpxml version=\"1.10\">"));
        assert!(fcpxml_str.contains("G1｜镜1-3｜开场冲突"));

        let xmeml_path = tmp.join("out.xml");
        let r2 = export_bundle(&bundle, "xmeml", &xmeml_path).expect("xmeml export failed");
        assert!(r2.bytes > 100);
        let xmeml_str = fs::read_to_string(&xmeml_path).unwrap();
        assert!(xmeml_str.contains("<xmeml"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
