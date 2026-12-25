import {
  execFile,
  spawn,
  type ChildProcessByStdio,
  type ExecFileOptions,
  type SpawnOptionsWithStdioTuple,
  type StdioPipe,
} from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WINDOWS_NATIVE_EXES = new Set([
  "node",
  "ffmpeg",
  "ffprobe",
  "python",
  "python3",
  "git",
  "where",
  "cmd",
  "powershell",
  "pwsh",
  "ollama",
  "nvidia-smi",
  "wmic",
]);

export interface PreparedCliCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Quote a single argument for `cmd.exe /d /s /c` when invoking Windows `.cmd`/`.bat` shims.
 */
export function quoteCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (/^[A-Za-z0-9_./:\\=-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Check whether a Windows binary can be spawned directly without `cmd.exe` shim resolution.
 */
export function isWindowsNativeExecutable(bin: string): boolean {
  const trimmed = bin.trim();
  const ext = path.win32.extname(trimmed).toLowerCase();
  if (ext === ".exe" || ext === ".com") return true;
  if (ext === ".cmd" || ext === ".bat") return false;
  const base = path.win32.basename(trimmed, ext).toLowerCase();
  return WINDOWS_NATIVE_EXES.has(base);
}

/**
 * Prepare a CLI command across platforms without triggering Node's DEP0190 `shell: true` deprecation.
 */
export function prepareCliCommand(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): PreparedCliCommand {
  if (platform !== "win32" || isWindowsNativeExecutable(bin)) {
    return { command: bin, args };
  }
  const comspec = process.env.ComSpec || "cmd.exe";
  const line = [quoteCmdArg(bin), ...args.map(quoteCmdArg)].join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Execute a CLI command safely without `shell: true` (avoids Node DEP0190 warnings on Windows).
 */
export async function execFileSafe(
  bin: string,
  args: string[],
  options: Omit<ExecFileOptions, "shell" | "encoding"> = {},
): Promise<{ stdout: string; stderr: string }> {
  const prepared = prepareCliCommand(bin, args);
  const res = await execFileAsync(prepared.command, prepared.args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
    ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
}

/**
 * Spawn a CLI child process safely without `shell: true` (avoids Node DEP0190 warnings on Windows).
 */
export function spawnSafe(
  bin: string,
  args: string[],
  options: Omit<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>, "shell"> = {
    stdio: ["pipe", "pipe", "pipe"],
  },
): ChildProcessByStdio<Writable, Readable, Readable> {
  const prepared = prepareCliCommand(bin, args);
  return spawn(prepared.command, prepared.args, {
    windowsHide: true,
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
    ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}
