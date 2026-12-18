// Imports nothing: the bins and the CLI's wrapper check the version with this
// before they load anything that needs a newer Node.

/**
 * Why typed-clickhouse cannot run on Node.js `version` (`process.versions.node`,
 * such as `20.18.2`), or `undefined` when it can.
 *
 * The generator is CommonJS, and it requires TypeScript 7, which is an ES
 * module. Node requires an ES module without a flag from 20.19 on Node 20,
 * and from 22.12 on; anywhere else it throws `ERR_REQUIRE_ESM`.
 */
export function unsupportedNodeMessage(version: string): string | undefined {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number(part));
  const supported =
    (major === 20 && minor >= 19) ||
    (major === 22 && minor >= 12) ||
    major >= 23;
  return supported ? undefined : (
      `typed-clickhouse needs Node.js 20.19 or later (or 22.12 or later), found ${version}`
    );
}
