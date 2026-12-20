use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn convert_placeholders(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    let mut prev = '\0';
    for ch in input.chars() {
        if ch == '{' && prev != '%' {
            out.push('%');
        }
        out.push(ch);
        prev = ch;
    }
    out
}

fn load_desktop_locale(path: &Path) -> BTreeMap<String, String> {
    println!("cargo:rerun-if-changed={}", path.display());
    let raw = std::fs::read_to_string(path).expect("read locale JSON");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("parse locale JSON");
    let map = parsed["desktop"].as_object().expect("desktop locale map");
    map.iter()
        .filter_map(|(k, v)| Some((k.clone(), convert_placeholders(v.as_str()?))))
        .collect()
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));

    let locales_dir = manifest_dir.join("../../packages/components/locales");
    let locales = serde_json::json!({
        "en": load_desktop_locale(&locales_dir.join("en-US.json")),
        "zh": load_desktop_locale(&locales_dir.join("zh-cmn-Hans-CN.json")),
        "ja": load_desktop_locale(&locales_dir.join("ja-JP.json")),
    });
    std::fs::write(
        out_dir.join("desktop_locales.json"),
        serde_json::to_string(&locales).expect("serialize desktop locales"),
    )
    .expect("write desktop_locales.json");

    let entry = manifest_dir.join("ui/entry.tsx");
    println!("cargo:rerun-if-changed={}", entry.display());
    let options = nsh_bundler::BundleOptions {
        entry,
        minify: false,
        development: false,
        split: false,
        ui_sets: vec![nsh_base::registry().into()],
        validate_output: true,
        ..Default::default()
    };
    let bundled = nsh_bundler::bundle(&options).unwrap_or_else(|err| {
        panic!("failed to bundle NSH TSX viewer controls:\n{}", err.plain);
    });
    for watch_file in &bundled.watch_files {
        println!("cargo:rerun-if-changed={}", watch_file.display());
    }
    std::fs::write(out_dir.join("controls.js"), bundled.code).expect("write controls.js");

    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("ohos") {
        println!("cargo:rustc-env=NAPI_BUILD_TARGET_NAME=nsh_platform_harmonyos");
        napi_build_ohos::setup();
        println!("cargo:rustc-link-lib=EGL");
    }
}
