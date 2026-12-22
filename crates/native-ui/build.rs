use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let entry = manifest_dir.join("ui/entry.tsx");
    println!("cargo:rerun-if-changed={}", entry.display());
    let bundled = nsh_bundler::bundle(&nsh_bundler::BundleOptions {
        entry,
        minify: false,
        development: false,
        split: false,
        ui_sets: vec![nsh_base::registry().into()],
        validate_output: true,
        ..Default::default()
    })
    .unwrap_or_else(|err| panic!("failed to bundle NSH TSX exit prompt:\n{}", err.plain));
    for watch_file in &bundled.watch_files {
        println!("cargo:rerun-if-changed={}", watch_file.display());
    }
    std::fs::write(out_dir.join("exit_prompt.js"), bundled.code).expect("write exit_prompt.js");
}
