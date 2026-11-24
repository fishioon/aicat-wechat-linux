import { accountID, WeboxError } from "./webox";

const messages: Record<string, string> = {
  WEBOX_UNREACHABLE: "无法连接 Webox，请检查地址和容器状态",
  WEBOX_UNAUTHORIZED: "Webox Token 无效，请检查后重试",
  WECHAT_SESSION_UNAVAILABLE: "微信未登录，请先在 Webox 的 noVNC 页面登录",
  WEBOX_REQUEST_FAILED: "Webox 未返回当前微信账号",
};

try {
  const previous = await Bun.stdin.json();
  const baseUrl = typeof previous?.baseUrl === "string" ? previous.baseUrl.trim() : "";
  const token = typeof previous?.token === "string" ? previous.token.trim() : "";
  if (!baseUrl || !token) throw Error("请先填写并保存 Webox 地址和 Token");
  const accountId = await accountID({ baseUrl, token }, AbortSignal.timeout(30000));
  process.stdout.write(JSON.stringify({ values: { accountId } }) + "\n");
} catch (error) {
  const code = error instanceof Error ? error.message : "";
  process.stdout.write(JSON.stringify({ error: messages[code] || (error instanceof WeboxError ? "Webox 准备失败" : code || "Webox 准备失败") }) + "\n");
  process.exitCode = 1;
}
