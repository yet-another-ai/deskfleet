# Vendored PyroWave and minimal Granite subset

This directory contains a minimal upstream subset of
[Themaister/pyrowave](https://github.com/Themaister/pyrowave) and its required
[Themaister/Granite](https://github.com/Themaister/Granite) dependencies for
offline static compilation by `crates/pyrowave-sys`.

The local Vulkan and Metal encoders allocate their intermediate quantized
coefficient buffer for every coded 8×8 block. The upstream luma-sized estimate
can exhaust the buffer before rate control on high-detail 4:4:4 frames.

For CPU input, each Vulkan encoder frame context retains mapped upload
buffers across frames. Its transfer fence guards host writes until the previous
copy has finished, including when callers rotate between frame contexts.
For BGRA input converted by wgpu, the Vulkan encoder reads three shared R8
images. The Metal encoder can sample three R8 textures on the caller's Metal
command queue. The shared WGSL converter lives in `crates/pyrowave`.

The local Vulkan decoder extension in `deskfleet_decode_frame.inc` exports
three dedicated R8 image allocations for another Vulkan device on the same
physical adapter. On Windows it also imports R8 textures from a Direct3D 12
shared heap, matching the adapter LUID and intersecting Vulkan image and NT
handle memory types before allocation. Both paths release image ownership and
wait for the decode fence before the renderer samples the output.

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
