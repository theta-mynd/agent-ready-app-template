use std::path::Path;

use serde_json::Value;

#[path = "src/identity.rs"]
mod identity;

fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=src/identity.rs");

    if std::env::var("PROFILE").as_deref() == Ok("release") {
        enforce_release_identity();
    }

    tauri_build::build();
}

fn enforce_release_identity() {
    let manifest_dir =
        std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set by Cargo");
    let tauri_conf_path = Path::new(&manifest_dir).join("tauri.conf.json");
    let tauri_conf_raw = std::fs::read_to_string(&tauri_conf_path).unwrap_or_else(|err| {
        panic!(
            "Failed to read {} during release identity check: {err}",
            tauri_conf_path.display()
        )
    });
    let tauri_conf: Value = serde_json::from_str(&tauri_conf_raw).unwrap_or_else(|err| {
        panic!(
            "Failed to parse {} during release identity check: {err}",
            tauri_conf_path.display()
        )
    });

    let identifier = tauri_conf
        .get("identifier")
        .and_then(Value::as_str)
        .unwrap_or("");
    let config_schemes = identity::extract_deep_link_schemes(
        tauri_conf
            .get("plugins")
            .and_then(|plugins| plugins.get("deep-link")),
    );
    let scheme_refs: Vec<&str> = config_schemes.iter().map(String::as_str).collect();

    if let Err(errors) =
        identity::validate_release_identity(identifier, &scheme_refs, identity::DEEP_LINK_SCHEME)
    {
        panic!("\n{}\n", identity::format_release_identity_errors(&errors));
    }
}
