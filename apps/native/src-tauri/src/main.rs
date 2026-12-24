// Prevents additional console window on Windows in release builds.
#![cfg_attr(all(not(debug_assertions), not(test)), windows_subsystem = "windows")]

fn main() {
    agent_ready_app_native_lib::run();
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use tauri::webview::NewWindowResponse;
    use url::Url;

    use agent_ready_app_native_lib::config::WindowTarget;
    use agent_ready_app_native_lib::navigation::HandoffThrottles;
    use agent_ready_app_native_lib::navigation::NavigationPolicy;
    use agent_ready_app_native_lib::navigation::NewWindowPlan;
    use agent_ready_app_native_lib::navigation::Refusal;
    use agent_ready_app_native_lib::new_window_response;

    #[test]
    fn no_new_window_plan_creates_a_second_window() {
        let nothing = NewWindowPlan {
            navigate_main_window: false,
            open_in_os: false,
            refusal: None,
        };

        for plan in [
            nothing,
            NewWindowPlan {
                navigate_main_window: true,
                ..nothing
            },
            NewWindowPlan {
                open_in_os: true,
                ..nothing
            },
            NewWindowPlan {
                refusal: Some(Refusal::RateLimited),
                ..nothing
            },
            NewWindowPlan {
                refusal: Some(Refusal::NotAllowed),
                ..nothing
            },
        ] {
            assert!(
                matches!(
                    new_window_response::<tauri::Wry>(&plan),
                    NewWindowResponse::Deny
                ),
                "{plan:?}"
            );
        }
    }

    #[test]
    fn new_window_requests_from_real_urls_are_denied() {
        let app = Url::parse("https://app.example.com").unwrap();
        let policy = NavigationPolicy::new([&app], [], None, None)
            .starting_on(&WindowTarget::App(app.clone()));

        for raw in [
            "https://app.example.com/reports/1",
            "https://example.com/docs",
            "https://accounts.google.com/o/oauth2/v2/auth",
            "about:blank",
            "blob:https://app.example.com/5f2b6c2e-0000-4000-8000-000000000000",
            "mailto:someone@example.com",
            "javascript:void(0)",
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
        ] {
            let plan = policy.plan_new_window(
                &HandoffThrottles::default(),
                &Url::parse(raw).unwrap(),
                Instant::now(),
            );
            assert!(
                matches!(
                    new_window_response::<tauri::Wry>(&plan),
                    NewWindowResponse::Deny
                ),
                "{raw}"
            );
        }
    }
}
