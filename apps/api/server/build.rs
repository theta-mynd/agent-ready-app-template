fn main() {
    // `sqlx::migrate!` only watches the files it already embeds: rebuild when one is added or removed.
    println!("cargo:rerun-if-changed=../migrations");
}
