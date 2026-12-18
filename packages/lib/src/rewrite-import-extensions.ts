import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import nodePath from "path";

/**
 * Rewrites the relative imports of compiled JavaScript for Node's ES modules.
 * Lives apart from commons.ts, which loads the ClickHouse client, so that
 * `tch-build` (packages/generator) can bundle it on its own: this file imports
 * only fs and path.
 */

/**
 * Walks a directory recursively and returns all files matching the given extensions.
 * Skips node_modules directories.
 *
 * @param dir - Directory to walk
 * @param extensions - File extensions to include (e.g., [".js", ".mjs"])
 * @returns Array of file paths
 */
function walkDirectory(dir: string, extensions: string[]): string[] {
  const results: string[] = [];

  if (!existsSync(dir)) {
    return results;
  }

  try {
    const entries = readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = nodePath.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Skip node_modules
        if (entry.name !== "node_modules") {
          results.push(...walkDirectory(fullPath, extensions));
        }
      } else if (entry.isFile()) {
        const ext = nodePath.extname(entry.name);
        if (extensions.includes(ext)) {
          results.push(fullPath);
        }
      }
    }
  } catch (e) {
    // Log error in case it is something the user can/should act on
    console.debug(`[tch] Failed to read directory ${dir}:`, e);
  }

  return results;
}

/**
 * Adds .js extension to relative import paths that don't have an extension.
 * Handles import/export from statements and dynamic imports.
 *
 * @param content - JavaScript file content
 * @param fileDir - Directory containing the file being processed (for resolving paths)
 * @returns Content with .js extensions added to relative imports
 */
function addJsExtensionToImports(content: string, fileDir?: string): string {
  // Pattern for 'from' statements with relative paths
  // Matches: from './foo', from "../bar", from './utils/helper'
  const fromPattern = /(from\s+['"])(\.\.?\/[^'"]*?)(['"])/g;

  // Pattern for side-effect-only imports with relative paths
  // Matches: import './foo', import "../bar" (no 'from' keyword, just importing for side effects)
  const bareImportPattern = /(import\s+['"])(\.\.?\/[^'"]*?)(['"])/g;

  // Pattern for dynamic imports with relative paths
  // Matches: import('./foo'), import("../bar")
  const dynamicPattern = /(import\s*\(\s*['"])(\.\.?\/[^'"]*?)(['"])/g;

  let result = content;

  // Process 'from' statements
  result = result.replace(fromPattern, (match, prefix, importPath, quote) => {
    return rewriteImportPath(match, prefix, importPath, quote, fileDir);
  });

  // Process side-effect-only imports
  result = result.replace(
    bareImportPattern,
    (match, prefix, importPath, quote) => {
      return rewriteImportPath(match, prefix, importPath, quote, fileDir);
    },
  );

  // Process dynamic imports
  result = result.replace(
    dynamicPattern,
    (match, prefix, importPath, quote) => {
      return rewriteImportPath(match, prefix, importPath, quote, fileDir);
    },
  );

  return result;
}

/**
 * Rewrites a single import path to add .js extension if needed.
 * Handles directory imports with index files correctly.
 *
 * @param match - The full matched string
 * @param prefix - The prefix (from ' or import(')
 * @param importPath - The import path
 * @param quote - The closing quote
 * @param fileDir - Directory containing the file being processed (for resolving paths)
 * @returns The rewritten import or original if no change needed
 */
function rewriteImportPath(
  match: string,
  prefix: string,
  importPath: string,
  quote: string,
  fileDir?: string,
): string {
  // Skip if already has a JavaScript extension
  if (/\.[cm]?js$/.test(importPath)) {
    return match;
  }

  // Skip if importing a JSON file
  if (/\.json$/.test(importPath)) {
    return match;
  }

  // If we have the file directory, check if the import target is a directory with index.js
  if (fileDir) {
    const resolvedPath = nodePath.resolve(fileDir, importPath);

    // Check if path.js exists (regular file import)
    if (existsSync(`${resolvedPath}.js`)) {
      return `${prefix}${importPath}.js${quote}`;
    }

    // Check if path/index.js exists (directory import)
    if (existsSync(nodePath.join(resolvedPath, "index.js"))) {
      // For directory imports, rewrite to include /index.js
      return `${prefix}${importPath}/index.js${quote}`;
    }

    // Check for .mjs variants
    if (existsSync(`${resolvedPath}.mjs`)) {
      return `${prefix}${importPath}.mjs${quote}`;
    }
    if (existsSync(nodePath.join(resolvedPath, "index.mjs"))) {
      return `${prefix}${importPath}/index.mjs${quote}`;
    }

    // Check for .cjs variants
    if (existsSync(`${resolvedPath}.cjs`)) {
      return `${prefix}${importPath}.cjs${quote}`;
    }
    if (existsSync(nodePath.join(resolvedPath, "index.cjs"))) {
      return `${prefix}${importPath}/index.cjs${quote}`;
    }
  }

  // Default: add .js extension (fallback when no fileDir or file not found)
  return `${prefix}${importPath}.js${quote}`;
}

/**
 * Rewrites relative import paths in JavaScript files to include .js extensions.
 * This is required for Node.js ESM which requires explicit extensions.
 *
 * Handles:
 * - import statements: import { foo } from './bar' -> import { foo } from './bar.js'
 * - dynamic imports: import('./bar') -> import('./bar.js')
 * - re-exports: export { foo } from './bar' -> export { foo } from './bar.js'
 *
 * Does NOT modify:
 * - Package imports (no leading . or ..)
 * - Imports that already have extensions
 * - Imports from node_modules
 *
 * @param outDir - Directory containing compiled JavaScript files
 */
export function rewriteImportExtensions(outDir: string): void {
  const files = walkDirectory(outDir, [".js", ".mjs"]);

  for (const filePath of files) {
    const content = readFileSync(filePath, "utf-8");
    const fileDir = nodePath.dirname(filePath);
    const rewritten = addJsExtensionToImports(content, fileDir);

    if (content !== rewritten) {
      writeFileSync(filePath, rewritten, "utf-8");
    }
  }
}
