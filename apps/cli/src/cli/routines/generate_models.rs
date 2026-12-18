use std::path::Path;
use std::process::ExitStatus;

use crate::cli::display::Message;
use crate::framework::typescript::bin::{
    installed_core_version, is_dev_cli, library_version_matches,
};
use crate::framework::typescript::node_tool::{node_tool_command, run_inherited, NodeTool};
use crate::project::Project;
use crate::utilities::constants::CLI_VERSION;

use super::{RoutineFailure, RoutineSuccess};

/// Exit code of `generate models` when the tool could not be run or did not end with a code.
const ERROR_EXIT_CODE: u8 = 2;

/// Runs `tch-generate` (with `--check` when `check` is set) in the project directory, once the
/// installed `@typed-clickhouse/core` is the CLI's version: the file it writes is only valid for
/// that version.
///
/// The tool prints its own result and errors, so this prints nothing more and the CLI exits with
/// the tool's exit code unchanged: 0 (written, or up to date), 1 (`--check` found the file
/// stale), 2 (error).
pub fn generate_models(project: &Project, check: bool) -> Result<RoutineSuccess, RoutineFailure> {
    check_core_version(&project.project_location, CLI_VERSION)?;

    let mut command = node_tool_command(NodeTool::Generate, &project.project_location, &|name| {
        std::env::var(name).ok()
    });
    command.env("TCH_SOURCE_DIR", &project.source_dir);
    if check {
        command.arg("--check");
    }

    let status = run_inherited(NodeTool::Generate, &mut command).map_err(|e| {
        RoutineFailure::error(Message::new("Generate".to_string(), e.to_string()))
            .with_exit_code(ERROR_EXIT_CODE)
    })?;

    match exit_code_of(status) {
        0 => Ok(RoutineSuccess::success(Message::new(
            String::new(),
            String::new(),
        ))),
        code => Err(RoutineFailure::silent(code)),
    }
}

/// Fails, with the error exit code, unless the `@typed-clickhouse/core` that `project_dir` resolves
/// is `cli_version`. A development CLI is not checked at all, as `tch-runner` does not check it:
/// the generator finds core through the project's tsconfig `paths`, with no copy in `node_modules`.
///
/// The version is read from the installed package rather than asked of `tch-runner`, which would
/// cost a Node start on every build.
fn check_core_version(project_dir: &Path, cli_version: &str) -> Result<(), RoutineFailure> {
    if is_dev_cli(cli_version) {
        return Ok(());
    }
    installed_core_version(project_dir)
        .and_then(|installed| library_version_matches(cli_version, &installed))
        .map_err(|message| {
            RoutineFailure::error(Message::new("Generate".to_string(), message))
                .with_exit_code(ERROR_EXIT_CODE)
        })
}

/// The tool's exit code. A tool that ended without one (a signal killed it) is an error.
fn exit_code_of(status: ExitStatus) -> u8 {
    status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(ERROR_EXIT_CODE)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;

    fn project_with_core(version: &str) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        let package = root.path().join("node_modules/@typed-clickhouse/core");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("package.json"),
            format!(r#"{{ "version": "{version}" }}"#),
        )
        .unwrap();
        root
    }

    #[test]
    fn a_core_of_the_cli_version_passes() {
        let project = project_with_core("0.4.1");

        assert!(check_core_version(project.path(), "0.4.1").is_ok());
    }

    #[test]
    fn a_core_of_another_version_is_an_error_that_names_both() {
        let project = project_with_core("0.4.0");

        let failure = check_core_version(project.path(), "0.4.1").unwrap_err();

        assert_eq!(failure.exit_code, 2);
        assert!(failure.message.details.contains("0.4.0"));
        assert!(failure.message.details.contains("0.4.1"));
    }

    #[test]
    fn a_missing_core_is_an_error() {
        let project = tempfile::tempdir().unwrap();

        let failure = check_core_version(project.path(), "0.4.1").unwrap_err();

        assert_eq!(failure.exit_code, 2);
        assert!(failure.message.details.contains("is not installed"));
    }

    #[test]
    fn a_dev_cli_needs_no_core_installed() {
        let project = tempfile::tempdir().unwrap();

        for cli_version in ["0.0.1", "0.4.1-dev.3"] {
            assert!(
                check_core_version(project.path(), cli_version).is_ok(),
                "{cli_version}"
            );
        }
    }

    #[test]
    fn a_dev_cli_accepts_any_installed_version() {
        let project = project_with_core("9.9.9");

        assert!(check_core_version(project.path(), "0.0.1").is_ok());
    }

    #[test]
    fn exit_codes_pass_through_unchanged() {
        for code in [0, 1, 2, 3, 64] {
            assert_eq!(exit_code_of(ExitStatus::from_raw(code << 8)), code as u8);
        }
    }

    #[test]
    fn a_signal_is_an_error() {
        // Raw wait status 9: terminated by SIGKILL, no exit code.
        assert_eq!(exit_code_of(ExitStatus::from_raw(9)), 2);
    }
}
