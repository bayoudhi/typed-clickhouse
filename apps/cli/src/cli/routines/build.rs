/// # Build Module
///
/// This module provides functionality for creating deployment packages without Docker.
/// It builds a standalone ZIP archive that can be deployed to any server running this tool.
///
/// ## Architecture
///
/// The build process follows these steps:
/// 1. Create a staging directory in the project's `.tch/packager` folder
/// 2. Copy essential project files (app directory, config files)
/// 3. Handle language-specific dependencies based on the project type (Node.js or Python)
/// 4. Run validation with `typed-clickhouse check` to ensure the package is valid
/// 5. Create a README with deployment instructions
/// 6. Package everything into a ZIP archive with the project name and current date
///
/// ## Example
///
/// ```rust,no_run
/// use crate::project::Project;
/// use crate::cli::routines::build::build_package;
///
/// fn deploy(project: &Project) -> Result<(), Box<dyn std::error::Error>> {
///     let package_path = build_package(project)?;
///     println!("Package created at: {}", package_path.display());
///     Ok(())
/// }
/// ```
use chrono::Local;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use tracing::{debug, error, info};

use crate::framework::languages::SupportedLanguages;
use crate::project::Project;
use crate::project::ProjectFileError;
use crate::utilities::constants::OLD_PROJECT_CONFIG_FILE;
use crate::utilities::constants::PACKAGE_JSON;
use crate::utilities::constants::PROJECT_CONFIG_FILE;
use crate::utilities::constants::TSCONFIG_JSON;
use crate::utilities::package_managers::{detect_package_manager, get_lock_file_path};
use crate::utilities::system;
use crate::utilities::system::{copy_directory, failure_output};

/// Represents errors that can occur during the build process.
///
/// This enum provides specific error variants for different failure scenarios
/// during the package creation process, allowing for clear error reporting and
/// targeted error handling.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum BuildError {
    /// Standard IO errors that may occur during file operations.
    ///
    /// This includes file not found, permission denied, etc.
    #[error("IO error: {0}")]
    IO(#[from] std::io::Error),

    /// Project-specific file errors.
    ///
    /// Occurs when there are issues with project configuration files or structure.
    #[error("Project file error: {0}")]
    ProjectFile(#[from] ProjectFileError),

    /// Error when cleaning up an existing package directory.
    ///
    /// This happens when trying to remove a previous build directory fails.
    #[error("Failed to clean up existing package directory: {0}")]
    CleanupFailed(String),

    /// Error when creating the package directory.
    ///
    /// This happens when the system cannot create the directory for staging files.
    #[error("Failed to create package directory: {0}")]
    CreateDirFailed(String),

    /// Error when copying a file to the package directory.
    ///
    /// The first parameter identifies the file being copied,
    /// and the second parameter provides the error details.
    #[error("Failed to copy {0} to package directory: {1}")]
    FileCopyFailed(String, String),

    /// Error with Node.js dependencies.
    ///
    /// This includes failures in npm installation or copying node_modules.
    #[error("Failed to copy Node dependencies: {0}")]
    NodeDependenciesFailed(String),

    /// Error running the typed-clickhouse check command.
    ///
    /// This happens when validation of the package contents fails.
    #[error("Failed to run typed-clickhouse check: {0}")]
    CheckFailed(String),

    /// Error creating the README file.
    ///
    /// This happens when the system cannot write the README.md file to the package.
    #[error("Failed to create README file: {0}")]
    ReadmeFailed(String),

    /// Error creating the ZIP archive.
    ///
    /// This happens when the system cannot create or move the final ZIP archive.
    #[error("Failed to create archive: {0}")]
    ArchiveFailed(String),

    /// Error when neither the current nor the legacy project config file
    /// exists in the project directory.
    ///
    /// This is caught before `typed-clickhouse check` is run in the package
    /// directory, so the user sees a clear cause instead of the opaque
    /// failure `check` would otherwise produce with no config to load.
    #[error("No `{0}` (or legacy `{1}`) found in the project directory; cannot build a package without a project config file")]
    MissingConfigFile(String, String),
}

/// Directory name for the package staging area.
///
/// This is the directory where files are collected before being archived.
pub const BUILD_PACKAGE_DIR: &str = "packager";

/// Builds a deployment package for a project without using Docker.
///
/// This function creates a self-contained ZIP archive that includes all the necessary
/// files to run the application on a server. The package includes:
///  - The app directory with application code
///  - Configuration files
///  - Language-specific dependencies
///  - A generated README with deployment instructions
///
/// # Arguments
///
/// * `project` - A reference to the Project being packaged
///
/// # Returns
///
/// * `Result<PathBuf, BuildError>` - On success, returns the path to the created archive
///
/// # Errors
///
/// Returns a `BuildError` if any step of the build process fails, including:
/// - IO operations
/// - Dependency collection
/// - Validation
/// - Archive creation
///
/// # Side Effects
///
/// - Creates a `.tch/packager` directory
/// - Runs `typed-clickhouse check --write-infra-map` in the package directory
/// - Creates a ZIP archive in the `.tch` directory
pub fn build_package(project: &Project) -> Result<PathBuf, BuildError> {
    info!("Starting build process for deployment package");

    // Get internal directory for staging
    let internal_dir = project.internal_dir()?;

    // Create the package directory
    let package_dir = internal_dir.join(BUILD_PACKAGE_DIR);
    info!("Setting up package directory at: {:?}", package_dir);

    // Clean up any existing packager directory
    if package_dir.exists() {
        fs::remove_dir_all(&package_dir).map_err(|err| {
            error!("Failed to clean up existing package directory: {}", err);
            BuildError::CleanupFailed(err.to_string())
        })?;
    }

    // Create the package directory
    fs::create_dir_all(&package_dir).map_err(|err| {
        error!("Failed to create package directory: {}", err);
        BuildError::CreateDirFailed(err.to_string())
    })?;

    // Copy project files to packager directory
    let project_root_path = project.project_location.clone();

    // Prefer the current config file name, falling back to the legacy name,
    // matching the precedence `Project::load` uses when reading it.
    let config_file_name = if project_root_path.join(PROJECT_CONFIG_FILE).exists() {
        PROJECT_CONFIG_FILE
    } else {
        OLD_PROJECT_CONFIG_FILE
    };

    // Files to include in the package
    let files_to_copy = match project.language {
        SupportedLanguages::Typescript => {
            vec![
                &project.source_dir,
                config_file_name,
                PACKAGE_JSON,
                TSCONFIG_JSON,
            ]
        }
    };

    // Handle lock file copying after regular files (may be from parent directories)
    let _lock_file_copied = if project.language == SupportedLanguages::Typescript {
        let package_manager = detect_package_manager(&project.project_location);
        info!("Detected package manager: {}", package_manager);

        if let Some(lock_file_path) = get_lock_file_path(&project.project_location) {
            // Safely extract filename with proper error handling
            let lock_file_name = match lock_file_path.file_name().and_then(|name| name.to_str()) {
                Some(name) => name,
                None => {
                    error!("Invalid lock file path: {:?}", lock_file_path);
                    return Err(BuildError::FileCopyFailed(
                        "lock file".to_string(),
                        "Invalid lock file path".to_string(),
                    ));
                }
            };
            let destination_path = package_dir.join(lock_file_name);

            match fs::copy(&lock_file_path, &destination_path) {
                Ok(_) => {
                    info!(
                        "Copied lock file from {:?} to package directory",
                        lock_file_path
                    );
                    true
                }
                Err(err) => {
                    error!("Failed to copy lock file {:?}: {}", lock_file_path, err);
                    return Err(BuildError::FileCopyFailed(
                        lock_file_name.to_string(),
                        err.to_string(),
                    ));
                }
            }
        } else {
            false
        }
    } else {
        false
    };

    for item in &files_to_copy {
        let source_path = project_root_path.join(item);
        let dest_path = package_dir.join(item);

        if !source_path.exists() {
            debug!("Skipping {}, does not exist", item);
            continue;
        }

        match copy_directory(&source_path, &dest_path) {
            Ok(_) => {
                debug!("Copied {} to package directory", item);
            }
            Err(err) => {
                error!("Failed to copy {} to package directory: {}", item, err);
                return Err(BuildError::FileCopyFailed(
                    item.to_string(),
                    err.to_string(),
                ));
            }
        }
    }

    // For TypeScript projects, keep a baseUrl the user already has valid from the packager
    // directory. None is added: TypeScript 6.0 deprecates the option and 7.1 removes it.
    if project.language == SupportedLanguages::Typescript {
        let tsconfig_path = package_dir.join(TSCONFIG_JSON);
        if tsconfig_path.exists() {
            rebase_tsconfig_base_url(&tsconfig_path)?;
        }
    }

    // Copy language-specific dependencies
    match project.language {
        SupportedLanguages::Typescript => {
            copy_node_dependencies(project, &package_dir)
                .map_err(|e| BuildError::NodeDependenciesFailed(e.to_string()))?;
        }
    }

    // If neither config file made it into the package (the project directory
    // had neither one), fail with a clear cause now rather than letting
    // `run_check` fail opaquely inside a subprocess with no config to load.
    if !package_dir.join(PROJECT_CONFIG_FILE).exists()
        && !package_dir.join(OLD_PROJECT_CONFIG_FILE).exists()
    {
        return Err(BuildError::MissingConfigFile(
            PROJECT_CONFIG_FILE.to_string(),
            OLD_PROJECT_CONFIG_FILE.to_string(),
        ));
    }

    // Run typed-clickhouse check with --write-infra-map
    run_check(&package_dir)?;

    // Create README with deployment instructions
    create_readme(&package_dir).map_err(|e| BuildError::ReadmeFailed(e.to_string()))?;

    // Create the archive
    let archive_path = create_archive(project, &package_dir)
        .map_err(|e| BuildError::ArchiveFailed(e.to_string()))?;

    info!(
        "Successfully created deployment package at {}",
        archive_path.display()
    );

    Ok(archive_path)
}

/// Copies Node.js dependencies to the package directory.
///
/// This function handles copying the node_modules directory to the package.
///
/// # Arguments
///
/// * `project` - A reference to the Project containing Node.js dependencies
/// * `package_dir` - Path to the package directory where dependencies should be copied
///
/// # Returns
///
/// * `Result<(), BuildError>` - Returns Ok(()) on success
///
/// # Errors
///
/// Returns a `BuildError` if:
/// - Copying node_modules fails
/// - node_modules doesn't exist
fn copy_node_dependencies(project: &Project, package_dir: &PathBuf) -> Result<(), BuildError> {
    info!("Copying Node.js dependencies");

    let node_modules_path = project.project_location.join("node_modules");
    if !node_modules_path.exists() {
        return Err(BuildError::NodeDependenciesFailed(
            "node_modules directory not found, please install dependencies with your package manager".to_string(),
        ));
    }

    // Now copy the node_modules
    if node_modules_path.exists() {
        info!("Copying node_modules to package directory");

        let copy_result = system::copy_directory(&node_modules_path, package_dir);
        if let Err(err) = copy_result {
            error!("Failed to copy node_modules to package directory: {}", err);
            return Err(BuildError::NodeDependenciesFailed(err.to_string()));
        }
    } else {
        error!("node_modules directory not found even after npm install");
        return Err(BuildError::NodeDependenciesFailed(
            "node_modules directory not found".to_string(),
        ));
    }

    Ok(())
}

/// Runs typed-clickhouse check with --write-infra-map in the package directory.
///
/// This validates the package and generates necessary infrastructure maps.
///
/// # Arguments
///
/// * `package_dir` - Path to the package directory where typed-clickhouse check should run
///
/// # Returns
///
/// * `Result<(), BuildError>` - Returns Ok(()) on success
///
/// # Errors
///
/// Returns a `BuildError` if the typed-clickhouse check command fails
///
/// # Side Effects
///
/// Runs `typed-clickhouse check --write-infra-map` in the package directory,
/// which updates the infrastructure map files
fn run_check(package_dir: &PathBuf) -> Result<(), BuildError> {
    info!("Running typed-clickhouse check with --write-infra-map");

    let mut cmd = Command::new(std::env::current_exe().map_err(|e| {
        BuildError::CheckFailed(format!("Failed to get current executable path: {e}"))
    })?);

    cmd.current_dir(package_dir);
    cmd.args(["check", "--write-infra-map"]);
    let output = cmd.output().map_err(|e| {
        BuildError::CheckFailed(format!("Failed to start typed-clickhouse check: {e}"))
    })?;
    if !output.status.success() {
        return Err(BuildError::CheckFailed(check_failure_message(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        )));
    }

    info!("`check` completed successfully");
    Ok(())
}

/// The message of a failed `typed-clickhouse check`: what it printed on stderr, then on stdout, so
/// that a build that fails there shows the cause (a TypeScript or generator error, say) and not
/// only that the check failed.
fn check_failure_message(stdout: &str, stderr: &str) -> String {
    match failure_output(stdout, stderr) {
        Some(output) => format!("typed-clickhouse check failed:\n{output}"),
        None => "typed-clickhouse check failed without printing anything".to_string(),
    }
}

/// Creates a README file with deployment instructions in the package directory.
///
/// This provides users with guidance on how to deploy the package on a server.
///
/// # Arguments
///
/// * `package_dir` - Path to the package directory where the README should be created
///
/// # Returns
///
/// * `Result<(), BuildError>` - Returns Ok(()) on success
///
/// # Errors
///
/// Returns a `BuildError` if writing the README file fails
///
/// # Side Effects
///
/// Creates a README.md file in the package directory
fn create_readme(package_dir: &Path) -> Result<(), BuildError> {
    info!("Creating README with deployment instructions");

    let readme_content = r#"# Deployment Package

This package contains a typed-clickhouse application ready for deployment.

## Deployment Instructions

1. Extract this package to your deployment server
2. Set up any required environment variables
3. Start the application using your deployment process
"#;

    fs::write(package_dir.join("README.md"), readme_content).map_err(|err| {
        error!("Failed to create README file: {}", err);
        BuildError::ReadmeFailed(err.to_string())
    })?;

    info!("README created successfully");
    Ok(())
}

/// Creates a zip archive of the package directory.
///
/// The archive name includes the project name and current date.
///
/// # Arguments
///
/// * `project` - A reference to the Project being packaged
/// * `package_dir` - Path to the package directory that should be archived
///
/// # Returns
///
/// * `Result<PathBuf, BuildError>` - On success, returns the path to the created archive
///
/// # Errors
///
/// Returns a `BuildError` if:
/// - Creating the zip archive fails
/// - Moving the archive to the `.tch` directory fails
///
/// # Side Effects
///
/// - Creates a ZIP file in the parent directory of the package directory
/// - Moves the ZIP file to the `.tch` directory
fn create_archive(project: &Project, package_dir: &Path) -> Result<PathBuf, BuildError> {
    info!("Creating zip archive of package");

    let project_name = project.name();
    let date = Local::now().format("%Y-%m-%d");
    let archive_name = format!("{project_name}-{date}.zip");
    let internal_dir = project.internal_dir().map_err(|err| {
        error!("Failed to get internal directory for project: {}", err);
        BuildError::ProjectFile(err)
    })?;

    let archive_path = internal_dir.join(&archive_name);

    // Use zip command to create archive
    let status = Command::new("zip")
        .current_dir(package_dir.parent().unwrap())
        .args(["-q", "-r", &archive_name, "packager"])
        .status()?;

    if !status.success() {
        return Err(BuildError::ArchiveFailed("zip command failed".to_string()));
    }

    // Move the archive to the `.tch` directory
    let temp_archive = package_dir.parent().unwrap().join(&archive_name);
    if temp_archive.exists() {
        fs::rename(&temp_archive, &archive_path)?;
    } else {
        return Err(BuildError::ArchiveFailed("archive not found".to_string()));
    }

    info!("Archive created successfully at: {:?}", archive_path);
    Ok(archive_path)
}

/// Rebases the `baseUrl` of the packaged tsconfig.json, when it has one.
///
/// The packaged copy of the project lives two directories down, in `.tch/packager`, so a
/// `baseUrl` the user chose (relative to their own tsconfig.json) would name another directory
/// there. A safe relative value is rewritten to name the same directory of the original project
/// (see [`adjust_base_url_for_packager`]); any other value is left as it is.
///
/// It never adds a `baseUrl`. TypeScript 6.0 deprecates the option (TS5101) and 7.1 removes it
/// (TS5102), so a tsconfig that gained one would fail to compile on every supported compiler. None
/// is needed: `paths` resolve relative to the tsconfig.json since TypeScript 4.1, the packager
/// holds its own copy of `node_modules`, and a project that compiles in place without a `baseUrl`
/// does not import by a non-relative name that only a `baseUrl` would resolve. A tsconfig.json
/// with no `baseUrl` is not rewritten, so its comments survive too.
///
/// # Arguments
///
/// * `tsconfig_path` - Path to the packaged tsconfig.json
///
/// # Returns
///
/// * `Result<(), BuildError>` - Returns Ok(()) on success
///
/// # Errors
///
/// Returns a `BuildError` if:
/// - Reading the tsconfig.json file fails
/// - The file mentions `baseUrl` but does not parse as JSON
/// - Writing the modified file fails
fn rebase_tsconfig_base_url(tsconfig_path: &Path) -> Result<(), BuildError> {
    // Read the current tsconfig.json
    let content = fs::read_to_string(tsconfig_path).map_err(|err| {
        error!("Failed to read tsconfig.json: {}", err);
        BuildError::FileCopyFailed("tsconfig.json".to_string(), err.to_string())
    })?;

    if !content.contains("baseUrl") {
        debug!("tsconfig.json has no baseUrl, leaving it as it is");
        return Ok(());
    }

    // Parse as JSON
    let mut tsconfig: serde_json::Value = serde_json::from_str(&content).map_err(|err| {
        error!("Failed to parse tsconfig.json: {}", err);
        BuildError::FileCopyFailed("tsconfig.json".to_string(), err.to_string())
    })?;

    if !rebase_base_url(&mut tsconfig) {
        return Ok(());
    }

    // Write the modified tsconfig back to file
    let modified_content = serde_json::to_string_pretty(&tsconfig).map_err(|err| {
        error!("Failed to serialize modified tsconfig.json: {}", err);
        BuildError::FileCopyFailed("tsconfig.json".to_string(), err.to_string())
    })?;

    fs::write(tsconfig_path, modified_content).map_err(|err| {
        error!("Failed to write modified tsconfig.json: {}", err);
        BuildError::FileCopyFailed("tsconfig.json".to_string(), err.to_string())
    })?;

    info!("Successfully rebased baseUrl in tsconfig.json");
    Ok(())
}

/// Rebases `compilerOptions.baseUrl` of a parsed tsconfig.json in place, when it holds a string
/// that [`adjust_base_url_for_packager`] can adjust. Never adds one.
///
/// Returns whether the tsconfig changed.
fn rebase_base_url(tsconfig: &mut serde_json::Value) -> bool {
    let Some(compiler_options) = tsconfig
        .get_mut("compilerOptions")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return false;
    };

    let Some(existing_base_url) = compiler_options.get("baseUrl") else {
        return false;
    };

    let Some(base_url_str) = existing_base_url.as_str() else {
        info!("Found non-string baseUrl, preserving it unchanged");
        return false;
    };

    match adjust_base_url_for_packager(base_url_str) {
        Some(new_url) => {
            info!(
                "Modified existing baseUrl from \"{}\" to \"{}\"",
                base_url_str, new_url
            );
            compiler_options.insert("baseUrl".to_string(), serde_json::Value::String(new_url));
            true
        }
        None => {
            info!(
                "Found complex baseUrl: \"{}\", preserving it unchanged",
                base_url_str
            );
            info!("You may need to manually adjust path resolution for the packaged application");
            false
        }
    }
}

/// Adjusts a baseUrl for the packager directory structure.
///
/// This function handles safe cases where we can automatically adjust the baseUrl
/// by prepending "../../" to account for the .tch/packager directory structure.
///
/// # Arguments
///
/// * `base_url` - The existing baseUrl string
///
/// # Returns
///
/// * `Option<String>` - The adjusted baseUrl if safe to modify, None if too complex
///
/// # Safe Cases
/// - "." → "../../."
/// - "./" → "../../"  
/// - "./src" → "../../src"
/// - "src" → "../../src"
///
/// # Unsafe Cases (returns None)
/// - Paths with upward navigation: "../", "../../"
/// - Absolute paths: "/", "C:\\"
/// - Complex relative paths that might break
fn adjust_base_url_for_packager(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();

    // Handle empty or just whitespace
    if trimmed.is_empty() {
        return Some("../../".to_string());
    }

    // Reject absolute paths
    if trimmed.starts_with('/') || (trimmed.len() >= 3 && &trimmed[1..3] == ":\\") {
        debug!("Rejecting absolute path baseUrl: {}", trimmed);
        return None;
    }

    // Reject paths that already navigate upward
    if trimmed.starts_with("../") || trimmed == ".." {
        debug!("Rejecting upward navigation baseUrl: {}", trimmed);
        return None;
    }

    // Handle safe relative paths
    match trimmed {
        "." => Some("../../.".to_string()),
        "./" => Some("../../".to_string()),
        path if path.starts_with("./") => {
            // "./src" → "../../src"
            Some(format!("../../{}", &path[2..]))
        }
        path if !path.contains("../") && !path.starts_with("/") => {
            // "src" → "../../src"
            Some(format!("../../{path}"))
        }
        _ => {
            debug!("Rejecting complex baseUrl: {}", trimmed);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Writes `content` as a tsconfig.json in a fresh directory.
    fn packaged_tsconfig(content: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TSCONFIG_JSON);
        fs::write(&path, content).unwrap();
        (dir, path)
    }

    fn compiler_options_of(path: &Path) -> serde_json::Value {
        let tsconfig: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        tsconfig["compilerOptions"].clone()
    }

    #[test]
    fn rebasing_never_adds_a_base_url() {
        // TypeScript 6.0 deprecates baseUrl (TS5101) and 7.1 removes it (TS5102).
        for mut tsconfig in [
            json!({ "compilerOptions": { "strict": true } }),
            json!({ "compilerOptions": {} }),
            json!({ "include": ["app"] }),
            json!({}),
        ] {
            let before = tsconfig.clone();

            assert!(!rebase_base_url(&mut tsconfig));

            assert_eq!(tsconfig, before, "nothing is added to {before}");
        }
    }

    #[test]
    fn rebasing_keeps_a_base_url_valid_from_the_packager_directory() {
        for (before, after) in [
            (".", "../../."),
            ("./", "../../"),
            ("./src", "../../src"),
            ("src", "../../src"),
            ("", "../../"),
        ] {
            let mut tsconfig = json!({
                "compilerOptions": { "baseUrl": before, "strict": true },
            });

            assert!(rebase_base_url(&mut tsconfig), "{before:?} is rebased");

            assert_eq!(
                tsconfig,
                json!({ "compilerOptions": { "baseUrl": after, "strict": true } }),
                "{before:?} becomes {after:?}, and nothing else changes"
            );
        }
    }

    #[test]
    fn rebasing_leaves_a_base_url_it_cannot_adjust_as_it_is() {
        for base_url in [
            json!("../shared"),
            json!(".."),
            json!("/abs/dir"),
            json!("C:\\proj"),
            json!("src/../lib"),
            json!(3),
            json!(null),
        ] {
            let mut tsconfig = json!({ "compilerOptions": { "baseUrl": base_url } });
            let before = tsconfig.clone();

            assert!(!rebase_base_url(&mut tsconfig));

            assert_eq!(tsconfig, before, "{base_url} is preserved");
        }
    }

    #[test]
    fn a_tsconfig_without_a_base_url_is_not_rewritten() {
        // Not parsed either: JSON with comments, which tsconfig.json allows, stays as it was.
        let content =
            "{\n  // the compiler's options\n  \"compilerOptions\": { \"strict\": true },\n}\n";
        let (_dir, path) = packaged_tsconfig(content);

        rebase_tsconfig_base_url(&path).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), content);
    }

    #[test]
    fn a_tsconfig_with_a_base_url_it_cannot_adjust_is_not_rewritten() {
        let content = r#"{ "compilerOptions": { "baseUrl": "../shared" } }"#;
        let (_dir, path) = packaged_tsconfig(content);

        rebase_tsconfig_base_url(&path).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), content);
    }

    #[test]
    fn a_tsconfig_with_a_base_url_is_rebased_in_the_file() {
        let (_dir, path) = packaged_tsconfig(
            r#"{
                "compilerOptions": {
                    "target": "ES2022",
                    "baseUrl": ".",
                    "paths": { "@app/*": ["app/*"] }
                },
                "include": ["app"]
            }"#,
        );

        rebase_tsconfig_base_url(&path).unwrap();

        assert_eq!(
            compiler_options_of(&path),
            json!({
                "target": "ES2022",
                "baseUrl": "../../.",
                "paths": { "@app/*": ["app/*"] },
            })
        );
        let tsconfig: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(tsconfig["include"], json!(["app"]));
    }

    #[test]
    fn a_tsconfig_that_mentions_base_url_but_is_not_json_is_an_error() {
        let (_dir, path) = packaged_tsconfig("{ // \"baseUrl\": \".\"\n}");

        assert!(matches!(
            rebase_tsconfig_base_url(&path),
            Err(BuildError::FileCopyFailed(..))
        ));
    }

    #[test]
    fn a_failed_check_shows_stderr_then_stdout() {
        assert_eq!(
            check_failure_message(
                "app/index.ts(3,5): error TS2322: nope.\n",
                "tch-build: TypeScript reported errors\n"
            ),
            "typed-clickhouse check failed:\n\
             tch-build: TypeScript reported errors\n\
             app/index.ts(3,5): error TS2322: nope."
        );
    }

    #[test]
    fn a_failed_check_skips_a_stream_that_printed_nothing() {
        assert_eq!(
            check_failure_message(" \n", "error TS5102: Option 'baseUrl' has been removed.\n"),
            "typed-clickhouse check failed:\nerror TS5102: Option 'baseUrl' has been removed."
        );
        assert_eq!(
            check_failure_message("error TS1005: ';' expected.\n", ""),
            "typed-clickhouse check failed:\nerror TS1005: ';' expected."
        );
    }

    #[test]
    fn a_failed_check_that_printed_nothing_says_so() {
        assert_eq!(
            check_failure_message("", "  \n"),
            "typed-clickhouse check failed without printing anything"
        );
    }

    #[test]
    fn a_missing_tsconfig_is_an_error() {
        let dir = tempfile::tempdir().unwrap();

        assert!(matches!(
            rebase_tsconfig_base_url(&dir.path().join(TSCONFIG_JSON)),
            Err(BuildError::FileCopyFailed(..))
        ));
    }

    #[test]
    fn adjusting_a_base_url_prepends_the_packager_depth() {
        assert_eq!(adjust_base_url_for_packager("."), Some("../../.".into()));
        assert_eq!(adjust_base_url_for_packager("./"), Some("../../".into()));
        assert_eq!(
            adjust_base_url_for_packager(" ./src "),
            Some("../../src".into())
        );
        assert_eq!(
            adjust_base_url_for_packager("src"),
            Some("../../src".into())
        );
        assert_eq!(adjust_base_url_for_packager(""), Some("../../".into()));
        assert_eq!(adjust_base_url_for_packager("  "), Some("../../".into()));
        assert_eq!(adjust_base_url_for_packager("../x"), None);
        assert_eq!(adjust_base_url_for_packager(".."), None);
        assert_eq!(adjust_base_url_for_packager("/x"), None);
        assert_eq!(adjust_base_url_for_packager("C:\\x"), None);
        assert_eq!(adjust_base_url_for_packager("a/../b"), None);
    }
}
