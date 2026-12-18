import { register } from "ts-node";

register({
  require: ["tsconfig-paths/register"],
  esm: true,
  experimentalTsImportSpecifiers: true,
  compilerOptions: {
    paths: { "@typed-clickhouse/lib": ["./src/"] },
    experimentalDecorators: true,
  },
});
