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
import { rememberProgram } from "./columns/columnOrder";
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
 * error fails with a {@link GeneratorError} listing the compiler's diagnostics.
 */
export function openProject(projectRoot: string): GeneratorProject {
  const root = path.resolve(projectRoot);
  const api = new API({ cwd: root });
  try {
    const parsed = api.parseConfigFile(path.join(root, "tsconfig.json"));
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
    const checker = program.getProject().checker;
    rememberProgram(checker, program);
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
