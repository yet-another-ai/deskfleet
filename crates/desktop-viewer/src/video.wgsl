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

// Full-range BT.709 as produced by the encoder. A single set of normalized
// coordinates samples either full-resolution or subsampled chroma planes.
@group(0) @binding(2) var cb_plane: texture_2d<f32>;
@group(0) @binding(3) var cr_plane: texture_2d<f32>;

fn sample_yuv(uv: vec2f) -> vec3f {
    let y = textureSample(picture, picture_sampler, uv).r;
    let cb = textureSample(cb_plane, picture_sampler, uv).r - 128. / 255.;
    let cr = textureSample(cr_plane, picture_sampler, uv).r - 128. / 255.;
    return clamp(vec3f(y + 1.5748 * cr, y - 0.187324 * cb - 0.468124 * cr, y + 1.8556 * cb), vec3f(0.), vec3f(1.));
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
