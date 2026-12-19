import * as fs from "node:fs";
import * as path from "node:path";
import type { Node } from "typescript/ast";
import {
  API,
  formatDiagnostics,
  ModuleKind,
  ModuleResolutionKind,
  type Checker,
  type Program,
} from "typescript/sync";
import { cacheChecker } from "./cachedChecker";
import { GeneratorError, type SourceLocation } from "./errors";

/** A user's project, opened with the generator's own TypeScript 7. */
export interface GeneratorProject {
  /** Absolute path of the directory holding the project's tsconfig.json. */
  readonly root: string;
  readonly program: Program;
  readonly checker: Checker;
  /** Where `node` starts, relative to {@link root}. */
  locate(node: Node): SourceLocation;
  /** Stops the compiler process. Call it once the project is no longer needed. */
  dispose(): void;
}

/**
 * Opens the project whose tsconfig.json sits in `projectRoot`.
 *
 * Module resolution is overridden in memory with settings TypeScript 7.1
 * accepts (`bundler`), so a project still on `node`/`node10` resolution, which
 * 7.1 removed, opens and resolves the same imports. Any other configuration
 * error fails with a {@link GeneratorError} listing the compiler's diagnostics;
 * so do a missing tsconfig.json, and one that includes no files (a
 * solution-style config, whose `references` the generator does not follow).
 */
export function openProject(projectRoot: string): GeneratorProject {
  const root = path.resolve(projectRoot);
  const tsconfig = path.join(root, "tsconfig.json");
  if (!fs.existsSync(tsconfig)) {
    throw new GeneratorError(
      `No tsconfig.json in ${root}. typed-clickhouse reads the tsconfig.json of the project directory, where tch.config.toml is and the command runs, and there is no option to name another. Add one that includes the files declaring your tables and views.`,
      undefined,
    );
  }
  const api = new API({ cwd: root });
  try {
    const parsed = api.parseConfigFile(tsconfig);
    if (parsed.fileNames.length === 0 && parsed.errors.length === 0) {
      throw new GeneratorError(
        `The project's tsconfig.json includes no files, so there are no tables or views to read. A solution-style tsconfig.json (\`"files": []\` and \`references\`) is not followed: typed-clickhouse reads only the tsconfig.json of the project directory, and there is no option to name another. Make it include the files declaring your tables and views, with "include" or "files".`,
        undefined,
      );
    }
    const program = api.createProgram(
      parsed.fileNames,
      {
        ...parsed.options,
        module: ModuleKind.ESNext,
        moduleResolution: ModuleResolutionKind.Bundler,
        noEmit: true,
      },
      { configFileParsingDiagnostics: parsed.errors },
    );
    // Parse errors (unknown options, bad values) and program-wide ones
    // (options TypeScript 7 removed, root files that do not exist).
    const errors = [...parsed.errors, ...program.getProgramDiagnostics()];
    if (errors.length > 0) {
      throw new GeneratorError(
        `The project's tsconfig.json cannot be used with TypeScript 7:\n${formatDiagnostics(errors, program).trimEnd()}`,
        undefined,
      );
    }
    const checker = cacheChecker(program.getProject().checker);
    return {
      root,
      program,
      checker,
      locate(node: Node): SourceLocation {
        const sourceFile = node.getSourceFile();
        const { line } = sourceFile.getLineAndCharacterOfPosition(
          node.getStart(sourceFile),
        );
        return {
          file: path
            .relative(root, sourceFile.fileName)
            .split(path.sep)
            .join("/"),
          line: line + 1,
        };
      },
      dispose(): void {
        api.close();
      },
    };
  } catch (e) {
    api.close();
    throw e;
  }
}
