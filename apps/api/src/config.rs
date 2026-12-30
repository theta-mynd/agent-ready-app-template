use thiserror::Error;

use crate::env_file;

pub const DEFAULT_PORT: u16 = 8080;
pub const DEFAULT_DATABASE_MAX_CONNECTIONS: u32 = 10;
pub const DEFAULT_AUTO_CREATE_PERSONAL_TENANT: bool = true;
pub const MIN_PRODUCTION_JWT_SECRET_LEN: usize = 32;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("missing required environment variable: {0}")]
    Missing(&'static str),
    #[error("invalid environment variable {name}: {reason}")]
    Invalid { name: &'static str, reason: String },
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub database_url: String,
    pub internal_api_jwt_secret: String,
    pub port: u16,
    pub database_max_connections: u32,
    pub auto_create_personal_tenant: bool,
    // arat:module:api-config-fields
}

impl AppConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(env_file::env_or_dotenv)
    }

    pub fn database_url_from_env() -> Result<String, ConfigError> {
        required_non_empty("DATABASE_URL", env_file::env_or_dotenv)
    }

    fn from_lookup<F>(mut lookup: F) -> Result<Self, ConfigError>
    where
        F: FnMut(&str) -> Option<String>,
    {
        let database_url = required_non_empty("DATABASE_URL", &mut lookup)?;
        let internal_api_jwt_secret = required_non_empty("INTERNAL_API_JWT_SECRET", &mut lookup)?;

        if internal_api_jwt_secret.len() < MIN_PRODUCTION_JWT_SECRET_LEN {
            #[cfg(not(debug_assertions))]
            return Err(ConfigError::Invalid {
                name: "INTERNAL_API_JWT_SECRET",
                reason: format!(
                    "must be at least {} bytes in release builds",
                    MIN_PRODUCTION_JWT_SECRET_LEN
                ),
            });

            #[cfg(debug_assertions)]
            tracing::warn!(
                min_len = MIN_PRODUCTION_JWT_SECRET_LEN,
                actual_len = internal_api_jwt_secret.len(),
                "INTERNAL_API_JWT_SECRET is shorter than recommended 32-byte minimum"
            );
        }

        let port = match lookup("PORT") {
            Some(raw) if !raw.trim().is_empty() => {
                raw.trim()
                    .parse::<u16>()
                    .map_err(|err| ConfigError::Invalid {
                        name: "PORT",
                        reason: err.to_string(),
                    })?
            }
            _ => DEFAULT_PORT,
        };

        let database_max_connections = match lookup("DATABASE_MAX_CONNECTIONS") {
            Some(raw) if !raw.trim().is_empty() => {
                let parsed = raw
                    .trim()
                    .parse::<u32>()
                    .map_err(|err| ConfigError::Invalid {
                        name: "DATABASE_MAX_CONNECTIONS",
                        reason: err.to_string(),
                    })?;
                if parsed == 0 {
                    return Err(ConfigError::Invalid {
                        name: "DATABASE_MAX_CONNECTIONS",
                        reason: "must be greater than 0".to_string(),
                    });
                }
                parsed
            }
            _ => DEFAULT_DATABASE_MAX_CONNECTIONS,
        };

        let auto_create_personal_tenant = match lookup("AUTO_CREATE_PERSONAL_TENANT") {
            Some(raw) if !raw.trim().is_empty() => match raw.trim().to_ascii_lowercase().as_str() {
                "true" | "1" => true,
                "false" | "0" => false,
                _ => {
                    return Err(ConfigError::Invalid {
                        name: "AUTO_CREATE_PERSONAL_TENANT",
                        reason: format!("expected true, false, 1, or 0, got '{}'", raw.trim()),
                    });
                }
            },
            _ => DEFAULT_AUTO_CREATE_PERSONAL_TENANT,
        };

        // arat:module:api-config-parse

        Ok(Self {
            database_url,
            internal_api_jwt_secret,
            port,
            database_max_connections,
            auto_create_personal_tenant,
            // arat:module:api-config-init
        })
    }
}

fn required_non_empty<F>(name: &'static str, mut lookup: F) -> Result<String, ConfigError>
where
    F: FnMut(&str) -> Option<String>,
{
    let value = lookup(name).ok_or(ConfigError::Missing(name))?;
    if value.trim().is_empty() {
        return Err(ConfigError::Missing(name));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn loads_config_values_from_dotenv_file() {
        let path = std::env::temp_dir().join(format!(
            "agent-ready-app-api-config-{}.env",
            Uuid::new_v4().simple()
        ));
        fs::write(
            &path,
            concat!(
                "DATABASE_URL=postgres://app_user:secret@127.0.0.1:55432/app\n",
                "INTERNAL_API_JWT_SECRET=test-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa\n",
                "PORT=9091\n",
                "DATABASE_MAX_CONNECTIONS=24\n",
            ),
        )
        .expect("write temp .env");

        let cfg = AppConfig::from_lookup(|name| env_file::lookup_in_file(name, &path))
            .expect("config loads from .env");
        assert_eq!(
            cfg.database_url,
            "postgres://app_user:secret@127.0.0.1:55432/app"
        );
        assert_eq!(
            cfg.internal_api_jwt_secret,
            "test-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa"
        );
        assert_eq!(cfg.port, 9091);
        assert_eq!(cfg.database_max_connections, 24);
        assert!(cfg.auto_create_personal_tenant);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn parses_auto_create_personal_tenant_values() {
        let lookup_with = |val: Option<&'static str>| {
            move |name: &str| match name {
                "DATABASE_URL" => Some("postgres://app_user:secret@127.0.0.1:5432/app".to_string()),
                "INTERNAL_API_JWT_SECRET" => Some("test-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa".to_string()),
                "AUTO_CREATE_PERSONAL_TENANT" => val.map(str::to_string),
                _ => None,
            }
        };

        assert!(
            AppConfig::from_lookup(lookup_with(None))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            AppConfig::from_lookup(lookup_with(Some("")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            AppConfig::from_lookup(lookup_with(Some("true")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            AppConfig::from_lookup(lookup_with(Some("1")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            AppConfig::from_lookup(lookup_with(Some("TRUE")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            !AppConfig::from_lookup(lookup_with(Some("false")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            !AppConfig::from_lookup(lookup_with(Some("False")))
                .unwrap()
                .auto_create_personal_tenant
        );
        assert!(
            !AppConfig::from_lookup(lookup_with(Some("0")))
                .unwrap()
                .auto_create_personal_tenant
        );

        let err = AppConfig::from_lookup(lookup_with(Some("maybe"))).unwrap_err();
        assert!(matches!(
            err,
            ConfigError::Invalid {
                name: "AUTO_CREATE_PERSONAL_TENANT",
                ..
            }
        ));
    }
}
