use std::path::PathBuf;

#[cfg(target_os = "macos")]
use tauri::menu::MenuItemKind;
use tauri::menu::{Menu, MenuItem, Submenu, HELP_SUBMENU_ID};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

pub const THIRD_PARTY_LICENSES_MENU_ID: &str = "third-party-licenses";
pub const THIRD_PARTY_LICENSES_RESOURCE: &str = "resources/licenses.html";

/// Builds the application menu. Tauri only attaches a default menu on macOS, so macOS keeps
/// that default menu with the licenses item added to its Help submenu, while Windows and Linux
/// get a menu bar with only a Help submenu instead of the full default File/Edit/Window menus.
pub fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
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

pub fn resolve_licenses_path(app: &AppHandle) -> Option<PathBuf> {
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
        let dev_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("public")
            .join(crate::config::LICENSES_PAGE);
        if dev_path.is_file() {
            return Some(dev_path);
        }
    }

    None
}

/// Opens the bundled third-party license notice in the OS default browser rather than a second
/// WebView window, preserving the single-window WebView trust boundary.
pub fn open_third_party_licenses(app: &AppHandle) {
    if let Some(path) = resolve_licenses_path(app) {
        let path_str = path.to_string_lossy().into_owned();
        if let Err(err) = app.opener().open_path(path_str, None::<&str>) {
            eprintln!("[native] Failed to open third-party licenses: {err}");
        }
    } else {
        eprintln!("[native] Third-party licenses resource not found.");
    }
}
