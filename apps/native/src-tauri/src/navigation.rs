use std::sync::Mutex;
use std::time::{Duration, Instant};

use url::{Origin, Url};

use crate::config;

/// Minimum spacing between hand-offs to the OS, counted separately for identity provider pages
/// and for ordinary external links.
pub const EXTERNAL_OPEN_INTERVAL: Duration = Duration::from_secs(1);

/// Prefix attached to the OAuth `state` parameter when handing off an authorization request for
/// this application to the OS browser. The web server recognizes this prefix on
/// `/api/auth/callback/<provider>`, strips it, and renders a deep-link handoff back to this
/// native shell window so Better Auth verifies `state` against the WebView's own state cookie.
pub const NATIVE_OAUTH_STATE_PREFIX: &str = "arat-native.";

/// Where a navigation or new-window request from the main WebView may go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationDecision {
    /// Load inside the main window.
    InWindow,
    /// Sign-in page of a supported identity provider: open in the OS browser.
    IdentityProvider,
    /// Any other `http(s)` URL: open in the OS browser (rate limited), never in the window.
    External,
    /// Any other scheme: neither loaded nor handed to the OS.
    Blocked,
}

/// Kind of hand-off to the OS. Each kind has its own rate limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Handoff {
    IdentityProvider,
    External,
}

/// What the navigation handler does with a URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NavigationOutcome {
    /// Whether the WebView itself loads the URL.
    pub load_in_webview: bool,
    /// Whether the URL is handed to the OS instead (subject to the rate limit).
    pub handoff: Option<Handoff>,
}

impl NavigationDecision {
    /// Maps a decision to the action of the navigation handler.
    pub fn navigation_outcome(self) -> NavigationOutcome {
        match self {
            Self::InWindow => NavigationOutcome {
                load_in_webview: true,
                handoff: None,
            },
            Self::IdentityProvider => NavigationOutcome {
                load_in_webview: false,
                handoff: Some(Handoff::IdentityProvider),
            },
            Self::External => NavigationOutcome {
                load_in_webview: false,
                handoff: Some(Handoff::External),
            },
            Self::Blocked => NavigationOutcome {
                load_in_webview: false,
                handoff: None,
            },
        }
    }
}

/// What the new-window handler does with a URL. No outcome creates a second window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewWindowOutcome {
    /// Load the URL in the main window.
    LoadInMainWindow,
    /// Hand the URL to the OS (subject to the rate limit).
    Handoff(Handoff),
    /// Do nothing.
    Ignore,
}

/// Why a request was neither loaded nor handed to the OS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The rate limit for this kind of hand-off dropped it.
    RateLimited,
    /// The policy does not open this URL.
    NotAllowed,
}

/// Everything the navigation handler does for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NavigationPlan {
    /// Whether the WebView itself loads the URL (the handler's return value).
    pub load_in_webview: bool,
    /// Whether the URL is opened with the OS browser instead.
    pub open_in_os: bool,
    /// Set when the request is dropped.
    pub refusal: Option<Refusal>,
}

/// Everything the new-window handler does for one request. The shell keeps a single window, so
/// a plan has no way to ask for a second one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewWindowPlan {
    /// Whether the main window navigates to the URL.
    pub navigate_main_window: bool,
    /// Whether the URL is opened with the OS browser.
    pub open_in_os: bool,
    /// Set when the request is dropped.
    pub refusal: Option<Refusal>,
}

/// The bundled setup page the window was started on.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SetupPage {
    fragment: Option<String>,
}

/// Decides which URLs the main window may load.
///
/// Only the application origin(s), the additional origins and, when the window was started on
/// it, the bundled setup page stay in the window.
#[derive(Debug, Clone, Default)]
pub struct NavigationPolicy {
    app_origins: Vec<Origin>,
    extra_origins: Vec<Origin>,
    setup_page: Option<SetupPage>,
    cognito_domain: Option<String>,
    microsoft_authority: Option<String>,
}

impl NavigationPolicy {
    /// Builds a policy from the `http(s)` URLs of the application, the additional `http(s)`
    /// origins that may load inside the window (for example embedded frames), and the optional
    /// custom identity provider hosts.
    pub fn new<'a>(
        app_urls: impl IntoIterator<Item = &'a Url>,
        extra_in_window_urls: impl IntoIterator<Item = &'a Url>,
        cognito_domain: Option<String>,
        microsoft_authority: Option<String>,
    ) -> Self {
        Self {
            app_origins: http_origins(app_urls),
            extra_origins: http_origins(extra_in_window_urls),
            setup_page: None,
            cognito_domain,
            microsoft_authority,
        }
    }

    /// Records what the main window starts on. The bundled setup page can only be navigated to
    /// when it is that starting page (initial load and reload); a window that starts on the
    /// application never shows it.
    pub fn starting_on(mut self, target: &config::WindowTarget) -> Self {
        self.setup_page = match target {
            config::WindowTarget::App(_) => None,
            config::WindowTarget::SetupPage(path) => Some(SetupPage {
                fragment: path
                    .split_once('#')
                    .map(|(_, fragment)| fragment.to_string()),
            }),
        };
        self
    }

    /// Returns true for `http(s)` pages of the application itself (not of an additional origin).
    pub fn is_app_page(&self, url: &Url) -> bool {
        is_http(url) && contains_origin(&self.app_origins, url)
    }

    /// Classifies a navigation target.
    pub fn decide(&self, url: &Url) -> NavigationDecision {
        if config::is_external_oauth_url_with_domains(
            url,
            self.cognito_domain.as_deref(),
            self.microsoft_authority.as_deref(),
        ) {
            return NavigationDecision::IdentityProvider;
        }

        if is_bundled_page_url(url) {
            return if self.is_starting_setup_page(url) || is_bundled_licenses_page(url) {
                NavigationDecision::InWindow
            } else {
                NavigationDecision::Blocked
            };
        }

        if is_blank_document_url(url) {
            return NavigationDecision::InWindow;
        }

        match url.scheme() {
            "http" | "https" => {
                if self.is_app_page(url) && is_os_browser_only_app_path(url.path()) {
                    NavigationDecision::External
                } else if self.matches_in_window_origin(url) {
                    NavigationDecision::InWindow
                } else {
                    NavigationDecision::External
                }
            }
            // Blob URLs can only be created by a page of the origin they embed.
            "blob" if self.matches_in_window_origin(url) => NavigationDecision::InWindow,
            _ => NavigationDecision::Blocked,
        }
    }

    /// Classifies the target of a `target="_blank"` link or a `window.open()` call.
    ///
    /// Only pages of the application itself move into the main window. Additional origins are
    /// meant for embedded frames, so a new window for one of them is an external link.
    pub fn new_window_outcome(&self, url: &Url) -> NewWindowOutcome {
        match self.decide(url) {
            NavigationDecision::IdentityProvider => {
                NewWindowOutcome::Handoff(Handoff::IdentityProvider)
            }
            NavigationDecision::External => NewWindowOutcome::Handoff(Handoff::External),
            NavigationDecision::Blocked => NewWindowOutcome::Ignore,
            NavigationDecision::InWindow => {
                if self.is_app_page(url) {
                    NewWindowOutcome::LoadInMainWindow
                } else if is_http(url) && contains_origin(&self.extra_origins, url) {
                    NewWindowOutcome::Handoff(Handoff::External)
                } else {
                    NewWindowOutcome::Ignore
                }
            }
        }
    }

    /// Plans what the navigation handler does for `url` at `now`, taking a rate limit slot when
    /// the URL is handed to the OS.
    pub fn plan_navigation(
        &self,
        throttles: &HandoffThrottles,
        url: &Url,
        now: Instant,
    ) -> NavigationPlan {
        let outcome = self.decide(url).navigation_outcome();
        let (open_in_os, refusal) = match outcome.handoff {
            Some(handoff) => plan_handoff(throttles, handoff, now),
            None if outcome.load_in_webview => (false, None),
            None => (false, Some(Refusal::NotAllowed)),
        };

        NavigationPlan {
            load_in_webview: outcome.load_in_webview,
            open_in_os,
            refusal,
        }
    }

    /// Plans what the navigation handler does for `<scheme>://licenses` at `now`.
    ///
    /// The WebView never loads the link itself. On desktop the notice opens with the OS browser,
    /// so the request takes the same rate limit slot as an ordinary external link: a page cannot
    /// use the link to open browser tabs without limit.
    pub fn plan_licenses(&self, throttles: &HandoffThrottles, now: Instant) -> NavigationPlan {
        let (open_in_os, refusal) = plan_handoff(throttles, Handoff::External, now);
        NavigationPlan {
            load_in_webview: false,
            open_in_os,
            refusal,
        }
    }

    /// Plans what the new-window handler does for `url` at `now`, taking a rate limit slot when
    /// the URL is handed to the OS.
    pub fn plan_new_window(
        &self,
        throttles: &HandoffThrottles,
        url: &Url,
        now: Instant,
    ) -> NewWindowPlan {
        let (navigate_main_window, (open_in_os, refusal)) = match self.new_window_outcome(url) {
            NewWindowOutcome::LoadInMainWindow => (true, (false, None)),
            NewWindowOutcome::Handoff(handoff) => (false, plan_handoff(throttles, handoff, now)),
            NewWindowOutcome::Ignore => (false, (false, Some(Refusal::NotAllowed))),
        };

        NewWindowPlan {
            navigate_main_window,
            open_in_os,
            refusal,
        }
    }

    /// Prepares a URL for hand-off to the OS browser.
    ///
    /// When the URL is a sign-in request to a supported identity provider whose `redirect_uri`
    /// targets this application's `/api/auth/callback/<provider>` endpoint and carries a single
    /// non-empty `state` parameter, prefixes `state` with [`NATIVE_OAUTH_STATE_PREFIX`] so the
    /// web callback hands the authorization response back to the native shell via deep link.
    /// All other URLs (ordinary external links, logout URLs, third-party OAuth requests) are
    /// returned unchanged.
    pub fn prepare_handoff_url(&self, url: &Url) -> Url {
        if self.decide(url) != NavigationDecision::IdentityProvider {
            return url.clone();
        }

        let pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();

        let redirect_uris: Vec<&str> = pairs
            .iter()
            .filter(|(key, _)| key == "redirect_uri")
            .map(|(_, value)| value.as_str())
            .collect();
        if redirect_uris.len() != 1 {
            return url.clone();
        }
        let Ok(redirect_url) = Url::parse(redirect_uris[0]) else {
            return url.clone();
        };
        if !self.is_app_page(&redirect_url) || !is_supported_auth_callback_path(redirect_url.path())
        {
            return url.clone();
        }

        let states: Vec<&str> = pairs
            .iter()
            .filter(|(key, _)| key == "state")
            .map(|(_, value)| value.as_str())
            .collect();
        if states.len() != 1
            || states[0].is_empty()
            || states[0].starts_with(NATIVE_OAUTH_STATE_PREFIX)
        {
            return url.clone();
        }

        let mut tagged = url.clone();
        {
            let mut query = tagged.query_pairs_mut();
            query.clear();
            for (key, value) in &pairs {
                if key == "state" {
                    query.append_pair(key, &format!("{NATIVE_OAUTH_STATE_PREFIX}{value}"));
                } else {
                    query.append_pair(key, value);
                }
            }
        }
        tagged
    }

    fn matches_in_window_origin(&self, url: &Url) -> bool {
        contains_origin(&self.app_origins, url) || contains_origin(&self.extra_origins, url)
    }

    /// `url` is already known to be on the bundled origin. Tauri loads the setup page as the
    /// bare origin, or as `/index.html` when the path carries a fragment. The page without a
    /// fragment shows no notice, so it is accepted as well.
    fn is_starting_setup_page(&self, url: &Url) -> bool {
        let Some(setup_page) = &self.setup_page else {
            return false;
        };

        let is_setup_path = match url.path() {
            "" | "/" => true,
            path => path.strip_prefix('/') == Some(config::SETUP_PAGE),
        };

        is_setup_path
            && url.query().is_none()
            && (url.fragment().is_none() || url.fragment() == setup_page.fragment.as_deref())
    }
}

fn plan_handoff(
    throttles: &HandoffThrottles,
    handoff: Handoff,
    now: Instant,
) -> (bool, Option<Refusal>) {
    if throttles.try_acquire_at(handoff, now) {
        (true, None)
    } else {
        (false, Some(Refusal::RateLimited))
    }
}

fn is_http(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn is_supported_auth_callback_path(path: &str) -> bool {
    matches!(
        path,
        "/api/auth/callback/google" | "/api/auth/callback/cognito" | "/api/auth/callback/microsoft"
    )
}

/// App paths that require browser-bound passkey / Managed Login cookies and therefore must open
/// directly in the OS browser instead of the native shell WebView.
///
/// Decodes percent-encoded bytes before matching so encoded variants such as `/account/%70asskey`
/// do not bypass the external handoff and load inside the WebView.
fn is_os_browser_only_app_path(path: &str) -> bool {
    let decoded = decode_percent_encoded_path(path);
    decoded == "/account/passkey" || decoded.starts_with("/account/passkey/")
}

fn decode_percent_encoded_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn http_origins<'a>(urls: impl IntoIterator<Item = &'a Url>) -> Vec<Origin> {
    let mut origins: Vec<Origin> = Vec::new();
    for url in urls {
        if !is_http(url) {
            continue;
        }
        let origin = url.origin();
        if origin.is_tuple() && !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    origins
}

fn contains_origin(origins: &[Origin], url: &Url) -> bool {
    let origin = url.origin();
    origin.is_tuple() && origins.contains(&origin)
}

/// Returns the internal URL for a bundled asset on the current platform.
pub fn bundled_page_url_for(page: &str, http_localhost_origin: bool) -> Url {
    let base = if http_localhost_origin {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    Url::parse(base)
        .expect("static bundled origin URL must parse")
        .join(page.trim_start_matches('/'))
        .expect("bundled page path must be valid")
}

/// Returns the internal URL for a bundled asset on this platform.
pub fn bundled_page_url(page: &str) -> Url {
    bundled_page_url_for(page, cfg!(any(windows, target_os = "android")))
}

/// Returns true for the bundled license notice or viewer HTML pages on Tauri's internal origin.
/// Fragments are allowed so overview anchors (`#Apache-2.0`) work inside `licenses.html`.
pub fn is_bundled_licenses_page(url: &Url) -> bool {
    is_bundled_page_url(url)
        && url.query().is_none()
        && matches!(
            url.path().strip_prefix('/'),
            Some(config::LICENSES_PAGE | config::LICENSES_VIEWER_PAGE)
        )
}

/// Returns true when the bundled license viewer requests returning to the app.
pub fn is_licenses_back_url(url: &Url) -> bool {
    is_bundled_page_url(url) && url.path() == config::LICENSES_BACK_PATH && url.query().is_none()
}

/// Returns true for URLs on Tauri's internal origin, which serves the bundled setup page.
pub fn is_bundled_page_url(url: &Url) -> bool {
    is_bundled_page_url_for(url, cfg!(any(windows, target_os = "android")))
}

/// Tauri serves bundled assets from `tauri://localhost`, or from `http(s)://tauri.localhost` on
/// platforms whose WebView cannot register custom schemes as origins (Windows and Android).
pub fn is_bundled_page_url_for(url: &Url, http_localhost_origin: bool) -> bool {
    if url.port().is_some() {
        return false;
    }

    if http_localhost_origin {
        is_http(url) && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    }
}

/// Empty documents (`about:blank`, `about:srcdoc`) inherit the origin of the page that created
/// them and are what frames show before their first load.
fn is_blank_document_url(url: &Url) -> bool {
    url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc")
}

/// Allows at most one event per interval and drops the rest.
#[derive(Debug)]
pub struct OpenThrottle {
    interval: Duration,
    last_open: Mutex<Option<Instant>>,
}

impl OpenThrottle {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            last_open: Mutex::new(None),
        }
    }

    /// Returns true when an event may happen at `now`, and records it.
    pub fn try_acquire_at(&self, now: Instant) -> bool {
        let mut last_open = self
            .last_open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        match *last_open {
            Some(previous) if now.saturating_duration_since(previous) < self.interval => false,
            _ => {
                *last_open = Some(now);
                true
            }
        }
    }
}

/// Rate limits for hand-offs to the OS, one per [`Handoff`] kind, so that an external link opened
/// just before a sign-in never causes the sign-in page to be dropped.
#[derive(Debug)]
pub struct HandoffThrottles {
    identity_provider: OpenThrottle,
    external: OpenThrottle,
}

impl HandoffThrottles {
    pub fn new(interval: Duration) -> Self {
        Self {
            identity_provider: OpenThrottle::new(interval),
            external: OpenThrottle::new(interval),
        }
    }

    /// Returns true when a hand-off of this kind may happen at `now`, and records it.
    pub fn try_acquire_at(&self, handoff: Handoff, now: Instant) -> bool {
        match handoff {
            Handoff::IdentityProvider => self.identity_provider.try_acquire_at(now),
            Handoff::External => self.external.try_acquire_at(now),
        }
    }
}

impl Default for HandoffThrottles {
    fn default() -> Self {
        Self::new(EXTERNAL_OPEN_INTERVAL)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    fn policy_for(app_url: &str) -> NavigationPolicy {
        NavigationPolicy::new([&url(app_url)], [], None, None)
    }

    #[test]
    fn keeps_only_the_app_origin_in_the_window() {
        let policy = policy_for("https://app.example.com/dashboard");

        for same_origin in [
            "https://app.example.com/",
            "https://app.example.com:443/todos?filter=active#top",
            "https://APP.example.com/api/auth/callback/google?code=abc",
        ] {
            assert_eq!(
                policy.decide(&url(same_origin)),
                NavigationDecision::InWindow,
                "{same_origin}"
            );
            assert!(policy.is_app_page(&url(same_origin)), "{same_origin}");
        }

        for other_origin in [
            "http://app.example.com/",
            "https://app.example.com:8443/",
            "https://sub.app.example.com/",
            "https://app.example.com.evil.example/",
            "https://app.example.com@evil.example/",
            "https://example.com/",
            "https://other-service.a.run.app/",
        ] {
            assert_eq!(
                policy.decide(&url(other_origin)),
                NavigationDecision::External,
                "{other_origin}"
            );
            assert!(!policy.is_app_page(&url(other_origin)), "{other_origin}");
        }
    }

    #[test]
    fn routes_passkey_management_pages_to_the_os_browser() {
        let policy = policy_for("https://app.example.com/dashboard");

        for passkey_url in [
            "https://app.example.com/account/passkey",
            "https://app.example.com/account/passkey/",
            "https://app.example.com/account/passkey?result=success",
            "https://app.example.com/account/passkey/callback?code=abc&state=xyz",
            "https://app.example.com/account/%70asskey",
            "https://app.example.com/%61ccount/%70asskey/callback?code=abc",
            "https://app.example.com/account/passkey%2Fcallback",
        ] {
            assert_eq!(
                policy.decide(&url(passkey_url)),
                NavigationDecision::External,
                "{passkey_url}"
            );
            assert_eq!(
                policy.new_window_outcome(&url(passkey_url)),
                NewWindowOutcome::Handoff(Handoff::External),
                "{passkey_url}"
            );
        }

        // Unrelated app paths stay inside the WebView.
        for in_window_url in [
            "https://app.example.com/account",
            "https://app.example.com/account/profile",
            "https://app.example.com/account/passkey-help",
        ] {
            assert_eq!(
                policy.decide(&url(in_window_url)),
                NavigationDecision::InWindow,
                "{in_window_url}"
            );
        }
    }

    #[test]
    fn compares_scheme_host_and_port_of_a_local_dev_origin() {
        let policy = policy_for("http://localhost:5173");

        assert_eq!(
            policy.decide(&url("http://localhost:5173/login")),
            NavigationDecision::InWindow
        );
        assert_eq!(
            policy.decide(&url("http://localhost:4173/login")),
            NavigationDecision::External
        );
        assert_eq!(
            policy.decide(&url("https://localhost:5173/login")),
            NavigationDecision::External
        );
        assert_eq!(
            policy.decide(&url("http://127.0.0.1:5173/login")),
            NavigationDecision::External
        );
    }

    #[test]
    fn sends_identity_provider_pages_to_the_os_browser() {
        let policy = NavigationPolicy::new(
            [&url("https://app.example.com")],
            [],
            Some("auth.example.com".to_string()),
            Some("contoso.ciamlogin.com".to_string()),
        );

        for sign_in in [
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
            "https://demo.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize",
            "https://auth.example.com/oauth2/authorize",
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://contoso.ciamlogin.com/tenant/oauth2/v2.0/authorize",
        ] {
            assert_eq!(
                policy.decide(&url(sign_in)),
                NavigationDecision::IdentityProvider,
                "{sign_in}"
            );
        }

        // Custom identity provider hosts only count when they are configured.
        let without_custom_hosts = policy_for("https://app.example.com");
        assert_eq!(
            without_custom_hosts.decide(&url("https://auth.example.com/oauth2/authorize")),
            NavigationDecision::External
        );
    }

    #[test]
    fn blocks_other_schemes() {
        let policy = policy_for("https://app.example.com");

        for blocked in [
            "javascript:alert(1)",
            "data:text/html,<h1>hello</h1>",
            "file:///etc/hosts",
            "ftp://app.example.com/file",
            "ws://app.example.com/socket",
            "mailto:someone@example.com?subject=Hello",
            "tel:+10000000000",
            "sms:+10000000000",
            "about:config",
            "customscheme://app.example.com/",
            "blob:https://evil.example/5f2b6c2e-0000-4000-8000-000000000000",
            "blob:null/5f2b6c2e-0000-4000-8000-000000000000",
        ] {
            assert_eq!(
                policy.decide(&url(blocked)),
                NavigationDecision::Blocked,
                "{blocked}"
            );
            assert_eq!(
                policy.new_window_outcome(&url(blocked)),
                NewWindowOutcome::Ignore,
                "{blocked}"
            );
            assert!(!policy.is_app_page(&url(blocked)), "{blocked}");
        }
    }

    #[test]
    fn allows_blank_documents_and_app_origin_blobs() {
        let policy = policy_for("https://app.example.com");

        for in_window in [
            "about:blank",
            "about:srcdoc",
            "blob:https://app.example.com/5f2b6c2e-0000-4000-8000-000000000000",
        ] {
            assert_eq!(
                policy.decide(&url(in_window)),
                NavigationDecision::InWindow,
                "{in_window}"
            );
            // Only real application pages are candidates for an in-window redirect.
            assert!(!policy.is_app_page(&url(in_window)), "{in_window}");
            assert_eq!(
                policy.new_window_outcome(&url(in_window)),
                NewWindowOutcome::Ignore,
                "{in_window}"
            );
        }
    }

    #[test]
    fn without_an_app_origin_no_remote_page_stays_in_the_window() {
        let policy = NavigationPolicy::default();

        assert_eq!(
            policy.decide(&url("https://app.example.com/")),
            NavigationDecision::External
        );
        assert_eq!(
            policy.decide(&url("http://localhost:5173/")),
            NavigationDecision::External
        );
        assert_eq!(
            policy.decide(&url("blob:https://app.example.com/id")),
            NavigationDecision::Blocked
        );
        assert_eq!(
            policy.decide(&url("about:blank")),
            NavigationDecision::InWindow
        );
    }

    #[test]
    fn additional_origins_load_in_the_window_only_when_listed_exactly() {
        let app = url("https://app.example.com");
        let embed = url("https://embed.example.net/widget");
        let not_http = url("ftp://files.example.net/");
        let policy = NavigationPolicy::new([&app], [&embed, &not_http], None, None);

        assert_eq!(
            policy.decide(&url("https://embed.example.net/frame?id=1")),
            NavigationDecision::InWindow
        );
        assert_eq!(
            policy.decide(&url("blob:https://embed.example.net/id")),
            NavigationDecision::InWindow
        );
        assert_eq!(
            policy.decide(&url("https://other.example.net/frame")),
            NavigationDecision::External
        );
        assert_eq!(
            policy.decide(&url("ftp://files.example.net/")),
            NavigationDecision::Blocked
        );
    }

    #[test]
    fn additional_origins_are_not_application_pages() {
        let app = url("https://app.example.com");
        let embed = url("https://embed.example.net");
        let policy = NavigationPolicy::new([&app], [&embed], None, None);

        assert!(policy.is_app_page(&url("https://app.example.com/reports")));
        assert!(!policy.is_app_page(&url("https://embed.example.net/frame")));

        // A new window for an additional origin is an external link, not an in-window page.
        assert_eq!(
            policy.new_window_outcome(&url("https://embed.example.net/frame")),
            NewWindowOutcome::Handoff(Handoff::External)
        );
        assert_eq!(
            policy.new_window_outcome(&url("blob:https://embed.example.net/id")),
            NewWindowOutcome::Ignore
        );
    }

    #[test]
    fn navigation_outcome_loads_only_in_window_decisions() {
        assert_eq!(
            NavigationDecision::InWindow.navigation_outcome(),
            NavigationOutcome {
                load_in_webview: true,
                handoff: None
            }
        );
        assert_eq!(
            NavigationDecision::IdentityProvider.navigation_outcome(),
            NavigationOutcome {
                load_in_webview: false,
                handoff: Some(Handoff::IdentityProvider)
            }
        );
        assert_eq!(
            NavigationDecision::External.navigation_outcome(),
            NavigationOutcome {
                load_in_webview: false,
                handoff: Some(Handoff::External)
            }
        );
        assert_eq!(
            NavigationDecision::Blocked.navigation_outcome(),
            NavigationOutcome {
                load_in_webview: false,
                handoff: None
            }
        );
    }

    #[test]
    fn new_window_outcome_follows_the_navigation_policy() {
        let policy = NavigationPolicy::new(
            [&url("https://app.example.com")],
            [],
            Some("auth.example.com".to_string()),
            None,
        );

        assert_eq!(
            policy.new_window_outcome(&url("https://app.example.com/reports/1")),
            NewWindowOutcome::LoadInMainWindow
        );
        assert_eq!(
            policy.new_window_outcome(&url("https://example.com/docs")),
            NewWindowOutcome::Handoff(Handoff::External)
        );
        assert_eq!(
            policy.new_window_outcome(&url("https://accounts.google.com/o/oauth2/v2/auth")),
            NewWindowOutcome::Handoff(Handoff::IdentityProvider)
        );
        assert_eq!(
            policy.new_window_outcome(&url("https://auth.example.com/oauth2/authorize")),
            NewWindowOutcome::Handoff(Handoff::IdentityProvider)
        );
        assert_eq!(
            policy.new_window_outcome(&url("javascript:void(0)")),
            NewWindowOutcome::Ignore
        );

        // The bundled page is never a reason to navigate the main window.
        assert_eq!(
            policy.new_window_outcome(&bundled("/index.html")),
            NewWindowOutcome::Ignore
        );
    }

    #[test]
    fn identifies_the_bundled_page_origin_per_platform() {
        let custom_scheme = url("tauri://localhost/index.html#app-url-insecure");
        let http_localhost = url("http://tauri.localhost/index.html");
        let https_localhost = url("https://tauri.localhost/");

        assert!(is_bundled_page_url_for(&custom_scheme, false));
        assert!(!is_bundled_page_url_for(&http_localhost, false));
        assert!(!is_bundled_page_url_for(&https_localhost, false));
        assert!(!is_bundled_page_url_for(
            &url("tauri://evil.example/"),
            false
        ));

        assert!(is_bundled_page_url_for(&http_localhost, true));
        assert!(is_bundled_page_url_for(&https_localhost, true));
        assert!(!is_bundled_page_url_for(&custom_scheme, true));
        assert!(!is_bundled_page_url_for(
            &url("http://tauri.localhost:8080/"),
            true
        ));
        assert!(!is_bundled_page_url_for(
            &url("http://tauri.localhost.evil.example/"),
            true
        ));

        let bundled_here = if cfg!(any(windows, target_os = "android")) {
            http_localhost
        } else {
            custom_scheme
        };
        assert!(is_bundled_page_url(&bundled_here));
    }

    /// URLs on the bundled origin of the platform the tests run on.
    fn bundled(path_and_fragment: &str) -> Url {
        let origin = if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        url(&format!("{origin}{path_and_fragment}"))
    }

    fn setup_page_policy(path: &str) -> NavigationPolicy {
        NavigationPolicy::default().starting_on(&config::WindowTarget::SetupPage(path.to_string()))
    }

    #[test]
    fn setup_page_loads_only_as_the_page_the_window_started_on() {
        let with_notice = setup_page_policy("index.html#app-url-insecure");

        // Initial load and reload. Without a fragment the page shows no notice.
        for starting_page in [
            "/index.html#app-url-insecure",
            "/index.html",
            "/",
            "",
            "/#app-url-insecure",
        ] {
            assert_eq!(
                with_notice.decide(&bundled(starting_page)),
                NavigationDecision::InWindow,
                "{starting_page}"
            );
        }

        for other in [
            "/index.html#app-url-scheme",
            "/index.html#app-url-invalid",
            "/index.html#",
            "/index.html?x=1#app-url-insecure",
            "/setup.css",
            "/other.html#app-url-insecure",
            "/index.html/#app-url-insecure",
        ] {
            assert_eq!(
                with_notice.decide(&bundled(other)),
                NavigationDecision::Blocked,
                "{other}"
            );
        }

        let without_notice = setup_page_policy("index.html");
        for starting_page in ["", "/", "/index.html"] {
            assert_eq!(
                without_notice.decide(&bundled(starting_page)),
                NavigationDecision::InWindow,
                "{starting_page}"
            );
        }
        for notice in [
            "/index.html#app-url-insecure",
            "/#app-url-scheme",
            "/index.html#app-url-invalid",
        ] {
            assert_eq!(
                without_notice.decide(&bundled(notice)),
                NavigationDecision::Blocked,
                "{notice}"
            );
        }
    }

    #[test]
    fn a_window_started_on_the_application_never_shows_the_setup_page() {
        let app = url("https://app.example.com");
        let started_on_app = NavigationPolicy::new([&app], [], None, None)
            .starting_on(&config::WindowTarget::App(app.clone()));

        for policy in [
            started_on_app,
            policy_for("https://app.example.com"),
            NavigationPolicy::default(),
        ] {
            for page in [
                "",
                "/",
                "/index.html",
                "/index.html#app-url-insecure",
                "/index.html#app-url-scheme",
                "/index.html#app-url-invalid",
            ] {
                assert_eq!(
                    policy.decide(&bundled(page)),
                    NavigationDecision::Blocked,
                    "{page}"
                );
                assert_eq!(
                    policy.new_window_outcome(&bundled(page)),
                    NewWindowOutcome::Ignore,
                    "{page}"
                );
            }
        }

        // The setup page itself is never opened through a new-window request either.
        assert_eq!(
            setup_page_policy("index.html").new_window_outcome(&bundled("/index.html")),
            NewWindowOutcome::Ignore
        );
    }

    /// One URL of every kind the handlers can see.
    fn every_kind_of_url() -> Vec<Url> {
        vec![
            url("https://app.example.com/reports/1"),
            url("https://embed.example.net/frame"),
            url("https://example.com/docs"),
            url("https://accounts.google.com/o/oauth2/v2/auth"),
            url("about:blank"),
            url("about:srcdoc"),
            url("blob:https://app.example.com/5f2b6c2e-0000-4000-8000-000000000000"),
            url("blob:https://evil.example/5f2b6c2e-0000-4000-8000-000000000000"),
            url("mailto:someone@example.com"),
            url("tel:+10000000000"),
            url("javascript:void(0)"),
            url("data:text/html,<h1>hello</h1>"),
            url("file:///etc/hosts"),
            url("customscheme://app.example.com/"),
            bundled("/index.html"),
            bundled("/index.html#app-url-insecure"),
        ]
    }

    fn plan_policies() -> Vec<NavigationPolicy> {
        let app = url("https://app.example.com");
        let embed = url("https://embed.example.net");
        vec![
            NavigationPolicy::new([&app], [&embed], None, None),
            NavigationPolicy::new([&app], [&embed], None, None)
                .starting_on(&config::WindowTarget::App(app.clone())),
            setup_page_policy("index.html#app-url-insecure"),
            NavigationPolicy::default(),
        ]
    }

    #[test]
    fn navigation_plan_loads_or_hands_off_or_refuses() {
        let app = url("https://app.example.com");
        let policy = NavigationPolicy::new([&app], [], None, None);
        let throttles = HandoffThrottles::default();
        let start = Instant::now();

        assert_eq!(
            policy.plan_navigation(&throttles, &url("https://app.example.com/todos"), start),
            NavigationPlan {
                load_in_webview: true,
                open_in_os: false,
                refusal: None
            }
        );

        let external = url("https://example.com/docs");
        assert_eq!(
            policy.plan_navigation(&throttles, &external, start),
            NavigationPlan {
                load_in_webview: false,
                open_in_os: true,
                refusal: None
            }
        );
        // A second external link within the interval is dropped, not loaded.
        assert_eq!(
            policy.plan_navigation(&throttles, &external, start + Duration::from_millis(300)),
            NavigationPlan {
                load_in_webview: false,
                open_in_os: false,
                refusal: Some(Refusal::RateLimited)
            }
        );

        // Sign-in pages have their own limit.
        let sign_in = url("https://accounts.google.com/o/oauth2/v2/auth");
        assert_eq!(
            policy.plan_navigation(&throttles, &sign_in, start + Duration::from_millis(300)),
            NavigationPlan {
                load_in_webview: false,
                open_in_os: true,
                refusal: None
            }
        );
        assert_eq!(
            policy.plan_navigation(&throttles, &sign_in, start + Duration::from_millis(600)),
            NavigationPlan {
                load_in_webview: false,
                open_in_os: false,
                refusal: Some(Refusal::RateLimited)
            }
        );

        for not_opened in [
            url("mailto:someone@example.com"),
            url("tel:+10000000000"),
            url("javascript:void(0)"),
            bundled("/index.html#app-url-insecure"),
        ] {
            assert_eq!(
                policy.plan_navigation(&throttles, &not_opened, start + EXTERNAL_OPEN_INTERVAL),
                NavigationPlan {
                    load_in_webview: false,
                    open_in_os: false,
                    refusal: Some(Refusal::NotAllowed)
                },
                "{not_opened}"
            );
        }

        // Refused requests take no rate limit slot.
        assert_eq!(
            policy.plan_navigation(&throttles, &external, start + EXTERNAL_OPEN_INTERVAL),
            NavigationPlan {
                load_in_webview: false,
                open_in_os: true,
                refusal: None
            }
        );
    }

    #[test]
    fn navigation_plan_never_loads_and_hands_off_the_same_request() {
        for policy in plan_policies() {
            for target in every_kind_of_url() {
                let throttles = HandoffThrottles::default();
                let plan = policy.plan_navigation(&throttles, &target, Instant::now());

                assert_eq!(
                    plan.load_in_webview,
                    policy.decide(&target) == NavigationDecision::InWindow,
                    "{target}"
                );
                assert!(!(plan.load_in_webview && plan.open_in_os), "{target}");
                assert_eq!(
                    plan.refusal.is_some(),
                    !plan.load_in_webview && !plan.open_in_os,
                    "{target}"
                );
            }
        }
    }

    #[test]
    fn new_window_plan_routes_each_kind_of_request() {
        let app = url("https://app.example.com");
        let embed = url("https://embed.example.net");
        let policy = NavigationPolicy::new([&app], [&embed], None, None);
        let throttles = HandoffThrottles::default();
        let start = Instant::now();

        assert_eq!(
            policy.plan_new_window(&throttles, &url("https://app.example.com/reports/1"), start),
            NewWindowPlan {
                navigate_main_window: true,
                open_in_os: false,
                refusal: None
            }
        );

        // Additional origins and other sites open in the OS browser and share one limit.
        assert_eq!(
            policy.plan_new_window(&throttles, &url("https://embed.example.net/frame"), start),
            NewWindowPlan {
                navigate_main_window: false,
                open_in_os: true,
                refusal: None
            }
        );
        assert_eq!(
            policy.plan_new_window(
                &throttles,
                &url("https://example.com/docs"),
                start + Duration::from_millis(300)
            ),
            NewWindowPlan {
                navigate_main_window: false,
                open_in_os: false,
                refusal: Some(Refusal::RateLimited)
            }
        );
        assert_eq!(
            policy.plan_new_window(
                &throttles,
                &url("https://accounts.google.com/o/oauth2/v2/auth"),
                start + Duration::from_millis(300)
            ),
            NewWindowPlan {
                navigate_main_window: false,
                open_in_os: true,
                refusal: None
            }
        );

        for nothing_happens in [
            url("about:blank"),
            url("blob:https://app.example.com/5f2b6c2e-0000-4000-8000-000000000000"),
            url("mailto:someone@example.com"),
            url("tel:+10000000000"),
            url("javascript:void(0)"),
            bundled("/index.html"),
        ] {
            assert_eq!(
                policy.plan_new_window(
                    &throttles,
                    &nothing_happens,
                    start + EXTERNAL_OPEN_INTERVAL
                ),
                NewWindowPlan {
                    navigate_main_window: false,
                    open_in_os: false,
                    refusal: Some(Refusal::NotAllowed)
                },
                "{nothing_happens}"
            );
        }
    }

    #[test]
    fn new_window_plan_moves_only_app_pages_to_the_main_window() {
        for policy in plan_policies() {
            for target in every_kind_of_url() {
                let throttles = HandoffThrottles::default();
                let now = Instant::now();

                for plan in [
                    policy.plan_new_window(&throttles, &target, now),
                    // The same request again, this time rate limited where that applies.
                    policy.plan_new_window(&throttles, &target, now),
                ] {
                    assert!(!(plan.navigate_main_window && plan.open_in_os), "{target}");
                    assert_eq!(
                        plan.navigate_main_window,
                        policy.is_app_page(&target),
                        "{target}"
                    );
                }
            }
        }
    }

    #[test]
    fn throttle_allows_one_open_per_interval_and_drops_the_rest() {
        let throttle = OpenThrottle::new(EXTERNAL_OPEN_INTERVAL);
        let start = Instant::now();

        assert!(throttle.try_acquire_at(start));
        assert!(!throttle.try_acquire_at(start));
        assert!(!throttle.try_acquire_at(start + Duration::from_millis(500)));
        assert!(!throttle.try_acquire_at(start + Duration::from_millis(999)));

        // Dropped attempts do not push the next allowed open further out.
        assert!(throttle.try_acquire_at(start + Duration::from_millis(1000)));
        assert!(!throttle.try_acquire_at(start + Duration::from_millis(1500)));
        assert!(throttle.try_acquire_at(start + Duration::from_millis(2000)));

        // A clock reading older than the last open never panics and stays throttled.
        assert!(!throttle.try_acquire_at(start));
    }

    #[test]
    fn sign_in_and_external_links_are_rate_limited_separately() {
        let throttles = HandoffThrottles::default();
        let start = Instant::now();

        // An external link opened just before a sign-in does not drop the sign-in page.
        assert!(throttles.try_acquire_at(Handoff::External, start));
        assert!(throttles.try_acquire_at(Handoff::IdentityProvider, start));

        // Each kind is still limited to one hand-off per interval.
        let soon = start + Duration::from_millis(400);
        assert!(!throttles.try_acquire_at(Handoff::External, soon));
        assert!(!throttles.try_acquire_at(Handoff::IdentityProvider, soon));

        let later = start + EXTERNAL_OPEN_INTERVAL;
        assert!(throttles.try_acquire_at(Handoff::IdentityProvider, later));
        assert!(throttles.try_acquire_at(Handoff::External, later));
    }

    #[test]
    fn prepare_handoff_url_prefixes_state_for_supported_app_oauth_callbacks() {
        let policy = NavigationPolicy::new(
            [&url("https://app.example.com")],
            [],
            Some("auth.example.com".to_string()),
            Some("contoso.ciamlogin.com".to_string()),
        );

        for (raw, expected_redirect) in [
            (
                "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=g1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=rawstate123&scope=openid+email",
                "https://app.example.com/api/auth/callback/google",
            ),
            (
                "https://demo.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fcognito&state=rawstate123",
                "https://app.example.com/api/auth/callback/cognito",
            ),
            (
                "https://auth.example.com/oauth2/authorize?client_id=c2&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fcognito&state=rawstate123",
                "https://app.example.com/api/auth/callback/cognito",
            ),
            (
                "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/authorize?client_id=m1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fmicrosoft&state=rawstate123&code_challenge=abc",
                "https://app.example.com/api/auth/callback/microsoft",
            ),
            (
                "https://contoso.ciamlogin.com/tenant-1/oauth2/v2.0/authorize?client_id=m2&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fmicrosoft&state=rawstate123",
                "https://app.example.com/api/auth/callback/microsoft",
            ),
        ] {
            let input = url(raw);
            let prepared = policy.prepare_handoff_url(&input);
            let params: Vec<(String, String)> = prepared
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();

            assert!(
                params.contains(&(
                    "state".to_string(),
                    format!("{NATIVE_OAUTH_STATE_PREFIX}rawstate123")
                )),
                "{prepared}"
            );
            assert!(
                params.contains(&("redirect_uri".to_string(), expected_redirect.to_string())),
                "{prepared}"
            );
            // Tagging is idempotent.
            assert_eq!(policy.prepare_handoff_url(&prepared), prepared);
        }
    }

    #[test]
    fn prepare_handoff_url_changes_only_the_state_parameter() {
        let policy = NavigationPolicy::new([&url("https://app.example.com")], [], None, None);

        // Every other parameter keeps its value and its position, including PKCE, scope, repeated
        // keys and an encoded `+`.
        let input = url(
            "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=g1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=raw.State-123_~&scope=openid+email+profile&code_challenge=a%2Bb%2Fc-d_e&code_challenge_method=S256&prompt=select_account&resource=r1&resource=r2",
        );
        assert_eq!(
            policy.prepare_handoff_url(&input).as_str(),
            "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=g1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=arat-native.raw.State-123_%7E&scope=openid+email+profile&code_challenge=a%2Bb%2Fc-d_e&code_challenge_method=S256&prompt=select_account&resource=r1&resource=r2"
        );
    }

    #[test]
    fn prepare_handoff_url_leaves_non_app_or_non_oauth_urls_unchanged() {
        let policy = NavigationPolicy::new(
            [&url("https://app.example.com")],
            [&url("https://embed.example.net")],
            None,
            None,
        );

        for unchanged in [
            // Cognito logout has no state or redirect_uri.
            "https://demo.auth.ap-northeast-1.amazoncognito.com/logout?client_id=c1&logout_uri=https%3A%2F%2Fapp.example.com%2Flogin",
            // Foreign redirect_uri must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fevil.example%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=abc",
            // Additional embed origin is not an app page.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fembed.example.net%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=abc",
            // Non-callback path on app origin must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fapp.example.com%2Flogin&state=abc",
            // Unsupported callback provider must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgithub&state=abc",
            // An app callback without any state must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=g1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&scope=openid",
            // Empty or duplicate state must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=",
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=a&state=b",
            // Duplicate redirect_uri must not be tagged.
            "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&state=abc",
            // Ordinary external link must not be tagged.
            "https://example.com/oauth?redirect_uri=https%3A%2F%2Fapp.example.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=abc",
        ] {
            let input = url(unchanged);
            assert_eq!(policy.prepare_handoff_url(&input), input, "{unchanged}");
        }
    }

    #[test]
    fn license_links_share_the_external_rate_limit() {
        let policy = policy_for("https://app.example.com");
        let throttles = HandoffThrottles::default();
        let start = Instant::now();

        let first = policy.plan_licenses(&throttles, start);
        assert!(first.open_in_os);
        assert!(!first.load_in_webview);
        assert_eq!(first.refusal, None);

        let repeated = policy.plan_licenses(&throttles, start);
        assert!(!repeated.open_in_os);
        assert!(!repeated.load_in_webview);
        assert_eq!(repeated.refusal, Some(Refusal::RateLimited));
        assert!(
            !policy
                .plan_navigation(&throttles, &url("https://example.com/"), start)
                .open_in_os
        );

        assert!(
            policy
                .plan_licenses(&throttles, start + EXTERNAL_OPEN_INTERVAL)
                .open_in_os
        );
    }

    #[test]
    fn allows_bundled_license_pages_and_detects_back_url() {
        let app = url("https://app.example.com");
        let policy = NavigationPolicy::new([&app], [], None, None)
            .starting_on(&config::WindowTarget::App(app));

        let viewer = bundled_page_url(config::LICENSES_VIEWER_PAGE);
        let notice = bundled_page_url(config::LICENSES_PAGE);
        let mut notice_hash = notice.clone();
        notice_hash.set_fragment(Some("Apache-2.0"));
        let mut notice_query = notice.clone();
        notice_query.set_query(Some("x=1"));
        let back = bundled_page_url(config::LICENSES_BACK_PATH);

        assert!(is_bundled_licenses_page(&viewer));
        assert!(is_bundled_licenses_page(&notice));
        assert!(is_bundled_licenses_page(&notice_hash));
        assert!(!is_bundled_licenses_page(&notice_query));
        assert!(!is_bundled_licenses_page(&bundled_page_url(
            config::SETUP_PAGE
        )));

        assert_eq!(policy.decide(&viewer), NavigationDecision::InWindow);
        assert_eq!(policy.decide(&notice), NavigationDecision::InWindow);
        assert_eq!(policy.decide(&notice_hash), NavigationDecision::InWindow);
        assert_eq!(policy.decide(&notice_query), NavigationDecision::Blocked);
        assert_eq!(
            policy.decide(&bundled_page_url(config::SETUP_PAGE)),
            NavigationDecision::Blocked
        );

        assert!(is_licenses_back_url(&back));
        assert!(!is_licenses_back_url(&viewer));
        assert!(!is_licenses_back_url(&url(
            "https://app.example.com/back-to-app"
        )));
    }
}
