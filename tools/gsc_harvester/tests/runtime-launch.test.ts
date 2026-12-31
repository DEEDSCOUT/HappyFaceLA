import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("GSC MCP executable and argument pins", async (t) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(process.cwd()), "test home "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  const { resolveMcpRuntime, createMcpTransport, enforcePinnedRuntimeForHarvest } =
    await import("../src/runtime-config.js");
  const bin = path.join(home, ".local", "bin");
  const filename = process.platform === "win32" ? "uvx.exe" : "uvx";
  const command = path.join(bin, filename);
  const args = ["--from", "mcp-search-console==0.3.2", "mcp-search-console"];
  const decoyBin = path.join(home, "other");
  fs.mkdirSync(decoyBin);
  const decoy = path.join(decoyBin, filename);
  fs.writeFileSync(decoy, "MZ fixture", { mode: 0o755 });
  const env = { PATH: decoyBin, GSC_ALLOW_UNPINNED_MCP_FOR_DIAGNOSTIC: "true" };

  await t.test("rejects PATH names, relative paths, shell text and a same-name file outside the trusted location", () => {
    for (const candidate of [
      "", "uvx", filename, "./uvx", "../uvx", decoy, command + "; echo", command + " &", command + "\n",
      command + ".cmd", command + " | more", '"' + command + '"', bin + path.sep + "." + path.sep + filename
    ]) {
      assert.throws(() => resolveMcpRuntime(candidate, undefined), /trusted absolute/);
      assert.throws(() => createMcpTransport({ command: candidate, args, env }), /MCP launch/);
    }
  });

  await t.test("fails closed for a missing file, redirected directory, directory or script", () => {
    const launch = () => createMcpTransport({ command, args, env });
    assert.throws(launch, /canonical executable/);
    fs.mkdirSync(path.dirname(bin));
    fs.symlinkSync(decoyBin, bin, process.platform === "win32" ? "junction" : "dir");
    assert.throws(launch, /canonical executable/);
    fs.unlinkSync(bin);
    fs.mkdirSync(command, { recursive: true });
    assert.throws(launch, /canonical executable/);
    fs.rmdirSync(command);
    fs.writeFileSync(command, "#!fixture", { mode: 0o755 });
    assert.throws(launch, /canonical executable/);
    fs.writeFileSync(command, "ordinary text");
    assert.throws(launch, /canonical executable/);
    // Copy only the current platform's four-byte native header. No executable runs.
    const fd = fs.openSync(process.execPath, "r");
    const header = Buffer.alloc(4);
    try {
      assert.equal(fs.readSync(fd, header, 0, 4, 0), 4);
    } finally {
      fs.closeSync(fd);
    }
    fs.writeFileSync(command, header);
    if (process.platform !== "win32") {
      fs.chmodSync(command, 0o644);
      assert.throws(launch, /canonical executable/);
      fs.chmodSync(command, 0o755);
    }
  });

  await t.test("diagnostic version checks cannot authorize a different package, version or argument vector", () => {
    enforcePinnedRuntimeForHarvest(command, ["mcp-search-console"], "true");
    for (const other of [
      ["mcp-search-console"], ["other"], ["--from", "mcp-search-console==0.3.3", "mcp-search-console"],
      [...args, "--extra"], [args.join(" ")]
    ]) {
      assert.throws(() => createMcpTransport({ command, args: other, env }), /MCP launch/);
    }
  });

  await t.test("the SDK passes a canonical path, separate immutable argument values and shell false to spawn", async (t) => {
    const runtime = resolveMcpRuntime(undefined, undefined);
    assert.deepEqual(runtime, { command, args });
    assert.deepEqual(resolveMcpRuntime(command, JSON.stringify(args)), runtime);
    const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("intercepted"); });
    const transport = createMcpTransport({ ...runtime, env });
    runtime.args.push("--extra");
    await assert.rejects(transport.start(), /intercepted/);
    assert.equal(spawn.mock.callCount(), 1);
    const [executable, argv, options] = spawn.mock.calls[0]!.arguments;
    assert.equal(executable, command);
    assert.deepEqual(argv, args);
    assert.equal(options?.shell, false);
  });
});
