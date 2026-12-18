#!/usr/bin/env node
import * as path from "node:path";
import { formatWarning, GeneratorError } from "../errors";
import { generateModels } from "../generate";

/** Where `main` prints. */
export interface Output {
  stdout(text: string): void;
  stderr(text: string): void;
}

const USAGE = `Usage: tch-generate [--check]

Writes <source dir>/tch.generated.ts for the project in the current directory.
  --check  write nothing; exit 1 if the file is missing or out of date
`;

/**
 * `tch-generate [--check]`, run in the project directory `cwd`. Returns the
 * exit code: 0 when the file was written or is up to date, 1 when `--check`
 * finds it out of date, 2 on any error (a {@link GeneratorError} prints as
 * `<file>:<line>: <message>`). Warnings print on stderr as
 * `<file>:<line>: warning: <message>`, and change neither.
 */
export function main(
  args: readonly string[],
  cwd: string,
  output: Output,
): number {
  let check = false;
  for (const arg of args) {
    if (arg === "--check") {
      check = true;
    } else if (arg === "--help" || arg === "-h") {
      output.stdout(USAGE);
      return 0;
    } else {
      output.stderr(`tch-generate: unknown argument ${arg}\n\n${USAGE}`);
      return 2;
    }
  }

  try {
    const result = generateModels({ projectRoot: cwd, check });
    for (const warning of result.warnings) {
      output.stderr(`${formatWarning(warning)}\n`);
    }
    const shown = path.relative(cwd, result.path).split(path.sep).join("/");
    switch (result.status) {
      case "written":
        output.stdout(`Wrote ${shown}\n`);
        return 0;
      case "unchanged":
        output.stdout(`${shown} is up to date\n`);
        return 0;
      case "stale":
        output.stderr(
          `${shown} is out of date. Run \`typed-clickhouse generate models\`.\n`,
        );
        return 1;
    }
  } catch (e) {
    if (e instanceof GeneratorError) {
      const at =
        e.location === undefined ?
          ""
        : `${e.location.file}:${e.location.line}: `;
      output.stderr(`${at}${e.message}\n`);
    } else {
      output.stderr(
        `tch-generate: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
      );
    }
    return 2;
  }
}

if (typeof require !== "undefined" && require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.cwd(), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
