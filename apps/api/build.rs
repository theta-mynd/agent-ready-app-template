use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Default)]
struct ModuleNode {
    has_package: bool,
    children: BTreeMap<String, ModuleNode>,
}

fn collect_proto_files(
    proto_root: &Path,
    dir: &Path,
    proto_files: &mut Vec<PathBuf>,
    packages: &mut BTreeSet<Vec<String>>,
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
            collect_proto_files(proto_root, &path, proto_files, packages)?;
            continue;
        }

        if path.extension().and_then(|ext| ext.to_str()) != Some("proto") {
            continue;
        }

        let relative = path.strip_prefix(proto_root)?;
        let parent = relative.parent().ok_or_else(|| {
            format!(
                "proto file must live under a package directory (e.g. proto/<name>/<version>/): {}",
                path.display()
            )
        })?;
        let segments: Vec<String> = parent
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if segments.is_empty() {
            return Err(format!(
                "proto file must live under a package directory (e.g. proto/<name>/<version>/): {}",
                path.display()
            )
            .into());
        }

        println!("cargo:rerun-if-changed={}", path.display());
        packages.insert(segments);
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
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    let proto_root = env::var("PROTO_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest_dir.join("../../proto"));

    println!("cargo:rerun-if-env-changed=PROTO_DIR");

    let mut proto_files = Vec::new();
    let mut packages = BTreeSet::new();
    collect_proto_files(&proto_root, &proto_root, &mut proto_files, &mut packages)?;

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

    let proto_refs: Vec<&Path> = proto_files.iter().map(PathBuf::as_path).collect();
    prost_config.compile_protos(&proto_refs, &[&proto_root])?;

    let pbjson_packages: Vec<String> = packages
        .iter()
        .map(|segments| format!(".{}", segments.join(".")))
        .collect();
    let pbjson_refs: Vec<&str> = pbjson_packages.iter().map(String::as_str).collect();

    let descriptor_bytes = fs::read(&descriptor_path)?;
    pbjson_build::Builder::new()
        .register_descriptors(&descriptor_bytes)?
        .build(&pbjson_refs)?;

    let mut root = ModuleNode::default();
    for segments in &packages {
        let mut cursor = &mut root;
        for segment in segments {
            cursor = cursor.children.entry(segment.clone()).or_default();
        }
        cursor.has_package = true;
    }

    let mut generated_modules = String::new();
    render_module_tree(&root, &[], 0, &mut generated_modules)?;
    fs::write(out_dir.join("packages.rs"), generated_modules)?;

    Ok(())
}
