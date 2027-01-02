//! Pure NSH dialog and sheet presentation rules shared with host-side unit tests.

use nsh_core::{Color, DialogButton, DialogButtonStyle, color::Hsla};

/// Resolved ARGB theme colors for a custom-themed system alert or action sheet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DialogThemeColors {
    pub(crate) surface: Option<u32>,
    pub(crate) title: Option<u32>,
    pub(crate) message: Option<u32>,
    pub(crate) button: Option<u32>,
    pub(crate) destructive: Option<u32>,
}

/// The action Return/Enter chooses in an alert: the last `"default"` action
/// (`nsh_core::dialog_default_button`), never cancel or destructive.
pub(crate) fn default_button_index(buttons: &[DialogButton]) -> Option<usize> {
    nsh_core::dialog_default_button(buttons)
}

/// The button that receives initial keyboard focus in an alert without a text
/// field: the last `"default"` button, else the last `"cancel"` button, never
/// a `"destructive"` button.
pub(crate) fn initial_focus_button_index(buttons: &[DialogButton]) -> Option<usize> {
    default_button_index(buttons).or_else(|| {
        buttons
            .iter()
            .rposition(|button| button.style == DialogButtonStyle::Cancel)
    })
}

fn hsla_to_argb(hsla: Hsla) -> u32 {
    Color::from(hsla).0.rotate_right(8)
}

fn pick_token_hsla(tokens: &nsh_core::element::Tokens, names: &[&str], dark: bool) -> Option<Hsla> {
    names
        .iter()
        .find_map(|name| tokens.color(name))
        .map(|value| if dark { value.dark } else { value.light })
}

/// Resolves NSH dialog colors from the app's design tokens when the app has
/// customized its theme. Apps using the default NSH theme return `None` so
/// HarmonyOS keeps its native system dialog palette.
pub(crate) fn resolve_dialog_theme(
    tokens: Option<&nsh_core::element::Tokens>,
    dark: bool,
) -> Option<DialogThemeColors> {
    let tokens = tokens?;
    let themed = nsh_base::tokens_of(None).is_ok_and(|default| *tokens != default);
    if !themed {
        return None;
    }
    let surface_hsla = pick_token_hsla(tokens, &["popover", "card", "background"], dark);
    let title_hsla = pick_token_hsla(
        tokens,
        &["popover-foreground", "card-foreground", "foreground"],
        dark,
    );
    let message_hsla = pick_token_hsla(tokens, &["muted-foreground"], dark);
    let button_hsla = pick_token_hsla(tokens, &["primary"], dark).filter(|color| {
        // Keep system button accent if the theme's primary fails WCAG 3:1
        // against the alert surface (e.g. near-black primary on dark surface).
        surface_hsla.is_none_or(|surface| color.contrast_ratio(surface) >= 3.0)
    });
    let destructive_hsla = pick_token_hsla(tokens, &["destructive"], dark);
    let colors = DialogThemeColors {
        surface: surface_hsla.map(hsla_to_argb),
        title: title_hsla.map(hsla_to_argb),
        message: message_hsla.map(hsla_to_argb),
        button: button_hsla.map(hsla_to_argb),
        destructive: destructive_hsla.map(hsla_to_argb),
    };
    (colors.surface.is_some()
        || colors.title.is_some()
        || colors.message.is_some()
        || colors.button.is_some()
        || colors.destructive.is_some())
    .then_some(colors)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::element::{AdaptiveColor, Tokens};

    fn btn(text: &str, style: DialogButtonStyle) -> DialogButton {
        DialogButton {
            text: text.to_owned(),
            style,
        }
    }

    #[test]
    fn default_and_focus_button_indices_follow_nsh_spec() {
        // Last default button wins for both Return and initial focus.
        let buttons = vec![
            btn("Cancel", DialogButtonStyle::Cancel),
            btn("Draft", DialogButtonStyle::Default),
            btn("Save", DialogButtonStyle::Default),
        ];
        assert_eq!(default_button_index(&buttons), Some(2));
        assert_eq!(initial_focus_button_index(&buttons), Some(2));

        // Destructive-only + Cancel: Return chooses none; focus picks Cancel, never Destructive.
        let buttons = vec![
            btn("Cancel", DialogButtonStyle::Cancel),
            btn("Delete", DialogButtonStyle::Destructive),
        ];
        assert_eq!(default_button_index(&buttons), None);
        assert_eq!(initial_focus_button_index(&buttons), Some(0));

        // Default before Destructive: both pick Default.
        let buttons = vec![
            btn("Keep", DialogButtonStyle::Default),
            btn("Delete", DialogButtonStyle::Destructive),
        ];
        assert_eq!(default_button_index(&buttons), Some(0));
        assert_eq!(initial_focus_button_index(&buttons), Some(0));

        // Destructive only: neither Return nor initial focus auto-selects it.
        let buttons = vec![btn("Erase", DialogButtonStyle::Destructive)];
        assert_eq!(default_button_index(&buttons), None);
        assert_eq!(initial_focus_button_index(&buttons), None);
    }

    #[test]
    fn dialog_theme_ignores_default_tokens_and_applies_custom_theme() {
        let default = nsh_base::tokens_of(None).unwrap();
        assert_eq!(resolve_dialog_theme(Some(&default), false), None);
        assert_eq!(resolve_dialog_theme(Some(&default), true), None);
        assert_eq!(resolve_dialog_theme(None, false), None);

        let mut custom = Tokens::default();
        custom.set_color("popover", AdaptiveColor::rgb(0xffffff, 0x18181b));
        custom.set_color("popover-foreground", AdaptiveColor::rgb(0x111111, 0xfafafa));
        custom.set_color("muted-foreground", AdaptiveColor::rgb(0x666666, 0xa1a1aa));
        custom.set_color("primary", AdaptiveColor::rgb(0x2563eb, 0x60a5fa));
        custom.set_color("destructive", AdaptiveColor::rgb(0xdc2626, 0xf87171));

        let light = resolve_dialog_theme(Some(&custom), false).unwrap();
        assert_eq!(light.surface, Some(0xffffffff));
        assert_eq!(light.title, Some(0xff111111));
        assert_eq!(light.message, Some(0xff666666));
        assert_eq!(light.button, Some(0xff2563eb));
        assert_eq!(light.destructive, Some(0xffdc2626));

        let dark = resolve_dialog_theme(Some(&custom), true).unwrap();
        assert_eq!(dark.surface, Some(0xff18181b));
        assert_eq!(dark.title, Some(0xfffafafa));
        assert_eq!(dark.button, Some(0xff60a5fa));

        // Low-contrast primary on dark surface falls back to system accent.
        let mut low_contrast = Tokens::default();
        low_contrast.set_color("popover", AdaptiveColor::rgb(0xffffff, 0x111111));
        low_contrast.set_color("primary", AdaptiveColor::rgb(0x2563eb, 0x181818));
        let dark_low = resolve_dialog_theme(Some(&low_contrast), true).unwrap();
        assert_eq!(dark_low.button, None);
    }
}
