use std::{collections::HashMap, fs, path::Path, process::Command};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use deskfleet_windows_desktop::manifest::{ServiceManifest, sha256_file, verify_manifest};

#[test]
#[ignore = "run by Windows CI with the locked Node toolchain"]
fn verifies_a_manifest_signed_by_the_release_cli() {
    let signer =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/windows-service-signing.ts");
    let generated = Command::new("node")
        .arg(&signer)
        .args(["keygen", "ci"])
        .output()
        .unwrap();
    assert!(
        generated.status.success(),
        "Node keygen failed: {}",
        String::from_utf8_lossy(&generated.stderr)
    );
    let stdout = std::str::from_utf8(&generated.stdout).unwrap();
    let env: HashMap<_, _> = stdout
        .lines()
        .map(|line| line.split_once('=').unwrap())
        .collect();
    let (key_id, encoded) = env["DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS"]
        .split_once(':')
        .unwrap();
    let public_key = STANDARD.decode(encoded).unwrap();
    let trusted = [(key_id, public_key.as_slice())];

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("service.exe");
    let manifest_path = temp.path().join("manifest.json");
    fs::write(&binary, b"MZ-test-service").unwrap();
    let status = Command::new("node")
        .arg(signer)
        .arg("sign")
        .arg(&binary)
        .arg("1.2.3-rc.1")
        .arg(&manifest_path)
        .envs(&env)
        .status()
        .unwrap();
    assert!(status.success(), "Node sign exited with {status}");

    let mut manifest: ServiceManifest =
        serde_json::from_slice(&fs::read(manifest_path).unwrap()).unwrap();
    let (digest, size) = sha256_file(&binary).unwrap();
    verify_manifest(&manifest, &digest, size, &trusted).unwrap();

    fs::write(&binary, b"MZ-fake-service").unwrap();
    let (changed_digest, changed_size) = sha256_file(&binary).unwrap();
    assert!(verify_manifest(&manifest, &changed_digest, changed_size, &trusted).is_err());

    let mut signature = STANDARD.decode(&manifest.signature).unwrap();
    signature[0] ^= 1;
    manifest.signature = STANDARD.encode(signature);
    assert!(verify_manifest(&manifest, &digest, size, &trusted).is_err());
}
