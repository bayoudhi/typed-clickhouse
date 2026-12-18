import {
  buildProject,
  CompileFailedError,
  UnsupportedTypeScriptError,
} from "../build/build";
import { formatWarning, GeneratorError } from "../errors";
import type { Output } from "./tch-generate-main";

const USAGE = `Usage: tch-build [outDir]

Generates <source dir>/tch.generated.ts for the project in the current
directory, then compiles the project with its own TypeScript (6.0 or later), or
with the TypeScript that ships with typed-clickhouse when it has none.
  outDir  where compiled files go; default: the outDir of tsconfig.json, else
          .tch/compiled
`;

/**
 * `tch-build [outDir]`, run in the project directory `cwd`. Returns the exit
 * code: 0 when the project compiled, 1 when TypeScript reported errors (it has
 * printed them), 2 on anything else (a {@link GeneratorError} prints as
 * `<file>:<line>: <message>`; so does a project TypeScript older than 6.0).
 * The generator's warnings print on stderr as
 * `<file>:<line>: warning: <message>`, and change neither.
 */
export function main(
  args: readonly string[],
  cwd: string,
  output: Output,
): number {
  let outDir: string | undefined;
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      output.stdout(USAGE);
      return 0;
    } else if (arg.startsWith("-") || outDir !== undefined) {
      output.stderr(`tch-build: unknown argument ${arg}\n\n${USAGE}`);
      return 2;
    } else {
      outDir = arg;
    }
  }

  try {
    buildProject({
      projectRoot: cwd,
      outDir,
      log: (line) => output.stdout(`${line}\n`),
      warn: (warning) => output.stderr(`${formatWarning(warning)}\n`),
    });
    return 0;
  } catch (e) {
    if (e instanceof CompileFailedError) {
      output.stderr(`tch-build: ${e.message}\n`);
      return 1;
    }
    if (e instanceof GeneratorError) {
      const at =
        e.location === undefined ?
          ""
        : `${e.location.file}:${e.location.line}: `;
      output.stderr(`${at}${e.message}\n`);
    } else if (e instanceof UnsupportedTypeScriptError) {
      output.stderr(`${e.message}\n`);
    } else {
      output.stderr(
        `tch-build: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
      );
    }
    return 2;
  }
}
