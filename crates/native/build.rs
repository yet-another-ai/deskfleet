fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=src/askpass_windows.rs");
        let output =
            std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("askpass.exe");
        let mut rustc = std::process::Command::new(std::env::var_os("RUSTC").unwrap());
        if let Some(linker) = std::env::var_os("RUSTC_LINKER") {
            rustc
                .arg("-C")
                .arg(format!("linker={}", linker.to_string_lossy()));
        }
        let status = rustc
            .args(["--edition=2024", "-C", "opt-level=s", "--target"])
            .arg(std::env::var_os("TARGET").unwrap())
            .arg("src/askpass_windows.rs")
            .arg("-o")
            .arg(output)
            .status()
            .expect("build Windows askpass launcher");
        assert!(status.success(), "Windows askpass launcher build failed");
    }
    println!("cargo:rerun-if-changed=src/speech/macos.m");
    println!("cargo:rerun-if-changed=src/network_cost/macos.m");
    println!("cargo:rerun-if-changed=src/notification_permissions/macos.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/speech/macos.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("deskfleet_speech");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=Speech");
        cc::Build::new()
            .file("src/network_cost/macos.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("deskfleet_network_cost");
        println!("cargo:rustc-link-lib=framework=Network");
        cc::Build::new()
            .file("src/notification_permissions/macos.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("deskfleet_notification_permissions");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
    }
}
