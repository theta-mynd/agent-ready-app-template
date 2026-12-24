pub const DEEP_LINK_SCHEME: &str = "agentreadyapp";
pub const TEMPLATE_BUNDLE_IDENTIFIER_ROOT: &str = "com.example";
pub const TEMPLATE_BUNDLE_IDENTIFIER_PREFIX: &str = "com.example.";
pub const TEMPLATE_DEEP_LINK_SCHEME: &str = "agentreadyapp";

/// Why the native application identity is refused in a release build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReleaseIdentityError {
    /// `identifier` in `tauri.conf.json` is empty or whitespace.
    EmptyIdentifier,
    /// `identifier` in `tauri.conf.json` still uses the RFC 2606 `com.example.*` placeholder.
    PlaceholderIdentifier(String),
    /// `DEEP_LINK_SCHEME` in `src/identity.rs` is empty or whitespace.
    EmptyCodeDeepLinkScheme,
    /// `plugins.deep-link.desktop.schemes` in `tauri.conf.json` is missing or contains a blank entry.
    EmptyConfigDeepLinkScheme,
    /// Either `tauri.conf.json` or `DEEP_LINK_SCHEME` still uses the template placeholder scheme.
    PlaceholderDeepLinkScheme(String),
    /// `DEEP_LINK_SCHEME` in `src/identity.rs` is not listed in `tauri.conf.json`.
    DeepLinkSchemeMismatch {
        code_scheme: String,
        config_schemes: Vec<String>,
    },
}

impl std::fmt::Display for ReleaseIdentityError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyIdentifier => formatter.write_str(
                "`identifier` in apps/native/src-tauri/tauri.conf.json must not be empty.",
            ),
            Self::PlaceholderIdentifier(id) => write!(
                formatter,
                "`identifier` in apps/native/src-tauri/tauri.conf.json is set to placeholder \"{id}\" (the RFC 2606 `com.example.*` namespace is reserved for template defaults)."
            ),
            Self::EmptyCodeDeepLinkScheme => formatter.write_str(
                "`DEEP_LINK_SCHEME` in apps/native/src-tauri/src/identity.rs must not be empty.",
            ),
            Self::EmptyConfigDeepLinkScheme => formatter.write_str(
                "`plugins.deep-link.desktop.schemes` in apps/native/src-tauri/tauri.conf.json must list at least one non-empty scheme.",
            ),
            Self::PlaceholderDeepLinkScheme(scheme) => write!(
                formatter,
                "Deep-link scheme \"{scheme}\" is still set to the template placeholder (`{TEMPLATE_DEEP_LINK_SCHEME}`); update both apps/native/src-tauri/tauri.conf.json and apps/native/src-tauri/src/identity.rs."
            ),
            Self::DeepLinkSchemeMismatch {
                code_scheme,
                config_schemes,
            } => write!(
                formatter,
                "`DEEP_LINK_SCHEME` (\"{code_scheme}\") in apps/native/src-tauri/src/identity.rs does not match `plugins.deep-link.desktop.schemes` ({config_schemes:?}) in apps/native/src-tauri/tauri.conf.json."
            ),
        }
    }
}

impl std::error::Error for ReleaseIdentityError {}

/// Returns true when `identifier` is `com.example` or starts with `com.example.`
/// (case-insensitive).
pub fn is_placeholder_bundle_identifier(identifier: &str) -> bool {
    let trimmed = identifier.trim();
    trimmed.eq_ignore_ascii_case(TEMPLATE_BUNDLE_IDENTIFIER_ROOT)
        || trimmed
            .to_ascii_lowercase()
            .starts_with(TEMPLATE_BUNDLE_IDENTIFIER_PREFIX)
}

/// Validates that the native bundle identifier and deep-link schemes have been customized away
/// from template defaults and stay consistent between `tauri.conf.json` and `src/identity.rs`.
pub fn validate_release_identity(
    identifier: &str,
    config_schemes: &[&str],
    code_scheme: &str,
) -> Result<(), Vec<ReleaseIdentityError>> {
    let mut errors = Vec::new();

    let trimmed_id = identifier.trim();
    if trimmed_id.is_empty() {
        errors.push(ReleaseIdentityError::EmptyIdentifier);
    } else if is_placeholder_bundle_identifier(trimmed_id) {
        errors.push(ReleaseIdentityError::PlaceholderIdentifier(
            trimmed_id.to_string(),
        ));
    }

    let trimmed_code_scheme = code_scheme.trim();
    if trimmed_code_scheme.is_empty() {
        errors.push(ReleaseIdentityError::EmptyCodeDeepLinkScheme);
    }

    if config_schemes.is_empty() || config_schemes.iter().any(|scheme| scheme.trim().is_empty()) {
        errors.push(ReleaseIdentityError::EmptyConfigDeepLinkScheme);
    }

    let config_placeholder = config_schemes
        .iter()
        .map(|scheme| scheme.trim())
        .find(|scheme| scheme.eq_ignore_ascii_case(TEMPLATE_DEEP_LINK_SCHEME));
    let code_placeholder = if trimmed_code_scheme.eq_ignore_ascii_case(TEMPLATE_DEEP_LINK_SCHEME) {
        Some(trimmed_code_scheme)
    } else {
        None
    };

    if let Some(placeholder) = config_placeholder.or(code_placeholder) {
        errors.push(ReleaseIdentityError::PlaceholderDeepLinkScheme(
            placeholder.to_string(),
        ));
    }

    let non_empty_config: Vec<&str> = config_schemes
        .iter()
        .map(|scheme| scheme.trim())
        .filter(|scheme| !scheme.is_empty())
        .collect();

    if !trimmed_code_scheme.is_empty()
        && !non_empty_config.is_empty()
        && !non_empty_config
            .iter()
            .any(|scheme| scheme.eq_ignore_ascii_case(trimmed_code_scheme))
    {
        errors.push(ReleaseIdentityError::DeepLinkSchemeMismatch {
            code_scheme: trimmed_code_scheme.to_string(),
            config_schemes: non_empty_config.into_iter().map(str::to_string).collect(),
        });
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// Extracts configured desktop deep-link schemes from `plugins["deep-link"]` in `tauri.conf.json`.
pub fn extract_deep_link_schemes(deep_link_config: Option<&serde_json::Value>) -> Vec<String> {
    let Some(desktop) = deep_link_config.and_then(|cfg| cfg.get("desktop")) else {
        return Vec::new();
    };

    let mut schemes = Vec::new();
    match desktop {
        serde_json::Value::Object(_) => collect_schemes_from_entry(desktop, &mut schemes),
        serde_json::Value::Array(entries) => {
            for entry in entries {
                collect_schemes_from_entry(entry, &mut schemes);
            }
        }
        _ => {}
    }
    schemes
}

fn collect_schemes_from_entry(entry: &serde_json::Value, out: &mut Vec<String>) {
    let Some(raw_schemes) = entry.get("schemes") else {
        return;
    };

    match raw_schemes {
        serde_json::Value::String(scheme) => out.push(scheme.clone()),
        serde_json::Value::Array(items) => {
            for item in items {
                if let Some(scheme) = item.as_str() {
                    out.push(scheme.to_string());
                }
            }
        }
        _ => {}
    }
}

/// Formats one or more [`ReleaseIdentityError`] items into an actionable multi-line message.
pub fn format_release_identity_errors(errors: &[ReleaseIdentityError]) -> String {
    let details = errors
        .iter()
        .map(|error| format!("  - {error}"))
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        concat!(
            "Refusing release build with placeholder or mismatched native app identity:\n",
            "{details}\n\n",
            "Why release builds refuse template defaults:\n",
            "  - Shipping the placeholder bundle identifier (com.example.*) causes separate apps\n",
            "    built from this template to share OS WebView data directories, local storage,\n",
            "    and single-instance locks.\n",
            "  - Shipping the placeholder deep-link scheme (agentreadyapp) causes OS URL scheme\n",
            "    collisions so OAuth callbacks can be routed to the wrong application.\n\n",
            "How to fix before building a release installer:\n",
            "  1. Update \"identifier\" in apps/native/src-tauri/tauri.conf.json to a reverse-DNS\n",
            "     identifier under a domain you own (for example, \"com.yourcompany.yourapp\").\n",
            "     Note: `bun run init --name <slug>` keeps the \"com.example.\" prefix, so you\n",
            "     must still replace \"com.example.\" with your own domain.\n",
            "  2. Update \"plugins.deep-link.desktop.schemes\" in apps/native/src-tauri/tauri.conf.json\n",
            "     AND `DEEP_LINK_SCHEME` in apps/native/src-tauri/src/identity.rs to the same\n",
            "     application-specific URI scheme (for example, \"yourapp\").\n\n",
            "Debug builds (`bun run dev`, `cargo check`, `cargo test`) continue to work with the\n",
            "template defaults."
        ),
        details = details
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_identity_rejects_template_defaults() {
        let errors = validate_release_identity(
            "com.example.agent-ready-app",
            &["agentreadyapp"],
            "agentreadyapp",
        )
        .expect_err("template defaults must fail release identity validation");

        assert_eq!(
            errors,
            vec![
                ReleaseIdentityError::PlaceholderIdentifier(
                    "com.example.agent-ready-app".to_string()
                ),
                ReleaseIdentityError::PlaceholderDeepLinkScheme("agentreadyapp".to_string()),
            ]
        );

        let message = format_release_identity_errors(&errors);
        assert!(message.contains("apps/native/src-tauri/tauri.conf.json"));
        assert!(message.contains("apps/native/src-tauri/src/identity.rs"));
        assert!(message.contains("com.example.agent-ready-app"));
        assert!(message.contains("agentreadyapp"));
    }

    #[test]
    fn release_identity_rejects_init_slug_placeholder_identifier() {
        let errors = validate_release_identity("com.example.my-app", &["myapp"], "myapp")
            .expect_err("com.example.<slug> from `bun run init --name` must fail");

        assert_eq!(
            errors,
            vec![ReleaseIdentityError::PlaceholderIdentifier(
                "com.example.my-app".to_string()
            )]
        );

        let root_errors = validate_release_identity("com.example", &["myapp"], "myapp")
            .expect_err("bare com.example must fail");
        assert_eq!(
            root_errors,
            vec![ReleaseIdentityError::PlaceholderIdentifier(
                "com.example".to_string()
            )]
        );
    }

    #[test]
    fn release_identity_checks_placeholders_case_insensitively() {
        let errors =
            validate_release_identity("COM.EXAMPLE.App", &["AgentReadyApp"], "AgentReadyApp")
                .expect_err("uppercase template placeholders must fail");

        assert_eq!(
            errors,
            vec![
                ReleaseIdentityError::PlaceholderIdentifier("COM.EXAMPLE.App".to_string()),
                ReleaseIdentityError::PlaceholderDeepLinkScheme("AgentReadyApp".to_string()),
            ]
        );

        let config_only = validate_release_identity("jp.acme.myapp", &["AgentReadyApp"], "myapp")
            .expect_err("placeholder config scheme must fail");
        assert_eq!(
            config_only,
            vec![
                ReleaseIdentityError::PlaceholderDeepLinkScheme("AgentReadyApp".to_string()),
                ReleaseIdentityError::DeepLinkSchemeMismatch {
                    code_scheme: "myapp".to_string(),
                    config_schemes: vec!["AgentReadyApp".to_string()],
                },
            ]
        );

        let code_only = validate_release_identity("jp.acme.myapp", &["myapp"], "AgentReadyApp")
            .expect_err("placeholder code scheme must fail");
        assert_eq!(
            code_only,
            vec![
                ReleaseIdentityError::PlaceholderDeepLinkScheme("AgentReadyApp".to_string()),
                ReleaseIdentityError::DeepLinkSchemeMismatch {
                    code_scheme: "AgentReadyApp".to_string(),
                    config_schemes: vec!["myapp".to_string()],
                },
            ]
        );
    }

    #[test]
    fn release_identity_rejects_empty_and_mismatched_values() {
        assert_eq!(
            validate_release_identity("   ", &["myapp"], "myapp"),
            Err(vec![ReleaseIdentityError::EmptyIdentifier])
        );
        assert_eq!(
            validate_release_identity("jp.acme.myapp", &["myapp"], "  "),
            Err(vec![ReleaseIdentityError::EmptyCodeDeepLinkScheme])
        );
        assert_eq!(
            validate_release_identity("jp.acme.myapp", &[], "myapp"),
            Err(vec![ReleaseIdentityError::EmptyConfigDeepLinkScheme])
        );
        assert_eq!(
            validate_release_identity("jp.acme.myapp", &["myapp", " "], "myapp"),
            Err(vec![ReleaseIdentityError::EmptyConfigDeepLinkScheme])
        );
        assert_eq!(
            validate_release_identity("jp.acme.myapp", &["otherapp"], "myapp"),
            Err(vec![ReleaseIdentityError::DeepLinkSchemeMismatch {
                code_scheme: "myapp".to_string(),
                config_schemes: vec!["otherapp".to_string()],
            }])
        );
    }

    #[test]
    fn release_identity_accepts_custom_domain_and_matching_scheme() {
        assert_eq!(
            validate_release_identity("jp.acme.myapp", &["myapp"], "myapp"),
            Ok(())
        );
        assert_eq!(
            validate_release_identity("com.exampleapp.desktop", &["MYAPP"], "myapp"),
            Ok(())
        );
        assert_eq!(
            validate_release_identity("org.theta.notes", &["notes", "notes-preview"], "notes"),
            Ok(())
        );
    }

    #[test]
    fn extract_deep_link_schemes_supports_object_and_array_shapes() {
        let single_array = serde_json::json!({
            "desktop": { "schemes": ["myapp"] }
        });
        assert_eq!(
            extract_deep_link_schemes(Some(&single_array)),
            vec!["myapp".to_string()]
        );

        let single_string = serde_json::json!({
            "desktop": { "schemes": "myapp" }
        });
        assert_eq!(
            extract_deep_link_schemes(Some(&single_string)),
            vec!["myapp".to_string()]
        );

        let multi_entries = serde_json::json!({
            "desktop": [
                { "schemes": ["myapp", "myapp-alt"] },
                { "schemes": "myapp-extra" }
            ]
        });
        assert_eq!(
            extract_deep_link_schemes(Some(&multi_entries)),
            vec![
                "myapp".to_string(),
                "myapp-alt".to_string(),
                "myapp-extra".to_string()
            ]
        );

        assert!(extract_deep_link_schemes(None).is_empty());
        assert!(extract_deep_link_schemes(Some(&serde_json::json!({}))).is_empty());
    }

    #[test]
    fn tauri_conf_json_is_valid_and_matches_deep_link_scheme() {
        let raw = include_str!("../tauri.conf.json").replace("\r\n", "\n");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("tauri.conf.json must be valid JSON");

        let identifier = parsed
            .get("identifier")
            .and_then(serde_json::Value::as_str)
            .expect("tauri.conf.json must define a string identifier");
        assert!(
            !identifier.trim().is_empty(),
            "tauri.conf.json identifier must not be blank"
        );

        let schemes = extract_deep_link_schemes(
            parsed
                .get("plugins")
                .and_then(|plugins| plugins.get("deep-link")),
        );
        assert!(
            !schemes.is_empty(),
            "tauri.conf.json must configure plugins.deep-link.desktop.schemes"
        );
        assert!(
            schemes
                .iter()
                .any(|scheme| scheme.eq_ignore_ascii_case(DEEP_LINK_SCHEME)),
            "tauri.conf.json schemes ({schemes:?}) must include DEEP_LINK_SCHEME (\"{DEEP_LINK_SCHEME}\")"
        );
    }
}
