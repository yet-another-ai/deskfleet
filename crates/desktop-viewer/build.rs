fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("ohos") {
        println!("cargo:rustc-env=NAPI_BUILD_TARGET_NAME=nsh_platform_harmonyos");
        napi_build_ohos::setup();
        println!("cargo:rustc-link-lib=EGL");
    }
}
