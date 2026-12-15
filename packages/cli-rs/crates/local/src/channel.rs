//! The runtime channel selects the service registration, config file and default port.

use std::ffi::OsString;

use crate::lock;

/// The fallback channel when `OPENCODE_CHANNEL` is unset or empty at both run time and compile time.
const FALLBACK: &str = "latest";

/// The default channel when `OPENCODE_CHANNEL` is unset or empty at run time: the non-empty
/// `OPENCODE_CHANNEL` baked in at compile time, else `latest`. `latest` shares `service.json` and
/// port `0xC0DE` with `beta` and `next`, so an unconfigured build finds a released client's service.
pub const DEFAULT: &str = resolve_default(option_env!("OPENCODE_CHANNEL"));

const fn resolve_default(built: Option<&str>) -> &str {
    match built {
        Some(channel) if !channel.is_empty() => channel,
        _ => FALLBACK,
    }
}

/// The channel and the TUI storage channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Channels {
    /// Picks the service registration, service config, and default port.
    pub channel: String,
    /// Names the TUI storage directory, `<state>/<storage>/tui`.
    pub storage: String,
}

impl Channels {
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var_os(name))
    }

    /// `OPENCODE_CHANNEL` defaults to [`DEFAULT`]. `OPENCODE_TUI_CHANNEL` overrides it for storage only.
    pub fn from_vars(var: impl Fn(&str) -> Option<OsString>) -> Self {
        Self::from_vars_with_default(var, DEFAULT)
    }

    fn from_vars_with_default(var: impl Fn(&str) -> Option<OsString>, default: &str) -> Self {
        let set =
            |name: &str| var(name).filter(|value| !value.is_empty()).map(|value| value.to_string_lossy().into_owned());
        let channel = set("OPENCODE_CHANNEL").unwrap_or_else(|| default.to_string());
        Self { storage: set("OPENCODE_TUI_CHANNEL").unwrap_or_else(|| channel.clone()), channel }
    }
}

// Match the TypeScript CLI's service identity without changing TUI storage or version checks.
fn service_channel(channel: &str) -> &str {
    match channel {
        "dev" => "eric_dev",
        _ => channel,
    }
}

fn shared(channel: &str) -> bool {
    matches!(channel, "latest" | "beta" | "next")
}

/// The registration and service config file name: `service.json` for the shared channels, else
/// `service-<channel>.json` with each UTF-16 unit outside `[a-zA-Z0-9._-]` replaced by `-`, as the TS regex does.
pub fn filename(channel: &str) -> String {
    if shared(channel) {
        return "service.json".to_string();
    }
    format!("service-{}.json", safe(service_channel(channel)))
}

/// The TS server's databasePath uses the fork's shared database for the release channels and dev.
/// This name is only for diagnostics. The server owns the database.
pub fn database_filename(channel: &str, disabled: bool) -> String {
    if disabled || shared(channel) || matches!(channel, "dev" | "prod") {
        return "opencode-eric_dev.db".to_owned();
    }
    format!("opencode-{}.db", safe(channel))
}

fn safe(channel: &str) -> String {
    channel
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c.to_string()
            } else {
                "-".repeat(c.len_utf16())
            }
        })
        .collect()
}

/// The file name earlier builds used for the channel, `service-<sha1(channel)>.json`; none for
/// `latest` and `local`.
pub fn legacy_filename(channel: &str) -> Option<String> {
    if matches!(channel, "latest" | "local") {
        return None;
    }
    Some(format!("service-{}.json", lock::hash(channel)))
}

pub(crate) fn legacy_filenames(channel: &str) -> impl Iterator<Item = String> {
    // The isolated dev service used this name before it shared eric_dev's registration.
    (channel == "dev").then(|| "service-dev.json".to_owned()).into_iter().chain(legacy_filename(channel))
}

/// The service's default port. Windows moves ports at or above `0x8000` into the `0x7000` block,
/// keeping the low 12 bits, because it reserves parts of the upper range.
pub fn default_port(channel: &str, windows: bool) -> u16 {
    let port = channel_port(channel);
    if windows && port >= 0x8000 {
        return 0x7000 | (port & 0xfff);
    }
    port
}

fn channel_port(channel: &str) -> u16 {
    if shared(channel) {
        return 0xc0de;
    }
    if channel == "local" {
        return 0xc0df;
    }
    let prefix = u32::from_str_radix(&lock::hash(service_channel(channel))[..8], 16).expect("sha1 hex");
    (10_000 + prefix % 50_000) as u16
}

/// Whether a registered service version belongs to the channel: the installed version, or a preview
/// version `0.0.0-<channel>-<n>` or `0.0.0-<channel>-<n>.<m>`.
pub fn version_belongs_to_channel(version: Option<&str>, channel: &str, installed: &str) -> bool {
    let Some(version) = version else { return false };
    if version == installed {
        return true;
    }
    let Some(rest) = version.strip_prefix(&format!("0.0.0-{channel}-")) else { return false };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    match rest.split_once('.') {
        Some((major, minor)) => digits(major) && digits(minor),
        None => digits(rest),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn channels(vars: &[(&str, &str)], default: &str) -> Channels {
        let vars: HashMap<String, OsString> = vars.iter().map(|(k, v)| (k.to_string(), OsString::from(v))).collect();
        Channels::from_vars_with_default(|name| vars.get(name).cloned(), default)
    }

    #[test]
    fn channel_from_env() {
        assert_eq!(DEFAULT, option_env!("OPENCODE_CHANNEL").filter(|c| !c.is_empty()).unwrap_or("latest"));
        assert_eq!((resolve_default(None), resolve_default(Some(""))), ("latest", "latest"));
        assert_eq!(resolve_default(Some("dev")), "dev");
        assert_eq!(Channels::from_vars(|_| None), Channels { channel: DEFAULT.into(), storage: DEFAULT.into() });
        assert_eq!(channels(&[], "dev"), Channels { channel: "dev".into(), storage: "dev".into() });
        assert_eq!(channels(&[("OPENCODE_CHANNEL", "")], "dev").channel, "dev");
        assert_eq!(
            channels(&[("OPENCODE_CHANNEL", "beta")], "dev"),
            Channels { channel: "beta".into(), storage: "beta".into() }
        );
        assert_eq!(
            channels(&[("OPENCODE_CHANNEL", "oc-x"), ("OPENCODE_TUI_CHANNEL", "dev")], "latest"),
            Channels { channel: "oc-x".into(), storage: "dev".into() }
        );
        assert_eq!(filename("a b/ü😀"), "service-a-b----.json");
    }

    #[test]
    fn database_names_follow_the_server_channel() {
        for channel in ["latest", "beta", "next", "prod", "dev", "eric_dev"] {
            assert_eq!(database_filename(channel, false), "opencode-eric_dev.db");
        }
        assert_eq!(database_filename("local", false), "opencode-local.db");
        assert_eq!(database_filename("local", true), "opencode-eric_dev.db");
        assert_eq!(database_filename("preview/😀", false), "opencode-preview---.db");
    }
}
