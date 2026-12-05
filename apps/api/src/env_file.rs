use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::Path;

/// Parses `.env` file content into a key-value map.
///
/// Supports blank lines, `#` comments, optional `export ` prefixes, LF/CRLF line endings,
/// single- and double-quoted values (preserving `#` inside quotes), and inline `#` comments
/// on unquoted values when preceded by whitespace (or at the start of the value). Later
/// duplicate keys overwrite earlier entries.
pub fn parse_dotenv(content: &str) -> BTreeMap<String, String> {
    let mut entries = BTreeMap::new();
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);

    for line in content.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        let rest = strip_export_prefix(trimmed);
        let Some((raw_key, raw_val)) = rest.split_once('=') else {
            continue;
        };

        let key = raw_key.trim();
        if key.is_empty() || key.chars().any(char::is_whitespace) {
            continue;
        }

        let val = raw_val.trim_start();
        let parsed = if val.starts_with('"') {
            parse_quoted_value(val, '"')
        } else if val.starts_with('\'') {
            parse_quoted_value(val, '\'')
        } else {
            parse_unquoted_value(val)
        };

        entries.insert(key.to_string(), parsed);
    }

    entries
}

/// Looks up `name` in the given `.env` file path, returning `None` if the file cannot be read
/// or does not define `name`.
pub fn lookup_in_file(name: &str, path: &Path) -> Option<String> {
    let content = fs::read_to_string(path).ok()?;
    parse_dotenv(&content).remove(name)
}

/// Reads `name` from the process environment first, falling back to `.env` in the current
/// working directory (and `$CARGO_MANIFEST_DIR/.env` when running under Cargo from another
/// directory, such as `cargo test --manifest-path apps/api/Cargo.toml`).
///
/// Process environment variables always take precedence, even if set to an empty string.
/// Missing `.env` files (e.g. in production containers) are silently ignored.
pub fn env_or_dotenv(name: &str) -> Option<String> {
    match env::var(name) {
        Ok(value) => Some(value),
        Err(env::VarError::NotUnicode(_)) => None,
        Err(env::VarError::NotPresent) => lookup_default_dotenv(name),
    }
}

/// Reads `name` from the process environment first, falling back to the given `.env` file path.
pub fn env_or_dotenv_from_path(name: &str, path: &Path) -> Option<String> {
    resolve_with(name, |k| env::var(k), path)
}

fn resolve_with<F>(name: &str, env_lookup: F, path: &Path) -> Option<String>
where
    F: FnOnce(&str) -> Result<String, env::VarError>,
{
    match env_lookup(name) {
        Ok(value) => Some(value),
        Err(env::VarError::NotUnicode(_)) => None,
        Err(env::VarError::NotPresent) => lookup_in_file(name, path),
    }
}

fn lookup_default_dotenv(name: &str) -> Option<String> {
    let cwd_env = Path::new(".env");
    if let Some(value) = lookup_in_file(name, cwd_env) {
        return Some(value);
    }

    if let Ok(manifest_dir) = env::var("CARGO_MANIFEST_DIR") {
        let manifest_env = Path::new(&manifest_dir).join(".env");
        if !same_path(cwd_env, &manifest_env) {
            return lookup_in_file(name, &manifest_env);
        }
    }

    None
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

fn strip_export_prefix(line: &str) -> &str {
    let Some(after) = line.strip_prefix("export") else {
        return line;
    };
    if after.starts_with(' ') || after.starts_with('\t') {
        after.trim_start()
    } else {
        line
    }
}

fn parse_quoted_value(raw: &str, quote: char) -> String {
    let mut chars = raw.chars();
    let first = chars.next();
    debug_assert_eq!(first, Some(quote));

    let mut result = String::new();
    while let Some(ch) = chars.next() {
        if quote == '"' && ch == '\\' {
            match chars.next() {
                Some('"') => result.push('"'),
                Some('\\') => result.push('\\'),
                Some('n') => result.push('\n'),
                Some('r') => result.push('\r'),
                Some('t') => result.push('\t'),
                Some(other) => {
                    result.push('\\');
                    result.push(other);
                }
                None => result.push('\\'),
            }
            continue;
        }
        if ch == quote {
            return result;
        }
        result.push(ch);
    }

    // Unclosed quote: fall back to the raw value with trailing whitespace stripped.
    raw.trim_end().to_string()
}

fn parse_unquoted_value(raw: &str) -> String {
    let mut prev_ws = true;
    for (idx, ch) in raw.char_indices() {
        if ch == '#' && prev_ws {
            return raw[..idx].trim_end().to_string();
        }
        prev_ws = matches!(ch, ' ' | '\t');
    }
    raw.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use uuid::Uuid;

    fn temp_env_path(label: &str) -> std::path::PathBuf {
        env::temp_dir().join(format!(
            "agent-ready-app-api-dotenv-{label}-{}.env",
            Uuid::new_v4().simple()
        ))
    }

    #[test]
    fn parses_comments_blank_lines_export_and_crlf() {
        let content = "\u{feff}# leading comment\r\n\
            \r\n\
            PORT=9090\r\n\
            export RUST_LOG=debug\r\n\
            \texport\tDATABASE_MAX_CONNECTIONS = 25\r\n\
            export_key=not-an-export-prefix\r\n\
            INVALID_LINE_WITHOUT_EQUALS\r\n\
            =missing-key\r\n\
            KEY WITH SPACES=ignored\r\n";

        let parsed = parse_dotenv(content);
        assert_eq!(parsed.get("PORT").map(String::as_str), Some("9090"));
        assert_eq!(parsed.get("RUST_LOG").map(String::as_str), Some("debug"));
        assert_eq!(
            parsed.get("DATABASE_MAX_CONNECTIONS").map(String::as_str),
            Some("25")
        );
        assert_eq!(
            parsed.get("export_key").map(String::as_str),
            Some("not-an-export-prefix")
        );
        assert_eq!(parsed.len(), 4);
    }

    #[test]
    fn handles_quotes_inline_comments_and_duplicates() {
        let content = r#"
DOUBLE="postgres://user:p#ss@127.0.0.1:5432/app" # trailing comment
SINGLE='secret # value\nliteral' # trailing comment
ESCAPED="line1\n\"quoted\"\\end"
UNQUOTED_HASH=abc#def
UNQUOTED_COMMENT=abc # inline comment
UNQUOTED_TAB_COMMENT=abc	# tab inline comment
ONLY_COMMENT=# just a comment
EMPTY_UNQUOTED=
EMPTY_DOUBLE=""
EMPTY_SINGLE=''
DUP=first
DUP=second
"#;

        let parsed = parse_dotenv(content);
        assert_eq!(
            parsed.get("DOUBLE").map(String::as_str),
            Some("postgres://user:p#ss@127.0.0.1:5432/app")
        );
        assert_eq!(
            parsed.get("SINGLE").map(String::as_str),
            Some(r"secret # value\nliteral")
        );
        assert_eq!(
            parsed.get("ESCAPED").map(String::as_str),
            Some("line1\n\"quoted\"\\end")
        );
        assert_eq!(
            parsed.get("UNQUOTED_HASH").map(String::as_str),
            Some("abc#def")
        );
        assert_eq!(
            parsed.get("UNQUOTED_COMMENT").map(String::as_str),
            Some("abc")
        );
        assert_eq!(
            parsed.get("UNQUOTED_TAB_COMMENT").map(String::as_str),
            Some("abc")
        );
        assert_eq!(parsed.get("ONLY_COMMENT").map(String::as_str), Some(""));
        assert_eq!(parsed.get("EMPTY_UNQUOTED").map(String::as_str), Some(""));
        assert_eq!(parsed.get("EMPTY_DOUBLE").map(String::as_str), Some(""));
        assert_eq!(parsed.get("EMPTY_SINGLE").map(String::as_str), Some(""));
        assert_eq!(parsed.get("DUP").map(String::as_str), Some("second"));
    }

    #[test]
    fn process_env_takes_precedence_over_dotenv_file() {
        let path = temp_env_path("precedence");
        fs::write(&path, "PORT=9191\nPOSTGRES_PORT=55999\n").expect("write temp .env");

        // Unset in process env -> falls back to .env.
        let from_file = resolve_with("PORT", |_| Err(env::VarError::NotPresent), &path);
        assert_eq!(from_file.as_deref(), Some("9191"));

        // Present in process env -> process env wins.
        let from_env = resolve_with("PORT", |_| Ok("8081".to_string()), &path);
        assert_eq!(from_env.as_deref(), Some("8081"));

        // Explicitly empty in process env -> process env still wins over .env.
        let empty_env = resolve_with("PORT", |_| Ok(String::new()), &path);
        assert_eq!(empty_env.as_deref(), Some(""));

        // Non-Unicode process env -> does not fall back to .env.
        let non_unicode = resolve_with(
            "PORT",
            |_| Err(env::VarError::NotUnicode(OsString::from("bad"))),
            &path,
        );
        assert_eq!(non_unicode, None);

        // env_or_dotenv_from_path reads from the file for a unique unset key.
        let unique_key = format!("ARAT_TEST_UNIQUE_{}", Uuid::new_v4().simple());
        fs::write(&path, format!("{unique_key}=from-dotenv\n")).expect("rewrite temp .env");
        assert_eq!(
            env_or_dotenv_from_path(&unique_key, &path).as_deref(),
            Some("from-dotenv")
        );

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn missing_file_returns_none_silently() {
        let missing = temp_env_path("does-not-exist");
        assert_eq!(lookup_in_file("PORT", &missing), None);
        assert_eq!(
            resolve_with("PORT", |_| Err(env::VarError::NotPresent), &missing),
            None
        );
    }
}
