#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateTenantArgs {
    pub name: String,
    pub owner_email: String,
    pub slug: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliMode {
    Serve,
    MigrateOnly,
    CreateTenant(CreateTenantArgs),
}

const USAGE: &str =
    "supported: --migrate-only | --create-tenant <name> --owner <email> [--slug <slug>]";

pub fn parse_cli_args<I, S>(args: I) -> Result<CliMode, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter().map(|s| s.as_ref().to_string());
    let mut migrate_only = false;
    let mut tenant_name: Option<String> = None;
    let mut owner_email: Option<String> = None;
    let mut slug: Option<String> = None;

    while let Some(arg) = iter.next() {
        let (flag, inline_value) = match arg.split_once('=') {
            Some((f, v)) => (f, Some(v.to_string())),
            None => (arg.as_str(), None),
        };

        match flag {
            "--migrate-only" => {
                if inline_value.is_some() {
                    return Err(format!("--migrate-only does not accept a value ({USAGE})"));
                }
                if migrate_only {
                    return Err("duplicate flag: --migrate-only".to_string());
                }
                migrate_only = true;
            }
            "--create-tenant" => {
                if tenant_name.is_some() {
                    return Err("duplicate flag: --create-tenant".to_string());
                }
                tenant_name = Some(take_flag_value(flag, inline_value, &mut iter)?);
            }
            "--owner" => {
                if owner_email.is_some() {
                    return Err("duplicate flag: --owner".to_string());
                }
                owner_email = Some(take_flag_value(flag, inline_value, &mut iter)?);
            }
            "--slug" => {
                if slug.is_some() {
                    return Err("duplicate flag: --slug".to_string());
                }
                slug = Some(take_flag_value(flag, inline_value, &mut iter)?);
            }
            unknown => {
                return Err(format!("unknown argument: {unknown} ({USAGE})"));
            }
        }
    }

    let has_create_flags = tenant_name.is_some() || owner_email.is_some() || slug.is_some();

    if migrate_only && has_create_flags {
        return Err(format!(
            "--migrate-only cannot be combined with --create-tenant options ({USAGE})"
        ));
    }

    if migrate_only {
        return Ok(CliMode::MigrateOnly);
    }

    if !has_create_flags {
        return Ok(CliMode::Serve);
    }

    let name = tenant_name
        .ok_or_else(|| format!("missing required flag: --create-tenant <name> ({USAGE})"))?;
    let owner_email =
        owner_email.ok_or_else(|| format!("missing required flag: --owner <email> ({USAGE})"))?;

    Ok(CliMode::CreateTenant(CreateTenantArgs {
        name,
        owner_email,
        slug,
    }))
}

fn take_flag_value<I>(
    flag: &str,
    inline_value: Option<String>,
    iter: &mut I,
) -> Result<String, String>
where
    I: Iterator<Item = String>,
{
    let value = match inline_value {
        Some(v) => v,
        // `--create-tenant --owner=a@example.com` lacks a name; do not take the next flag for it.
        // A value that does start with `--` can be passed as `--flag=value`.
        None => iter
            .next()
            .filter(|next| !next.starts_with("--"))
            .ok_or_else(|| format!("missing value for {flag} ({USAGE})"))?,
    };
    if value.trim().is_empty() {
        return Err(format!("value for {flag} must not be empty ({USAGE})"));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_serve_and_migrate_only() {
        assert_eq!(parse_cli_args(Vec::<&str>::new()).unwrap(), CliMode::Serve);
        assert_eq!(
            parse_cli_args(["--migrate-only"]).unwrap(),
            CliMode::MigrateOnly
        );
    }

    #[test]
    fn parses_create_tenant_with_space_and_equals_in_any_order() {
        assert_eq!(
            parse_cli_args([
                "--create-tenant",
                "Acme Corp",
                "--owner",
                "alice@example.com"
            ])
            .unwrap(),
            CliMode::CreateTenant(CreateTenantArgs {
                name: "Acme Corp".to_string(),
                owner_email: "alice@example.com".to_string(),
                slug: None,
            })
        );

        assert_eq!(
            parse_cli_args([
                "--slug=acme-corp",
                "--owner=alice@example.com",
                "--create-tenant=Acme Corp",
            ])
            .unwrap(),
            CliMode::CreateTenant(CreateTenantArgs {
                name: "Acme Corp".to_string(),
                owner_email: "alice@example.com".to_string(),
                slug: Some("acme-corp".to_string()),
            })
        );
    }

    #[test]
    fn rejects_invalid_flag_combinations() {
        let cases: &[&[&str]] = &[
            &["--unknown"],
            &["--migrate-only", "extra"],
            &["--migrate-only=true"],
            &["--migrate-only", "--migrate-only"],
            &[
                "--migrate-only",
                "--create-tenant",
                "Acme",
                "--owner",
                "a@example.com",
            ],
            &["--create-tenant", "Acme"],
            &["--owner", "a@example.com"],
            &["--slug", "acme"],
            &["--create-tenant"],
            &["--create-tenant="],
            &["--create-tenant", "--slug=acme", "--owner=a@example.com"],
            &["--create-tenant", "   ", "--owner", "a@example.com"],
            &[
                "--create-tenant",
                "Acme",
                "--create-tenant",
                "Beta",
                "--owner",
                "a@example.com",
            ],
            &[
                "--create-tenant",
                "Acme",
                "--owner",
                "a@example.com",
                "--owner",
                "b@example.com",
            ],
            &[
                "--create-tenant",
                "Acme",
                "--owner",
                "a@example.com",
                "--slug",
                "a",
                "--slug",
                "b",
            ],
        ];

        for case in cases {
            assert!(
                parse_cli_args(*case).is_err(),
                "expected error for args {case:?}"
            );
        }
    }
}
