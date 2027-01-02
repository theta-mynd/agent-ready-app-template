//! Compiles packages of `proto/` in the build script of a crate.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use prost_build::Module;

#[derive(Default)]
struct ModuleNode {
    has_package: bool,
    children: BTreeMap<String, ModuleNode>,
}

fn collect_proto_files(
    dir: &Path,
    proto_files: &mut Vec<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed={}", dir.display());

    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.path());

    for entry in entries {
        let path = entry.path();
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }

        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_proto_files(&path, proto_files)?;
            continue;
        }

        if path.extension().and_then(|ext| ext.to_str()) != Some("proto") {
            continue;
        }

        println!("cargo:rerun-if-changed={}", path.display());
        proto_files.push(path);
    }

    Ok(())
}

fn render_module_tree(
    node: &ModuleNode,
    prefix: &[String],
    depth: usize,
    out: &mut String,
) -> Result<(), std::fmt::Error> {
    let indent = "    ".repeat(depth);

    if node.has_package {
        let pkg_name = prefix.join(".");
        writeln!(out, "{indent}#![allow(clippy::all)]")?;
        writeln!(
            out,
            "{indent}include!(concat!(env!(\"OUT_DIR\"), \"/{pkg_name}.rs\"));"
        )?;
        writeln!(
            out,
            "{indent}include!(concat!(env!(\"OUT_DIR\"), \"/{pkg_name}.serde.rs\"));"
        )?;
    }

    for (name, child) in &node.children {
        if node.has_package {
            writeln!(out)?;
        }
        writeln!(out, "{indent}pub mod {name} {{")?;
        let mut next_prefix = prefix.to_vec();
        next_prefix.push(name.clone());
        render_module_tree(child, &next_prefix, depth + 1, out)?;
        writeln!(out, "{indent}}}")?;
    }

    Ok(())
}

/// Finds `proto/` in a directory above the crate whose build script runs. `PROTO_DIR` (an absolute
/// path) replaces the search.
///
/// It does not start from the directory of this crate, which is only known at compile time: Cargo does
/// not compile this crate again after the repository has moved, or for a second checkout that shares
/// the target directory. That build would read the contracts of the other directory.
fn find_proto_root() -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(dir) = env::var_os("PROTO_DIR") {
        return Ok(PathBuf::from(dir));
    }

    let crate_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    // Keeps the `..` in the path. Cargo then saves the watched files relative to the crate, and
    // notices when another checkout uses the same target directory.
    (0..crate_dir.components().count())
        .map(|levels| crate_dir.join("../".repeat(levels)).join("proto"))
        .find(|dir| dir.is_dir())
        .ok_or_else(|| format!("no proto/ directory above {}", crate_dir.display()).into())
}

/// Compiles the given directories of `proto/` (`"todo"` for `proto/todo/v1/*.proto`) and writes their
/// module tree to `OUT_DIR/packages.rs`, for the crate to `include!` (see `src/proto.rs`).
///
/// Only watches these directories and the files that they import, so that the crate is not rebuilt
/// for the contracts of the other crates.
pub fn compile(packages: &[&str]) -> Result<(), Box<dyn std::error::Error>> {
    let proto_root = find_proto_root()?;

    println!("cargo:rerun-if-env-changed=PROTO_DIR");

    let mut proto_files = Vec::new();
    for package in packages {
        let dir = proto_root.join(package);
        if !dir.is_dir() {
            return Err(format!(
                "proto package `{package}` not found: {} is not a directory",
                dir.display()
            )
            .into());
        }
        collect_proto_files(&dir, &mut proto_files)?;
    }

    if proto_files.is_empty() {
        return Err(format!("no .proto files found under {}", proto_root.display()).into());
    }
    proto_files.sort();

    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    let descriptor_path = out_dir.join("proto_descriptor.bin");

    let mut prost_config = prost_build::Config::new();
    prost_config
        .file_descriptor_set_path(&descriptor_path)
        .compile_well_known_types()
        .extern_path(".google.protobuf", "::pbjson_types");

    let descriptors = prost_config.load_fds(&proto_files, &[&proto_root])?;
    // A file can import one from a directory that is not in `packages`.
    for file in &descriptors.file {
        let path = proto_root.join(file.name());
        if path.exists() {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }

    // Read the packages from the descriptors instead of the directory names: prost and pbjson write
    // no file for a package without messages and enums (e.g. one that only declares a service).
    let packages: BTreeSet<String> = descriptors
        .file
        .iter()
        .filter(|file| !file.name().starts_with("google/protobuf/"))
        .filter(|file| !file.message_type.is_empty() || !file.enum_type.is_empty())
        .map(|file| file.package().to_string())
        .collect();
    prost_config.compile_fds(descriptors)?;

    let pbjson_packages: Vec<String> = packages.iter().map(|pkg| format!(".{pkg}")).collect();

    let descriptor_bytes = fs::read(&descriptor_path)?;
    pbjson_build::Builder::new()
        .register_descriptors(&descriptor_bytes)?
        .build(&pbjson_packages)?;

    let mut root = ModuleNode::default();
    for package in &packages {
        let mut cursor = &mut root;
        // `Module` escapes Rust keywords (`match` -> `r#match`) the same way the generated files do.
        for part in Module::from_protobuf_package_name(package).parts() {
            cursor = cursor.children.entry(part.to_string()).or_default();
        }
        cursor.has_package = true;
    }

    let mut generated_modules = String::new();
    render_module_tree(&root, &[], 0, &mut generated_modules)?;
    fs::write(out_dir.join("packages.rs"), generated_modules)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_proto_above_the_crate_that_cargo_runs() {
        let crate_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
        assert_eq!(find_proto_root().unwrap(), crate_dir.join("../../../proto"));
    }

    #[test]
    fn names_the_directory_that_does_not_exist() {
        let error = compile(&["common", "no_such_package"]).unwrap_err();
        let message = error.to_string();
        assert!(
            message.contains("`no_such_package` not found")
                && message.contains("is not a directory"),
            "unexpected message: {message}"
        );
    }
}
