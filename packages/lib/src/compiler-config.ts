import { existsSync, readFileSync } from "fs";
import path from "path";

/**
 * Where a project's source and compiled output live, and which module system
 * it uses. Read at runtime by tch-runner.ts and by the generator
 * (packages/generator), which also owns the options it compiles with.
 *
 * The library always runs pre-compiled JavaScript: there is no ts-node
 * fallback.
 */

/**
 * Default source directory for user code.
 * Can be overridden via TCH_SOURCE_DIR environment variable.
 */
export function getSourceDir(): string {
  return process.env.TCH_SOURCE_DIR || "app";
}

/**
 * Default output directory for compiled code.
 */
export const DEFAULT_OUT_DIR = ".tch/compiled";

/**
 * Read the user's tsconfig.json and extract the outDir setting.
 * Supports JSONC (JSON with Comments) by evaluating as JavaScript
 * (JSON with comments is valid JS in ES2019+).
 *
 * Security note: This uses eval-like behavior (new Function), which means
 * malicious code in tsconfig.json would execute. This is acceptable because:
 * - The user controls their own tsconfig.json
 * - Same trust model as running `tsc` or any other tool that processes the file
 * - If you clone and run untrusted code, you're already at risk
 *
 * Returns the outDir if specified, or null if not.
 */
export function readUserOutDir(
  projectRoot: string = process.cwd(),
): string | null {
  try {
    let content = readFileSync(
      path.join(projectRoot, "tsconfig.json"),
      "utf-8",
    );
    // Strip UTF-8 BOM if present
    if (content.charCodeAt(0) === 0xfeff) {
      content = content.slice(1);
    }
    // eslint-disable-next-line no-eval
    const tsconfig = eval(`(${content})`);
    return tsconfig.compilerOptions?.outDir || null;
  } catch {
    return null;
  }
}

/**
 * Get the output directory for compiled code.
 * Uses user's tsconfig outDir if specified, otherwise defaults to .tch/compiled
 */
export function getOutDir(projectRoot: string = process.cwd()): string {
  const userOutDir = readUserOutDir(projectRoot);
  return userOutDir || DEFAULT_OUT_DIR;
}

/**
 * Get the path to the compiled index.js file.
 */
export function getCompiledIndexPath(
  projectRoot: string = process.cwd(),
): string {
  const outDir = getOutDir(projectRoot);
  const sourceDir = getSourceDir();
  // Resolve so that absolute outDir from tsconfig is handled correctly
  return path.resolve(projectRoot, outDir, sourceDir, "index.js");
}

/**
 * Check if pre-compiled artifacts exist for the current project.
 */
export function hasCompiledArtifacts(
  projectRoot: string = process.cwd(),
): boolean {
  return existsSync(getCompiledIndexPath(projectRoot));
}

/**
 * Module system type for compilation output.
 */
export type ModuleSystem = "esm" | "cjs";

/**
 * Detects the module system from the user's package.json.
 * Returns 'esm' if package.json has "type": "module", otherwise 'cjs'.
 *
 * @param projectRoot - Root directory containing package.json (defaults to cwd)
 * @returns The detected module system
 */
export function detectModuleSystem(
  projectRoot: string = process.cwd(),
): ModuleSystem {
  const pkgPath = path.join(projectRoot, "package.json");

  if (existsSync(pkgPath)) {
    try {
      const pkgContent = readFileSync(pkgPath, "utf-8");
      const pkg = JSON.parse(pkgContent);
      if (pkg.type === "module") {
        return "esm";
      }
    } catch (e) {
      // If parsing fails, default to CJS
      console.debug(
        `[tch] Failed to parse package.json at ${pkgPath}, defaulting to CJS:`,
        e,
      );
    }
  }

  return "cjs";
}

/**
 * Dynamic module loader that works with both CJS and ESM.
 * Uses detected module system to determine loading strategy.
 *
 * @param modulePath - Path to the module to load
 * @param projectRoot - Root directory for module system detection
 * @returns The loaded module
 */
export async function loadModule<T = any>(
  modulePath: string,
  projectRoot: string = process.cwd(),
): Promise<T> {
  const moduleSystem = detectModuleSystem(projectRoot);

  if (moduleSystem === "esm") {
    // Use dynamic import for ESM
    // pathToFileURL is needed for Windows compatibility with absolute paths
    const { pathToFileURL } = await import("url");
    const fileUrl = pathToFileURL(modulePath).href;
    return await import(fileUrl);
  }

  // Use require for CJS
  // Note: In ESM builds (compiled by tsup), this code path is replaced with
  // the appropriate ESM imports. The dual-package build ensures compatibility.
  return require(modulePath);
}
