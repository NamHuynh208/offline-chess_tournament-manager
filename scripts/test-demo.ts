// Chạy bản demo đã build (npm run test:demo) và kiểm tra nó tách hẳn khỏi bản thật.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { ClientMatch } from "../src/lib/matches";
import { confirmers, readyToPublish } from "../src/lib/match-state";
import nextConfig from "../next.config";

const PORT = 3117;
const base = `http://127.0.0.1:${PORT}`;

/** Một khách = một cookie uscc_demo; gửi kèm cookie phiên của bản thật để chắc chắn nó bị bỏ qua */
function visitor() {
  let cookie = "";
  return async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const form = init.body instanceof FormData;
    const r = await fetch(base + path, {
      redirect: "manual", method: init.method,
      headers: { cookie: `uscc_session=cookie-ban-that; ${cookie}`, ...(init.body && !form ? { "content-type": "application/json" } : {}) },
      body: form ? (init.body as FormData) : init.body ? JSON.stringify(init.body) : undefined,
    });
    for (const c of r.headers.getSetCookie()) {
      assert.match(c, /^uscc_demo=[0-9a-f]{32}; Path=\/demo; HttpOnly/, "Demo chỉ được đặt cookie của riêng nó");
      cookie = c.split(";")[0];
    }
    return r;
  };
}
type Live = { rounds: { number: number; matches: ClientMatch[] }[]; standings: { rows: unknown[] } | null };

async function main() {
  assert.equal(nextConfig.basePath, "", "Không có DEMO=1 thì bản thật giữ nguyên đường dẫn");
  assert.equal(nextConfig.distDir, ".next");
  const nginx = readFileSync("nginx-giaidau.conf", "utf8");
  const location = new RegExp(/location ~ (\S+) \{[^}]*proxy_pass http:\/\/127\.0\.0\.1:3006;/.exec(nginx)![1]);
  assert.ok(location.test("/demo") && location.test("/demo/api/users"));
  for (const p of ["/demoX", "/demo-x", "/api/demo/", "/"]) assert.ok(!location.test(p), p);

  const server = spawn(process.execPath, ["scripts/demo/server.mjs"], { env: { ...process.env, DEMO_PORT: String(PORT), DATABASE_URL: "file:/khong-duoc-dung.db" }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => { server.stdout.on("data", (b) => String(b).includes("Demo:") && resolve()); server.once("exit", (code) => reject(new Error(`Server demo dừng (${code})`))); });
    const a = visitor(), b = visitor();

    const home = await a("/demo");
    assert.equal(home.headers.get("location"), "/demo/technical");
    for (const path of ["/demo/technical", "/demo/record", "/demo/technical/users", "/demo/projector/demo-live", "/demo/login"]) {
      const r = await a(path), html = await r.text();
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get("content-security-policy") ?? "", new RegExp(`connect-src 127\\.0\\.0\\.1:${PORT}/demo 127\\.0\\.0\\.1:${PORT}/demo/;`));
      assert.match(html, /Làm lại từ đầu/);
      for (const [, link] of html.matchAll(/ (?:href|src|action)="(\/[^"]*)"/g)) assert.match(link, /^\/demo(\/|$)/, `${path} trỏ ra ngoài demo: ${link}`);
    }
    assert.equal((await a("/api/tournaments")).status, 404);

    const live = async (as: typeof a, id = "demo-live") => (await (await as(`/demo/api/tournaments/${id}/live`)).json()) as Live;
    const data = await live(a);
    assert.equal(data.rounds.length, 4);
    const all = [...data.rounds, ...(await live(a, "demo-done")).rounds].flatMap((r) => r.matches);
    for (const m of all) {
      assert.equal(m.status === "PENDING_RESULT", m.result === null, m.id);
      assert.equal(m.result === "BYE", m.black === null, m.id);
      if (m.status === "AWAITING_CONFIRMATION") assert.ok(!readyToPublish(m), `${m.id} đủ xác nhận thì phải chính thức`);
      if (m.status === "OFFICIAL" && m.black) assert.ok(confirmers(m.result).every((s) => (s === "WHITE" ? m.whiteConfirmedAt : m.blackConfirmedAt)), m.id);
    }
    for (const s of ["PENDING_RESULT", "AWAITING_CONFIRMATION", "DISPUTED", "OFFICIAL", "REOPENED"]) assert.ok(data.rounds[3].matches.some((m) => m.status === s), s);

    // khách A nhập và xác nhận; khách B không thấy; làm lại thì mất
    const board = (d: Live) => d.rounds[3].matches[0];
    const act = (as: typeof a, action: unknown, expectedVersion: number) => as(`/demo/api/matches/${board(data).id}/actions`, { method: "POST", body: { action, expectedVersion } });
    const [first, second] = await Promise.all([act(a, { type: "ENTER_RESULT", result: "WHITE_WIN" }, 0), a("/demo/api/tournaments", { method: "POST", body: { name: "Giải của khách A", totalRounds: 5 } })]);
    assert.equal(first.status, 200); assert.equal(second.status, 201);
    assert.equal((await act(a, { type: "CONFIRM", side: "BLACK" }, 1)).status, 200);
    assert.equal(board(await live(a)).status, "OFFICIAL");
    assert.equal(board(await live(b)).status, "PENDING_RESULT");
    assert.equal(((await (await b("/demo/api/tournaments")).json()) as unknown[]).length, 3);
    assert.match(await (await a("/demo/api/tournaments/demo-live/rounds/4/export-xml")).text(), /<Result Round="4"/);
    assert.equal((await a("/demo/reset", { method: "POST" })).status, 303);
    assert.equal(board(await live(a)).status, "PENDING_RESULT");

    const upload = new FormData(); upload.set("file", new Blob(["x"]), "x.xls");
    for (const [method, path, body] of [["POST", "/api/tournaments/demo-soon/import/pairing", upload], ["POST", "/api/users", { username: "moi" }], ["PATCH", "/api/users/demo-user", {}], ["POST", "/technical", {}], ["PUT", "/api/tournaments/demo-live", {}]] as const) {
      const r = await a(`/demo${path}`, { method, body });
      assert.equal(r.status, 403, path);
      assert.match(((await r.json()) as { error: string }).error, /^Bản demo/);
    }
    assert.equal((await a("/demo/api/tournaments", { method: "POST", body: { name: "x".repeat(70_000), totalRounds: 1 } })).status, 413);
    for (const path of ["login", "logout"]) assert.equal((await a(`/demo/api/auth/${path}`, { method: "POST", body: {} })).status, 200);
    console.log("✔ Demo: đường dẫn /demo, CSP, cookie riêng, dữ liệu mẫu hợp lệ, mỗi khách một bản, chặn tải tệp và tài khoản — PASS");
  } finally { server.removeAllListeners("exit"); server.kill(); }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
