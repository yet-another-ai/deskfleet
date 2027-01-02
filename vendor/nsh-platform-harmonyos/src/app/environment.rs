//! Host observations of environment settings, forwarded to the shared core.

use napi_derive_ohos::napi;
use nsh_engine::{ColorScheme, Environment, Idiom, Locale};

/// A reserved region of the display (camera cutout or fold crease) observed by
/// the embedding host, in surface vp coordinates.
#[napi(object)]
#[derive(Clone, Default, PartialEq)]
pub struct NshReservedRegion {
    /// Region kind: `occlusion` (camera/cutout) or `division` (fold crease).
    pub kind: String,
    /// Left edge in surface vp.
    pub x: f64,
    /// Top edge in surface vp.
    pub y: f64,
    /// Width in surface vp.
    pub width: f64,
    /// Height in surface vp.
    pub height: f64,
}

/// Environment changes observed by the embedding host. Omitted fields keep
/// their current values. Insets and keyboard height are relative to the surface in vp.
#[napi(object)]
#[derive(Clone, Default, PartialEq)]
pub struct NshEnvironment {
    /// Physical pixels per vp (0.25 through 8).
    pub pixel_ratio: Option<f64>,
    /// Safe inset at the top, in vp.
    pub safe_top: Option<f64>,
    /// Safe inset at the right, in vp.
    pub safe_right: Option<f64>,
    /// Safe inset at the bottom, in vp.
    pub safe_bottom: Option<f64>,
    /// Safe inset at the left, in vp.
    pub safe_left: Option<f64>,
    /// Reserved display regions (cutouts, fold creases) in surface vp.
    pub reserved_regions: Option<Vec<NshReservedRegion>>,
    /// Keyboard overlap in vp; zero when hidden.
    pub keyboard_height: Option<f64>,
    /// Keyboard animation duration in milliseconds.
    pub keyboard_duration: Option<f64>,
    /// Preferred text scale (0.25 through 8).
    pub font_scale: Option<f64>,
    /// Interface zoom (0.5 through 3), independent of the preferred text scale.
    pub ui_scale: Option<f64>,
    /// System appearance: `light` or `dark`.
    pub color_scheme: Option<String>,
    /// BCP 47 locale tag.
    pub locale: Option<String>,
    /// Preferred BCP 47 language tags, most preferred first.
    pub languages: Option<Vec<String>>,
    /// IANA time zone name (e.g. `Asia/Shanghai`, `UTC`).
    pub time_zone: Option<String>,
    /// Regional locale identifier or BCP 47 tag with `-u-` extension keywords.
    pub regional_locale: Option<String>,
    /// Hour cycle preference (`h11`, `h12`, `h23`, `h24`).
    pub hour_cycle: Option<String>,
    /// First day of week (ISO 8601: 1 for Monday through 7 for Sunday).
    pub first_day_of_week: Option<u32>,
    /// Measurement system (`metric`, `us`, `uk`).
    pub measurement_system: Option<String>,
    /// Temperature unit (`celsius`, `fahrenheit`).
    pub temperature_unit: Option<String>,
    /// System layout direction.
    pub rtl: Option<bool>,
    /// Reduced motion preference.
    pub reduce_motion: Option<bool>,
    /// Screen reader state.
    pub screen_reader: Option<bool>,
    /// Device category: `phone`, `pad`, `desktop` or `tv`.
    pub idiom: Option<String>,
    /// Window lifecycle: `active`, `inactive` or `background`.
    pub lifecycle: Option<String>,
    /// OHOS API level.
    pub api_level: Option<u32>,
}

impl NshEnvironment {
    pub(crate) fn merge(&mut self, changes: Self) {
        macro_rules! merge { ($($field:ident),* $(,)?) => { $(
            if changes.$field.is_some() { self.$field = changes.$field; }
        )* }; }
        merge!(
            pixel_ratio,
            safe_top,
            safe_right,
            safe_bottom,
            safe_left,
            reserved_regions,
            keyboard_height,
            keyboard_duration,
            font_scale,
            ui_scale,
            color_scheme,
            locale,
            languages,
            time_zone,
            regional_locale,
            hour_cycle,
            first_day_of_week,
            measurement_system,
            temperature_unit,
            rtl,
            reduce_motion,
            screen_reader,
            idiom,
            api_level,
            lifecycle
        );
    }
    pub(crate) fn snapshot(env: Environment) -> Self {
        Self {
            pixel_ratio: Some(env.pixel_ratio as f64),
            safe_top: Some(env.safe_area.top.0 as f64),
            safe_right: Some(env.safe_area.right.0 as f64),
            safe_bottom: Some(env.safe_area.bottom.0 as f64),
            safe_left: Some(env.safe_area.left.0 as f64),
            reserved_regions: Some(
                env.reserved_regions
                    .iter()
                    .map(|region| NshReservedRegion {
                        kind: region.kind.name().to_owned(),
                        x: f64::from(region.bounds.origin.x.0),
                        y: f64::from(region.bounds.origin.y.0),
                        width: f64::from(region.bounds.size.width.0),
                        height: f64::from(region.bounds.size.height.0),
                    })
                    .collect(),
            ),
            keyboard_height: Some(env.keyboard_height.0 as f64),
            keyboard_duration: Some(env.keyboard_duration as f64),
            font_scale: Some(env.font_scale as f64),
            ui_scale: Some(env.ui_scale as f64),
            color_scheme: Some(
                if env.color_scheme == ColorScheme::Dark {
                    "dark"
                } else {
                    "light"
                }
                .into(),
            ),
            locale: Some(env.locale.as_str().to_owned()),
            languages: Some(
                env.locale_settings
                    .languages
                    .iter()
                    .map(|l| l.as_str().to_owned())
                    .collect(),
            ),
            time_zone: Some(env.locale_settings.time_zone.as_str().to_owned()),
            regional_locale: None,
            hour_cycle: Some(env.locale_settings.hour_cycle.name().to_owned()),
            first_day_of_week: Some(u32::from(env.locale_settings.first_day_of_week.number())),
            measurement_system: Some(env.locale_settings.measurement_system.name().to_owned()),
            temperature_unit: Some(env.locale_settings.temperature_unit.name().to_owned()),
            rtl: Some(env.rtl),
            reduce_motion: Some(env.reduce_motion),
            screen_reader: Some(env.screen_reader),
            idiom: Some(
                match env.idiom {
                    Idiom::Phone => "phone",
                    Idiom::Pad => "pad",
                    Idiom::Desktop => "desktop",
                    Idiom::Tv => "tv",
                    _ => "phone",
                }
                .into(),
            ),
            api_level: Some(env.os_version.0 as u32),
            lifecycle: Some(env.lifecycle.name().into()),
        }
    }
    pub(crate) fn apply(self, mut env: Environment) -> napi_ohos::Result<Environment> {
        fn number(value: Option<f64>, out: &mut f32, min: f64, max: f64) -> napi_ohos::Result<()> {
            if let Some(value) = value {
                if !value.is_finite() || !(min..=max).contains(&value) {
                    return Err(napi_ohos::Error::from_reason(
                        "environment dimension out of range",
                    ));
                }
                *out = value as f32;
            }
            Ok(())
        }
        number(self.safe_top, &mut env.safe_area.top.0, 0.0, 16384.0)?;
        number(self.safe_right, &mut env.safe_area.right.0, 0.0, 16384.0)?;
        number(self.safe_bottom, &mut env.safe_area.bottom.0, 0.0, 16384.0)?;
        number(self.safe_left, &mut env.safe_area.left.0, 0.0, 16384.0)?;
        if let Some(regions) = self.reserved_regions {
            let mut parsed = Vec::with_capacity(
                regions
                    .len()
                    .min(nsh_core::platform::ReservedRegions::CAPACITY),
            );
            for region in regions {
                let kind = match region.kind.as_str() {
                    "occlusion" => nsh_core::platform::ReservedRegionKind::Occlusion,
                    "division" => nsh_core::platform::ReservedRegionKind::Division,
                    _ => {
                        return Err(napi_ohos::Error::from_reason(
                            "reservedRegions kind must be occlusion or division",
                        ));
                    }
                };
                if !region.x.is_finite()
                    || !region.y.is_finite()
                    || !region.width.is_finite()
                    || !region.height.is_finite()
                    || region.width < 0.0
                    || region.height < 0.0
                {
                    return Err(napi_ohos::Error::from_reason(
                        "reservedRegions bounds out of range",
                    ));
                }
                if region.width == 0.0 || region.height == 0.0 {
                    continue;
                }
                parsed.push(nsh_core::platform::ReservedRegion::new(
                    kind,
                    nsh_core::Bounds::new(
                        nsh_core::Point::new(
                            nsh_core::Points(region.x as f32),
                            nsh_core::Points(region.y as f32),
                        ),
                        nsh_core::Size::new(
                            nsh_core::Points(region.width as f32),
                            nsh_core::Points(region.height as f32),
                        ),
                    ),
                ));
            }
            env.reserved_regions = nsh_core::platform::ReservedRegions::new(parsed);
        }
        number(
            self.keyboard_height,
            &mut env.keyboard_height.0,
            0.0,
            16384.0,
        )?;
        number(
            self.keyboard_duration,
            &mut env.keyboard_duration,
            0.0,
            10_000.0,
        )?;
        number(self.pixel_ratio, &mut env.pixel_ratio, 0.25, 8.0)?;
        number(self.ui_scale, &mut env.ui_scale, 0.5, 3.0)?;
        number(self.font_scale, &mut env.font_scale, 0.25, 8.0)?;
        if let Some(value) = self.color_scheme {
            env.color_scheme = match value.as_str() {
                "light" => ColorScheme::Light,
                "dark" => ColorScheme::Dark,
                _ => {
                    return Err(napi_ohos::Error::from_reason(
                        "colorScheme must be light or dark",
                    ));
                }
            };
        }
        if let Some(value) = self.locale {
            let locale = Locale::parse(&value)
                .ok_or_else(|| napi_ohos::Error::from_reason("invalid locale tag"))?;
            let locale_changed = env.locale != locale;
            env.locale = locale;
            if locale_changed && self.regional_locale.is_none() {
                let preferences = nsh_core::platform::LocaleSettings::parse(&value);
                env.locale_settings.hour_cycle = preferences.hour_cycle;
                env.locale_settings.first_day_of_week = preferences.first_day_of_week;
                env.locale_settings.measurement_system = preferences.measurement_system;
                env.locale_settings.temperature_unit = preferences.temperature_unit;
            }
            if self.languages.is_none() {
                env.locale_settings.languages = env.locale_settings.languages.preferring(locale);
            }
        }
        if let Some(regional) = self.regional_locale {
            let preferences = nsh_core::platform::LocaleSettings::parse(&regional);
            env.locale_settings.hour_cycle = preferences.hour_cycle;
            env.locale_settings.first_day_of_week = preferences.first_day_of_week;
            env.locale_settings.measurement_system = preferences.measurement_system;
            env.locale_settings.temperature_unit = preferences.temperature_unit;
        }
        if let Some(languages) = self.languages {
            env.locale_settings.languages =
                nsh_core::platform::Languages::parse(languages.iter().map(String::as_str))
                    .unwrap_or_else(|| nsh_core::platform::Languages::one(env.locale));
        }
        if let Some(time_zone) = self.time_zone {
            env.locale_settings.time_zone = nsh_core::platform::TimeZone::parse(&time_zone)
                .ok_or_else(|| napi_ohos::Error::from_reason("invalid timeZone"))?;
        }
        if let Some(hour_cycle) = self.hour_cycle {
            env.locale_settings.hour_cycle = nsh_core::platform::HourCycle::parse(&hour_cycle)
                .ok_or_else(|| napi_ohos::Error::from_reason("invalid hourCycle"))?;
        }
        if let Some(first_day) = self.first_day_of_week {
            env.locale_settings.first_day_of_week = u8::try_from(first_day)
                .ok()
                .and_then(nsh_core::platform::Weekday::from_number)
                .ok_or_else(|| napi_ohos::Error::from_reason("invalid firstDayOfWeek"))?;
        }
        if let Some(system) = self.measurement_system {
            env.locale_settings.measurement_system =
                nsh_core::platform::MeasurementSystem::parse(&system)
                    .ok_or_else(|| napi_ohos::Error::from_reason("invalid measurementSystem"))?;
        }
        if let Some(unit) = self.temperature_unit {
            env.locale_settings.temperature_unit =
                nsh_core::platform::TemperatureUnit::parse(&unit)
                    .ok_or_else(|| napi_ohos::Error::from_reason("invalid temperatureUnit"))?;
        }
        if let Some(value) = self.rtl {
            env.rtl = value;
        }
        if let Some(value) = self.reduce_motion {
            env.reduce_motion = value;
        }
        if let Some(value) = self.screen_reader {
            env.screen_reader = value;
        }
        if let Some(value) = self.idiom {
            env.idiom = match value.as_str() {
                "phone" => Idiom::Phone,
                "pad" => Idiom::Pad,
                "desktop" => Idiom::Desktop,
                "tv" => Idiom::Tv,
                _ => return Err(napi_ohos::Error::from_reason("invalid idiom")),
            };
        }
        if let Some(value) = self.lifecycle {
            env.lifecycle = match value.as_str() {
                "active" => nsh_engine::Lifecycle::Active,
                "inactive" => nsh_engine::Lifecycle::Inactive,
                "background" => nsh_engine::Lifecycle::Background,
                _ => return Err(napi_ohos::Error::from_reason("invalid lifecycle")),
            };
        }
        if let Some(value) = self.api_level {
            env.os_version = (
                u16::try_from(value)
                    .map_err(|_| napi_ohos::Error::from_reason("invalid API level"))?,
                0,
            );
        }
        Ok(env)
    }
}
