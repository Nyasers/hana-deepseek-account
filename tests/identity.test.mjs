import assert from "node:assert/strict";
import test from "node:test";

import {
  appVersion,
  clientIdentityHeaders,
  defaultLocale,
  normalizeLocale,
  platformClientHeaders,
  platformFor,
} from "../src/identity.mjs";

test("platformFor 映射桌面三平台，其他归 web", () => {
  assert.equal(platformFor("win32"), "desktop-win");
  assert.equal(platformFor("darwin"), "desktop-mac");
  assert.equal(platformFor("linux"), "desktop-linux");
  assert.equal(platformFor("freebsd"), "web");
  assert.equal(platformFor("aix"), "web");
});

test("normalizeLocale 把 zh 归一成 zh_CN，其余 en_US", () => {
  assert.equal(normalizeLocale("zh-CN"), "zh_CN");
  assert.equal(normalizeLocale("zh_TW"), "zh_CN");
  assert.equal(normalizeLocale("zh-Hans-CN"), "zh_CN");
  assert.equal(normalizeLocale("en-US"), "en_US");
  assert.equal(normalizeLocale("ja-JP"), "en_US");
  // 非字符串与空值走系统 locale 兜底，不抛错
  for (const invalid of [undefined, null, 123, {}, ""]) {
    assert.ok(["zh_CN", "en_US"].includes(normalizeLocale(invalid)));
  }
});

test("defaultLocale 与 appVersion 可用", () => {
  assert.ok(["zh_CN", "en_US"].includes(defaultLocale()));
  // 单测直接跑 src，没有构建期注入，应为 0.0.0
  assert.equal(appVersion(), "0.0.0");
});

test("clientIdentityHeaders 只要平台和版本，显式版本优先", () => {
  assert.deepEqual(clientIdentityHeaders({ version: "9.9.9", platform: "win32" }), {
    "x-client-platform": "desktop-win",
    "x-client-version": "9.9.9",
  });
  assert.deepEqual(clientIdentityHeaders({ platform: "darwin" }), {
    "x-client-platform": "desktop-mac",
    "x-client-version": appVersion(),
  });
  assert.deepEqual(clientIdentityHeaders({ platform: "linux" }), {
    "x-client-platform": "desktop-linux",
    "x-client-version": "0.0.0",
  });
  assert.deepEqual(clientIdentityHeaders({ platform: "freebsd" }), {
    "x-client-platform": "web",
    "x-client-version": "0.0.0",
  });
});

test("platformClientHeaders 输出完整五个头且无多余字段", () => {
  for (const [offset, expected] of [
    [28800, "28800"],
    [-18000, "-18000"],
    [0, "0"],
  ]) {
    const headers = platformClientHeaders({
      version: "0.4.10",
      platform: "win32",
      locale: "zh-CN",
      timezoneOffsetSeconds: offset,
    });
    assert.deepEqual(headers, {
      "x-client-bundle-id": "",
      "x-client-platform": "desktop-win",
      "x-client-version": "0.4.10",
      "x-client-locale": "zh_CN",
      "x-client-timezone-offset": expected,
    });
    assert.deepEqual(Object.keys(headers).sort(), [
      "x-client-bundle-id",
      "x-client-locale",
      "x-client-platform",
      "x-client-timezone-offset",
      "x-client-version",
    ]);
  }
});

test("platformClientHeaders 默认值：版本走 appVersion，偏移是本地减 UTC 秒数", () => {
  const headers = platformClientHeaders({ platform: "darwin", locale: "en-US" });
  assert.deepEqual(headers, {
    "x-client-bundle-id": "",
    "x-client-platform": "desktop-mac",
    "x-client-version": appVersion(),
    "x-client-locale": "en_US",
    "x-client-timezone-offset": String(-new Date().getTimezoneOffset() * 60),
  });
  const bad = platformClientHeaders({ platform: "linux", locale: "ja-JP", timezoneOffsetSeconds: 28800 });
  assert.equal(bad["x-client-locale"], "en_US");
  assert.equal(bad["x-client-timezone-offset"], "28800");
});
