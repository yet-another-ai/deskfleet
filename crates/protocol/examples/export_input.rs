//! Generate the native viewer bindings from the same Buf descriptor as the browser.
use std::path::Path;

fn main() -> std::io::Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = root.join("crates/desktop-viewer/src/generated");
    std::fs::create_dir_all(&output)?;
    prost_build::Config::new()
        .out_dir(output)
        .file_descriptor_set_path(root.join("target/desktop-input.binpb"))
        .skip_protoc_run()
        .compile_protos(&[] as &[&str], &[] as &[&str])
}
