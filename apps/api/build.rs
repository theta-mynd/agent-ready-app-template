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
    proto_root: &Path,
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
            collect_proto_files(proto_root, &path, proto_files)?;
            continue;
        }

        if path.extension().and_then(|ext| ext.to_str()) != Some("proto") {
            continue;
        }

        if dir == proto_root {
            return Err(format!(
                "proto file must live under a package directory (e.g. proto/<name>/<version>/): {}",
                path.display()
            )
            .into());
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

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `sqlx::migrate!` only watches the files it already embeds: rebuild when one is added or removed.
    println!("cargo:rerun-if-changed=migrations");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    let proto_root = env::var("PROTO_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest_dir.join("../../proto"));

    println!("cargo:rerun-if-env-changed=PROTO_DIR");

    let mut proto_files = Vec::new();
    collect_proto_files(&proto_root, &proto_root, &mut proto_files)?;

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
