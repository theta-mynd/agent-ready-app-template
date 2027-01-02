/// The directories of `proto/` that this crate compiles. A new directory has to be added here.
#[rustfmt::skip] // Keeps one name per line, whatever their length.
const PACKAGES: &[&str] = &[
    "common",
    "tenant",
    "todo",
    // arat:module:api-proto-packages
];

fn main() -> Result<(), Box<dyn std::error::Error>> {
    api_proto_build::compile(PACKAGES)
}
