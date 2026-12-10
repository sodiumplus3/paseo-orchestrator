import { execFile } from "node:child_process";

export function command(argv: string[], input: unknown, cwd: string, timeout = 25_000): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const child = execFile(argv[0], argv.slice(1), { cwd, timeout, maxBuffer: 128 * 1024 }, (error, stdout) => {
      resolve({ code: error ? typeof error.code === "number" ? error.code : null : 0, output: stdout });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input) + "\n");
  });
}
