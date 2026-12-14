import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

export async function findExecutable(name: string, candidates: string[], searchPath = process.env.PATH ?? "") {
  const filename = process.platform === "win32" ? name + ".exe" : name;
  const directories = searchPath.split(delimiter).filter(dir => isAbsolute(dir));
  for (const path of [...candidates, ...directories.map(dir => join(dir, filename))]) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code ?? "")) throw error;
    }
  }
  throw new Error(`Executable unavailable: ${name}. Check the host PATH or configured executable.`);
}
