pub mod config;
pub mod deep_link;
#[cfg(desktop)]
mod desktop;
pub mod identity;
pub mod navigation;

use std::sync::Arc;
use std::time::Instant;

use config::WindowTarget;
use deep_link::{DeepLinkAction, DeepLinkGate};
use navigation::{HandoffThrottles, NavigationPolicy, NewWindowPlan, Refusal};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[cfg(any(desktop, test))]
const DEFAULT_WINDOW_TITLE: &str = "Agent Ready App";

#[cfg(any(desktop, test))]
fn resolve_window_title(product_name: Option<&str>) -> &str {
    product_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(DEFAULT_WINDOW_TITLE)
}

#[cfg(test)]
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
    let app = app.clone();
    let url = url.clone();
    let open = move || {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    };

    // On mobile the opener blocks until a plugin command has run on the UI thread. WebView
    // callbacks run on that same thread, so opening the URL inline would freeze the app.
    #[cfg(mobile)]
    std::thread::spawn(open);
    #[cfg(desktop)]
    open();
}

/// Shows third-party license notices: OS browser on desktop, bundled viewer on mobile.
fn open_third_party_licenses_for_platform(app: &AppHandle) {
    #[cfg(desktop)]
    desktop::open_third_party_licenses(app);

    #[cfg(mobile)]
    navigate_main_window_async(
        app,
        navigation::bundled_page_url(config::LICENSES_VIEWER_PAGE),
    );
}

/// Navigates the main WebView to `target` on a background thread so it can run safely from inside
/// WebView navigation callbacks.
fn navigate_main_window_async(app: &AppHandle, target: Url) {
    if let Some(window) = app.get_webview_window("main") {
        std::thread::spawn(move || {
            let _ = window.navigate(target);
        });
    }
}

/// Target URL when returning from the bundled mobile license viewer to the app.
fn licenses_return_target(app_origin: Option<&Url>) -> Url {
    app_origin
        .cloned()
        .unwrap_or_else(|| navigation::bundled_page_url(config::SETUP_PAGE))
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

/// Opens the gate and handles the links it held, after the calling WebView callback has returned.
fn release_held_deep_links(app: &AppHandle, gate: &DeepLinkGate, app_origin: Option<&Url>) {
    let held = gate.open();
    if held.is_empty() {
        return;
    }
    let app = app.clone();
    let origin = app_origin.cloned();
    std::thread::spawn(move || handle_deep_links(&app, &held, origin.as_ref()));
}

fn focus_main_window(_app: &AppHandle) {
    #[cfg(desktop)]
    if let Some(window) = _app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn handle_deep_links(app: &AppHandle, urls: &[Url], app_origin: Option<&Url>) {
    for raw_url in urls {
        let payload = raw_url.to_string();
        match deep_link::resolve_deep_link_action(raw_url, app_origin) {
            Ok(DeepLinkAction::Navigate(target)) => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.navigate(target);
                }
            }
            Ok(DeepLinkAction::OpenLicenses) => {
                open_third_party_licenses_for_platform(app);
            }
            Err(_) => {}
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
                let menu = desktop::build_app_menu(app.handle())?;
                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    if event.id() == desktop::THIRD_PARTY_LICENSES_MENU_ID {
                        desktop::open_third_party_licenses(app_handle);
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
            let nav_return_target = licenses_return_target(app_url.as_ref());
            let popup_handle = app.handle().clone();
            let link_gate = Arc::new(DeepLinkGate::new(cfg!(mobile)));
            let load_gate = Arc::clone(&link_gate);
            let load_origin = app_url.clone();
            #[cfg(target_os = "ios")]
            let (nav_gate, nav_origin) = (Arc::clone(&link_gate), app_url.clone());
            let builder = WebviewWindowBuilder::new(app, "main", webview_url);
            #[cfg(desktop)]
            let window_title = resolve_window_title(app.config().product_name.as_deref());
            #[cfg(desktop)]
            let builder = builder
                .title(window_title)
                .inner_size(1280.0, 820.0)
                .min_inner_size(900.0, 600.0)
                .resizable(true)
                .center();
            let builder = builder
                .on_page_load(move |window, payload| {
                    if payload.event() != PageLoadEvent::Started {
                        return;
                    }
                    release_held_deep_links(window.app_handle(), &load_gate, load_origin.as_ref());
                })
                // Both handlers only carry out the plan the policy returns.
                .on_navigation(move |url| {
                    // WKWebView reports `Started` only once the server has answered, so a launch
                    // without a connection would hold every deep link until the app is restarted.
                    // It also asks for this decision on the initial load, which Android does not.
                    #[cfg(target_os = "ios")]
                    release_held_deep_links(&nav_handle, &nav_gate, nav_origin.as_ref());

                    if deep_link::is_licenses_deep_link(url) {
                        let plan = nav_policy.plan_licenses(&nav_throttles, Instant::now());
                        if plan.open_in_os {
                            open_third_party_licenses_for_platform(&nav_handle);
                        }
                        log_refusal(plan.refusal, url);
                        return plan.load_in_webview;
                    }
                    if navigation::is_licenses_back_url(url) {
                        navigate_main_window_async(&nav_handle, nav_return_target.clone());
                        return false;
                    }
                    let plan = nav_policy.plan_navigation(&nav_throttles, url, Instant::now());
                    if plan.open_in_os {
                        let handoff_url = nav_policy.prepare_handoff_url(url);
                        open_in_os_browser(&nav_handle, &handoff_url);
                    }
                    log_refusal(plan.refusal, url);
                    plan.load_in_webview
                });
            #[cfg(desktop)]
            let builder = builder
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
                });
            #[cfg(not(desktop))]
            let _ = (&policy, &throttles, &popup_handle);
            let main_window = builder.build()?;

            #[cfg(desktop)]
            {
                let _ = main_window.show();
                let _ = main_window.set_focus();
            }
            #[cfg(not(desktop))]
            let _ = main_window;

            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                let _ = app.deep_link().register_all();
            }

            if let Ok(Some(initial_urls)) = app.deep_link().get_current() {
                let ready = link_gate.admit(initial_urls);
                if !ready.is_empty() {
                    handle_deep_links(app.handle(), &ready, app_url.as_ref());
                }
            }

            let listener_handle = app.handle().clone();
            let listener_origin = app_url.clone();
            app.deep_link().on_open_url(move |event| {
                let ready = link_gate.admit(event.urls());
                if !ready.is_empty() {
                    handle_deep_links(&listener_handle, &ready, listener_origin.as_ref());
                }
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
    fn window_title_prefers_product_name_and_falls_back_to_default() {
        assert_eq!(resolve_window_title(Some("  Acme Portal  ")), "Acme Portal");
        assert_eq!(resolve_window_title(Some("   ")), DEFAULT_WINDOW_TITLE);
        assert_eq!(resolve_window_title(Some("")), DEFAULT_WINDOW_TITLE);
        assert_eq!(resolve_window_title(None), DEFAULT_WINDOW_TITLE);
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
        let public_dir = manifest_dir.join("..").join("public");
        let config = read_json(&manifest_dir.join("tauri.conf.json"));
        let resources = config["bundle"]["resources"]
            .as_object()
            .expect("bundle.resources must be a source->target object map");
        assert_eq!(
            resources
                .get("../public/licenses.html")
                .and_then(Value::as_str),
            Some(THIRD_PARTY_LICENSES_RESOURCE),
            "bundle.resources must map ../public/licenses.html to {THIRD_PARTY_LICENSES_RESOURCE}"
        );
        assert_eq!(
            resources
                .get("../public/licenses.css")
                .and_then(Value::as_str),
            Some("resources/licenses.css"),
            "bundle.resources must map ../public/licenses.css to resources/licenses.css"
        );

        let licenses_path = public_dir.join(config::LICENSES_PAGE);
        let html = std::fs::read_to_string(&licenses_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", licenses_path.display()));
        assert!(
            html.contains("Third-Party Licenses"),
            "bundled licenses HTML should contain the notice heading"
        );
        assert!(
            html.contains(r#"<link rel="stylesheet" href="licenses.css""#),
            "bundled licenses HTML must reference external licenses.css (no inline styles)"
        );
        assert!(
            !html.contains("<style"),
            "licenses.html must not contain inline <style>"
        );

        let viewer_html =
            std::fs::read_to_string(public_dir.join(config::LICENSES_VIEWER_PAGE)).unwrap();
        assert!(viewer_html.contains(r#"href="/back-to-app""#));
        assert!(viewer_html.contains(r#"src="licenses.html""#));
        assert!(!viewer_html.contains("<script"));
        assert!(!viewer_html.contains("<style"));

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

    #[test]
    fn android_project_matches_tauri_config_and_minimum_os_policy() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let config = read_json(&manifest_dir.join("tauri.conf.json"));

        assert_eq!(
            config["bundle"]["android"]["minSdkVersion"].as_u64(),
            Some(34),
            "Android minSdkVersion must stay at API 34 (Android 14) or higher"
        );
        assert_eq!(
            config["bundle"]["iOS"]["minimumSystemVersion"].as_str(),
            Some("26.0"),
            "iOS minimumSystemVersion must stay at 26.0 or higher"
        );

        let android_dir = manifest_dir.join("gen").join("android").join("app");
        if !android_dir.exists() {
            // Desktop-only pruned repositories (`--platforms=desktop` / `--native=desktop`).
            return;
        }
        let identifier = config["identifier"]
            .as_str()
            .expect("tauri.conf.json must define a string identifier");
        let expected_android_id = identifier.replace('-', "_");
        let gradle = std::fs::read_to_string(android_dir.join("build.gradle.kts"))
            .expect("gen/android/app/build.gradle.kts should be readable");
        assert!(
            gradle.contains(&format!(r#"namespace = "{expected_android_id}""#)),
            "build.gradle.kts namespace must match identifier {expected_android_id}"
        );
        assert!(
            gradle.contains(&format!(r#"applicationId = "{expected_android_id}""#)),
            "build.gradle.kts applicationId must match identifier {expected_android_id}"
        );
        let main_activity_path = expected_android_id
            .split('.')
            .fold(
                android_dir.join("src").join("main").join("java"),
                |p, seg| p.join(seg),
            )
            .join("MainActivity.kt");
        let main_activity = std::fs::read_to_string(&main_activity_path).unwrap_or_else(|err| {
            panic!(
                "expected MainActivity.kt at {}: {err}",
                main_activity_path.display()
            )
        });
        assert!(
            main_activity.starts_with(&format!("package {expected_android_id}")),
            "MainActivity.kt must declare package {expected_android_id}"
        );
        assert!(
            gradle.contains("minSdk = 34"),
            "build.gradle.kts must match minSdkVersion = 34"
        );
        assert!(
            gradle.contains("targetSdk = 36"),
            "build.gradle.kts must pin targetSdk = 36"
        );
        assert!(
            gradle.contains("compileSdk = 36"),
            "build.gradle.kts must pin compileSdk = 36"
        );

        let manifest = std::fs::read_to_string(
            android_dir
                .join("src")
                .join("main")
                .join("AndroidManifest.xml"),
        )
        .expect("AndroidManifest.xml should be readable");
        assert!(
            manifest.contains(r#"android:launchMode="singleTask""#),
            "MainActivity must use singleTask launchMode for deep-link delivery"
        );
        assert!(
            manifest.contains(r#"android:allowBackup="false""#),
            "AndroidManifest.xml must set android:allowBackup=\"false\" so WebView session cookies are not backed up"
        );
        // On Android the deep-link plugin drops every URL that matches no `mobile` entry, and it
        // regenerates the manifest intent filter from the same entries.
        let mobile_schemes: Vec<&str> = config["plugins"]["deep-link"]["mobile"]
            .as_array()
            .expect("plugins.deep-link.mobile must be an array")
            .iter()
            .filter_map(|entry| entry["scheme"].as_array())
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        assert!(
            mobile_schemes.contains(&identity::DEEP_LINK_SCHEME),
            "plugins.deep-link.mobile must list {}; found {mobile_schemes:?}",
            identity::DEEP_LINK_SCHEME
        );
        let scheme_attr = format!(r#"android:scheme="{}""#, identity::DEEP_LINK_SCHEME);
        assert!(
            manifest.contains(&scheme_attr),
            "AndroidManifest.xml must register custom URL scheme {scheme_attr}"
        );
    }

    #[test]
    fn ios_project_matches_tauri_config_and_minimum_os_policy() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let config = read_json(&manifest_dir.join("tauri.conf.json"));

        assert_eq!(
            config["bundle"]["iOS"]["minimumSystemVersion"].as_str(),
            Some("26.0"),
            "iOS minimumSystemVersion must stay at 26.0 or higher"
        );

        let mobile_schemes: Vec<&str> = config["plugins"]["deep-link"]["mobile"]
            .as_array()
            .expect("plugins.deep-link.mobile must be an array")
            .iter()
            .filter_map(|entry| entry["scheme"].as_array())
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        assert!(
            mobile_schemes.contains(&identity::DEEP_LINK_SCHEME),
            "plugins.deep-link.mobile must list {}; found {mobile_schemes:?}",
            identity::DEEP_LINK_SCHEME
        );

        let apple_dir = manifest_dir.join("gen").join("apple");
        if !apple_dir.exists() {
            // Desktop-only pruned repositories (`--platforms=desktop` / `--native=desktop`).
            return;
        }
        let pkg_name = env!("CARGO_PKG_NAME");
        let identifier = config["identifier"]
            .as_str()
            .expect("tauri.conf.json must define a string identifier");

        let project_yml = std::fs::read_to_string(apple_dir.join("project.yml"))
            .expect("gen/apple/project.yml should be readable");
        assert!(
            project_yml.contains(&format!("name: {pkg_name}")),
            "project.yml name must match Cargo package name {pkg_name}"
        );
        assert!(
            project_yml.contains(&format!("PRODUCT_BUNDLE_IDENTIFIER: {identifier}")),
            "project.yml PRODUCT_BUNDLE_IDENTIFIER must match identifier {identifier}"
        );
        assert!(
            project_yml.contains("iOS: 26.0"),
            "project.yml must pin deploymentTarget.iOS to 26.0"
        );

        let pbxproj = std::fs::read_to_string(
            apple_dir
                .join(format!("{pkg_name}.xcodeproj"))
                .join("project.pbxproj"),
        )
        .expect("project.pbxproj should be readable");
        assert!(
            pbxproj.contains(&format!("PRODUCT_BUNDLE_IDENTIFIER = {identifier};")),
            "project.pbxproj PRODUCT_BUNDLE_IDENTIFIER must match identifier {identifier}"
        );
        let deployment_targets: Vec<&str> = pbxproj
            .lines()
            .map(str::trim)
            .filter(|line| line.starts_with("IPHONEOS_DEPLOYMENT_TARGET ="))
            .collect();
        assert!(
            deployment_targets.len() >= 2,
            "project.pbxproj must declare IPHONEOS_DEPLOYMENT_TARGET for debug and release; found {deployment_targets:?}"
        );
        for line in &deployment_targets {
            assert_eq!(
                *line, "IPHONEOS_DEPLOYMENT_TARGET = 26.0;",
                "every Xcode build configuration must pin IPHONEOS_DEPLOYMENT_TARGET = 26.0"
            );
        }

        let podfile = std::fs::read_to_string(apple_dir.join("Podfile"))
            .expect("gen/apple/Podfile should be readable");
        assert!(
            podfile.contains(&format!("target '{pkg_name}_iOS' do")),
            "Podfile must declare target '{pkg_name}_iOS'"
        );
        assert!(
            podfile.contains("platform :ios, '26.0'"),
            "Podfile must pin platform :ios, '26.0'"
        );

        let ios_dir = apple_dir.join(format!("{pkg_name}_iOS"));
        let info_plist =
            std::fs::read_to_string(ios_dir.join("Info.plist")).unwrap_or_else(|err| {
                panic!("gen/apple/{pkg_name}_iOS/Info.plist should be readable: {err}")
            });
        assert!(
            info_plist.contains("<key>CFBundleURLTypes</key>"),
            "Info.plist must declare CFBundleURLTypes for deep-link callbacks"
        );
        assert!(
            info_plist.contains("<key>CFBundleURLSchemes</key>"),
            "Info.plist must declare CFBundleURLSchemes for deep-link callbacks"
        );
        // `tauri ios build` rewrites the bundle versions from `tauri.conf.json` (without a
        // prerelease tag), so a version bump that leaves them behind makes every iOS build modify
        // the committed project.
        let version = config["version"]
            .as_str()
            .and_then(|version| version.split(['-', '+']).next())
            .expect("tauri.conf.json must define a string version");
        let plist_string = |key: &str| {
            let tag = format!("<key>{key}</key>");
            info_plist
                .split_once(&tag)
                .and_then(|(_, rest)| rest.split_once("<string>"))
                .and_then(|(_, rest)| rest.split_once("</string>"))
                .map(|(value, _)| value)
        };
        assert_eq!(
            plist_string("CFBundleShortVersionString"),
            Some(version),
            "set CFBundleShortVersionString in Info.plist to the tauri.conf.json version"
        );
        assert_eq!(
            plist_string("CFBundleVersion"),
            Some(version),
            "set CFBundleVersion in Info.plist to the tauri.conf.json version"
        );
        let project_yml_value = |key: &str| {
            let prefix = format!("{key}:");
            project_yml.lines().map(str::trim).find_map(|line| {
                line.strip_prefix(&prefix)
                    .map(|value| value.trim().trim_matches('"').trim_matches('\''))
            })
        };
        assert_eq!(
            project_yml_value("CFBundleShortVersionString"),
            Some(version),
            "set CFBundleShortVersionString in project.yml to the tauri.conf.json version"
        );
        assert_eq!(
            project_yml_value("CFBundleVersion"),
            Some(version),
            "set CFBundleVersion in project.yml to the tauri.conf.json version"
        );
        let scheme_entry = format!("<string>{}</string>", identity::DEEP_LINK_SCHEME);
        assert!(
            info_plist.contains(&scheme_entry),
            "Info.plist must register custom URL scheme {scheme_entry}"
        );
        assert!(
            !info_plist.contains("NSAllowsArbitraryLoads"),
            "Info.plist must keep App Transport Security enabled (no NSAllowsArbitraryLoads)"
        );

        let entitlements =
            std::fs::read_to_string(ios_dir.join(format!("{pkg_name}_iOS.entitlements")))
                .expect("iOS entitlements file should be readable");
        assert!(
            !entitlements.contains("com.apple.developer.associated-domains"),
            "iOS entitlements must not require associated-domains when appLink is false"
        );
    }
}
