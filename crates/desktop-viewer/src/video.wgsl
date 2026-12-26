struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}

fn rotated_vertex(index: u32, quarter_turns: u32) -> VertexOutput {
    let positions = array<vec2f, 3>(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    let p = positions[index];
    let dx = (p.x + 1.) * 0.5;
    let dy = (1. - p.y) * 0.5;
    let uvs = array<vec2f, 4>(
        vec2f(dx, dy),
        vec2f(dy, 1. - dx),
        vec2f(1. - dx, 1. - dy),
        vec2f(1. - dy, dx),
    );
    return VertexOutput(vec4f(p, 0., 1.), uvs[quarter_turns]);
}

@vertex fn vertex(@builtin(vertex_index) index: u32) -> VertexOutput { return rotated_vertex(index, 0u); }
@vertex fn vertex_90(@builtin(vertex_index) index: u32) -> VertexOutput { return rotated_vertex(index, 1u); }
@vertex fn vertex_180(@builtin(vertex_index) index: u32) -> VertexOutput { return rotated_vertex(index, 2u); }
@vertex fn vertex_270(@builtin(vertex_index) index: u32) -> VertexOutput { return rotated_vertex(index, 3u); }

@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var picture_sampler: sampler;

@fragment fn fragment(in: VertexOutput) -> @location(0) vec4f {
    return textureSample(picture, picture_sampler, in.uv);
}

// Planar inputs use the red channels of two R8 textures. Interleaved
// inputs bind the same RG8 texture twice and select UV or VU below.
@group(0) @binding(2) var cb_plane: texture_2d<f32>;
@group(0) @binding(3) var cr_plane: texture_2d<f32>;
struct Conversion {
    // Luma scale, black level, interleaved flag, VU flag.
    levels: vec4f,
    // Cr to red, Cb and Cr to green (negated below), Cb to blue.
    coefficients: vec4f,
}
@group(0) @binding(4) var<uniform> conversion: Conversion;

fn sample_yuv(uv: vec2f) -> vec3f {
    let levels = conversion.levels;
    let y = (textureSample(picture, picture_sampler, uv).r - levels.y) * levels.x;
    let pair = textureSample(cb_plane, picture_sampler, uv).rg;
    var chroma = pair;
    if levels.z == 0. {
        chroma.y = textureSample(cr_plane, picture_sampler, uv).r;
    } else if levels.w != 0. {
        chroma = pair.gr;
    }
    let cb = chroma.x - 128. / 255.;
    let cr = chroma.y - 128. / 255.;
    let k = conversion.coefficients;
    return clamp(vec3f(y + k.x * cr, y - k.y * cb - k.z * cr, y + k.w * cb), vec3f(0.), vec3f(1.));
}

@fragment fn fragment_yuv_unorm(in: VertexOutput) -> @location(0) vec4f {
    return vec4f(sample_yuv(in.uv), 1.);
}

@fragment fn fragment_yuv(in: VertexOutput) -> @location(0) vec4f {
    let rgb = sample_yuv(in.uv);
    // An sRGB attachment applies its transfer function after the shader.
    let linear = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
    return vec4f(linear, 1.);
}
