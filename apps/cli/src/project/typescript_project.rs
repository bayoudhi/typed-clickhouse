use std::{collections::HashMap, path::Path};

use crate::utilities::constants::PACKAGE_JSON;
use crate::{framework::versions::Version, utilities::constants::TYPESCRIPT_MAIN_FILE};
use config::{Config, ConfigError, File};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TypescriptProject {
    pub name: String,
    pub version: Version,
    pub scripts: HashMap<String, String>,
    pub dependencies: HashMap<String, String>,
    pub dev_dependencies: HashMap<String, String>,
    /// Preserve any additional fields from package.json (e.g. pnpm, npm, yarn config)
    #[serde(flatten)]
    pub additional_fields: HashMap<String, serde_json::Value>,
}

impl Default for TypescriptProject {
    fn default() -> Self {
        Self {
            name: "new_project".to_string(),
            version: Version::from_string("0.0".to_string()),
            // For local development of the CLI,
            // change `typed-clickhouse` to `<REPO_PATH>/target/debug/typed-clickhouse`
            scripts: HashMap::from([
                ("tch".to_string(), "typed-clickhouse".to_string()),
                ("build".to_string(), "typed-clickhouse build".to_string()),
            ]),
            dependencies: HashMap::from([(
                "@typed-clickhouse/core".to_string(),
                "latest".to_string(),
            )]),
            // The project's own compiler: `typed-clickhouse build` needs TypeScript 6.0 or later.
            // The generator runs on its own TypeScript 7, so nothing else patches the compiler.
            dev_dependencies: HashMap::from([
                ("@typed-clickhouse/cli".to_string(), "latest".to_string()),
                ("@types/node".to_string(), "^20.12.12".to_string()),
                ("typescript".to_string(), "^6.0.0".to_string()),
            ]),
            additional_fields: HashMap::new(),
        }
    }
}

impl TypescriptProject {
    pub fn load(directory: &Path) -> Result<Self, ConfigError> {
        let mut package_json_location = directory.to_path_buf();
        package_json_location.push(PACKAGE_JSON);

        Config::builder()
            .add_source(File::from(package_json_location).required(true))
            .build()?
            .try_deserialize()
    }

    /// Whether the project is an ES module project: its package.json says `"type": "module"`.
    /// The rule `detectModuleSystem` in `packages/lib/src/compiler-config.ts` uses.
    pub fn is_esm(&self) -> bool {
        self.additional_fields
            .get("type")
            .and_then(serde_json::Value::as_str)
            == Some("module")
    }

    pub fn main_file(&self) -> &str {
        TYPESCRIPT_MAIN_FILE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_projects_need_no_compiler_plugin() {
        let project = TypescriptProject::default();

        for removed in ["ts-patch", "typia"] {
            assert!(
                !project.dependencies.contains_key(removed)
                    && !project.dev_dependencies.contains_key(removed),
                "{removed} is not a dependency of a new project"
            );
        }
        assert_eq!(
            project
                .dev_dependencies
                .get("typescript")
                .map(String::as_str),
            Some("^6.0.0"),
            "the project's own compiler is a dev dependency, TypeScript 6.0 or later"
        );
        assert!(
            !project.dependencies.contains_key("typescript"),
            "typescript is not left in dependencies"
        );
        assert_eq!(
            project
                .dependencies
                .get("@typed-clickhouse/core")
                .map(String::as_str),
            Some("latest")
        );
        assert!(project
            .dev_dependencies
            .contains_key("@typed-clickhouse/cli"));
    }

    fn load_package_json(contents: &str) -> TypescriptProject {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(PACKAGE_JSON), contents).unwrap();
        TypescriptProject::load(dir.path()).unwrap()
    }

    #[test]
    fn a_project_is_esm_only_when_package_json_type_is_module() {
        let package = |extra: &str| {
            format!(
                r#"{{ "name": "p", "version": "0.0.1", "scripts": {{}}, "dependencies": {{}},
                    "devDependencies": {{}}{extra} }}"#
            )
        };

        assert!(load_package_json(&package(r#", "type": "module""#)).is_esm());
        assert!(!load_package_json(&package(r#", "type": "commonjs""#)).is_esm());
        assert!(!load_package_json(&package("")).is_esm());
    }
}
