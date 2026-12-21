// 媒体适配器（TTS / ASR）行为测试：pcm 落盘与流式输出、2 MiB 切片、50 MiB 上限、
// Ogg 必须含 OpusHead。用假宿主 SDK 驱动真实适配器，不访问网络。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

import app from "../src/index.mjs";

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function applyApp({ ttsChunks = [], asrBody = { text: "hello" } } = {}) {
  const adapters = [];
  const state = { ttsRequests: 0, asrRequests: 0 };
  const context = {
    dataDir: os.tmpdir(),
    logger: { info: () => {} },
    models: {},
    tools: {},
    hooks: {},
    providers: { register: async () => {} },
    media: { registerAdapter: async (adapter) => adapters.push(adapter) },
    bus: { request: async () => ({}) },
    storage: {
      global: {
        get: async (key) => (key === "credential" ? { type: "oauth", access: "tok_test", refresh: "", expires: 0 } : null),
        set: async () => {},
        delete: async () => {},
      },
      agent: () => ({ get: async () => null, getAll: async () => [], set: async () => {}, delete: async () => {}, keys: async () => [] }),
    },
    network: {
      fetch: async (url) => {
        if (String(url).endsWith("/v1/tools/tts")) {
          state.ttsRequests += 1;
          return new Response(streamOf(ttsChunks), { status: 200, headers: { "content-type": "audio/pcm" } });
        }
        if (String(url).endsWith("/v1/tools/asr")) {
          state.asrRequests += 1;
          return new Response(JSON.stringify(asrBody), { status: 200, headers: { "content-type": "application/json" } });
        }
        throw new Error("unexpected fetch: " + url);
      },
    },
  };
  await app.apply(context);
  const byProtocol = (protocolId) => adapters.find((adapter) => adapter.protocolId === protocolId);
  return {
    tts: byProtocol("deepseek-account-tts"),
    asr: byProtocol("deepseek-account-asr"),
    state,
  };
}

test("TTS pcm 可落盘为 .pcm，不做 WAV 头校验", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "hdsa-tts-"));
  try {
    const payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const { tts } = await applyApp({ ttsChunks: [payload] });
    const result = await tts.submit({ text: "hi", format: "pcm", voice: "stella" }, { generatedDir: dir });
    assert.equal(result.files.length, 1);
    assert.match(result.files[0], /\.pcm$/);
    assert.deepEqual(readFileSync(join(dir, result.files[0])), payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTS 流式 pcm：start 带 24kHz 单声道，按 <= 2 MiB 切片转发", async () => {
  const big = new Uint8Array(2 * 1024 * 1024 + 123);
  big[0] = 7;
  const { tts } = await applyApp({ ttsChunks: [big, new Uint8Array(1000).fill(9)] });
  const events = [];
  for await (const event of tts.synthesizeStream({ text: "hi", format: "pcm" }, {})) events.push(event);

  const start = events.find((event) => event.type === "start");
  assert.equal(start.format, "pcm");
  assert.equal(start.sampleRate, 24000);
  assert.equal(start.channels, 1);

  const audio = events.filter((event) => event.type === "audio");
  assert.equal(audio.length, 3, "2MiB+123 应切成 2 片，加 1000 字节共 3 片");
  for (const event of audio) assert.ok(event.chunk.byteLength > 0 && event.chunk.byteLength <= 2 * 1024 * 1024);
  const total = audio.reduce((sum, event) => sum + event.chunk.byteLength, 0);
  assert.equal(total, big.byteLength + 1000);
  assert.ok(events.some((event) => event.type === "done"));
});

test("TTS 流式音频累计超过 50 MiB 时抛错且不再转发", async () => {
  const twoMiB = new Uint8Array(2 * 1024 * 1024);
  const { tts } = await applyApp({ ttsChunks: Array.from({ length: 26 }, () => twoMiB) });
  let forwarded = 0;
  let error = null;
  try {
    for await (const event of tts.synthesizeStream({ text: "hi", format: "pcm" }, {})) {
      if (event.type === "audio") forwarded += event.chunk.byteLength;
    }
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, "超过 50 MiB 应抛错");
  assert.match(error.message, /50 MiB/);
  assert.equal(forwarded, 50 * 1024 * 1024, "恰好 50 MiB 已转发，第 26 块不再转发");
});

test("ASR：Ogg 必须在前 64KB 内包含 OpusHead，含 OpusHead 时正常提交", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "hdsa-asr-"));
  try {
    const badPath = join(dir, "bad.ogg");
    writeFileSync(badPath, Buffer.concat([Buffer.from("OggS"), Buffer.alloc(64, 1)]));
    {
      const { asr, state } = await applyApp();
      await assert.rejects(
        asr.transcribe({ file: { realPath: badPath } }),
        /Ogg Opus/
      );
      assert.equal(state.asrRequests, 0);
    }
    const goodPath = join(dir, "good.ogg");
    writeFileSync(goodPath, Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 1), Buffer.from("OpusHead"), Buffer.alloc(32, 2)]));
    {
      const { asr, state } = await applyApp();
      const result = await asr.transcribe({ file: { realPath: goodPath } });
      assert.equal(result.text, "hello");
      assert.equal(state.asrRequests, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
