use std::fs;

use serde_json::Value;

use crate::framework::typescript::node_tool::{node_tool_command, run_captured, NodeTool};
use crate::project::Project;
use crate::utilities::constants::CLI_PROJECT_INTERNAL_DIR;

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
/// Any failure, a generator error or a compile error, is an error here. A compiled index left by
/// an earlier run is never accepted in its place: it would describe a schema the source no longer
/// has.
///
/// This should be called before loading TypeScript infrastructure to ensure
/// compiled artifacts exist for the dmv2-serializer.
pub fn ensure_typescript_compiled(project: &Project) -> Result<(), TypescriptParsingError> {
    // Don't pass outDir - let tch-build read from tsconfig or use default.
    let mut command = node_tool_command(NodeTool::Build, &project.project_location, &|name| {
        std::env::var(name).ok()
    });
    command.env("TCH_SOURCE_DIR", &project.source_dir);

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
    let parts: Vec<&str> = [stderr.trim(), stdout.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        "tch-build failed without printing anything".to_string()
    } else {
        parts.join("\n")
    }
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
}
