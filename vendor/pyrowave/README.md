# Vendored PyroWave and minimal Granite subset

This directory contains a minimal, unmodified upstream subset of
[Themaister/pyrowave](https://github.com/Themaister/pyrowave) and its required
[Themaister/Granite](https://github.com/Themaister/Granite) dependencies for
offline static compilation by `crates/pyrowave-sys`.

## Pinned upstream revisions

| Repository | Commit | License |
| --- | --- | --- |
| `https://github.com/Themaister/pyrowave` | `a32b05e03d70826b19d4d11ff74fe166ed74371b` | MIT |
| `https://github.com/Themaister/Granite` | `53090429539bf3404250d18fe58db971f0907c04` | MIT |
| `https://github.com/zeux/volk` | `47cddf7ed97b94118a08aacb548a411188e016cc` | MIT |
| `https://github.com/KhronosGroup/Vulkan-Headers` | `6802bb4733b63ed5efd3adb308a6c885ef180ea1` | Apache-2.0 OR MIT |

## Included components

- **Vulkan backend** (`windows`, `linux`, `android`):
  - `pyrowave.h`, `pyrowave_config.hpp`, `pyrowave_common.*`,
    `pyrowave_encoder.*`, `pyrowave_decoder.*`, `pyrowave_c.cpp`
  - Precompiled SPIR-V shaders: `shaders/slangmosh.hpp`,
    `shaders/slangmosh_scaler.hpp`
  - Minimal `Granite/` subset: `application/global/global_managers_interface.hpp`,
    `util/`, `math/`, `vulkan/` core (without WSI DXGI, RenderDoc, Fossilize,
    shader manager, or post-mortem), `video/scaler.*`, `third_party/volk/`, and
    C headers from `third_party/khronos/vulkan-headers/include/` (C++
    Vulkan-Hpp wrappers omitted).
- **Metal backend** (`macos`, `ios`):
  - `metal/pyrowave_metal.h`, `metal/pyrowave_common.*`,
    `metal/pyrowave_encoder.mm`, `metal/pyrowave_decoder.mm`,
    `metal/pyrowave_bitstream.*`
  - Precompiled MSL shaders: `metal/shaders/pyrowave_msl.h`
