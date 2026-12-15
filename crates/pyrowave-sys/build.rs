use std::env;
use std::path::{Path, PathBuf};

fn main() {
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let vendor_dir = manifest_dir
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .join("vendor")
        .join("pyrowave");

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", vendor_dir.display());

    match target_os.as_str() {
        "windows" | "linux" | "android" => {
            build_vulkan(&vendor_dir, &target_os, &target_arch, &target_env);
        }
        "macos" | "ios" => {
            build_metal(&vendor_dir);
        }
        _ => {
            // Unsupported targets compile with empty stub bindings.
        }
    }
}

fn build_vulkan(vendor_dir: &Path, target_os: &str, target_arch: &str, target_env: &str) {
    let granite = vendor_dir.join("Granite");
    let volk_dir = granite.join("third_party").join("volk");
    let vk_headers = granite
        .join("third_party")
        .join("khronos")
        .join("vulkan-headers")
        .join("include");

    let is_msvc = target_env == "msvc";

    // 1. Build volk (C99) statically.
    let mut volk = cc::Build::new();
    volk.file(volk_dir.join("volk.c"))
        .include(&volk_dir)
        .include(&vk_headers)
        .warnings(false);
    if target_os == "windows" {
        volk.define("VK_USE_PLATFORM_WIN32_KHR", None);
    }
    if !is_msvc {
        volk.flag("-std=c99").flag("-fvisibility=hidden");
    }
    volk.compile("pyrowave_volk");

    // 2. Build Granite minimal subset + PyroWave core + C API statically.
    let mut build = cc::Build::new();
    build
        .cpp(true)
        .warnings(false)
        .define("GRANITE_SHIPPING", "1")
        .define("PYROWAVE_PRECISION", "1")
        .include(vendor_dir)
        .include(vendor_dir.join("shaders"))
        .include(granite.join("application").join("global"))
        .include(granite.join("util"))
        .include(granite.join("math"))
        .include(granite.join("vulkan"))
        .include(granite.join("video"))
        .include(&volk_dir)
        .include(&vk_headers);

    if target_os == "windows" {
        build.define("VK_USE_PLATFORM_WIN32_KHR", None);
        build.define("NOMINMAX", None);
        build.define("WIN32_LEAN_AND_MEAN", None);
    } else if target_os == "android" || target_env == "ohos" {
        // Android and HarmonyOS app linker namespaces do not expose a system C++ runtime.
        // Link NDK's static libc++ into the single combined viewer library so
        // dlopen does not require an unbundled libc++_shared.so.
        build
            .cpp_link_stdlib("c++_static")
            .cpp_link_stdlib_static(true);
    }

    if is_msvc {
        build
            .flag("/std:c++14")
            .flag("/EHsc")
            .flag("/fp:precise")
            .define("_CRT_SECURE_NO_WARNINGS", None);
    } else {
        build
            .flag("-std=c++14")
            .flag("-fvisibility=hidden")
            .flag("-fno-strict-aliasing");
        if target_arch == "x86_64" || target_arch == "x86" {
            build.flag("-msse3");
        }
    }

    let granite_util_sources = [
        "logging.cpp",
        "aligned_alloc.cpp",
        "timer.cpp",
        "thread_id.cpp",
        "string_helpers.cpp",
        "timeline_trace_file.cpp",
        "thread_name.cpp",
        "thread_priority.cpp",
        "cli_parser.cpp",
        "dynamic_library.cpp",
        "message_queue.cpp",
        "arena_allocator.cpp",
        "environment.cpp",
        "slab_allocator.cpp",
    ];
    for file in granite_util_sources {
        build.file(granite.join("util").join(file));
    }

    let granite_math_sources = [
        "math.cpp",
        "frustum.cpp",
        "aabb.cpp",
        "interpolation.cpp",
        "muglm/muglm.cpp",
        "transforms.cpp",
    ];
    for file in granite_math_sources {
        build.file(granite.join("math").join(file));
    }

    let granite_vulkan_sources = [
        "context.cpp",
        "device.cpp",
        "wsi.cpp",
        "wsi_pacer.cpp",
        "buffer_pool.cpp",
        "image.cpp",
        "cookie.cpp",
        "sampler.cpp",
        "command_pool.cpp",
        "fence_manager.cpp",
        "descriptor_set.cpp",
        "semaphore_manager.cpp",
        "command_buffer.cpp",
        "shader.cpp",
        "render_pass.cpp",
        "buffer.cpp",
        "rtas.cpp",
        "indirect_layout.cpp",
        "pipeline_cache.cpp",
        "semaphore.cpp",
        "memory_allocator.cpp",
        "fence.cpp",
        "event_manager.cpp",
        "breadcrumbs.cpp",
        "pipeline_event.cpp",
        "query_pool.cpp",
        "texture/texture_format.cpp",
    ];
    for file in granite_vulkan_sources {
        build.file(granite.join("vulkan").join(file));
    }

    build.file(granite.join("video").join("scaler.cpp"));

    let pyrowave_sources = [
        "pyrowave_common.cpp",
        "pyrowave_encoder.cpp",
        "pyrowave_decoder.cpp",
        "pyrowave_c.cpp",
    ];
    for file in pyrowave_sources {
        build.file(vendor_dir.join(file));
    }

    build.compile("pyrowave_vulkan");

    if target_os == "windows" {
        println!("cargo:rustc-link-lib=user32");
    } else if target_env == "ohos" {
        println!("cargo:rustc-link-lib=static:-bundle=c++abi");
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=m");
    } else if target_os == "linux" {
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=m");
    } else if target_os == "android" {
        println!("cargo:rustc-link-lib=static:-bundle=c++abi");
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=log");
        println!("cargo:rustc-link-lib=m");
    }
}

fn build_metal(vendor_dir: &Path) {
    let metal_dir = vendor_dir.join("metal");

    // 1. Plain C++ bitstream parser/packer.
    let mut cpp = cc::Build::new();
    cpp.cpp(true)
        .warnings(false)
        .flag("-std=c++14")
        .flag("-fvisibility=hidden")
        .include(&metal_dir)
        .file(metal_dir.join("pyrowave_bitstream.cpp"));
    cpp.compile("pyrowave_metal_bitstream");

    // 2. Upstream Objective-C++ Metal backend.
    let mut objcpp = cc::Build::new();
    objcpp
        .cpp(true)
        .warnings(false)
        .flag("-std=c++14")
        .flag("-fobjc-arc")
        .flag("-fvisibility=hidden")
        .include(&metal_dir)
        .include(metal_dir.join("shaders"))
        .file(metal_dir.join("pyrowave_common.mm"))
        .file(metal_dir.join("pyrowave_encoder.mm"))
        .file(metal_dir.join("pyrowave_decoder.mm"));
    objcpp.compile("pyrowave_metal");

    println!("cargo:rustc-link-lib=framework=Metal");
    println!("cargo:rustc-link-lib=framework=IOSurface");
    println!("cargo:rustc-link-lib=framework=Foundation");
}
