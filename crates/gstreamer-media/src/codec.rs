/// Encoded formats accepted by the existing desktop transport.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Codec {
    H264,
    H265,
    Av1,
}

impl Codec {
    pub const ALL: [Self; 3] = [Self::H264, Self::H265, Self::Av1];

    // Try hardware first. VA registers the normal or low-power factory according
    // to driver support.
    pub(crate) fn factories(self) -> &'static [&'static str] {
        match self {
            Self::H264 => &[
                "nvh264enc",
                "nvautogpuh264enc",
                "vah264enc",
                "vah264lpenc",
                "x264enc",
            ],
            Self::H265 => &["nvh265enc", "nvautogpuh265enc", "vah265enc", "vah265lpenc"],
            Self::Av1 => &["nvav1enc", "nvautogpuav1enc", "vaav1enc", "vaav1lpenc"],
        }
    }

    pub(crate) fn parser(self) -> &'static str {
        match self {
            Self::H264 => "h264parse",
            Self::H265 => "h265parse",
            Self::Av1 => "av1parse",
        }
    }

    pub(crate) fn media_type(self) -> &'static str {
        match self {
            Self::H264 => "video/x-h264",
            Self::H265 => "video/x-h265",
            Self::Av1 => "video/x-av1",
        }
    }

    pub(crate) fn output_caps(self) -> &'static str {
        match self {
            Self::H264 => "video/x-h264,stream-format=byte-stream,alignment=au",
            Self::H265 => "video/x-h265,stream-format=byte-stream,alignment=au",
            Self::Av1 => "video/x-av1,stream-format=obu-stream,alignment=tu",
        }
    }

    pub(crate) fn accepts_profile(self, profile: &str) -> bool {
        match self {
            Self::H264 => matches!(profile, "constrained-baseline" | "main" | "high"),
            Self::H265 | Self::Av1 => profile == "main",
        }
    }
}

pub(crate) fn has_encoder(codec: Codec, has_factory: impl Fn(&str) -> bool) -> bool {
    if !["appsrc", "appsink", codec.parser()]
        .into_iter()
        .all(&has_factory)
    {
        return false;
    }
    let cpu_conversion = has_factory("videoconvert");
    codec.factories().iter().any(|name| {
        let gpu_conversion = cfg!(target_os = "linux")
            && (name.starts_with("nv") || (name.starts_with("va") && has_factory("vapostproc")));
        has_factory(name) && (cpu_conversion || gpu_conversion)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codec_requires_its_parser_and_hardware_factory() {
        let installed = [
            "appsrc",
            "appsink",
            "videoconvert",
            "av1parse",
            "vaav1lpenc",
        ];
        let available = |name: &str| installed.contains(&name);
        assert!(has_encoder(Codec::Av1, available));
        assert!(!has_encoder(Codec::H264, available));
        assert!(!has_encoder(Codec::H265, available));
        assert!(!has_encoder(Codec::Av1, |name| name != "av1parse" && available(name)));
        assert!(!has_encoder(Codec::Av1, |name| name != "vaav1lpenc" && available(name)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn hardware_input_does_not_require_software_color_conversion() {
        let installed = ["appsrc", "appsink", "h264parse"];
        for factory in ["nvh264enc", "vah264lpenc", "x264enc"] {
            let available = |name: &str| installed.contains(&name) || name == factory;
            assert_eq!(has_encoder(Codec::H264, available), factory == "nvh264enc");
            assert_eq!(
                has_encoder(Codec::H264, |name| available(name) || name == "vapostproc"),
                factory != "x264enc"
            );
        }
    }

    #[test]
    fn x264_advertises_only_h264_and_requires_the_h264_parser() {
        let installed = [
            "appsrc",
            "appsink",
            "videoconvert",
            "h264parse",
            "h265parse",
            "av1parse",
            "x264enc",
            "x265enc",
            "av1enc",
            "rav1enc",
            "svtav1enc",
        ];
        let available = |name: &str| installed.contains(&name);
        assert!(has_encoder(Codec::H264, available));
        assert!(!has_encoder(Codec::H264, |name| name != "h264parse" && available(name)));
        assert!(!has_encoder(Codec::H265, available));
        assert!(!has_encoder(Codec::Av1, available));
        assert_eq!(Codec::H264.factories().last(), Some(&"x264enc"));
    }
}
