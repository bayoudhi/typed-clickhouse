#!/usr/bin/env node
// The `tch-generate` program. It checks the Node.js version before anything else:
// the rest requires TypeScript 7, an ES module, which an older Node refuses
// with a stack trace. So the rest is required here, once the version is
// known to be supported, not imported, which would load it first.
import { unsupportedNodeMessage } from "./nodeVersion";

const unsupported = unsupportedNodeMessage(process.versions.node);
if (unsupported !== undefined) {
  process.stderr.write(`${unsupported}\n`);
  process.exitCode = 2;
} else {
  const { main } =
    require("./tch-generate-main") as typeof import("./tch-generate-main");
  process.exitCode = main(process.argv.slice(2), process.cwd(), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
