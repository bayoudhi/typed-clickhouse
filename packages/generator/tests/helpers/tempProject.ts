import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openProject, type GeneratorProject } from "../../src/project";

/**
 * Writes `files` (paths relative to a fresh temporary directory) to disk, opens
 * that directory as a generator project and runs `fn` on it. The project's
 * compiler process is closed and the directory removed afterwards, whether
 * `fn` returns or throws.
 */
export function withTempProject<R>(
  files: Readonly<Record<string, string>>,
  fn: (project: GeneratorProject, root: string) => R,
): R {
  // realpath: on macOS the temp directory sits behind a symlink, and the
  // compiler reports files by their real path.
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "tch-generator-")),
  );
  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const filePath = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents, "utf8");
    }
    const project = openProject(root);
    try {
      return fn(project, root);
    } finally {
      project.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
