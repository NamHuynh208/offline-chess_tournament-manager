// Bản demo công khai dưới /demo: cùng mã nguồn, tiến trình riêng, dữ liệu bịa trong file SQLite tạm.
//   node scripts/demo/server.mjs build   -> build vào .next-demo
//   node scripts/demo/server.mjs         -> chạy ở 127.0.0.1:${DEMO_PORT:-3006}
// Khách tự đăng nhập. Ai chưa sửa gì thì đọc chung bản mẫu; thao tác ghi đầu tiên tạo bản sao SQLite riêng cho khách đó.
import { spawnSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = resolve(fileURLToPath(import.meta.url), "../../..");
const PORT = Number(process.env.DEMO_PORT ?? 3006);
const dataDir = join(root, ".demo-data", String(PORT)); // xóa và tạo lại mỗi lần khởi động
const dbUrl = (file) => `file:${file.replaceAll("\\", "/")}`;
const emptyDb = join(dataDir, "empty.db");
// Ghi đè trước khi Next/Prisma đọc .env: demo không bao giờ cầm DB hay secret của bản thật.
Object.assign(process.env, { DEMO: "1", NODE_ENV: "production", DATABASE_URL: dbUrl(emptyDb), SESSION_SECRET: randomBytes(48).toString("hex"), NEXT_TELEMETRY_DISABLED: "1", CHECKPOINT_DISABLE: "1" });
process.chdir(root);

if (process.argv[2] === "build") process.exit(spawnSync(process.execPath, [require.resolve("next/dist/bin/next"), "build"], { stdio: "inherit" }).status ?? 1);

const { PrismaClient } = require("@prisma/client");
const { sealData } = require("iron-session");
const next = require("next");
const { DEMO_USER, seed } = await import("./seed.mjs");

const MAX_VISITORS = Number(process.env.DEMO_MAX_VISITORS ?? 30); // mỗi khách có sửa dữ liệu giữ một kết nối Prisma
const IDLE = 2 * 3600e3, MAX_AGE = 24 * 3600e3;
const MAX_DB = 4 * 2 ** 20, MAX_BODY = 64 * 2 ** 10;
const TEMPLATE_AGE = 3 * 3600e3; // tạo lại bản mẫu để ngày giờ luôn sát hiện tại
const BUSY = "Bản demo đang có nhiều người dùng, vui lòng thử lại sau ít phút.";

const connect = (file) => new PrismaClient({ datasourceUrl: `${dbUrl(file)}?connection_limit=1` });
/** Yêu cầu đang chạy có thể còn dùng kết nối cũ, nên đợi một lúc mới xóa */
const discard = ({ db, file }) => setTimeout(async () => { await db.$disconnect().catch(() => {}); rmSync(file, { force: true, maxRetries: 3 }); }, 30e3).unref();

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });
const migrated = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), "migrate", "deploy"], { encoding: "utf8" });
if (migrated.status !== 0) throw new Error(`Không tạo được DB demo:\n${migrated.stdout}${migrated.stderr}`);

let fileNo = 0;
let template = null;
async function buildTemplate() {
  const file = join(dataDir, `template-${++fileNo}.db`);
  copyFileSync(emptyDb, file);
  const db = connect(file);
  await seed(db);
  return { db, file };
}
function getTemplate() {
  if (!template || Date.now() - template.at > TEMPLATE_AGE) {
    const old = template;
    const current = { at: Date.now(), ready: buildTemplate() };
    template = current;
    current.ready.then(() => old?.ready.then(discard, () => {}), () => { if (template === current) template = null; });
  }
  return template.ready;
}

const visitors = new Map(); // id -> { ready, file, createdAt, usedAt }
function drop(id) {
  const v = visitors.get(id);
  visitors.delete(id);
  v?.ready.then(discard, () => {});
}
/** DB cho yêu cầu này; null khi đã đủ khách và ai cũng đang dùng */
async function databaseFor(id, writes) {
  let v = visitors.get(id);
  if (!v) {
    if (!writes) return getTemplate();
    if (visitors.size >= MAX_VISITORS) {
      const [oldest, o] = [...visitors].reduce((a, b) => (b[1].usedAt < a[1].usedAt ? b : a));
      if (Date.now() - o.usedAt < 60e3) return null;
      drop(oldest);
    }
    const file = join(dataDir, `visitor-${++fileNo}.db`);
    // bản mẫu chỉ được đọc sau khi seed xong nên chép thẳng file là đủ
    const ready = getTemplate().then((t) => { copyFileSync(t.file, file); return { db: connect(file), file }; });
    v = { ready, createdAt: Date.now() };
    visitors.set(id, v);
    ready.catch(() => visitors.delete(id));
  }
  v.usedAt = Date.now();
  return v.ready;
}
setInterval(() => {
  for (const [id, v] of visitors) if (Date.now() - v.usedAt > IDLE || Date.now() - v.createdAt > MAX_AGE) drop(id);
}, 60e3).unref();

// src/lib/db.ts dùng globalThis.prisma nếu có: trỏ nó tới DB của khách đang gọi, mã ứng dụng không cần biết về demo.
const visitorDb = new AsyncLocalStorage();
globalThis.prisma = new Proxy({}, {
  get(_, key) {
    const db = visitorDb.getStore();
    if (!db) return undefined;
    const value = db[key];
    return typeof value === "function" ? value.bind(db) : value;
  },
});

// Chỉ các thao tác ghi này tới được ứng dụng; tệp tải lên, tài khoản và mọi thứ khác bị từ chối.
const WRITES = [["POST", /^\/demo\/api\/matches\/[\w-]+\/actions$/], ["POST", /^\/demo\/api\/tournaments$/], ["PATCH", /^\/demo\/api\/tournaments\/[\w-]+$/], ["DELETE", /^\/demo\/api\/tournaments\/[\w-]+$/]];
const refusal = (path) =>
  /\/import\//.test(path) ? "Bản demo không nhận tệp tải lên. Hãy thử nhập kết quả ở giải đang diễn ra." : /\/users(\/|$)/.test(path) ? "Bản demo không cho tạo hay sửa tài khoản." : "Bản demo không hỗ trợ thao tác này.";

const session = await sealData({ userId: DEMO_USER.id, sessionVersion: DEMO_USER.sessionVersion }, { password: process.env.SESSION_SECRET, ttl: 0 });
await getTemplate();
const app = next({ dev: false, dir: root, hostname: "127.0.0.1", port: PORT });
const handle = app.getRequestHandler();
await app.prepare();

async function serve(req, res) {
  const path = req.url.split("?")[0];
  const json = (status, body) => { req.resume(); res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body)); };
  const redirect = (to) => { req.resume(); res.writeHead(303, { Location: to }).end(); };

  // Cùng tên miền với bản thật nên giới hạn mọi kết nối vào /demo/: kể cả khi sót đường dẫn, trang demo không gọi được /api thật.
  const host = /^[\w.-]+(:\d+)?$/.test(req.headers.host ?? "") ? req.headers.host : "invalid.example";
  const own = `${host}/demo ${host}/demo/`;
  res.setHeader("Content-Security-Policy", `default-src 'none'; script-src ${own} 'unsafe-inline'; style-src ${own} 'unsafe-inline'; img-src ${own} https: data:; font-src ${own}; connect-src ${own}; form-action ${own}; base-uri 'none'; frame-ancestors 'none'`);

  let id = /(?:^|;\s*)uscc_demo=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
  if (!id) {
    id = randomBytes(16).toString("hex");
    res.setHeader("Set-Cookie", `uscc_demo=${id}; Path=/demo; HttpOnly; SameSite=Lax; Max-Age=86400${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`);
  }

  const writes = !["GET", "HEAD"].includes(req.method);
  if (writes) {
    if (req.method === "POST" && path === "/demo/reset") { drop(id); return redirect("/demo"); }
    // Không đọc nội dung: gõ gì ở trang đăng nhập cũng vào được, và không giữ lại gì.
    if (req.method === "POST" && /^\/demo\/api\/auth\/(login|logout)$/.test(path)) return json(200, { ok: true });
    if (!WRITES.some(([method, pattern]) => method === req.method && pattern.test(path))) return json(403, { error: refusal(path) });
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > MAX_BODY) return json(413, { error: "Nội dung gửi lên quá lớn cho bản demo." });
  }
  const target = await databaseFor(id, writes);
  if (!target) return json(403, { error: BUSY });
  if (writes && statSync(target.file).size > MAX_DB) return json(403, { error: "Bản demo của bạn đã đầy. Bấm “Làm lại từ đầu” để tiếp tục." });
  // Bỏ mọi cookie của trình duyệt (có thể có phiên bản thật) và gắn phiên khách.
  req.headers.cookie = `uscc_demo_session=${session}`;
  await visitorDb.run(target.db, () => handle(req, res));
}

http
  .createServer((req, res) => {
    serve(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Bản demo gặp lỗi, vui lòng tải lại trang." }));
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`Demo: http://127.0.0.1:${PORT}/demo`));
