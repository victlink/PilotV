import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { executeDirect, parseExecutorModel } from "./directExecutor.js";
import {
  findDoubaoEndpoint,
  resolveDoubaoDesktopMode,
  setDoubaoDesktopRunnerForTests,
  type DoubaoDesktopRunOptions,
} from "./doubaoDesktop.js";

function tempPilotHome(): string {
  return mkdtempSync(path.join(os.tmpdir(), "pilotv-executor-"));
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  writeFileSync(path.join(home, "pilotdeck.yaml"), stringify(config), "utf8");
}

function doubaoRequest(model: string, text = "你好") {
  return {
    provider: "local-executor",
    model,
    stream: false,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  } as never;
}

test("parseExecutorModel supports opencode, workbuddy and doubao with forced models", () => {
  assert.deepEqual(parseExecutorModel("opencode"), { kind: "opencode", forcedModel: undefined });
  assert.deepEqual(parseExecutorModel("workbuddy::custom-local:Qwen4"), {
    kind: "workbuddy",
    forcedModel: "custom-local:Qwen4",
  });
  assert.deepEqual(parseExecutorModel("doubao"), { kind: "doubao", forcedModel: undefined });
  assert.deepEqual(parseExecutorModel("doubao::expert"), {
    kind: "doubao",
    forcedModel: "expert",
  });
});

test("Doubao desktop mode resolver maps the desktop modes and ignores legacy Ark model ids", () => {
  assert.equal(resolveDoubaoDesktopMode("fast"), "快速");
  assert.equal(resolveDoubaoDesktopMode("expert"), "专家");
  assert.equal(resolveDoubaoDesktopMode("快速"), "快速");
  assert.equal(resolveDoubaoDesktopMode("专家"), "专家");
  assert.equal(resolveDoubaoDesktopMode("doubao-1.5-pro-256k"), null);
  assert.equal(resolveDoubaoDesktopMode(""), null);
  assert.equal(resolveDoubaoDesktopMode(undefined), null);
});

test("findDoubaoEndpoint reads the port and browser path from DevToolsActivePort", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pilotv-doubao-endpoint-"));
  try {
    writeFileSync(
      path.join(dir, "DevToolsActivePort"),
      "9222\n/devtools/browser/331de701-a79b-4c2c-bac7-9b1a9b60e3db\n",
      "utf8",
    );
    const endpoint = findDoubaoEndpoint({ PILOTV_DOUBAO_USER_DATA_DIR: dir } as NodeJS.ProcessEnv);
    assert.deepEqual(endpoint, {
      port: 9222,
      wsPath: "/devtools/browser/331de701-a79b-4c2c-bac7-9b1a9b60e3db",
      url: "ws://127.0.0.1:9222/devtools/browser/331de701-a79b-4c2c-bac7-9b1a9b60e3db",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findDoubaoEndpoint ignores missing or malformed DevToolsActivePort files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pilotv-doubao-endpoint-"));
  try {
    assert.equal(findDoubaoEndpoint({ PILOTV_DOUBAO_USER_DATA_DIR: dir } as NodeJS.ProcessEnv), null);
    writeFileSync(path.join(dir, "DevToolsActivePort"), "not-a-port\n", "utf8");
    assert.equal(findDoubaoEndpoint({ PILOTV_DOUBAO_USER_DATA_DIR: dir } as NodeJS.ProcessEnv), null);
    writeFileSync(path.join(dir, "DevToolsActivePort"), "9222\n/not/a/browser/path\n", "utf8");
    assert.equal(findDoubaoEndpoint({ PILOTV_DOUBAO_USER_DATA_DIR: dir } as NodeJS.ProcessEnv), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Doubao executor drives the desktop conversation bridge instead of the Ark API", async () => {
  const home = tempPilotHome();
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  let capturedPrompt = "";
  let capturedModelId: string | undefined;
  try {
    writeConfig(home, {
      model: {
        providers: {
          volc_ark: {
            protocol: "openai",
            url: "https://ark.example.test/api/v3",
            apiKey: "literal-test-key",
            models: { "doubao-1.5-pro-256k": {} },
          },
        },
      },
    });
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error("Doubao executor must not call the Ark API");
    }) as typeof fetch;

    setDoubaoDesktopRunnerForTests(async (prompt, options, env) => {
      capturedPrompt = prompt;
      capturedModelId = (options as DoubaoDesktopRunOptions).modelId;
      assert.equal(env.PILOTDECK_HOME, home);
      return { text: "豆包桌面回复", model: "doubao-desktop:专家", mode: "专家" };
    });

    const result = await executeDirect(doubaoRequest("doubao::expert", "桌面测试"), {
      PILOTDECK_HOME: home,
    } as NodeJS.ProcessEnv);
    assert.equal(result.error, undefined);
    assert.equal(result.text, "豆包桌面回复");
    assert.equal(result.model, "doubao-desktop:专家");
    assert.equal(capturedPrompt, "桌面测试");
    assert.equal(capturedModelId, "expert");
    assert.equal(fetchCalled, false);
  } finally {
    setDoubaoDesktopRunnerForTests(null);
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("Doubao executor leaves the desktop mode to the app when no forced model is picked", async () => {
  const home = tempPilotHome();
  let capturedModelId: string | undefined = "unset";
  try {
    writeConfig(home, {
      executorRoutes: { modelPolicy: "default", routes: [] },
      model: {
        providers: {
          "local-executor": {
            protocol: "openai",
            url: "http://127.0.0.1:9/v1",
            apiKey: "local-executor-placeholder",
            models: { doubao: {} },
          },
        },
      },
    });
    setDoubaoDesktopRunnerForTests(async (_prompt, options) => {
      capturedModelId = options.modelId;
      return { text: "ok", model: "doubao-desktop" };
    });
    const result = await executeDirect(doubaoRequest("doubao"), { PILOTDECK_HOME: home } as NodeJS.ProcessEnv);
    assert.equal(result.error, undefined);
    assert.equal(result.text, "ok");
    assert.equal(result.model, "doubao-desktop");
    assert.equal(capturedModelId, undefined);
  } finally {
    setDoubaoDesktopRunnerForTests(null);
    rmSync(home, { recursive: true, force: true });
  }
});

test("Doubao executor surfaces actionable desktop bridge errors", async () => {
  const home = tempPilotHome();
  try {
    writeConfig(home, { executorRoutes: { modelPolicy: "default", routes: [] } });
    setDoubaoDesktopRunnerForTests(async () => ({
      text: "",
      model: "doubao-desktop",
      error:
        "未检测到豆包桌面版调试端口。请打开豆包桌面版，进入 doubao://inspect/#remote-debugging 勾选“Allow remote debugging for this browser instance”。",
    }));
    const result = await executeDirect(doubaoRequest("doubao"), { PILOTDECK_HOME: home } as NodeJS.ProcessEnv);
    assert.equal(result.text, "");
    assert.match(result.error || "", /Doubao desktop run failed/);
    assert.match(result.error || "", /doubao:\/\/inspect\/#remote-debugging/);
    assert.doesNotMatch(result.error || "", /VOLC_ARK_API_KEY|volc_ark/);
  } finally {
    setDoubaoDesktopRunnerForTests(null);
    rmSync(home, { recursive: true, force: true });
  }
});
