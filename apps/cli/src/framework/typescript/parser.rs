use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::framework::typescript::bin::check_core_version;
use crate::framework::typescript::node_tool::{node_tool_command, run_captured, NodeTool};
use crate::project::Project;
use crate::utilities::constants::{CLI_PROJECT_INTERNAL_DIR, CLI_VERSION};
use crate::utilities::system::failure_output;

#[derive(Debug, thiserror::Error)]
#[error("Failed to parse the typescript file")]
#[non_exhaustive]
pub enum TypescriptParsingError {
    #[error("Failure setting up the file structure")]
    FileSystemError(#[from] std::io::Error),
    TypescriptCompilerError(Option<Box<dyn std::error::Error + Send + Sync>>),
    #[error("Typescript Parser - Unsupported data type in {field_name}: {type_name}")]
    UnsupportedDataTypeError {
        type_name: String,
        field_name: String,
    },

    #[error("Invalid output from compiler plugin. Possible incompatible versions between @typed-clickhouse/core and the CLI")]
    DeserializationError(#[from] serde_json::Error),

    OtherError {
        message: String,
    },

    #[error("TypeScript compilation failed: {0}")]
    CompilationError(String),

    /// The installed `@typed-clickhouse/core` is not the CLI's version, or there is none. The
    /// message says which, and what to install.
    #[error("{0}")]
    CoreVersionError(String),
}

/// Default output directory for compiled TypeScript code.
pub const DEFAULT_OUT_DIR: &str = ".tch/compiled";

/// Reads the outDir from .tch/.compile-config.json (written by tch-build).
/// Falls back to default if the file doesn't exist.
///
/// This avoids duplicating the outDir resolution logic between Rust and TypeScript.
/// tch-build is the source of truth for where it compiles to.
fn read_compile_config_out_dir(project: &Project) -> Option<String> {
    let config_path = project
        .project_location
        .join(CLI_PROJECT_INTERNAL_DIR)
        .join(".compile-config.json");

    fs::read_to_string(&config_path)
        .ok()
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .and_then(|json| json.get("outDir")?.as_str().map(String::from))
}

/// Gets the path to the compiled index.js for a TypeScript project.
/// Reads from .tch/.compile-config.json (written by tch-build) to know where output is.
pub fn get_compiled_index_path(project: &Project) -> std::path::PathBuf {
    let out_dir =
        read_compile_config_out_dir(project).unwrap_or_else(|| DEFAULT_OUT_DIR.to_string());
    project
        .project_location
        .join(&out_dir)
        .join(&project.source_dir)
        .join("index.js")
}

/// Ensures TypeScript is compiled before loading infrastructure.
///
/// Runs `tch-build`: it generates `<source dir>/tch.generated.ts`, then compiles the project
/// with `noEmitOnError: true`. Respects the user's tsconfig.json outDir if specified, otherwise
/// uses .tch/compiled.
///
/// First checks that the installed `@typed-clickhouse/core` is the CLI's version, as `generate
/// models` does, since `tch-build` would write a file that core cannot compile.
///
/// Any failure, a generator error or a compile error, is an error here. A compiled index left by
/// an earlier run is never accepted in its place: it would describe a schema the source no longer
/// has.
///
/// This should be called before loading TypeScript infrastructure to ensure
/// compiled artifacts exist for the dmv2-serializer.
pub fn ensure_typescript_compiled(project: &Project) -> Result<(), TypescriptParsingError> {
    compile_project(&project.project_location, &project.source_dir, CLI_VERSION)
}

/// [`ensure_typescript_compiled`] for a CLI of version `cli_version`.
fn compile_project(
    project_dir: &Path,
    source_dir: &str,
    cli_version: &str,
) -> Result<(), TypescriptParsingError> {
    // `tch-build` rewrites `tch.generated.ts` in the format of the CLI's version, and compiles
    // it against the installed core: a core of another version fails there with TypeScript errors
    // that do not say why. Refuse it first, with the message `generate models` gives.
    check_core_version(project_dir, cli_version)
        .map_err(TypescriptParsingError::CoreVersionError)?;

    // Don't pass outDir - let tch-build read from tsconfig or use default.
    let mut command = node_tool_command(NodeTool::Build, project_dir, &|name| {
        std::env::var(name).ok()
    });
    command.env("TCH_SOURCE_DIR", source_dir);

    let output = run_captured(NodeTool::Build, &mut command)
        .map_err(|e| TypescriptParsingError::CompilationError(e.to_string()))?;

    if output.status.success() {
        Ok(())
    } else {
        Err(TypescriptParsingError::CompilationError(
            compile_failure_message(
                &String::from_utf8_lossy(&output.stdout),
                &String::from_utf8_lossy(&output.stderr),
            ),
        ))
    }
}

/// What `tch-build` printed when it failed. tsc prints its diagnostics on stdout, while the
/// generator's errors and the unsupported-TypeScript message go to stderr, so both are needed.
fn compile_failure_message(stdout: &str, stderr: &str) -> String {
    failure_output(stdout, stderr)
        .unwrap_or_else(|| "tch-build failed without printing anything".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_message_has_stderr_then_stdout() {
        let message = compile_failure_message(
            "app/models.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\n",
            "tch-build: TypeScript reported errors\n",
        );
        assert_eq!(
            message,
            "tch-build: TypeScript reported errors\n\
             app/models.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'."
        );
    }

    #[test]
    fn failure_message_skips_an_empty_stream() {
        assert_eq!(
            compile_failure_message("  \n", "app/models.ts:7: unsupported type\n"),
            "app/models.ts:7: unsupported type"
        );
        assert_eq!(
            compile_failure_message("error TS1005: ';' expected.\n", ""),
            "error TS1005: ';' expected."
        );
    }

    #[test]
    fn failure_message_is_never_empty() {
        assert_eq!(
            compile_failure_message("", " \n"),
            "tch-build failed without printing anything"
        );
    }

    /// A project whose `node_modules` holds `@typed-clickhouse/core` of `core_version` (none when
    /// `None`) and a `tch-build` that only records that it ran.
    #[cfg(unix)]
    fn project_with_a_recording_build(
        core_version: Option<&str>,
    ) -> (tempfile::TempDir, std::path::PathBuf) {
        use std::os::unix::fs::PermissionsExt;

        let project = tempfile::tempdir().unwrap();
        let modules = project.path().join("node_modules");
        if let Some(version) = core_version {
            let core = modules.join("@typed-clickhouse/core");
            fs::create_dir_all(&core).unwrap();
            fs::write(
                core.join("package.json"),
                format!(r#"{{ "version": "{version}" }}"#),
            )
            .unwrap();
        }
        let ran = project.path().join("tch-build-ran");
        let bin = modules.join(".bin");
        fs::create_dir_all(&bin).unwrap();
        let tool = bin.join("tch-build");
        fs::write(
            &tool,
            format!("#!/bin/sh\nprintf '' > '{}'\n", ran.display()),
        )
        .unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        (project, ran)
    }

    #[cfg(unix)]
    #[test]
    fn a_core_of_another_version_is_refused_before_tch_build_runs() {
        let (project, ran) = project_with_a_recording_build(Some("0.4.0"));

        let error = compile_project(project.path(), "app", "0.4.1").unwrap_err();

        let message = error.to_string();
        assert!(message.contains("Version mismatch"), "{message}");
        assert!(message.contains("0.4.0"), "{message}");
        assert!(message.contains("0.4.1"), "{message}");
        assert!(!ran.exists(), "tch-build ran before the version check");
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_core_is_refused_before_tch_build_runs() {
        let (project, ran) = project_with_a_recording_build(None);

        let error = compile_project(project.path(), "app", "0.4.1").unwrap_err();

        assert!(error.to_string().contains("is not installed"), "{error}");
        assert!(!ran.exists(), "tch-build ran before the version check");
    }

    #[cfg(unix)]
    #[test]
    fn a_core_of_the_cli_version_is_built() {
        let (project, ran) = project_with_a_recording_build(Some("0.4.1"));

        compile_project(project.path(), "app", "0.4.1").unwrap();

        assert!(ran.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_dev_cli_builds_against_any_core() {
        for (cli_version, core_version) in [("0.0.1", Some("9.9.9")), ("0.4.1-dev.3", None)] {
            let (project, ran) = project_with_a_recording_build(core_version);

            compile_project(project.path(), "app", cli_version).unwrap();

            assert!(ran.exists(), "{cli_version}");
        }
    }
}
