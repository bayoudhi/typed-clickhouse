#!/usr/bin/env node

import { spawnSync } from "child_process";
import path from "path";
import { unsupportedNodeMessage } from "@typed-clickhouse/generator/src/bin/nodeVersion";

/**
 * Returns the executable path which is located inside `node_modules`
 * The naming convention is app-${os}-${arch}
 * If the platform is `win32` or `cygwin`, executable will include a `.exe` extension.
 * @see https://nodejs.org/api/os.html#osarch
 * @see https://nodejs.org/api/os.html#osplatform
 * @example "x/xx/node_modules/app-darwin-arm64"
 */
function getExePath() {
  const arch = process.arch;
  let os = process.platform as string;
  let extension = "";
  if (["win32", "cygwin"].includes(process.platform)) {
    os = "windows";
    extension = ".exe";
  }

  if (os.startsWith("windows")) {
    throw new Error(
      "Windows is not supported yet. If you are a windows user, interested in windows support, please give us a shout at https://discord.gg/WX3V3K4QCc",
    );
  }

  try {
    // Since the binary will be located inside `node_modules`, we can simply call `require.resolve`
    return require.resolve(
      `@typed-clickhouse/cli-${os}-${arch}/bin/typed-clickhouse${extension}`,
    );
  } catch {
    throw new Error(
      `Couldn't find application binary inside node_modules for ${os}-${arch}`,
    );
  }
}

/**
 * Runs the application with args using nodejs spawn
 */
function run() {
  // The binary runs tch-generate and tch-build on this same node, and they
  // need a newer one than core does: say so before anything starts.
  const unsupported = unsupportedNodeMessage(process.versions.node);
  if (unsupported !== undefined) {
    process.stderr.write(`${unsupported}\n`);
    process.exit(2);
  }

  const args = process.argv.slice(2);
  // ignore sigint in the node parent process
  // so that we can wait until we have processResult when the rust process returns
  // instead of prematurely exiting
  process.on("SIGINT", () => {});
  // The binary runs the generator and the project build as node programs: it
  // finds them, and the node that starts them, through these.
  const env = {
    ...process.env,
    TCH_NODE: process.execPath,
    TCH_GENERATE_BIN: path.join(__dirname, "tch-generate.js"),
    TCH_BUILD_BIN: path.join(__dirname, "tch-build.js"),
  };
  const processResult = spawnSync(getExePath(), args, {
    stdio: "inherit",
    env,
  });
  process.exit(processResult.status ?? 1);
}

run();
