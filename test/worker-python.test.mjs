import { strict as assert } from "node:assert";
import { test } from "node:test";
import { workerPipArgs, ensureWorkerPython } from "../lib/dsh-http-auth.mjs";

test("workerPipArgs prefers prebuilt binary wheels over newer source builds", () => {
  assert.deepEqual(workerPipArgs({ requirements: "req.txt" }), [
    "-m", "pip", "install", "--disable-pip-version-check", "--prefer-binary",
    "-r", "req.txt",
  ]);
});

test("workerPipArgs adds --force-reinstall when repairing an existing venv", () => {
  const args = workerPipArgs({ forceReinstall: true, requirements: "req.txt" });
  assert.deepEqual(args, [
    "-m", "pip", "install", "--disable-pip-version-check", "--prefer-binary",
    "--force-reinstall", "-r", "req.txt",
  ]);
});

test("ensureWorkerPython reuses a working venv without running pip", async () => {
  const calls = [];
  const result = await ensureWorkerPython({
    venv: "C:/tmp/venv",
    venvBin: "C:/tmp/venv/python.exe",
    root: "C:/tmp",
    requirements: "req.txt",
    pathExists: async () => true,
    runCommand: async (command, args) => {
      calls.push([command, ...args]);
      return "3\n";
    },
    locate: async () => { throw new Error("should not locate Python"); },
    removePath: async () => { throw new Error("should not remove venv"); },
    makeDir: async () => { throw new Error("should not mkdir"); },
  });
  assert.equal(result, "C:/tmp/venv/python.exe");
  assert.deepEqual(calls, [["C:/tmp/venv/python.exe", "-c", "import curl_cffi"]]);
});

test("ensureWorkerPython rebuilds a broken existing venv with a binary wheel", async () => {
  let venvExists = true;
  const calls = [];
  const removed = [];
  const result = await ensureWorkerPython({
    venv: "C:/tmp/venv",
    venvBin: "C:/tmp/venv/python.exe",
    root: "C:/tmp",
    requirements: "req.txt",
    pathExists: async (path) => path === "C:/tmp/venv/python.exe" ? venvExists : false,
    removePath: async (path) => {
      removed.push(path);
      venvExists = false;
    },
    makeDir: async () => {},
    locate: async () => ({ python: "py", prefix: ["-3"] }),
    runCommand: async (command, args) => {
      calls.push([command, ...args]);
      if (command === "C:/tmp/venv/python.exe" && args[0] === "-c" && calls.length === 1)
        throw new Error("ImportError: DLL load failed");
      return command === "py" ? "3\n" : "";
    },
  });
  assert.equal(result, "C:/tmp/venv/python.exe");
  assert.deepEqual(removed, ["C:/tmp/venv"]);
  assert.deepEqual(calls.map((call) => call.slice(0, 2)), [
    ["C:/tmp/venv/python.exe", "-c"],
    ["py", "-3"],
    ["C:/tmp/venv/python.exe", "-m"],
    ["C:/tmp/venv/python.exe", "-c"],
  ]);
  assert(calls[1].includes("venv"));
  assert(calls[2].includes("--prefer-binary"));
  assert(calls[2].includes("-r"));
  assert(calls[2].includes("req.txt"));
  assert(!calls[2].includes("--force-reinstall"));
});

test("ensureWorkerPython force-reinstalls when a broken venv cannot be removed", async () => {
  const calls = [];
  const result = await ensureWorkerPython({
    venv: "C:/tmp/venv",
    venvBin: "C:/tmp/venv/python.exe",
    root: "C:/tmp",
    requirements: "req.txt",
    pathExists: async () => true,
    removePath: async () => { throw new Error("EBUSY"); },
    makeDir: async () => {},
    locate: async () => ({ python: "py", prefix: ["-3"] }),
    runCommand: async (command, args) => {
      calls.push([command, ...args]);
      if (command === "C:/tmp/venv/python.exe" && args[0] === "-c" && calls.length === 1)
        throw new Error("ImportError: DLL load failed");
      return "";
    },
  });
  assert.equal(result, "C:/tmp/venv/python.exe");
  assert.equal(calls.length, 3);
  assert.equal(calls[1][0], "C:/tmp/venv/python.exe");
  assert(calls[1].includes("--prefer-binary"));
  assert(calls[1].includes("--force-reinstall"));
  assert(!calls.some((call) => call[0] === "py" && call.includes("venv")));
});

test("ensureWorkerPython reports a clear error when curl_cffi still cannot load", async () => {
  await assert.rejects(ensureWorkerPython({
    venv: "C:/tmp/venv",
    venvBin: "C:/tmp/venv/python.exe",
    root: "C:/tmp",
    requirements: "req.txt",
    pathExists: async () => false,
    removePath: async () => {},
    makeDir: async () => {},
    locate: async () => ({ python: "py", prefix: ["-3"] }),
    runCommand: async (command, args) => {
      if (command === "C:/tmp/venv/python.exe" && args[0] === "-c")
        throw new Error("ImportError: DLL load failed");
      return command === "py" ? "3\n" : "";
    },
  }), /curl_cffi|64 位 Python/);
});
