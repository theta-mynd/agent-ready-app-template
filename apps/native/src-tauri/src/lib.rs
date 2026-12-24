pub mod config;
pub mod deep_link;
pub mod identity;
pub mod navigation;

#[cfg(desktop)]
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use config::WindowTarget;
use navigation::{HandoffThrottles, NavigationPolicy, NewWindowPlan, Refusal};
#[cfg(target_os = "macos")]
use tauri::menu::MenuItemKind;
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, Submenu, HELP_SUBMENU_ID};
#[cfg(desktop)]
use tauri::path::BaseDirectory;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[cfg(desktop)]
const THIRD_PARTY_LICENSES_MENU_ID: &str = "third-party-licenses";
#[cfg(any(desktop, test))]
const THIRD_PARTY_LICENSES_RESOURCE: &str = "resources/licenses.html";

/// Maps the resolved window target to the URL the main WebView starts with.
fn webview_url_for(target: WindowTarget) -> WebviewUrl {
    match target {
        WindowTarget::App(url) => WebviewUrl::External(url),
        WindowTarget::SetupPage(path) => WebviewUrl::App(path.into()),
    }
}

/// Validates that the application's bundle identifier and deep-link schemes do not ship with
/// template placeholders or mismatched values in release builds.
pub fn validate_app_release_identity(app_config: &tauri::Config) -> Result<(), String> {
    let config_schemes = identity::extract_deep_link_schemes(app_config.plugins.0.get("deep-link"));
    let config_scheme_refs: Vec<&str> = config_schemes.iter().map(String::as_str).collect();
    identity::validate_release_identity(
        &app_config.identifier,
        &config_scheme_refs,
        identity::DEEP_LINK_SCHEME,
    )
    .map_err(|errors| identity::format_release_identity_errors(&errors))
}

/// The answer given to the WebView for a new-window request. The shell keeps a single window:
/// whatever the plan does with the URL, no second WebView is created. A window the WebView
/// opened by itself would not go through the navigation policy.
pub fn new_window_response<R: Runtime>(_plan: &NewWindowPlan) -> NewWindowResponse<R> {
    NewWindowResponse::Deny
}

/// Opens `url` with the OS default browser.
fn open_in_os_browser(app: &AppHandle, url: &Url) {
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

/// Builds the application menu. Tauri only attaches a default menu on macOS, so macOS keeps
/// that default menu with the licenses item added to its Help submenu, while Windows and Linux
/// get a menu bar with only a Help submenu instead of the full default File/Edit/Window menus.
#[cfg(desktop)]
fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let licenses_item = MenuItem::with_id(
        app,
        THIRD_PARTY_LICENSES_MENU_ID,
        "Third-Party Licenses",
        true,
        None::<&str>,
    )?;

    #[cfg(target_os = "macos")]
    {
        let menu = Menu::default(app)?;
        if let Some(MenuItemKind::Submenu(help_menu)) = menu.get(HELP_SUBMENU_ID) {
            help_menu.append(&licenses_item)?;
        } else {
            let help_menu =
                Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[&licenses_item])?;
            menu.append(&help_menu)?;
        }
        Ok(menu)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let help_menu =
            Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[&licenses_item])?;
        Menu::with_items(app, &[&help_menu])
    }
}

#[cfg(desktop)]
fn resolve_licenses_path(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(path) = app
        .path()
        .resolve(THIRD_PARTY_LICENSES_RESOURCE, BaseDirectory::Resource)
    {
        if path.is_file() {
            return Some(path);
        }
    }

    #[cfg(debug_assertions)]
    {
        let dev_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(THIRD_PARTY_LICENSES_RESOURCE);
        if dev_path.is_file() {
            return Some(dev_path);
        }
    }

    None
}

/// Opens the bundled third-party license notice in the OS default browser rather than a second
/// WebView window, preserving the single-window WebView trust boundary.
#[cfg(desktop)]
fn open_third_party_licenses(app: &AppHandle) {
    if let Some(path) = resolve_licenses_path(app) {
        let path_str = path.to_string_lossy().into_owned();
        if let Err(err) = app.opener().open_path(path_str, None::<&str>) {
            eprintln!("[native] Failed to open third-party licenses: {err}");
        }
    } else {
        eprintln!("[native] Third-party licenses resource not found.");
    }
}

fn log_refusal(refusal: Option<Refusal>, url: &Url) {
    if !cfg!(debug_assertions) {
        return;
    }

    match refusal {
        Some(Refusal::RateLimited) => eprintln!(
            "[native] Dropped a hand-off to the OS (at most one per second for each of sign-in pages and other links)."
        ),
        Some(Refusal::NotAllowed) => {
            eprintln!("[native] Did not open a '{}:' URL.", url.scheme())
        }
        None => {}
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn handle_deep_links(app: &AppHandle, urls: &[Url], app_origin: Option<&Url>) {
    for raw_url in urls {
        let payload = raw_url.to_string();
        if let Some(origin) = app_origin {
            if let Ok(target) = deep_link::resolve_deep_link_navigation(raw_url, origin) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.navigate(target);
                }
            }
        }
        let _ = app.emit("deep-link://received", payload);
    }
    focus_main_window(app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        focus_main_window(app);
    }));

    builder
        .plugin(tauri_plugin_deep_link::init())
        // External links are routed by the handlers below, in Rust, so the plugin's click
        // script (which needs IPC access from the page) stays off.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            #[cfg(not(debug_assertions))]
            if let Err(message) = validate_app_release_identity(app.config()) {
                eprintln!("[native] {message}");
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, message).into());
            }

            #[cfg(desktop)]
            {
                let menu = build_app_menu(app.handle())?;
                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    if event.id() == THIRD_PARTY_LICENSES_MENU_ID {
                        open_third_party_licenses(app_handle);
                    }
                });
            }

            let app_target = config::resolve_app_target();
            if let Some(reason) = app_target.rejected.as_ref() {
                eprintln!("[native] Ignored the configured APP_URL: {reason}");
            }
            let window_target = app_target.window_target();
            let app_url = app_target.url;

            let mut app_urls: Vec<Url> = app_url.iter().cloned().collect();
            // Without the `custom-protocol` feature (`tauri dev`), Tauri serves
            // `WebviewUrl::App` from `devUrl` instead of the bundled assets.
            if app_url.is_none() && tauri::is_dev() {
                app_urls.extend(app.config().build.dev_url.clone());
            }

            let mut extra_in_window_urls: Vec<Url> = Vec::new();
            for raw_origin in config::EXTRA_IN_WINDOW_ORIGINS {
                match config::parse_allowed_app_url(raw_origin) {
                    Ok(origin) => extra_in_window_urls.push(origin),
                    Err(reason) => {
                        eprintln!("[native] Ignored an EXTRA_IN_WINDOW_ORIGINS entry: {reason}")
                    }
                }
            }

            let policy = Arc::new(
                NavigationPolicy::new(
                    &app_urls,
                    &extra_in_window_urls,
                    config::resolve_cognito_domain(),
                    config::resolve_microsoft_authority_host(),
                )
                .starting_on(&window_target),
            );
            let throttles = Arc::new(HandoffThrottles::default());
            let webview_url = webview_url_for(window_target);

            let nav_handle = app.handle().clone();
            let nav_policy = Arc::clone(&policy);
            let nav_throttles = Arc::clone(&throttles);
            let popup_handle = app.handle().clone();
            let main_window = WebviewWindowBuilder::new(app, "main", webview_url)
                .title("Agent Ready App")
                .inner_size(1280.0, 820.0)
                .min_inner_size(900.0, 600.0)
                .resizable(true)
                .center()
                // Both handlers only carry out the plan the policy returns.
                .on_navigation(move |url| {
                    let plan = nav_policy.plan_navigation(&nav_throttles, url, Instant::now());
                    if plan.open_in_os {
                        let handoff_url = nav_policy.prepare_handoff_url(url);
                        open_in_os_browser(&nav_handle, &handoff_url);
                    }
                    log_refusal(plan.refusal, url);
                    plan.load_in_webview
                })
                // `target="_blank"` links and `window.open` follow the same policy.
                .on_new_window(move |url, _features| {
                    let plan = policy.plan_new_window(&throttles, &url, Instant::now());
                    if plan.open_in_os {
                        let handoff_url = policy.prepare_handoff_url(&url);
                        open_in_os_browser(&popup_handle, &handoff_url);
                    }
                    log_refusal(plan.refusal, &url);
                    if plan.navigate_main_window {
                        if let Some(window) = popup_handle.get_webview_window("main") {
                            // Navigate after this WebView callback has returned.
                            std::thread::spawn(move || {
                                let _ = window.navigate(url);
                            });
                        }
                    }
                    new_window_response(&plan)
                })
                .build()?;

            let _ = main_window.show();
            let _ = main_window.set_focus();

            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                let _ = app.deep_link().register_all();
            }

            if let Ok(Some(initial_urls)) = app.deep_link().get_current() {
                handle_deep_links(app.handle(), &initial_urls, app_url.as_ref());
            }

            let listener_handle = app.handle().clone();
            let listener_origin = app_url.clone();
            app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                handle_deep_links(&listener_handle, &urls, listener_origin.as_ref());
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::Value;

    use super::*;

    fn read_json(path: &Path) -> Value {
        let raw = std::fs::read_to_string(path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", path.display()));
        serde_json::from_str(&raw)
            .unwrap_or_else(|err| panic!("failed to parse {}: {err}", path.display()))
    }

    #[test]
    fn window_target_maps_to_the_matching_webview_url() {
        let app = Url::parse("https://app.example.com/").unwrap();
        assert!(matches!(
            webview_url_for(WindowTarget::App(app.clone())),
            WebviewUrl::External(url) if url == app
        ));

        let setup_page = "index.html#app-url-insecure";
        assert!(matches!(
            webview_url_for(WindowTarget::SetupPage(setup_page.to_string())),
            WebviewUrl::App(path) if path == Path::new(setup_page)
        ));
    }

    // Tests for `new_window_response::<tauri::Wry>` live in `src/main.rs` so Windows test runs
    // inherit the Common Controls v6 application manifest embedded by `tauri-build` on bin targets.

    // Guards the IPC boundary. A project that adds a remote capability on purpose (see the
    // README) has to update this test together with the capability file.
    #[test]
    fn capability_files_grant_no_remote_access() {
        let capabilities_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut identifiers = Vec::new();

        for entry in std::fs::read_dir(&capabilities_dir).expect("capabilities directory") {
            let path = entry.expect("capability entry").path();
            let capability = read_json(&path);
            assert!(
                capability.get("remote").is_none(),
                "{} must not grant IPC access to remote pages",
                path.display()
            );
            assert_eq!(
                capability.get("permissions"),
                Some(&serde_json::json!([
                    "core:webview:allow-internal-toggle-devtools"
                ])),
                "{}",
                path.display()
            );
            identifiers.push(capability["identifier"].clone());
        }

        assert_eq!(identifiers, vec![serde_json::json!("default")]);

        // Capabilities may also be defined inline in `tauri.conf.json`, where the checks above
        // would not see them. Only references to the files by identifier are accepted.
        let config = read_json(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json"));
        if let Some(listed) = config["app"]["security"].get("capabilities") {
            let listed = listed
                .as_array()
                .expect("app.security.capabilities must be a list");
            for capability in listed {
                assert!(
                    capability.is_string(),
                    "app.security.capabilities must only reference capability files by identifier, found {capability}"
                );
            }
        }
    }

    #[test]
    fn bundled_page_has_a_restrictive_csp() {
        let config = read_json(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json"));
        let security = &config["app"]["security"];

        let csp = security["csp"]
            .as_str()
            .expect("app.security.csp must be a policy string, not null");
        let directives: Vec<&str> = csp.split(';').map(str::trim).collect();
        assert!(directives.contains(&"default-src 'none'"), "{csp}");
        assert!(!csp.contains("'unsafe-inline'"), "{csp}");
        assert!(!csp.contains("'unsafe-eval'"), "{csp}");
        assert!(!csp.contains('*'), "{csp}");

        // Tauri must stay free to adjust the policy for the assets it serves.
        assert!(security
            .get("dangerousDisableAssetCspModification")
            .is_none());
    }

    #[test]
    fn release_identity_guard_rejects_placeholder_tauri_config() {
        let raw =
            std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json"))
                .expect("tauri.conf.json should be readable");
        let mut config: tauri::Config =
            serde_json::from_str(&raw).expect("tauri.conf.json should deserialize into Config");

        let is_template_default = identity::is_placeholder_bundle_identifier(&config.identifier)
            || identity::DEEP_LINK_SCHEME.eq_ignore_ascii_case(identity::TEMPLATE_DEEP_LINK_SCHEME);

        if is_template_default {
            let err = validate_app_release_identity(&config)
                .expect_err("placeholder template config must be rejected for release startup");
            assert!(err.contains("apps/native/src-tauri/tauri.conf.json"));
            assert!(err.contains("apps/native/src-tauri/src/identity.rs"));
        } else {
            validate_app_release_identity(&config)
                .expect("customized app config should pass release identity validation");
        }

        // Verify placeholder identifier rejection independently of the scheme, and ensure
        // `validate_app_release_identity` itself reports the mutated identifier.
        config.identifier = "com.example.mutated".to_string();
        assert_eq!(
            identity::validate_release_identity(&config.identifier, &["customapp"], "customapp"),
            Err(vec![identity::ReleaseIdentityError::PlaceholderIdentifier(
                "com.example.mutated".to_string()
            )])
        );
        let err = validate_app_release_identity(&config)
            .expect_err("mutated placeholder identifier must be rejected");
        assert!(
            err.contains("com.example.mutated"),
            "error must specifically flag the mutated placeholder identifier: {err}"
        );
    }

    #[test]
    fn bundles_third_party_licenses_resource() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let config = read_json(&manifest_dir.join("tauri.conf.json"));
        let resources = config["bundle"]["resources"]
            .as_array()
            .expect("bundle.resources must be an array");
        assert!(
            resources
                .iter()
                .any(|entry| entry.as_str() == Some(THIRD_PARTY_LICENSES_RESOURCE)),
            "bundle.resources must include {THIRD_PARTY_LICENSES_RESOURCE}"
        );

        let licenses_path = manifest_dir.join(THIRD_PARTY_LICENSES_RESOURCE);
        let html = std::fs::read_to_string(&licenses_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", licenses_path.display()));
        assert!(
            html.contains("Third-Party Licenses"),
            "bundled licenses HTML should contain the notice heading"
        );

        // The notice must list real crates, not just the template heading: the locked `tauri`
        // crate is always compiled into the binary.
        let lockfile = std::fs::read_to_string(manifest_dir.join("Cargo.lock"))
            .expect("Cargo.lock should be readable");
        let tauri_version = lockfile
            .split("[[package]]")
            .find_map(|package| {
                let mut lines = package.lines().map(str::trim);
                lines.find(|line| *line == r#"name = "tauri""#)?;
                lines
                    .next()?
                    .strip_prefix(r#"version = ""#)?
                    .strip_suffix('"')
                    .map(str::to_owned)
            })
            .expect("Cargo.lock should lock the tauri crate");
        let tauri_entry = format!(">tauri {tauri_version}</a>");
        assert!(
            html.contains(&tauri_entry),
            "bundled licenses HTML should list the locked tauri crate ({tauri_entry}); run `bun run licenses:generate`"
        );
    }
}
