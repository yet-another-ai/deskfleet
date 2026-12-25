use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() != Ok("wasm32") {
        return;
    }

    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let ui_dir = manifest_dir.join("../desktop-viewer/ui");

    for file in ["entry.tsx", "nsh.json", "theme.json"] {
        println!("cargo:rerun-if-changed={}", ui_dir.join(file).display());
    }

    let options = nsh_bundler::BundleOptions {
        entry: ui_dir.join("entry.tsx"),
        minify: false,
        development: false,
        split: false,
        ui_sets: vec![nsh_base::registry().into()],
        validate_output: true,
        ..Default::default()
    };
    let bundled = nsh_bundler::bundle(&options).unwrap_or_else(|err| {
        panic!(
            "failed to bundle NSH TSX viewer controls for component stories:\n{}",
            err.plain
        );
    });
    for watch_file in &bundled.watch_files {
        println!("cargo:rerun-if-changed={}", watch_file.display());
    }
    std::fs::write(out_dir.join("controls.js"), bundled.code).expect("write controls.js");
}
