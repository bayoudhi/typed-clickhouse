use crate::utilities::constants::{CLI_VERSION, TSCONFIG_JSON};
use std::sync::OnceLock;
use std::{env, path::Path, process::Stdio};
use tracing::info;

use crate::project::Project;
use tokio::process::{Child, Command};

const RUNNER_COMMAND: &str = "tch-runner";

/// Where a package manager links `@typed-clickhouse/core`, relative to a `node_modules` parent.
const CORE_PACKAGE_JSON: &str = "node_modules/@typed-clickhouse/core/package.json";

static VERSION_CHECK_RESULT: OnceLock<Result<(), String>> = OnceLock::new();

fn bin_path(project_path: &Path) -> String {
    let path = env::var("PATH").unwrap_or_else(|_| "/usr/local/bin".to_string());
    format!(
        "{}/node_modules/.bin:{}",
        project_path.to_str().unwrap(),
        path
    )
}

/// Whether `cli_version` is a development build, which accepts any library version:
/// the sentinel `0.0.1` of a local build, or a version with `dev` in it.
pub fn is_dev_cli(cli_version: &str) -> bool {
    cli_version == "0.0.1" || cli_version.contains("dev")
}

/// Compares the installed library version against the CLI version. A development CLI accepts any
/// library version. The error is the message to show the user.
pub fn library_version_matches(cli_version: &str, lib_version: &str) -> Result<(), String> {
    if is_dev_cli(cli_version) || lib_version == cli_version {
        return Ok(());
    }
    Err(format!(
        "Version mismatch: installed @typed-clickhouse/core is {lib_version}, \
         but the CLI is {cli_version}. \
         Please install @typed-clickhouse/core@{cli_version}."
    ))
}

/// The version of `@typed-clickhouse/core` that `project_dir` resolves, read from the
/// `package.json` of the first `node_modules/@typed-clickhouse/core` found in `project_dir` or one
/// of its parents, as Node resolves a package. It reads the file and spawns nothing, so it costs
/// no Node start.
pub fn installed_core_version(project_dir: &Path) -> Result<String, String> {
    let package_json = project_dir
        .ancestors()
        .map(|dir| dir.join(CORE_PACKAGE_JSON))
        .find(|path| path.is_file())
        .ok_or_else(|| {
            format!(
                "@typed-clickhouse/core is not installed in {} or its parents. \
                 Install @typed-clickhouse/core@{CLI_VERSION}.",
                project_dir.display()
            )
        })?;

    let content = std::fs::read_to_string(&package_json)
        .map_err(|e| format!("Failed to read {}: {e}", package_json.display()))?;
    let package: serde_json::Value = serde_json::from_str(&content)
        .map_err(|e| format!("Failed to parse {}: {e}", package_json.display()))?;
    package
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "{} has no \"version\" field, so the installed @typed-clickhouse/core version is unknown.",
                package_json.display()
            )
        })
}

/// Fails unless the `@typed-clickhouse/core` that `project_dir` resolves is `cli_version`. A
/// development CLI is not checked at all, as `tch-runner` does not check it: the generator finds
/// core through the project's tsconfig `paths`, with no copy in `node_modules`. The error is the
/// message to show the user.
///
/// Every command that writes `tch.generated.ts` runs this first, since the file is only valid for
/// the core of the CLI's version. The version is read from the installed package rather than asked
/// of `tch-runner`, which would cost a Node start on every build.
pub fn check_core_version(project_dir: &Path, cli_version: &str) -> Result<(), String> {
    if is_dev_cli(cli_version) {
        return Ok(());
    }
    installed_core_version(project_dir)
        .and_then(|installed| library_version_matches(cli_version, &installed))
}

/// Runs `tch-runner print-version` and compares the installed library version
/// against the CLI version. Skips the check for dev builds.
fn check_library_version(project_path: &Path) -> Result<(), String> {
    if is_dev_cli(CLI_VERSION) {
        return Ok(());
    }

    let output = std::process::Command::new(RUNNER_COMMAND)
        .arg("print-version")
        .env("PATH", bin_path(project_path))
        .env("NODE_NO_WARNINGS", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("Failed to run tch-runner print-version: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("unknown command") {
            return Err(format!(
                "Version mismatch: installed @typed-clickhouse/core does not support version checking \
                 and is older than the CLI ({CLI_VERSION}). \
                 Please install @typed-clickhouse/core@{CLI_VERSION}."
            ));
        }
        return Err(format!(
            "Failed to check @typed-clickhouse/core version: {stderr}"
        ));
    }

    let lib_version = String::from_utf8_lossy(&output.stdout);
    let lib_version = lib_version.trim();
    library_version_matches(CLI_VERSION, lib_version)?;

    info!(
        "@typed-clickhouse/core version check passed: {}",
        lib_version
    );
    Ok(())
}

pub fn run(
    binary_command: &str,
    project_path: &Path,
    args: &[&str],
    project: &Project,
) -> Result<Child, std::io::Error> {
    let check = VERSION_CHECK_RESULT.get_or_init(|| check_library_version(project_path));
    if let Err(msg) = check {
        return Err(std::io::Error::other(msg.clone()));
    }

    let mut command = Command::new(RUNNER_COMMAND);

    command.arg(binary_command);

    command
        .env("TS_NODE_PROJECT", project_path.join(TSCONFIG_JSON))
        .env("PATH", bin_path(project_path))
        .env("TS_NODE_COMPILER_HOST", "true")
        .env("NODE_NO_WARNINGS", "1")
        .env("TS_NODE_EMIT", "true")
        .env("TCH_SOURCE_DIR", &project.source_dir);

    // Set IS_LOADING_INFRA_MAP=true only when loading infrastructure map
    // This allows runtimeEnv.get() to return markers for later resolution
    // For runtime execution (functions/workflows), it will return actual env var values
    if binary_command == "dmv2-serializer" {
        command.env("IS_LOADING_INFRA_MAP", "true");
    }

    for arg in args {
        command.arg(arg);
    }

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn library_version_matches_equal_versions() {
        assert_eq!(library_version_matches("0.4.1", "0.4.1"), Ok(()));
    }

    #[test]
    fn library_version_matches_any_version_for_a_dev_cli() {
        assert_eq!(library_version_matches("0.0.1", "9.9.9"), Ok(()));
        assert_eq!(library_version_matches("0.4.1-dev.3", "0.4.0"), Ok(()));
    }

    #[test]
    fn library_version_mismatch_names_both_versions() {
        let message = library_version_matches("0.4.1", "0.4.0").unwrap_err();

        assert!(message.contains("0.4.0"), "{message}");
        assert!(message.contains("0.4.1"), "{message}");
        assert!(
            message.contains("Please install @typed-clickhouse/core@0.4.1"),
            "{message}"
        );
    }

    fn write_core_package_json(dir: &Path, content: &str) {
        let package = dir.join("node_modules/@typed-clickhouse/core");
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("package.json"), content).unwrap();
    }

    #[test]
    fn installed_core_version_is_found_in_a_parent_directory() {
        let root = tempfile::tempdir().unwrap();
        write_core_package_json(
            root.path(),
            r#"{ "name": "@typed-clickhouse/core", "version": "0.4.1" }"#,
        );
        let project = root.path().join("packages/app");
        fs::create_dir_all(&project).unwrap();

        assert_eq!(installed_core_version(&project), Ok("0.4.1".to_string()));
    }

    #[test]
    fn installed_core_version_prefers_the_closest_install() {
        let root = tempfile::tempdir().unwrap();
        write_core_package_json(root.path(), r#"{ "version": "0.3.2" }"#);
        let project = root.path().join("app");
        write_core_package_json(&project, r#"{ "version": "0.4.1" }"#);

        assert_eq!(installed_core_version(&project), Ok("0.4.1".to_string()));
    }

    #[test]
    fn installed_core_version_errs_when_core_is_not_installed() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("app");
        fs::create_dir_all(&project).unwrap();

        let message = installed_core_version(&project).unwrap_err();

        assert!(
            message.starts_with("@typed-clickhouse/core is not installed in "),
            "{message}"
        );
        assert!(message.contains("or its parents"), "{message}");
        assert!(
            message.contains(&format!("Install @typed-clickhouse/core@{CLI_VERSION}.")),
            "{message}"
        );
    }

    #[test]
    fn installed_core_version_errs_on_a_package_json_without_a_version() {
        let root = tempfile::tempdir().unwrap();
        write_core_package_json(root.path(), r#"{ "name": "@typed-clickhouse/core" }"#);

        let message = installed_core_version(root.path()).unwrap_err();

        assert!(message.contains("version"), "{message}");
    }

    #[test]
    fn installed_core_version_errs_on_a_package_json_that_is_not_json() {
        let root = tempfile::tempdir().unwrap();
        write_core_package_json(root.path(), "not json");

        assert!(installed_core_version(root.path()).is_err());
    }
}
