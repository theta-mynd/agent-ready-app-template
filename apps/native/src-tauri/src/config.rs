use url::Url;

pub use crate::identity::{
    extract_deep_link_schemes, format_release_identity_errors, is_placeholder_bundle_identifier,
    validate_release_identity, ReleaseIdentityError, DEEP_LINK_SCHEME,
    TEMPLATE_BUNDLE_IDENTIFIER_PREFIX, TEMPLATE_BUNDLE_IDENTIFIER_ROOT, TEMPLATE_DEEP_LINK_SCHEME,
};

pub const DEFAULT_DEV_URL: &str = "http://localhost:5173";
pub const APP_URL_ENV: &str = "APP_URL";
pub const COGNITO_DOMAIN_ENV: &str = "COGNITO_DOMAIN";
pub const MICROSOFT_AUTHORITY_ENV: &str = "MICROSOFT_AUTHORITY";

const GOOGLE_OAUTH_HOSTS: &[&str] = &["accounts.google.com", "oauth2.googleapis.com"];
const MICROSOFT_OAUTH_HOSTS: &[&str] = &[
    "login.microsoftonline.com",
    "login.live.com",
    "login.microsoft.com",
];

/// Additional origins that may load inside the main window besides the `APP_URL` origin, for
/// example the origin of a cross-origin `<iframe>` the application embeds.
///
/// List exact origins such as `"https://embed.example.com"` (no wildcards), and only origins you
/// trust: the navigation handler cannot tell a frame from the top-level page, so a listed origin
/// can also be navigated to at the top level of the window. Entries follow the same rules as
/// `APP_URL`, none of them receives IPC access, and a new window for one of them opens in the OS
/// browser.
pub const EXTRA_IN_WINDOW_ORIGINS: &[&str] = &[];

/// Why an application URL was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppUrlError {
    /// The value is blank.
    Empty,
    /// The value is not a URL.
    Invalid(url::ParseError),
    /// The scheme is neither `http` nor `https`.
    UnsupportedScheme(String),
    /// The URL has no host.
    MissingHost,
    /// Plain `http://` to a host that is not loopback, in a release build.
    InsecureHttp,
}

impl AppUrlError {
    /// Fragment of the bundled setup page (`public/index.html`) that explains this kind of
    /// refusal.
    pub fn notice_fragment(&self) -> &'static str {
        match self {
            Self::Empty | Self::Invalid(_) | Self::MissingHost => "app-url-invalid",
            Self::UnsupportedScheme(_) => "app-url-scheme",
            Self::InsecureHttp => "app-url-insecure",
        }
    }
}

impl std::fmt::Display for AppUrlError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => formatter.write_str("Target application URL must not be empty."),
            Self::Invalid(err) => write!(formatter, "Invalid application URL: {err}"),
            Self::UnsupportedScheme(scheme) => write!(
                formatter,
                "Unsupported application URL scheme '{scheme}'; expected http or https."
            ),
            Self::MissingHost => {
                formatter.write_str("Target application URL must include a host.")
            }
            Self::InsecureHttp => formatter.write_str(
                "Release builds only load https:// application URLs; plain http:// is accepted for loopback hosts only.",
            ),
        }
    }
}

/// Parses and validates the target web application URL (`http` or `https` with a host).
///
/// Release builds accept plain `http://` only for loopback hosts; debug builds accept any host.
pub fn parse_allowed_app_url(raw: &str) -> Result<Url, String> {
    parse_app_url(raw, cfg!(debug_assertions)).map_err(|reason| reason.to_string())
}

/// Parses and validates an application URL. Plain `http://` is accepted for loopback hosts, and
/// for other hosts only when `allow_insecure_http` is set.
pub fn parse_app_url(raw: &str, allow_insecure_http: bool) -> Result<Url, AppUrlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppUrlError::Empty);
    }

    let url = Url::parse(trimmed).map_err(AppUrlError::Invalid)?;
    match url.scheme() {
        "http" | "https" => {}
        scheme => return Err(AppUrlError::UnsupportedScheme(scheme.to_string())),
    }

    if url.host_str().is_none() {
        return Err(AppUrlError::MissingHost);
    }

    if url.scheme() == "http" && !allow_insecure_http && !is_loopback_host(&url) {
        return Err(AppUrlError::InsecureHttp);
    }

    Ok(url)
}

/// Returns true when the URL host is `localhost` or a loopback IP address.
pub fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// Bundled setup page shown when there is no application URL to load.
pub const SETUP_PAGE: &str = "index.html";

/// What the main window loads first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowTarget {
    /// The remote web application.
    App(Url),
    /// The bundled setup page, as a path relative to the bundled assets. A fragment selects the
    /// notice that explains why the configured `APP_URL` was refused.
    SetupPage(String),
}

/// Outcome of resolving the target web app URL.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AppUrlResolution {
    /// URL the main window loads, if any.
    pub url: Option<Url>,
    /// Why a configured `APP_URL` value was ignored, if one was.
    pub rejected: Option<AppUrlError>,
}

impl AppUrlResolution {
    /// Returns what the main window loads first: the application when a URL was accepted (even
    /// if another configured value was refused), otherwise the setup page.
    pub fn window_target(&self) -> WindowTarget {
        match (&self.url, &self.rejected) {
            (Some(url), _) => WindowTarget::App(url.clone()),
            (None, Some(reason)) => {
                WindowTarget::SetupPage(format!("{SETUP_PAGE}#{}", reason.notice_fragment()))
            }
            (None, None) => WindowTarget::SetupPage(SETUP_PAGE.to_string()),
        }
    }
}

/// Resolves the target web app URL from the runtime value, the compile-time value, or the dev
/// default (debug builds only), in that order. Blank values count as unset.
pub fn resolve_app_url_from(
    runtime: Option<&str>,
    compile_time: Option<&str>,
    debug_build: bool,
) -> AppUrlResolution {
    let mut rejected = None;

    for raw in [runtime, compile_time].into_iter().flatten() {
        if raw.trim().is_empty() {
            continue;
        }

        match parse_app_url(raw, debug_build) {
            Ok(url) => {
                return AppUrlResolution {
                    url: Some(url),
                    rejected,
                };
            }
            Err(reason) => {
                rejected.get_or_insert(reason);
            }
        }
    }

    let url = if debug_build {
        Url::parse(DEFAULT_DEV_URL).ok()
    } else {
        None
    };

    AppUrlResolution { url, rejected }
}

/// Resolves the target web app URL for the build profile this crate is compiled with.
pub fn resolve_app_url_for_this_build(
    runtime: Option<&str>,
    compile_time: Option<&str>,
) -> AppUrlResolution {
    resolve_app_url_from(runtime, compile_time, cfg!(debug_assertions))
}

/// Resolves the target web app URL from runtime env, compile-time env, or dev default, and
/// reports why a configured value was ignored.
pub fn resolve_app_target() -> AppUrlResolution {
    resolve_app_url_for_this_build(
        std::env::var(APP_URL_ENV).ok().as_deref(),
        option_env!("APP_URL"),
    )
}

/// Resolves the target web app URL from runtime env, compile-time env, or dev default.
pub fn resolve_app_url() -> Option<Url> {
    resolve_app_target().url
}

/// Parses and normalizes an optional Cognito domain (bare hostname or `https://` origin).
pub fn parse_cognito_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let url = Url::parse(&candidate).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }

    let host = url.host_str()?.to_ascii_lowercase();
    if host.ends_with('.')
        || host.contains("change_me")
        || host.starts_with("your-cognito")
        || !host.contains('.')
    {
        return None;
    }

    Some(host)
}

/// Resolves an optional custom Cognito Managed Login domain from runtime or compile-time env.
pub fn resolve_cognito_domain() -> Option<String> {
    if let Ok(runtime_domain) = std::env::var(COGNITO_DOMAIN_ENV) {
        if let Some(parsed) = parse_cognito_domain(&runtime_domain) {
            return Some(parsed);
        }
    }

    if let Some(compile_time_domain) = option_env!("COGNITO_DOMAIN") {
        if let Some(parsed) = parse_cognito_domain(compile_time_domain) {
            return Some(parsed);
        }
    }

    None
}

/// Parses and normalizes an optional Microsoft Entra ID authority (`https://` origin or bare host).
pub fn parse_microsoft_authority_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let url = Url::parse(&candidate).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }

    let host = url.host_str()?.to_ascii_lowercase();
    if host.ends_with('.')
        || host.contains("change_me")
        || host.starts_with("your-microsoft")
        || host.starts_with("your-entra")
        || host.starts_with("your-tenant")
        || !host.contains('.')
    {
        return None;
    }

    Some(host)
}

/// Resolves an optional custom Microsoft Entra ID authority host from runtime or compile-time env.
pub fn resolve_microsoft_authority_host() -> Option<String> {
    if let Ok(runtime_authority) = std::env::var(MICROSOFT_AUTHORITY_ENV) {
        if let Some(parsed) = parse_microsoft_authority_host(&runtime_authority) {
            return Some(parsed);
        }
    }

    if let Some(compile_time_authority) = option_env!("MICROSOFT_AUTHORITY") {
        if let Some(parsed) = parse_microsoft_authority_host(compile_time_authority) {
            return Some(parsed);
        }
    }

    None
}

fn is_valid_dns_label(label: &str) -> bool {
    !label.is_empty()
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Matches AWS Cognito default Managed Login domains: `<prefix>.auth.<region>.amazoncognito.com`.
fn is_cognito_managed_login_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() != 5 {
        return false;
    }

    let [prefix, auth, region, cognito, tld] =
        [labels[0], labels[1], labels[2], labels[3], labels[4]];

    auth == "auth"
        && cognito == "amazoncognito"
        && tld == "com"
        && is_valid_dns_label(prefix)
        && is_valid_dns_label(region)
        && region.contains('-')
}

/// Returns true when the URL targets Google OAuth endpoints blocked inside embedded WebViews.
pub fn is_google_oauth_url(url: &Url) -> bool {
    if url.scheme() != "https" || url.port().is_some() {
        return false;
    }

    matches!(
        url.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some(host) if GOOGLE_OAUTH_HOSTS.contains(&host)
    )
}

/// Returns true when the URL targets Amazon Cognito Managed Login (default domain or custom domain).
pub fn is_cognito_oauth_url_with_domain(url: &Url, custom_domain: Option<&str>) -> bool {
    if url.scheme() != "https" || url.port().is_some() {
        return false;
    }

    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };

    if is_cognito_managed_login_host(&host) {
        return true;
    }

    if let Some(allowed_custom) = custom_domain.and_then(parse_cognito_domain) {
        return host == allowed_custom;
    }

    false
}

/// Returns true when the URL targets Amazon Cognito Managed Login using env-configured `COGNITO_DOMAIN`.
pub fn is_cognito_oauth_url(url: &Url) -> bool {
    is_cognito_oauth_url_with_domain(url, resolve_cognito_domain().as_deref())
}

/// Returns true when the URL targets Microsoft Entra ID (standard Workforce hosts or custom authority).
pub fn is_microsoft_oauth_url_with_authority(url: &Url, custom_authority: Option<&str>) -> bool {
    if url.scheme() != "https" || url.port().is_some() {
        return false;
    }

    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };

    if MICROSOFT_OAUTH_HOSTS.contains(&host.as_str()) {
        return true;
    }

    if let Some(allowed_custom) = custom_authority.and_then(parse_microsoft_authority_host) {
        return host == allowed_custom;
    }

    false
}

/// Returns true when the URL targets Microsoft Entra ID using env-configured `MICROSOFT_AUTHORITY`.
pub fn is_microsoft_oauth_url(url: &Url) -> bool {
    is_microsoft_oauth_url_with_authority(url, resolve_microsoft_authority_host().as_deref())
}

/// Returns true when the URL targets an external OAuth provider (Google, Cognito, or Microsoft)
/// that should open in the OS browser instead of the embedded WebView.
pub fn is_external_oauth_url_with_domains(
    url: &Url,
    custom_cognito_domain: Option<&str>,
    custom_microsoft_authority: Option<&str>,
) -> bool {
    is_google_oauth_url(url)
        || is_cognito_oauth_url_with_domain(url, custom_cognito_domain)
        || is_microsoft_oauth_url_with_authority(url, custom_microsoft_authority)
}

/// Returns true when the URL targets an external OAuth provider (Google, Cognito, or default Microsoft).
pub fn is_external_oauth_url_with_domain(url: &Url, custom_cognito_domain: Option<&str>) -> bool {
    is_external_oauth_url_with_domains(url, custom_cognito_domain, None)
}

/// Returns true when the URL targets an external OAuth provider (Google, Cognito, or Microsoft).
pub fn is_external_oauth_url(url: &Url) -> bool {
    is_external_oauth_url_with_domains(
        url,
        resolve_cognito_domain().as_deref(),
        resolve_microsoft_authority_host().as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_localhost_and_cloud_run_urls() {
        let dev = parse_allowed_app_url("  http://localhost:5173  ").expect("dev URL should parse");
        assert_eq!(dev.as_str(), "http://localhost:5173/");

        let prod = parse_allowed_app_url("https://agent-ready-app-abc.a.run.app")
            .expect("Cloud Run URL should parse");
        assert_eq!(prod.scheme(), "https");
        assert_eq!(prod.host_str(), Some("agent-ready-app-abc.a.run.app"));
    }

    #[test]
    fn rejects_invalid_app_urls() {
        assert!(parse_allowed_app_url("").is_err());
        assert!(parse_allowed_app_url("ftp://example.com").is_err());
        assert!(parse_allowed_app_url("javascript:alert(1)").is_err());
        assert!(parse_allowed_app_url("not-a-url").is_err());
    }

    #[test]
    fn release_builds_refuse_plain_http_except_for_loopback_hosts() {
        for loopback in [
            "http://localhost:5173",
            "http://LOCALHOST/",
            "http://127.0.0.1:8080",
            "http://127.5.6.7/",
            "http://[::1]:5173/",
        ] {
            assert!(parse_app_url(loopback, false).is_ok(), "{loopback}");
            assert!(parse_app_url(loopback, true).is_ok(), "{loopback}");
        }

        for insecure in [
            "http://app.example.com",
            "http://192.168.1.10:5173",
            "http://0.0.0.0:5173",
            "http://localhost.evil.example",
            "http://[2001:db8::1]/",
        ] {
            let reason = parse_app_url(insecure, false).expect_err(insecure);
            assert_eq!(reason, AppUrlError::InsecureHttp, "{insecure}");
            assert!(reason.to_string().contains("https://"), "{reason}");
            assert!(parse_app_url(insecure, true).is_ok(), "{insecure}");
        }

        assert!(parse_app_url("https://app.example.com", false).is_ok());
        assert!(parse_app_url("ftp://localhost", true).is_err());
    }

    #[test]
    fn classifies_refused_app_urls() {
        assert_eq!(parse_app_url("  ", true), Err(AppUrlError::Empty));
        assert!(matches!(
            parse_app_url("not-a-url", true),
            Err(AppUrlError::Invalid(_))
        ));
        assert!(matches!(
            parse_app_url("https://", true),
            Err(AppUrlError::Invalid(_))
        ));
        assert_eq!(
            parse_app_url("ftp://example.com", true),
            Err(AppUrlError::UnsupportedScheme("ftp".to_string()))
        );
        assert_eq!(
            parse_app_url("http://app.example.com", false),
            Err(AppUrlError::InsecureHttp)
        );

        // The string-returning entry point reports the same reason.
        assert_eq!(
            parse_allowed_app_url("ftp://example.com"),
            Err("Unsupported application URL scheme 'ftp'; expected http or https.".to_string())
        );
    }

    // The two tests below pin the build profile wiring: the expectations differ between
    // `cargo test` (debug) and `cargo test --release`.
    #[cfg(debug_assertions)]
    #[test]
    fn debug_builds_accept_plain_http_and_fall_back_to_the_dev_url() {
        assert!(parse_allowed_app_url("http://app.example.com").is_ok());

        let insecure = resolve_app_url_for_this_build(Some("http://app.example.com"), None);
        assert_eq!(
            insecure.url.as_ref().map(Url::as_str),
            Some("http://app.example.com/")
        );
        assert_eq!(insecure.rejected, None);

        let unset = resolve_app_url_for_this_build(None, None);
        assert_eq!(
            unset.url.as_ref().map(Url::as_str),
            Some("http://localhost:5173/")
        );
        assert_eq!(unset.rejected, None);
    }

    #[cfg(not(debug_assertions))]
    #[test]
    fn release_builds_refuse_plain_http_and_have_no_default_url() {
        assert!(parse_allowed_app_url("http://app.example.com").is_err());
        assert!(parse_allowed_app_url("http://localhost:5173").is_ok());

        let insecure = resolve_app_url_for_this_build(Some("http://app.example.com"), None);
        assert_eq!(insecure.url, None);
        assert_eq!(insecure.rejected, Some(AppUrlError::InsecureHttp));

        assert_eq!(
            resolve_app_url_for_this_build(None, None),
            AppUrlResolution::default()
        );
    }

    #[test]
    fn identifies_loopback_hosts() {
        let is_loopback = |raw: &str| is_loopback_host(&Url::parse(raw).unwrap());

        assert!(is_loopback("http://localhost"));
        assert!(is_loopback("https://127.0.0.1"));
        assert!(is_loopback("http://[::1]"));
        assert!(!is_loopback("http://localhost.example.com"));
        assert!(!is_loopback("http://notlocalhost"));
        assert!(!is_loopback("http://10.0.0.1"));
        assert!(!is_loopback("http://[::ffff:127.0.0.1]"));
    }

    #[test]
    fn resolves_app_url_by_precedence_and_build_profile() {
        let host = |resolution: &AppUrlResolution| {
            resolution
                .url
                .as_ref()
                .and_then(|url| url.host_str().map(str::to_string))
        };

        let runtime_wins = resolve_app_url_from(
            Some("https://runtime.example.com"),
            Some("https://compiled.example.com"),
            false,
        );
        assert_eq!(host(&runtime_wins).as_deref(), Some("runtime.example.com"));
        assert_eq!(runtime_wins.rejected, None);

        let blank_runtime =
            resolve_app_url_from(Some("   "), Some("https://compiled.example.com"), false);
        assert_eq!(
            host(&blank_runtime).as_deref(),
            Some("compiled.example.com")
        );
        assert_eq!(blank_runtime.rejected, None);

        // Nothing configured: release builds show the setup page, debug builds use the dev URL.
        assert_eq!(
            resolve_app_url_from(None, None, false),
            AppUrlResolution::default()
        );
        let dev_default = resolve_app_url_from(None, None, true);
        assert_eq!(
            dev_default.url.as_ref().map(Url::as_str),
            Some("http://localhost:5173/")
        );
        assert_eq!(dev_default.rejected, None);

        // Plain http to a non-loopback host: refused in release, accepted in debug.
        let release_insecure = resolve_app_url_from(Some("http://app.example.com"), None, false);
        assert_eq!(release_insecure.url, None);
        assert!(release_insecure.rejected.is_some());
        let debug_insecure = resolve_app_url_from(Some("http://app.example.com"), None, true);
        assert_eq!(host(&debug_insecure).as_deref(), Some("app.example.com"));
        assert_eq!(debug_insecure.rejected, None);

        // A refused runtime value falls back to the compile-time value and keeps the reason.
        let fallback = resolve_app_url_from(
            Some("http://app.example.com"),
            Some("https://compiled.example.com"),
            false,
        );
        assert_eq!(host(&fallback).as_deref(), Some("compiled.example.com"));
        assert!(fallback.rejected.is_some());

        // The first refusal is the one reported.
        let both_refused = resolve_app_url_from(Some("not-a-url"), Some("ftp://example.com"), true);
        assert_eq!(
            both_refused.url.as_ref().map(Url::as_str),
            Some("http://localhost:5173/")
        );
        assert!(matches!(
            both_refused.rejected,
            Some(AppUrlError::Invalid(_))
        ));
    }

    #[test]
    fn window_target_prefers_an_accepted_url_over_the_setup_page() {
        let app = Url::parse("https://app.example.com/").unwrap();

        let accepted = AppUrlResolution {
            url: Some(app.clone()),
            rejected: None,
        };
        assert_eq!(accepted.window_target(), WindowTarget::App(app.clone()));

        // A refused runtime value does not hide an accepted compile-time value.
        let fallback = AppUrlResolution {
            url: Some(app.clone()),
            rejected: Some(AppUrlError::InsecureHttp),
        };
        assert_eq!(fallback.window_target(), WindowTarget::App(app));

        assert_eq!(
            AppUrlResolution::default().window_target(),
            WindowTarget::SetupPage("index.html".to_string())
        );

        for (reason, page) in [
            (AppUrlError::InsecureHttp, "index.html#app-url-insecure"),
            (
                AppUrlError::UnsupportedScheme("ftp".to_string()),
                "index.html#app-url-scheme",
            ),
            (
                AppUrlError::Invalid(url::ParseError::EmptyHost),
                "index.html#app-url-invalid",
            ),
            (AppUrlError::MissingHost, "index.html#app-url-invalid"),
            (AppUrlError::Empty, "index.html#app-url-invalid"),
        ] {
            let refused = AppUrlResolution {
                url: None,
                rejected: Some(reason),
            };
            assert_eq!(
                refused.window_target(),
                WindowTarget::SetupPage(page.to_string())
            );
        }
    }

    #[test]
    fn setup_page_has_a_notice_for_every_kind_of_refusal() {
        let page = include_str!("../../public/index.html");
        let styles = include_str!("../../public/setup.css").replace("\r\n", "\n");

        for reason in [
            AppUrlError::Empty,
            AppUrlError::Invalid(url::ParseError::EmptyHost),
            AppUrlError::UnsupportedScheme("ftp".to_string()),
            AppUrlError::MissingHost,
            AppUrlError::InsecureHttp,
        ] {
            let notice = format!("id=\"{}\" class=\"notice\"", reason.notice_fragment());
            assert!(page.contains(&notice), "missing notice: {notice}");
        }

        // Notices stay hidden unless the page is opened with their fragment, without scripts.
        assert!(styles.contains(".notice {\n\tdisplay: none;"));
        assert!(styles.contains(".notice:target {\n\tdisplay: block;"));

        // A shown notice replaces the "not configured" line. The rule selects a later sibling,
        // so that line has to come after every notice.
        assert!(styles.contains(".notice:target ~ .unset {\n\tdisplay: none;"));
        let last_notice = page.rfind("class=\"notice\"").expect("a notice");
        let unset_lines: Vec<usize> = page
            .match_indices("class=\"unset\"")
            .map(|(at, _)| at)
            .collect();
        assert_eq!(unset_lines.len(), 1, "one \"not configured\" line");
        assert!(
            unset_lines[0] > last_notice,
            "the \"not configured\" line must follow the notices"
        );

        assert!(!page.contains("<script"));
        assert!(!page.contains("<style"));
        assert!(!page.contains("style=\""));
    }

    #[test]
    fn extra_in_window_origins_follow_the_app_url_rules() {
        for origin in EXTRA_IN_WINDOW_ORIGINS {
            let parsed = parse_app_url(origin, false).expect(origin);
            assert!(
                parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none(),
                "list origins only, without a path: {origin}"
            );
        }
    }

    #[test]
    fn identifies_google_oauth_urls_strictly() {
        let auth = Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
        let token = Url::parse("https://oauth2.googleapis.com/token").unwrap();
        let spoofed = Url::parse("https://accounts.google.com.evil.example/auth").unwrap();
        let insecure = Url::parse("http://accounts.google.com/o/oauth2/v2/auth").unwrap();
        let local_app = Url::parse("http://localhost:5173/login").unwrap();

        assert!(is_google_oauth_url(&auth));
        assert!(is_google_oauth_url(&token));
        assert!(!is_google_oauth_url(&spoofed));
        assert!(!is_google_oauth_url(&insecure));
        assert!(!is_google_oauth_url(&local_app));
    }

    #[test]
    fn identifies_cognito_managed_login_urls_strictly() {
        let tokyo = Url::parse(
            "https://my-app-123456.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize",
        )
        .unwrap();
        let virginia =
            Url::parse("https://demo.auth.us-east-1.amazoncognito.com/login?client_id=abc")
                .unwrap();
        let insecure =
            Url::parse("http://demo.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize")
                .unwrap();
        let custom_port =
            Url::parse("https://demo.auth.ap-northeast-1.amazoncognito.com:8443/oauth2/authorize")
                .unwrap();
        let spoofed_suffix = Url::parse(
            "https://demo.auth.ap-northeast-1.amazoncognito.com.evil.example/oauth2/authorize",
        )
        .unwrap();
        let spoofed_subdomain =
            Url::parse("https://evil.demo.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize")
                .unwrap();
        let missing_prefix =
            Url::parse("https://auth.ap-northeast-1.amazoncognito.com/oauth2/authorize").unwrap();
        let trailing_dot =
            Url::parse("https://demo.auth.ap-northeast-1.amazoncognito.com./oauth2/authorize")
                .unwrap();

        assert!(is_cognito_oauth_url_with_domain(&tokyo, None));
        assert!(is_cognito_oauth_url_with_domain(&virginia, None));
        assert!(!is_cognito_oauth_url_with_domain(&insecure, None));
        assert!(!is_cognito_oauth_url_with_domain(&custom_port, None));
        assert!(!is_cognito_oauth_url_with_domain(&spoofed_suffix, None));
        assert!(!is_cognito_oauth_url_with_domain(&spoofed_subdomain, None));
        assert!(!is_cognito_oauth_url_with_domain(&missing_prefix, None));
        assert!(!is_cognito_oauth_url_with_domain(&trailing_dot, None));
    }

    #[test]
    fn identifies_custom_cognito_domain_and_rejects_invalid_domains() {
        let custom_url = Url::parse("https://auth.example.com/oauth2/authorize").unwrap();
        let other_subdomain = Url::parse("https://evil.auth.example.com/oauth2/authorize").unwrap();
        let insecure = Url::parse("http://auth.example.com/oauth2/authorize").unwrap();

        assert!(is_cognito_oauth_url_with_domain(
            &custom_url,
            Some("auth.example.com")
        ));
        assert!(is_cognito_oauth_url_with_domain(
            &custom_url,
            Some("https://AUTH.EXAMPLE.COM/")
        ));
        assert!(!is_cognito_oauth_url_with_domain(
            &other_subdomain,
            Some("auth.example.com")
        ));
        assert!(!is_cognito_oauth_url_with_domain(
            &insecure,
            Some("auth.example.com")
        ));
        assert!(!is_cognito_oauth_url_with_domain(&custom_url, None));

        assert_eq!(parse_cognito_domain(""), None);
        assert_eq!(parse_cognito_domain("http://auth.example.com"), None);
        assert_eq!(
            parse_cognito_domain("https://auth.example.com/oauth2"),
            None
        );
        assert_eq!(
            parse_cognito_domain("your-cognito-domain.auth.ap-northeast-1.amazoncognito.com"),
            None
        );
        assert_eq!(
            parse_cognito_domain("https://auth.example.com/"),
            Some("auth.example.com".to_string())
        );
    }

    #[test]
    fn identifies_microsoft_oauth_urls_and_custom_authority_strictly() {
        let workforce = Url::parse(
            "https://login.microsoftonline.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/oauth2/v2.0/authorize",
        )
        .unwrap();
        let live = Url::parse("https://login.live.com/oauth20_authorize.srf").unwrap();
        let ms = Url::parse("https://login.microsoft.com/common/oauth2/v2.0/authorize").unwrap();
        let insecure =
            Url::parse("http://login.microsoftonline.com/common/oauth2/v2.0/authorize").unwrap();
        let custom_port =
            Url::parse("https://login.microsoftonline.com:8443/common/oauth2/v2.0/authorize")
                .unwrap();
        let spoofed = Url::parse(
            "https://login.microsoftonline.com.evil.example/common/oauth2/v2.0/authorize",
        )
        .unwrap();
        let custom_ciam =
            Url::parse("https://contoso.ciamlogin.com/tenant/oauth2/v2.0/authorize").unwrap();
        let other_ciam =
            Url::parse("https://evil.contoso.ciamlogin.com/tenant/oauth2/v2.0/authorize").unwrap();

        assert!(is_microsoft_oauth_url_with_authority(&workforce, None));
        assert!(is_microsoft_oauth_url_with_authority(&live, None));
        assert!(is_microsoft_oauth_url_with_authority(&ms, None));
        assert!(!is_microsoft_oauth_url_with_authority(&insecure, None));
        assert!(!is_microsoft_oauth_url_with_authority(&custom_port, None));
        assert!(!is_microsoft_oauth_url_with_authority(&spoofed, None));
        assert!(!is_microsoft_oauth_url_with_authority(&custom_ciam, None));

        assert!(is_microsoft_oauth_url_with_authority(
            &custom_ciam,
            Some("https://CONTOSO.CIAMLOGIN.COM/")
        ));
        assert!(!is_microsoft_oauth_url_with_authority(
            &other_ciam,
            Some("https://contoso.ciamlogin.com")
        ));

        assert_eq!(parse_microsoft_authority_host(""), None);
        assert_eq!(
            parse_microsoft_authority_host("http://contoso.ciamlogin.com"),
            None
        );
        assert_eq!(
            parse_microsoft_authority_host("https://contoso.ciamlogin.com/tenant"),
            None
        );
        assert_eq!(
            parse_microsoft_authority_host("https://your-tenant.ciamlogin.com"),
            None
        );
        assert_eq!(
            parse_microsoft_authority_host("https://contoso.ciamlogin.com/"),
            Some("contoso.ciamlogin.com".to_string())
        );
    }
}
