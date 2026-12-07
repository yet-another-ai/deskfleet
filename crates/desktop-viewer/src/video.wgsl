struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}

@vertex fn vertex(@builtin(vertex_index) index: u32) -> VertexOutput {
    let positions = array<vec2f, 3>(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    let p = positions[index];
    var out: VertexOutput;
    out.position = vec4f(p, 0., 1.);
    out.uv = vec2f((p.x + 1.) * 0.5, (1. - p.y) * 0.5);
    return out;
}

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
