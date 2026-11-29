import { DomainError } from "./errors";
import type { LedgerStore } from "./store";

const encoder = new TextEncoder();
export async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function secretMatches(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all(
    [a, b].map((text) => crypto.subtle.digest("SHA-256", encoder.encode(text))),
  );
  return crypto.subtle.timingSafeEqual(first, second);
}
function cookie(request: Request): string {
  return /(?:^|;\s*)paper_session=([^;]*)/.exec(request.headers.get("Cookie") || "")?.[1] ?? "";
}
export class LedgerAuth {
  constructor(
    private store: LedgerStore,
    private password: string,
  ) {}
  get configured(): boolean {
    return Array.from(this.password).length >= 12;
  }
  async valid(request: Request): Promise<boolean> {
    const token = cookie(request);
    if (!token) return false;
    const key = await digest(token);
    return this.store.snapshot(
      (c) =>
        c.all("SELECT 1 FROM runtime_sessions WHERE token=? AND expires>?", key, Date.now() / 1000).length ===
        1,
    );
  }
  async login(request: Request, password: string): Promise<Response> {
    if (!this.configured)
      throw new DomainError("password_not_configured", "请在服务端配置至少 12 字符的 PAPER_PASSWORD", 503);
    const [host, correct] = await Promise.all([
      digest(request.headers.get("CF-Connecting-IP") || "unknown"),
      secretMatches(password, this.password),
    ]);
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
    const tokenHash = await digest(token);
    const result = this.store.atomic((c) => {
      const now = Date.now() / 1000;
      c.run("DELETE FROM runtime_attempts WHERE at<=?", now - 300);
      c.run("DELETE FROM runtime_sessions WHERE expires<=?", now);
      if (c.all("SELECT 1 FROM runtime_attempts WHERE host=? LIMIT 1 OFFSET 9", host).length)
        return "limited";
      if (!correct) {
        c.run("INSERT INTO runtime_attempts VALUES(?,?)", host, now);
        return "invalid";
      }
      c.run("DELETE FROM runtime_attempts WHERE host=?", host);
      c.run("INSERT INTO runtime_sessions VALUES(?,?)", tokenHash, now + 43200);
      return "ok";
    });
    if (result === "limited")
      throw new DomainError("login_rate_limited", "登录尝试过多，请五分钟后重试", 429);
    if (result === "invalid") throw new DomainError("invalid_password", "密码不正确", 401);
    return Response.json(
      { authenticated: true, configured: true },
      {
        headers: {
          "Set-Cookie": `paper_session=${token}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`,
        },
      },
    );
  }
  async logout(request: Request): Promise<Response> {
    const token = await digest(cookie(request));
    this.store.atomic((c) => c.run("DELETE FROM runtime_sessions WHERE token=?", token));
    return Response.json(
      { ok: true },
      { headers: { "Set-Cookie": "paper_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" } },
    );
  }
}
