//! Runs the Node tools that ship in `@typed-clickhouse/cli`: `tch-generate`
//! (writes `tch.generated.ts`) and `tch-build` (generates, then compiles).

use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, ExitStatus, Output};
use std::{io, iter};

/// A Node tool shipped in @typed-clickhouse/cli.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeTool {
    Generate,
    Build,
}

#[derive(Debug, thiserror::Error)]
pub enum NodeToolError {
    #[error("failed to start {tool}: {source}")]
    Spawn {
        tool: &'static str,
        #[source]
        source: io::Error,
    },
}

impl NodeTool {
    /// The tool's bin name, as it appears in `node_modules/.bin`.
    pub fn name(self) -> &'static str {
        match self {
            NodeTool::Generate => "tch-generate",
            NodeTool::Build => "tch-build",
        }
    }

    /// The variable in which the npm wrapper puts the absolute path of the tool's bundled script.
    fn bin_variable(self) -> &'static str {
        match self {
            NodeTool::Generate => "TCH_GENERATE_BIN",
            NodeTool::Build => "TCH_BUILD_BIN",
        }
    }
}

/// The variable in which the npm wrapper puts the path of the `node` that started it.
const NODE_VARIABLE: &str = "TCH_NODE";

/// Resolves how to run a tool: TCH_NODE + TCH_GENERATE_BIN / TCH_BUILD_BIN when set by the npm wrapper,
/// otherwise `tch-generate` / `tch-build` on PATH with `<project>/node_modules/.bin` prepended.
///
/// The command runs in `project_dir`. The caller adds the tool's arguments, and its stdio.
pub fn node_tool_command(
    tool: NodeTool,
    project_dir: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Command {
    let set = |name: &str| env(name).filter(|value| !value.is_empty());

    let mut command = match (set(NODE_VARIABLE), set(tool.bin_variable())) {
        (Some(node), Some(script)) => {
            let mut command = Command::new(node);
            command.arg(script);
            command
        }
        // Without the npm wrapper (the binary run on its own): find the tool where
        // the package manager links the project's dependencies' bins.
        _ => {
            let mut command = Command::new(tool.name());
            if let Some(path) = path_with_project_bin(project_dir, env("PATH")) {
                command.env("PATH", path);
            }
            command
        }
    };
    command.current_dir(project_dir);
    command
}

/// `path` with `<project_dir>/node_modules/.bin` in front, joined with the platform's separator.
/// `None` when an entry cannot be joined (it holds the separator): PATH is then left as it is.
fn path_with_project_bin(project_dir: &Path, path: Option<String>) -> Option<OsString> {
    let project_bin = project_dir.join("node_modules").join(".bin");
    let rest = path.iter().flat_map(std::env::split_paths);
    std::env::join_paths(iter::once(project_bin).chain(rest)).ok()
}

/// Runs `command` (from [`node_tool_command`]) to completion with the parent's stdio.
pub fn run_inherited(tool: NodeTool, command: &mut Command) -> Result<ExitStatus, NodeToolError> {
    command.status().map_err(|source| NodeToolError::Spawn {
        tool: tool.name(),
        source,
    })
}

/// Runs `command` (from [`node_tool_command`]) to completion, capturing stdout and stderr.
pub fn run_captured(tool: NodeTool, command: &mut Command) -> Result<Output, NodeToolError> {
    command.output().map_err(|source| NodeToolError::Spawn {
        tool: tool.name(),
        source,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::path::PathBuf;

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key| pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
    }

    fn args_of(command: &Command) -> Vec<&OsStr> {
        command.get_args().collect()
    }

    fn path_entries(command: &Command) -> Vec<PathBuf> {
        let path = command
            .get_envs()
            .find(|(k, _)| *k == "PATH")
            .and_then(|(_, v)| v)
            .expect("PATH is set on the command");
        std::env::split_paths(path).collect()
    }

    #[test]
    fn runs_the_bundled_script_with_the_wrapper_node() {
        let env = env_of(&[("TCH_NODE", "/n"), ("TCH_BUILD_BIN", "/b.js")]);
        let command = node_tool_command(NodeTool::Build, Path::new("/proj"), &env);

        assert_eq!(command.get_program(), "/n");
        assert_eq!(args_of(&command), vec![OsStr::new("/b.js")]);
        assert_eq!(command.get_current_dir(), Some(Path::new("/proj")));
    }

    #[test]
    fn picks_the_bin_variable_of_the_tool() {
        let env = env_of(&[
            ("TCH_NODE", "/n"),
            ("TCH_BUILD_BIN", "/b.js"),
            ("TCH_GENERATE_BIN", "/g.js"),
        ]);
        let command = node_tool_command(NodeTool::Generate, Path::new("/proj"), &env);

        assert_eq!(command.get_program(), "/n");
        assert_eq!(args_of(&command), vec![OsStr::new("/g.js")]);
    }

    #[test]
    fn falls_back_to_the_tool_on_path_with_the_project_bin_first() {
        let env = env_of(&[]);
        let command = node_tool_command(NodeTool::Build, Path::new("/proj"), &env);

        assert_eq!(command.get_program(), "tch-build");
        assert!(args_of(&command).is_empty());
        assert_eq!(command.get_current_dir(), Some(Path::new("/proj")));
        assert_eq!(
            path_entries(&command),
            vec![Path::new("/proj").join("node_modules").join(".bin")]
        );
    }

    #[test]
    fn keeps_the_existing_path_after_the_project_bin() {
        let existing = std::env::join_paths(["/usr/bin", "/opt/bin"]).unwrap();
        let existing = existing.to_str().unwrap();
        let env = env_of(&[("PATH", existing)]);
        let command = node_tool_command(NodeTool::Generate, Path::new("/proj"), &env);

        assert_eq!(command.get_program(), "tch-generate");
        assert_eq!(
            path_entries(&command),
            vec![
                Path::new("/proj").join("node_modules").join(".bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/opt/bin"),
            ]
        );
    }

    #[test]
    fn needs_both_the_node_and_the_bin_to_use_the_wrapper() {
        let env = env_of(&[("TCH_NODE", "/n")]);
        let command = node_tool_command(NodeTool::Build, Path::new("/proj"), &env);
        assert_eq!(command.get_program(), "tch-build");

        let env = env_of(&[("TCH_BUILD_BIN", "/b.js")]);
        let command = node_tool_command(NodeTool::Build, Path::new("/proj"), &env);
        assert_eq!(command.get_program(), "tch-build");

        let env = env_of(&[("TCH_NODE", ""), ("TCH_BUILD_BIN", "")]);
        let command = node_tool_command(NodeTool::Build, Path::new("/proj"), &env);
        assert_eq!(command.get_program(), "tch-build");
    }

    #[test]
    fn caller_arguments_follow_the_script() {
        let env = env_of(&[("TCH_NODE", "/n"), ("TCH_GENERATE_BIN", "/g.js")]);
        let mut command = node_tool_command(NodeTool::Generate, Path::new("/proj"), &env);
        command.arg("--check");
        assert_eq!(
            args_of(&command),
            vec![OsStr::new("/g.js"), OsStr::new("--check")]
        );

        let env = env_of(&[]);
        let mut command = node_tool_command(NodeTool::Generate, Path::new("/proj"), &env);
        command.arg("--check");
        assert_eq!(args_of(&command), vec![OsStr::new("--check")]);
    }

    #[test]
    fn a_missing_program_is_a_spawn_error_naming_the_tool() {
        let mut command = Command::new("tch-no-such-program-for-this-test");
        let err = run_captured(NodeTool::Build, &mut command).unwrap_err();
        assert!(
            err.to_string().starts_with("failed to start tch-build: "),
            "got: {err}"
        );

        let mut command = Command::new("tch-no-such-program-for-this-test");
        let err = run_inherited(NodeTool::Generate, &mut command).unwrap_err();
        assert!(
            err.to_string()
                .starts_with("failed to start tch-generate: "),
            "got: {err}"
        );
    }
}
