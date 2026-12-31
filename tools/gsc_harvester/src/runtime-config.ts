import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpConnectionConfig } from "./types.js";

// Use the OS account's home, independent of HOME, USERPROFILE, PATH and the working directory.
export const APPROVED_MCP_COMMAND = path.join(
  os.userInfo().homedir, ".local", "bin", process.platform === "win32" ? "uvx.exe" : "uvx"
);
export const APPROVED_MCP_ARGS = Object.freeze(["--from", "mcp-search-console==0.3.2", "mcp-search-console"] as const);
export const DIAGNOSTIC_OVERRIDE_ENV = "GSC_ALLOW_UNPINNED_MCP_FOR_DIAGNOSTIC";

export interface McpRuntimeConfig {
  command: string;
  args: string[];
}

function parseArgsJson(argsJson: string): string[] {
  const parsed = JSON.parse(argsJson) as unknown;
  if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) {
    throw new Error("mcpArgsJson must parse to a JSON string array");
  }
  return parsed as string[];
}

function isTrue(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function isTrustedCommand(command: string): boolean {
  return command === APPROVED_MCP_COMMAND && path.isAbsolute(command) && /^[\p{L}\p{M}\p{N} _.\\/:+-]+$/u.test(command);
}

export function resolveMcpRuntime(commandValue: string | undefined, argsJsonValue: string | undefined): McpRuntimeConfig {
  const command = commandValue ?? APPROVED_MCP_COMMAND;
  if (!isTrustedCommand(command)) {
    throw new Error("mcpCommand must be the trusted absolute uvx executable path");
  }
  const args = argsJsonValue === undefined ? [...APPROVED_MCP_ARGS] : parseArgsJson(argsJsonValue);
  return { command, args };
}

export function isApprovedPinnedRuntime(command: string, args: string[]): boolean {
  if (!isTrustedCommand(command) || !Array.isArray(args)) {
    return false;
  }
  if (args.length !== APPROVED_MCP_ARGS.length) {
    return false;
  }

  return APPROVED_MCP_ARGS.every((value, index) => args[index] === value);
}

export function enforcePinnedRuntimeForHarvest(
  command: string,
  args: string[],
  allowUnpinnedOverride: string | undefined
): void {
  if (isApprovedPinnedRuntime(command, args)) {
    return;
  }

  // Legacy version-policy checks can describe an unpinned diagnostic. They never authorize a launch.
  if (isTrue(allowUnpinnedOverride) && (command === "uvx" || isTrustedCommand(command)) &&
      args.length === 1 && args[0] === "mcp-search-console") {
    return;
  }

  throw new Error(
    `Unpinned mcp-search-console runtime is blocked. ${DIAGNOSTIC_OVERRIDE_ENV}=true applies only to diagnostic version checks.`
  );
}

function isCanonicalExecutable(command: string): boolean {
  try {
    if (fs.realpathSync.native(command) !== command || !fs.statSync(command).isFile()) {
      return false;
    }
    fs.accessSync(command, fs.constants.X_OK);
    // Restrict the file to a native binary format. Script interpreters must never handle the pin.
    const fd = fs.openSync(command, "r");
    try {
      const header = Buffer.alloc(4);
      if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) return false;
      if (process.platform === "win32") return header.toString("latin1", 0, 2) === "MZ";
      const magic = header.readUInt32BE(0);
      if (process.platform === "darwin") {
        // Mach-O 64-bit and universal binaries.
        return [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic);
      }
      return magic === 0x7f454c46; // ELF
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function createMcpTransport({ command, args, env }: McpConnectionConfig): StdioClientTransport {
  if (!isApprovedPinnedRuntime(command, args)) {
    throw new Error("MCP launch requires the approved absolute uvx path and pinned mcp-search-console arguments");
  }
  if (!isCanonicalExecutable(command)) {
    throw new Error("Expected a canonical executable uvx installation under the account's .local/bin directory");
  }
  // StdioClientTransport sets shell: false. Never pass mutable caller arguments to the SDK.
  return new StdioClientTransport({ command, args: [...APPROVED_MCP_ARGS], ...(env && { env }) });
}
