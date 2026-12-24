use std::sync::{Mutex, MutexGuard};

use url::Url;

use crate::config::DEEP_LINK_SCHEME;

/// Holds deep links until the main WebView has started its first page load.
///
/// On mobile (Android and iOS) the WebView runtime posts the initial page load to the UI thread,
/// so a navigation requested during `setup` runs before it and is then replaced by the initial
/// page. A sign-in callback that cold-starts the app would be lost that way.
#[derive(Debug)]
pub struct DeepLinkGate {
    state: Mutex<GateState>,
}

#[derive(Debug)]
struct GateState {
    is_open: bool,
    held: Vec<Url>,
}

impl DeepLinkGate {
    /// Creates a gate that holds links until [`Self::open`] when `hold_until_first_load` is true,
    /// and that lets every link through otherwise.
    pub fn new(hold_until_first_load: bool) -> Self {
        Self {
            state: Mutex::new(GateState {
                is_open: !hold_until_first_load,
                held: Vec::new(),
            }),
        }
    }

    /// Returns the links to handle now. Links that arrive too early are kept for [`Self::open`]
    /// (deduplicating identical URLs so a launch URL reported by both the OS scene delegate and
    /// upstream runtime is delivered once).
    pub fn admit(&self, urls: Vec<Url>) -> Vec<Url> {
        let mut state = self.lock();
        if state.is_open {
            return urls;
        }
        for url in urls {
            if !state.held.contains(&url) {
                state.held.push(url);
            }
        }
        Vec::new()
    }

    /// Records that the first page load has started and returns the links held until then.
    pub fn open(&self) -> Vec<Url> {
        let mut state = self.lock();
        state.is_open = true;
        std::mem::take(&mut state.held)
    }

    fn lock(&self) -> MutexGuard<'_, GateState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Action resolved from an incoming `DEEP_LINK_SCHEME` URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkAction {
    /// Navigate the main WebView to a validated destination under `app_origin`.
    Navigate(Url),
    /// Open the bundled third-party license notices (OS browser on desktop, viewer on mobile).
    OpenLicenses,
}

/// Returns true when `url` is `<DEEP_LINK_SCHEME>://licenses` (with optional trailing slash).
pub fn is_licenses_deep_link(url: &Url) -> bool {
    if !url.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return false;
    }
    let host = url
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    host == "licenses" && matches!(url.path(), "" | "/")
}

/// Resolves an incoming `DEEP_LINK_SCHEME` deep link into a [`DeepLinkAction`].
///
/// `<scheme>://licenses` does not require `app_origin`, so it still works when a release build
/// has no `APP_URL` configured.
pub fn resolve_deep_link_action(
    deep_link: &Url,
    app_origin: Option<&Url>,
) -> Result<DeepLinkAction, String> {
    if !deep_link.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return Err(format!(
            "Unsupported deep link scheme '{}'; expected '{DEEP_LINK_SCHEME}'.",
            deep_link.scheme()
        ));
    }

    if is_licenses_deep_link(deep_link) {
        return Ok(DeepLinkAction::OpenLicenses);
    }

    let Some(origin) = app_origin else {
        return Err("No application origin is configured for navigation deep links.".to_string());
    };

    resolve_deep_link_navigation(deep_link, origin).map(DeepLinkAction::Navigate)
}

/// Maps an incoming `DEEP_LINK_SCHEME` deep link to a validated destination under `app_origin`.
pub fn resolve_deep_link_navigation(deep_link: &Url, app_origin: &Url) -> Result<Url, String> {
    if !deep_link.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return Err(format!(
            "Unsupported deep link scheme '{}'; expected '{DEEP_LINK_SCHEME}'.",
            deep_link.scheme()
        ));
    }

    let host = deep_link
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    let mut target = match (host.as_str(), deep_link.path()) {
        ("auth", "/callback")
        | ("auth", "/callback/")
        | ("auth", "/callback/google")
        | ("auth", "/callback/google/") => app_origin
            .join("/api/auth/callback/google")
            .map_err(|err| format!("Failed to construct auth callback URL: {err}"))?,
        ("auth", "/callback/cognito") | ("auth", "/callback/cognito/") => app_origin
            .join("/api/auth/callback/cognito")
            .map_err(|err| format!("Failed to construct auth callback URL: {err}"))?,
        ("auth", "/callback/microsoft") | ("auth", "/callback/microsoft/") => app_origin
            .join("/api/auth/callback/microsoft")
            .map_err(|err| format!("Failed to construct auth callback URL: {err}"))?,
        ("open", raw_path) => {
            let relative = sanitize_relative_path(raw_path)?;
            app_origin
                .join(&relative)
                .map_err(|err| format!("Failed to construct deep link target URL: {err}"))?
        }
        _ => {
            return Err(format!(
                "Unsupported deep link target: '{}'.",
                deep_link.as_str()
            ));
        }
    };

    target.set_query(deep_link.query());
    target.set_fragment(None);

    if target.origin() != app_origin.origin() {
        return Err("Deep link resolved outside the allowed application origin.".to_string());
    }

    Ok(target)
}

fn sanitize_relative_path(raw_path: &str) -> Result<String, String> {
    if raw_path.contains('\\') || raw_path.starts_with("//") {
        return Err("Deep link path contains invalid characters.".to_string());
    }

    let trimmed = raw_path.strip_prefix('/').unwrap_or(raw_path);
    if trimmed.is_empty() {
        return Ok("/".to_string());
    }

    for segment in trimmed.split('/') {
        let lower = segment.to_ascii_lowercase();
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || lower.contains("%2e")
            || lower.contains("%2f")
            || lower.contains("%5c")
        {
            return Err("Deep link path contains an invalid segment.".to_string());
        }
    }

    Ok(format!("/{trimmed}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app_origin() -> Url {
        Url::parse("https://agent-ready-app-xyz.a.run.app").unwrap()
    }

    /// Builds a deep link on the configured scheme, so the tests follow `DEEP_LINK_SCHEME`.
    fn deep_link(rest: &str) -> Url {
        Url::parse(&format!("{DEEP_LINK_SCHEME}://{rest}")).unwrap()
    }

    #[test]
    fn maps_auth_callback_deep_link_preserving_query() {
        let link = deep_link("auth/callback?code=abc123&state=xyz789#ignored");
        let resolved = resolve_deep_link_navigation(&link, &app_origin()).unwrap();
        assert_eq!(
            resolved.as_str(),
            "https://agent-ready-app-xyz.a.run.app/api/auth/callback/google?code=abc123&state=xyz789"
        );

        let google = deep_link("auth/callback/google?code=g1&state=s1");
        let resolved_google = resolve_deep_link_navigation(&google, &app_origin()).unwrap();
        assert_eq!(
            resolved_google.as_str(),
            "https://agent-ready-app-xyz.a.run.app/api/auth/callback/google?code=g1&state=s1"
        );

        let cognito = deep_link("auth/callback/cognito?code=c1&state=s2#frag");
        let resolved_cognito = resolve_deep_link_navigation(&cognito, &app_origin()).unwrap();
        assert_eq!(
            resolved_cognito.as_str(),
            "https://agent-ready-app-xyz.a.run.app/api/auth/callback/cognito?code=c1&state=s2"
        );

        let microsoft = deep_link("auth/callback/microsoft?code=m1&state=s3#frag");
        let resolved_microsoft = resolve_deep_link_navigation(&microsoft, &app_origin()).unwrap();
        assert_eq!(
            resolved_microsoft.as_str(),
            "https://agent-ready-app-xyz.a.run.app/api/auth/callback/microsoft?code=m1&state=s3"
        );

        let microsoft_trailing = deep_link("auth/callback/microsoft/?code=m2&state=s4");
        let resolved_microsoft_trailing =
            resolve_deep_link_navigation(&microsoft_trailing, &app_origin()).unwrap();
        assert_eq!(
            resolved_microsoft_trailing.as_str(),
            "https://agent-ready-app-xyz.a.run.app/api/auth/callback/microsoft?code=m2&state=s4"
        );

        let unknown_provider = deep_link("auth/callback/other?code=x");
        assert!(resolve_deep_link_navigation(&unknown_provider, &app_origin()).is_err());
    }

    #[test]
    fn maps_open_route_deep_link_preserving_origin() {
        let todos = deep_link("open/todos?filter=active");
        let resolved = resolve_deep_link_navigation(&todos, &app_origin()).unwrap();
        assert_eq!(
            resolved.as_str(),
            "https://agent-ready-app-xyz.a.run.app/todos?filter=active"
        );

        let root = deep_link("open/");
        let resolved_root = resolve_deep_link_navigation(&root, &app_origin()).unwrap();
        assert_eq!(
            resolved_root.as_str(),
            "https://agent-ready-app-xyz.a.run.app/"
        );
    }

    #[test]
    fn rejects_invalid_schemes_hosts_and_traversal() {
        let origin = app_origin();
        assert!(resolve_deep_link_navigation(
            &Url::parse("https://auth/callback").unwrap(),
            &origin
        )
        .is_err());
        assert!(resolve_deep_link_navigation(&deep_link("unknown/path"), &origin).is_err());
        assert!(resolve_deep_link_navigation(&deep_link("open/%2e%2e%2fsecret"), &origin).is_err());
        assert!(resolve_deep_link_navigation(&deep_link("open/todos//nested"), &origin).is_err());
        assert!(resolve_deep_link_navigation(&deep_link("open//evil.example"), &origin).is_err());
    }

    #[test]
    fn gate_holds_links_until_the_first_page_load_starts() {
        let callback = deep_link("auth/callback/google?code=abc&state=xyz");
        let open = deep_link("open/todos");

        let gate = DeepLinkGate::new(true);
        assert!(gate.admit(vec![callback.clone()]).is_empty());
        // Duplicate cold-start delivery of the same URL is collapsed to a single navigation.
        assert!(gate.admit(vec![callback.clone()]).is_empty());
        assert_eq!(gate.open(), vec![callback.clone()]);
        // Later page loads must not replay the launch link.
        assert!(gate.open().is_empty());
        assert_eq!(gate.admit(vec![open.clone()]), vec![open.clone()]);

        let pass_through = DeepLinkGate::new(false);
        assert_eq!(pass_through.admit(vec![open.clone()]), vec![open]);
        assert!(pass_through.open().is_empty());
    }

    #[test]
    fn resolves_licenses_deep_link_without_requiring_app_origin() {
        for raw in ["licenses", "licenses/"] {
            let link = deep_link(raw);
            assert!(is_licenses_deep_link(&link), "{link}");
            assert_eq!(
                resolve_deep_link_action(&link, None),
                Ok(DeepLinkAction::OpenLicenses)
            );
            assert_eq!(
                resolve_deep_link_action(&link, Some(&app_origin())),
                Ok(DeepLinkAction::OpenLicenses)
            );
        }

        let bad_path = deep_link("licenses/extra");
        assert!(!is_licenses_deep_link(&bad_path));
        assert!(resolve_deep_link_action(&bad_path, Some(&app_origin())).is_err());

        let wrong_scheme = Url::parse("https://licenses/").unwrap();
        assert!(!is_licenses_deep_link(&wrong_scheme));
        assert!(resolve_deep_link_action(&wrong_scheme, Some(&app_origin())).is_err());

        let nav = deep_link("open/todos");
        assert_eq!(
            resolve_deep_link_action(&nav, Some(&app_origin())),
            Ok(DeepLinkAction::Navigate(
                Url::parse("https://agent-ready-app-xyz.a.run.app/todos").unwrap()
            ))
        );
        assert!(resolve_deep_link_action(&nav, None).is_err());
    }
}
