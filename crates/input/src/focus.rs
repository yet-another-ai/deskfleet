//! Remote host text-input focus classification shared across platform detectors.

use serde::{Deserialize, Serialize};

/// Whether a remote text input currently owns keyboard focus.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct TextInputFocus {
    pub focused: bool,
    #[serde(default)]
    pub secure: bool,
    /// True when the user explicitly clicked inside an already-focused input.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub activated: bool,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
pub(crate) struct MacOsElementInfo<'a> {
    pub(crate) role: Option<&'a str>,
    pub(crate) subrole: Option<&'a str>,
    pub(crate) enabled: Option<bool>,
    pub(crate) value_settable: Option<bool>,
    pub(crate) editable: Option<bool>,
    pub(crate) has_insertion_point: bool,
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn classify_macos_element(info: MacOsElementInfo<'_>) -> TextInputFocus {
    if info.enabled == Some(false) {
        return TextInputFocus::default();
    }
    let secure = matches!(info.subrole, Some("AXSecureTextField"))
        || matches!(info.role, Some("AXSecureTextField"));
    if secure {
        return TextInputFocus {
            focused: true,
            secure: true,
            activated: false,
        };
    }
    let focused = match info.role {
        Some("AXTextField" | "AXSearchField" | "AXComboBox") => {
            info.value_settable != Some(false) || info.editable == Some(true)
        }
        Some("AXTextArea") => {
            info.value_settable == Some(true)
                || info.editable == Some(true)
                || info.has_insertion_point
        }
        Some("AXWebArea" | "AXGroup") => info.editable == Some(true),
        _ => false,
    };
    TextInputFocus {
        focused,
        secure: false,
        activated: false,
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn classify_windows_focus(
    class_name: Option<&str>,
    window_style: u32,
    has_caret: bool,
) -> TextInputFocus {
    const ES_PASSWORD: u32 = 0x0020;
    const ES_READONLY: u32 = 0x0800;

    if let Some(name) = class_name {
        let lower = name.to_ascii_lowercase();
        if lower == "edit" || lower.contains("richedit") {
            if window_style & ES_READONLY != 0 {
                return TextInputFocus::default();
            }
            return TextInputFocus {
                focused: true,
                secure: window_style & ES_PASSWORD != 0,
                activated: false,
            };
        }
    }
    TextInputFocus {
        focused: has_caret,
        secure: false,
        activated: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_classifies_by_accessibility_capabilities() {
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                subrole: Some("AXSecureTextField"),
                enabled: Some(true),
                value_settable: Some(false),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                subrole: Some("AXSecureTextField"),
                enabled: Some(false),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Read-only AXTextArea without an insertion point does not trigger.
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(false),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Editable AXTextArea or one exposing an active insertion point triggers.
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(false),
                has_insertion_point: true,
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXWebArea"),
                enabled: Some(true),
                editable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXButton"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
    }

    #[test]
    fn windows_classifies_by_edit_control_and_caret() {
        assert_eq!(
            classify_windows_focus(Some("Edit"), 0, false),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("RICHEDIT50W"), 0x0020, true),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("Edit"), 0x0800, true),
            TextInputFocus::default()
        );
        assert_eq!(
            classify_windows_focus(Some("Chrome_RenderWidgetHostHWND"), 0, true),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("Chrome_RenderWidgetHostHWND"), 0, false),
            TextInputFocus::default()
        );
    }
}
