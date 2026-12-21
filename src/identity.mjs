// DeepSeek 客户端身份请求头：平台请求带 5 个头，账号 token 的推理请求带 platform + version。
// 身份头对齐 DSH 的 client-identity / client-metadata，版本号取构建期注入的 manifest.version。

/** 系统 locale；取不到时退回 en_US，避免在异常环境里抛出。 */
function systemLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || "en_US";
  } catch {
    return "en_US";
  }
}

/** 把 UI 语言归一成 Platform 认识的 locale：zh 一律 zh_CN，其余 en_US。 */
export function normalizeLocale(locale) {
  const raw = typeof locale === "string" ? locale : systemLocale();
  return raw.toLowerCase().split(/[-_]/)[0] === "zh" ? "zh_CN" : "en_US";
}

/** 当前平台的默认 locale。 */
export function defaultLocale() {
  return normalizeLocale(systemLocale());
}

/** 本地操作系统到 DeepSeek 客户端平台头：桌面三平台各有前缀，其他算 web。 */
export function platformFor(platform = process.platform) {
  if (platform === "win32") return "desktop-win";
  if (platform === "darwin") return "desktop-mac";
  if (platform === "linux") return "desktop-linux";
  return "web";
}

/** 构建期由 build.mjs 注入 manifest.version；直接跑源码或测试时还没有注入，退回 0.0.0。 */
export function appVersion() {
  return typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
}

/** 账号 token 推理请求的身份头：只要平台与版本。 */
export function clientIdentityHeaders({ version, platform = process.platform } = {}) {
  return {
    "x-client-platform": platformFor(platform),
    "x-client-version": version || appVersion(),
  };
}

/** 平台请求的身份头：bundle-id 按 DSH 故意留空，时区偏移是本地时间减 UTC 的秒数（UTC+8 = 28800）。 */
export function platformClientHeaders({
  version,
  platform = process.platform,
  locale = defaultLocale(),
  timezoneOffsetSeconds = -new Date().getTimezoneOffset() * 60,
} = {}) {
  return {
    "x-client-bundle-id": "",
    "x-client-platform": platformFor(platform),
    "x-client-version": version || appVersion(),
    "x-client-locale": normalizeLocale(locale),
    "x-client-timezone-offset": String(timezoneOffsetSeconds),
  };
}
