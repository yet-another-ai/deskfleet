@group(0) @binding(0) var bgra: texture_2d<f32>;

@vertex
fn fullscreen(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let vertices = array(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    return vec4(vertices[index], 0.0, 1.0);
}

struct Planes {
    @location(0) y: f32,
    @location(1) cb: f32,
    @location(2) cr: f32,
}

@fragment
fn convert(@builtin(position) position: vec4<f32>) -> Planes {
    // Bgra8Unorm loads logical RGB without applying the sRGB transfer function.
    // Use color.rs's BT.709 fixed-point transform and full-range chroma midpoint.
    let rgb = vec3<i32>(round(textureLoad(bgra, vec2<i32>(position.xy), 0).rgb * 255.0));
    let scaled = vec3(
        dot(rgb, vec3(13933, 46871, 4732)),
        dot(rgb, vec3(-7509, -25259, 32768)),
        dot(rgb, vec3(32768, -29763, -3005)),
    );
    let rounded = ((scaled + vec3(32768)) >> vec3(16u)) + vec3(0, 128, 128);
    let codes = vec3<f32>(clamp(rounded, vec3(0), vec3(255))) / 255.0;
    return Planes(codes.x, codes.y, codes.z);
}
