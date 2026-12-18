use std::process::ExitStatus;

use crate::cli::display::Message;
use crate::framework::typescript::node_tool::{node_tool_command, run_inherited, NodeTool};
use crate::project::Project;

use super::{RoutineFailure, RoutineSuccess};

/// Exit code of `generate models` when the tool could not be run or did not end with a code.
const ERROR_EXIT_CODE: u8 = 2;

/// Runs `tch-generate` (with `--check` when `check` is set) in the project directory.
///
/// The tool prints its own result and errors, so this prints nothing more and the CLI exits with
/// the tool's exit code unchanged: 0 (written, or up to date), 1 (`--check` found the file
/// stale), 2 (error).
pub fn generate_models(project: &Project, check: bool) -> Result<RoutineSuccess, RoutineFailure> {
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
