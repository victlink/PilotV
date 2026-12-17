import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { executeDirect, parseExecutorModel, resolveDoubaoProviderConfig } from "./directExecutor.js";

function tempPilotHome(): string {
  return mkdtempSync(path.join(os.tmpdir(), "pilotv-executor-"));
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  writeFileSync(path.join(home, "pilotdeck.yaml"), stringify(config), "utf8");
}

function doubaoRequest(model: string) {
  return {
    provider: "local-executor",
    model,
    stream: false,
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
  } as never;
}

test("parseExecutorModel supports opencode, workbuddy and doubao with forced models", () => {
  assert.deepEqual(parseExecutorModel("opencode"), { kind: "opencode", forcedModel: undefined });
  assert.deepEqual(parseExecutorModel("workbuddy::custom-local:Qwen4"), {
    kind: "workbuddy",
    forcedModel: "custom-local:Qwen4",
  });
  assert.deepEqual(parseExecutorModel("doubao"), { kind: "doubao", forcedModel: undefined });
  assert.deepEqual(parseExecutorModel("doubao::doubao-1.5-pro-256k"), {
    kind: "doubao",
    forcedModel: "doubao-1.5-pro-256k",
  });
});

test("Doubao executor reads a literal provider key and URL from pilotdeck.yaml", async () => {
  const home = tempPilotHome();
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  try {
    writeConfig(home, {
      model: {
        providers: {
          volc_ark: {
            protocol: "openai",
            url: "https://ark.example.test/api/v3/",
            apiKey: "literal-test-key",
            models: { "doubao-1.5-pro-256k": {}, "doubao-1.5-pro": {} },
          },
        },
      },
    });
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ choices: [{ message: { content: "豆包回复" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const result = await executeDirect(doubaoRequest("doubao"), { PILOTDECK_HOME: home } as NodeJS.ProcessEnv);
    assert.equal(result.error, undefined);
    assert.equal(result.text, "豆包回复");
    assert.equal(result.model, "doubao-1.5-pro-256k");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://ark.example.test/api/v3/chat/completions");
    assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer literal-test-key");
    assert.equal(JSON.parse(String(calls[0].init?.body)).model, "doubao-1.5-pro-256k");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("Doubao executor expands ${VOLC_ARK_API_KEY} and honors a forced UI model", async () => {
  const home = tempPilotHome();
  const originalFetch = globalThis.fetch;
  let requestedModel = "";
  let auth = "";
  try {
    writeConfig(home, {
      model: {
        providers: {
          volc_ark: {
            protocol: "openai",
            url: "https://ark.example.test/api/v3",
            apiKey: "${VOLC_ARK_API_KEY}",
            models: { "doubao-1.5-pro": {} },
          },
        },
      },
      executorRoutes: { routes: [] },
    });
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string>).Authorization;
      requestedModel = JSON.parse(String(init?.body)).model;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const result = await executeDirect(doubaoRequest("doubao::doubao-1.5-pro-256k"), {
      PILOTDECK_HOME: home,
      VOLC_ARK_API_KEY: "env-test-key",
    } as NodeJS.ProcessEnv);
    assert.equal(result.error, undefined);
    assert.equal(result.text, "ok");
    assert.equal(requestedModel, "doubao-1.5-pro-256k");
    assert.equal(auth, "Bearer env-test-key");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("Doubao executor falls back to customEnv in pilotdeck.yaml", () => {
  const home = tempPilotHome();
  try {
    writeConfig(home, {
      customEnv: { VOLC_ARK_API_KEY: "custom-env-key" },
      model: {
        providers: {
          volc_ark: {
            protocol: "openai",
            url: "https://ark.example.test/api/v3",
            apiKey: "${VOLC_ARK_API_KEY}",
            models: { "doubao-1.5-pro": {} },
          },
        },
      },
    });
    const resolved = resolveDoubaoProviderConfig({ PILOTDECK_HOME: home } as NodeJS.ProcessEnv);
    assert.equal(resolved.apiKey, "custom-env-key");
    assert.equal(resolved.baseUrl, "https://ark.example.test/api/v3");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Doubao executor explains how to configure a missing key", async () => {
  const home = tempPilotHome();
  const originalFetch = globalThis.fetch;
  let called = false;
  try {
    writeConfig(home, {
      model: {
        providers: {
          volc_ark: {
            protocol: "openai",
            url: "https://ark.example.test/api/v3",
            apiKey: "${VOLC_ARK_API_KEY}",
            models: { "doubao-1.5-pro": {} },
          },
        },
      },
    });
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const result = await executeDirect(doubaoRequest("doubao"), { PILOTDECK_HOME: home } as NodeJS.ProcessEnv);
    assert.equal(called, false);
    assert.match(result.error || "", /volc_ark\.apiKey/);
    assert.match(result.error || "", /VOLC_ARK_API_KEY/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});
