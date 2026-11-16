import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { PrismaClient, type ResultType } from "@prisma/client";
import { mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as XLSX from "xlsx";
import { XMLParser } from "fast-xml-parser";
import { RESULT_FROM_CODE, SM_CODE } from "../../src/lib/results";
import type { ClientMatch } from "../../src/lib/matches";
import { confirmers } from "../../src/lib/match-state";
import { planPairing, planPlayers, ImportConflict } from "../../src/lib/imports";
import { prisma } from "../../src/lib/db";
import { parsePairingSheet, parsePlayersXml } from "../../src/lib/swiss-manager";
import bcrypt from "bcryptjs";

if (!process.env.TEST_DATABASE_URL?.includes("uscc-acceptance-") || !process.env.TEST_BASE_URL || !process.env.TEST_PASSWORD) {
  throw new Error("Chạy npm run test:acceptance để dùng DB/server tạm an toàn");
}
const db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
const sample = (name: string) => readFileSync(`samples/${name}`);
const pairingFile = sample("Kết quả bốc thăm xuất ra.xls");
const playersFile = sample("Nhập_danh_sách_ban_đầu(không cần quan tâm).xml");
const resultsFile = sample("Kết_quả_sau_khi_đấu_nhập_vào_SM.xml");
const source = XLSX.read(pairingFile);
// Oracle độc lập: đọc trực tiếp từng ô file mẫu, không dùng parser đang được kiểm tra.
const sourceRows = XLSX.utils.sheet_to_json<unknown[]>(source.Sheets[source.SheetNames[0]], { header: 1, defval: "" }).slice(5, 45);
const resultRows = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", parseAttributeValue: false, isArray: (n) => n === "Result" }).parse(resultsFile.toString("utf8")).Results.Result as Record<string, string>[];
const sheet = (rows: unknown[][]) => {
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Bốc thăm");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
};
const header = ["Bàn", "STT", "White", "Điểm", "KQ", "Điểm", "Black", "STT"];
const test = base.extend<{ admin: APIRequestContext; tech: APIRequestContext; recorder: APIRequestContext; tid: string }>({
  admin: async ({ playwright }, provide) => {
    const api = await playwright.request.newContext({ baseURL: process.env.TEST_BASE_URL });
    expect((await api.post("/api/auth/login", { data: { username: "test-admin", password: process.env.TEST_PASSWORD } })).ok()).toBeTruthy();
    await provide(api); await api.dispose();
  },
  tech: async ({ playwright }, provide) => {
    const api = await playwright.request.newContext({ baseURL: process.env.TEST_BASE_URL });
    expect((await api.post("/api/auth/login", { data: { username: "test-tech", password: process.env.TEST_PASSWORD } })).ok()).toBeTruthy();
    await provide(api); await api.dispose();
  },
  recorder: async ({ playwright }, provide) => {
    const api = await playwright.request.newContext({ baseURL: process.env.TEST_BASE_URL });
    expect((await api.post("/api/auth/login", { data: { username: "test-record", password: process.env.TEST_PASSWORD } })).ok()).toBeTruthy();
    await provide(api); await api.dispose();
  },
  tid: async ({ tech }, provide) => {
    const r = await tech.post("/api/tournaments", { data: { name: `Nghiệm thu ${randomUUID()}`, totalRounds: 9 } });
    expect(r.status()).toBe(201);
    const { id } = await r.json();
    await upload(tech, id, "players", playersFile, "commit", "players.xml");
    await upload(tech, id, "pairing", pairingFile, "commit");
    await provide(id);
    // Không dọn dữ liệu ở đây: toàn bộ DB tạm bị xóa khi runner kết thúc, giữ log khi test đang chạy.
  },
});
test.afterAll(async () => { await db.$disconnect(); await prisma.$disconnect(); });

async function upload(api: APIRequestContext, tid: string, kind: string, buffer: Buffer, mode = "preview", name = "pairing.xls", extra: Record<string, string> = {}, status = mode === "commit" ? 201 : 200) {
  // Fixture gốc hiện là Ván 1; giữ dataset các bài test ở vòng 2 bằng override API.
  if (kind === "pairing" && buffer.equals(pairingFile) && !extra.round) extra = { ...extra, round: "2" };
  if (mode === "commit" && !Object.hasOwn(extra, "previewToken")) {
    const preview = await upload(api, tid, kind, buffer, "preview", name, extra);
    extra = { ...extra, previewToken: preview.previewToken };
  }
  const r = await api.post(`/api/tournaments/${tid}/import/${kind}`, { multipart: { file: { name, mimeType: "application/octet-stream", buffer }, mode, ...extra } });
  expect(r.status(), await r.text()).toBe(status); return r.json();
}
async function matches(api: APIRequestContext, tid: string, round = 2): Promise<ClientMatch[]> {
  const r = await api.get(`/api/tournaments/${tid}/rounds/${round}/matches`); expect(r.ok()).toBeTruthy(); return (await r.json()).matches;
}
async function action(api: APIRequestContext, m: ClientMatch, a: object, status = 200) {
  const r = await api.post(`/api/matches/${m.id}/actions`, { data: { action: a, expectedVersion: m.resultVersion, expectedUpdatedAt: m.updatedAt } });
  expect(r.status(), await r.text()).toBe(status); return (await r.json()).match as ClientMatch;
}
async function official(api: APIRequestContext, m: ClientMatch, result: ResultType = "WHITE_WIN") {
  m = await action(api, m, { type: "ENTER_RESULT", result });
  for (const side of confirmers(result)) m = await action(api, m, { type: "CONFIRM", side });
  return m;
}
async function loginPage(page: Page, api: APIRequestContext, path: string) {
  await page.context().addCookies((await api.storageState()).cookies); await page.goto(path);
}
async function openSetup(page: Page) {
  await page.getByRole("button", { name: "Thiết lập & bốc thăm", exact: true }).click();
}

test("00 — DB trống: tạo giải đầu tiên/thứ hai, tự chọn giải mới, chuyển giải TTKT và trọng tài ghi", async ({ page, tech, recorder }) => {
  expect(await db.tournament.count()).toBe(0); // runner tạo DB test sạch; không xóa dữ liệu của test khác
  await loginPage(page, tech, "/technical");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(245, 245, 247)");
  await expect(page.locator("header")).toHaveCSS("border-bottom-width", "0px");
  await expect(page.locator("header")).toHaveCSS("box-shadow", "rgba(0, 0, 0, 0.04) 0px 1px 2px 0px");
  await expect(page.getByRole("button", { name: "Tạo giải đấu đầu tiên", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Tạo giải mới", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Tạo giải đấu mới", exact: true });
  await expect(dialog).toHaveCSS("border-top-width", "0px");
  await expect(dialog).toHaveCSS("box-shadow", "rgba(0, 0, 0, 0.04) 0px 2px 12px 0px");
  const colorPicker = dialog.getByLabel("Màu sắc nhận diện", { exact: true });
  await expect(colorPicker).toHaveCSS("border-color", "rgb(229, 229, 234)");
  await colorPicker.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(colorPicker).toHaveCSS("outline-style", "solid");
  await expect(colorPicker).toHaveCSS("outline-color", "rgb(0, 102, 204)");
  await expect(colorPicker).toHaveCSS("border-color", "rgb(14, 165, 233)");
  await expect(colorPicker).toHaveCSS("box-shadow", "rgba(14, 165, 233, 0.15) 0px 0px 0px 3px");
  await dialog.getByRole("textbox", { name: "Tên giải", exact: true }).fill("USCC Open");
  await dialog.getByLabel(/Bắt đầu/).fill("2020-01-01T08:00");
  await dialog.getByLabel("Địa điểm", { exact: true }).fill("CLB USCC");
  await dialog.getByLabel("Số vòng", { exact: true }).fill("9");
  await dialog.getByLabel("Đơn vị tổ chức", { exact: true }).fill("USCC");
  await dialog.getByRole("textbox", { name: "URL logo", exact: true }).fill("/favicon.ico");
  await dialog.getByLabel("Màu sắc nhận diện", { exact: true }).fill("#a855f7");
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tournaments") && r.request().method() === "POST" && r.status() === 201);
  await dialog.getByRole("button", { name: "Tạo giải đấu", exact: true }).click();
  const first = await (await created).json();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Giải đấu" })).toHaveValue(first.id);
  await expect(page.getByRole("heading", { name: "Nhập bốc thăm", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "USCC Open", exact: true })).toBeVisible();
  for (const card of await page.locator("section.app-card:visible").all()) {
    await expect(card).toHaveCSS("border-top-width", "0px");
    await expect(card).toHaveCSS("background-color", "rgb(255, 255, 255)");
  }
  await expect(page.locator("header p")).toHaveText("TTKT kiểm thử");
  const controls = page.getByRole("group", { name: "Quản lý giải đấu", exact: true });
  const boxes = await controls.locator("select, button").evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { height: r.height, bottom: r.bottom }; }));
  expect(boxes).toHaveLength(4);
  for (const box of boxes) { expect(box.height).toBe(44); expect(Math.abs(box.bottom - boxes[0].bottom)).toBeLessThanOrEqual(1); }
  for (const width of [1920, 390]) {
    await page.setViewportSize({ width, height: 1080 });
    expect(await page.locator("header").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (const icon of await page.locator("header button svg, header a svg").all()) {
      const iconBox = await icon.boundingBox(); const parentBox = await icon.locator("..").boundingBox();
      expect(iconBox!.width).toBe(18); expect(iconBox!.height).toBe(18);
      expect(Math.abs(iconBox!.y + iconBox!.height / 2 - parentBox!.y - parentBox!.height / 2)).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.getByRole("button", { name: "+ Tạo giải mới", exact: true }).click();
  await dialog.getByRole("textbox", { name: "Tên giải", exact: true }).fill("USCC U12");
  const createdSecond = page.waitForResponse((r) => r.url().endsWith("/api/tournaments") && r.request().method() === "POST" && r.status() === 201);
  await dialog.getByRole("button", { name: "Tạo giải đấu", exact: true }).click();
  const second = await (await createdSecond).json();
  await expect(page.getByRole("combobox", { name: "Giải đấu" })).toHaveValue(second.id);
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(first.id);
  await expect(page.getByRole("textbox", { name: "Tên giải", exact: true })).toHaveValue("USCC Open");
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(second.id);
  await expect(page.getByRole("textbox", { name: "Tên giải", exact: true })).toHaveValue("USCC U12");
  await page.reload(); await expect(page.getByRole("combobox", { name: "Giải đấu" }).locator("option")).toHaveCount(2);
  await upload(tech, first.id, "pairing", pairingFile, "commit");
  // Một giải tạo mới hơn nhưng chưa bắt đầu không được thay giải hiện đang diễn ra.
  const future = await tech.post("/api/tournaments", { data: { name: "Giải tương lai", totalRounds: 7, startDate: "2099-01-01T00:00:00Z" } }); expect(future.status()).toBe(201);
  await loginPage(page, recorder, "/record");
  await expect(page.getByRole("combobox", { name: "Giải đấu" })).toHaveValue(second.id);
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(first.id);
  await expect(page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) })).toBeVisible();
  const matchCard = page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) });
  await expect(matchCard).toHaveCSS("border-top-width", "0px");
  await expect(matchCard).toHaveCSS("box-shadow", "rgba(0, 0, 0, 0.04) 0px 2px 12px 0px");
  await expect(page.locator("header")).toHaveCSS("border-bottom-width", "0px");
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(second.id);
  await expect(page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) })).toHaveCount(0);
  await expect(page.getByText("Chưa có vòng đấu nào được nhập.", { exact: true })).toBeVisible();
  expect((await recorder.post("/api/tournaments", { data: { name: "Không có quyền", totalRounds: 7 } })).status()).toBe(403);
  expect((await recorder.delete(`/api/tournaments/${first.id}`, { data: { confirmName: first.name } })).status()).toBe(403);
  expect((await tech.delete(`/api/tournaments/${first.id}`)).status()).toBe(400);
  expect((await tech.delete(`/api/tournaments/${first.id}`, { data: { confirmName: "sai tên" } })).status()).toBe(409);
  const m = await official(recorder, (await matches(recorder, first.id))[0]);
  const oldLog = await db.auditLog.findFirstOrThrow({ where: { matchId: m.id } });
  const changed = sourceRows.map((r) => [...r]);
  [changed[0][1], changed[1][1]] = [changed[1][1], changed[0][1]];
  [changed[0][2], changed[1][2]] = [changed[1][2], changed[0][2]];
  await upload(tech, first.id, "pairing", sheet([["Ván 2"], header, ...changed]), "commit", "changed.xlsx", { confirmOverwrite: "true" });
  expect((await db.auditLog.findUniqueOrThrow({ where: { id: oldLog.id } })).matchId).toBeNull();
  const beforeUsers = await db.user.count();
  await loginPage(page, tech, "/technical");
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(first.id);
  await page.getByRole("button", { name: "Cấu hình / Sửa giải", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Tên giải", exact: true })).toBeFocused();
  const rounds = await db.round.findMany({ where: { tournamentId: first.id }, select: { id: true } });
  const matchIds = (await db.match.findMany({ where: { roundId: { in: rounds.map((r) => r.id) } }, select: { id: true } })).map((m) => m.id);
  await page.getByRole("button", { name: "Xoá giải đấu", exact: true }).click();
  const deletion = page.getByRole("dialog", { name: "Xác nhận xoá giải đấu", exact: true });
  await expect(deletion.getByRole("button", { name: "Xác nhận xoá vĩnh viễn", exact: true })).toBeDisabled();
  await deletion.getByRole("button", { name: "Hủy", exact: true }).click();
  expect(await db.tournament.count({ where: { id: first.id } })).toBe(1);
  for (const t of [first, await future.json(), second]) {
    await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(t.id);
    await page.getByRole("button", { name: "Xoá giải đấu", exact: true }).click();
    await deletion.getByLabel("Nhập đúng tên giải để xác nhận", { exact: true }).fill(t.name);
    await deletion.getByRole("button", { name: "Xác nhận xoá vĩnh viễn", exact: true }).click();
    await expect(deletion).toHaveCount(0);
    expect(await db.tournament.count({ where: { id: t.id } })).toBe(0);
    if (t.id === first.id) {
      expect(await db.round.count({ where: { tournamentId: first.id } })).toBe(0);
      expect(await db.player.count({ where: { tournamentId: first.id } })).toBe(0);
      expect(await db.match.count({ where: { id: { in: matchIds } } })).toBe(0);
      expect(await db.importLog.count({ where: { tournamentId: first.id } })).toBe(0);
      expect(await db.auditLog.count({ where: { tournamentId: first.id } })).toBe(0);
      expect(await db.tournament.count({ where: { id: second.id } })).toBe(1);
      await expect(page.getByRole("combobox", { name: "Giải đấu" })).not.toHaveValue(first.id);
    }
  }
  expect(await db.user.count()).toBe(beforeUsers);
  await expect(page.getByRole("button", { name: "Tạo giải đấu đầu tiên", exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByRole("button", { name: "Tạo giải đấu đầu tiên", exact: true })).toBeVisible();
});

test("01 — Nhập XLS thật: preview không ghi DB, báo lỗi dòng/cột, chặn ghi đè chưa xác nhận", async ({ tech, tid }) => {
  const r = await tech.post("/api/tournaments", { data: { name: "Preview riêng", totalRounds: 9 } });
  const emptyId = (await r.json()).id;
  const preview = await upload(tech, emptyId, "pairing", pairingFile);
  expect(preview.canCommit).toBe(true); expect(preview.rows).toHaveLength(40); expect(preview.warnings.length).toBeGreaterThan(0);
  expect(await db.round.count({ where: { tournamentId: emptyId } })).toBe(0);
  const bad = sheet([["Ván 2"], header, [1, 1, "A", 0, "", 0, "B", 2], [1, "x", "C", 0, "", 0, "D", 2]]);
  const errors = await upload(tech, emptyId, "pairing", bad, "preview", "invalid.xlsx");
  expect(errors.canCommit).toBe(false); expect(errors.errors.some((e: { row: number; column: string }) => e.row === 4 && !!e.column)).toBe(true);
  await upload(tech, emptyId, "pairing", bad, "commit", "invalid.xlsx", {}, 422);
  expect(await db.round.count({ where: { tournamentId: emptyId } })).toBe(0);
  const changed = sourceRows.map((r) => [...r]);
  [changed[0][1], changed[1][1]] = [changed[1][1], changed[0][1]];
  [changed[0][2], changed[1][2]] = [changed[1][2], changed[0][2]];
  const changedBytes = sheet([["Ván 2"], header, ...changed]);
  const overwrite = await upload(tech, tid, "pairing", changedBytes, "preview", "changed.xlsx");
  expect(overwrite.overwrite).toHaveLength(2);
  await upload(tech, tid, "pairing", changedBytes, "commit", "changed.xlsx", {}, 409);
  expect((await matches(tech, tid))[0].white.fullName).toBe(String(sourceRows[0][2]));
});

test("02 — Tra cứu đủ 40 bàn: đúng quân Trắng/Đen, STT, tên và đối thủ trên API + điện thoại", async ({ page, recorder, tid }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ms = await matches(recorder, tid); expect(ms).toHaveLength(40);
  await loginPage(page, recorder, "/record");
  await expect(page.getByRole("link", { name: "Quay lại giao diện kỹ thuật" })).toHaveCount(0);
  const select = page.getByRole("combobox", { name: "Giải đấu" });
  if (await select.count()) await select.selectOption(tid);
  await page.getByRole("button", { name: "Vòng 2", exact: true }).click();
  for (let i = 0; i < 40; i++) {
    const row = sourceRows[i], m = ms[i];
    expect([m.board, m.white.startNo, m.white.fullName, m.black?.fullName, m.black?.startNo]).toEqual([Number(row[0]), Number(row[1]), String(row[2]), String(row[6]), Number(row[7])]);
    for (const sno of [m.white.startNo!, m.black!.startNo!]) {
      await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill(String(sno));
      const board = page.getByRole("button").filter({ has: page.getByText(`Bàn ${m.board}`, { exact: true }) });
      await expect(board).toContainText(m.white.fullName); await expect(board).toContainText(m.black!.fullName);
      await expect(board).toContainText(`STT ${m.white.startNo}`); await expect(board).toContainText(`STT ${m.black!.startNo}`);
      const dots = board.locator('span[aria-hidden="true"]');
      await expect(dots.nth(0)).toHaveClass(/bg-white/); await expect(dots.nth(1)).toHaveClass(/bg-slate-800/);
    }
    for (const query of [String(m.board), `Bàn ${m.board}`, `ban${m.board}`, `#${m.board}`]) {
      await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill(query);
      const board = page.getByRole("button").filter({ has: page.getByText(`Bàn ${m.board}`, { exact: true }) });
      await expect(board).toBeVisible();
      if (!/^\d+$/.test(query)) await expect(page.locator(".record-match")).toHaveCount(1);
    }
  }
  await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill("nguyen");
  expect(await page.locator(".record-match").count()).toBeGreaterThan(0);
  await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill("Bàn 999");
  await expect(page.getByText("Không có bàn nào phù hợp.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Xóa tìm kiếm và bộ lọc", exact: true }).click();
  await expect(page.locator(".record-match")).toHaveCount(40);
});

test("03 — Nhập đủ mã 1-0, 0-1, 1/2, 0-1F, 1-0F, 0-0F, BYE → AWAITING_CONFIRMATION (0-0F chính thức ngay)", async ({ recorder, tid }) => {
  const ms = await matches(recorder, tid);
  const codes = ["1-0", "0-1", "1/2", "0-1F", "1-0F", "0-0F"];
  for (let i = 0; i < codes.length; i++) {
    const m = await action(recorder, ms[i], { type: "ENTER_RESULT", result: RESULT_FROM_CODE[codes[i]] });
    expect(m.status).toBe(codes[i] === "0-0F" ? "OFFICIAL" : "AWAITING_CONFIRMATION"); expect(SM_CODE[m.result!]).toBe(codes[i]); // 0-0F không còn ai xác nhận nên chính thức ngay
    expect(m.whiteConfirmedAt).toBeNull(); expect(m.blackConfirmedAt).toBeNull();
  }
  // Ván BYE chưa chốt (ví dụ TTKT vừa hủy): chỉ có kỳ thủ Trắng.
  const round = await db.round.findUniqueOrThrow({ where: { tournamentId_number: { tournamentId: tid, number: 2 } } });
  const player = await db.player.create({ data: { tournamentId: tid, fullName: "BYE test", startNo: 81 } });
  const bye = await db.match.create({ data: { roundId: round.id, board: 41, whitePlayerId: player.id } });
  const m = await action(recorder, { ...ms[0], id: bye.id }, { type: "ENTER_RESULT", result: "BYE" });
  expect(m.status).toBe("AWAITING_CONFIRMATION"); expect(m.black).toBeNull(); expect(m.result).toBe("BYE");
  await action(recorder, ms[7], { type: "ENTER_RESULT", result: "BYE" }, 409);
});

test("04 — Kiosk: hòa thì hai kỳ thủ lần lượt xác nhận; thắng/thua chỉ người thua; một bên vắng thì bên có mặt", async ({ page, recorder, tid }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const first = (await matches(recorder, tid))[0];
  await loginPage(page, recorder, "/record");
  const select = page.getByRole("combobox", { name: "Giải đấu" }); if (await select.count()) await select.selectOption(tid);
  await page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) }).click();
  await page.getByRole("button", { name: "½ - ½ Hòa", exact: true }).click();
  await expect(page.getByText("Người xác nhận: kỳ thủ Trắng rồi Đen", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Chuyển cho kỳ thủ xác nhận" }).click();
  await expect(page.getByText("Lượt 1: Kỳ thủ Trắng", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "XÁC NHẬN KẾT QUẢ", exact: true }).click();
  await expect(page.getByText("Đưa máy cho Kỳ thủ Đen", { exact: true })).toBeVisible();
  await expect.poll(async () => (await matches(recorder, tid))[0].whiteConfirmedAt).not.toBeNull();
  let m = (await matches(recorder, tid))[0]; expect(m.status).toBe("AWAITING_CONFIRMATION"); expect(m.blackConfirmedAt).toBeNull();
  await page.getByRole("button", { name: "Tôi là kỳ thủ Đen – Tiếp tục" }).click();
  await page.getByRole("button", { name: "XÁC NHẬN KẾT QUẢ", exact: true }).click();
  await expect.poll(async () => (await matches(recorder, tid))[0].status).toBe("OFFICIAL");
  m = (await matches(recorder, tid))[0]; expect(m.id).toBe(first.id); expect(m.blackConfirmedAt).not.toBeNull();
  await page.getByRole("button", { name: "Trả máy cho trọng tài – Đóng" }).click();

  // 1-0: chỉ người thua (Đen) xác nhận, không có lượt Trắng / màn hình đưa máy
  await page.getByRole("button").filter({ has: page.getByText("Bàn 2", { exact: true }) }).click();
  await page.getByRole("button", { name: "1 - 0 Trắng thắng", exact: true }).click();
  await expect(page.getByText("Người xác nhận: kỳ thủ Đen", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Chuyển cho kỳ thủ xác nhận" }).click();
  await expect(page.getByText("Kỳ thủ Đen", { exact: true })).toBeVisible();
  await expect(page.getByText(/Lượt d/)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toContainText((await matches(recorder, tid))[1].black!.fullName);
  await page.getByRole("button", { name: "XÁC NHẬN KẾT QUẢ", exact: true }).click();
  await expect(page.getByText("Kết quả đã chính thức", { exact: true })).toBeVisible();
  await expect.poll(async () => (await matches(recorder, tid))[1].status).toBe("OFFICIAL");
  m = (await matches(recorder, tid))[1]; expect(m.whiteConfirmedAt).toBeNull(); expect(m.blackConfirmedAt).not.toBeNull();
  await page.getByRole("button", { name: "Trả máy cho trọng tài – Đóng" }).click();

  // API: người thắng / bên vắng không xác nhận thay được; bên có mặt xác nhận là đủ; cả hai vắng phải chờ TTKT
  const ms = await matches(recorder, tid);
  let lost = await action(recorder, ms[2], { type: "ENTER_RESULT", result: "BLACK_WIN" });
  await action(recorder, lost, { type: "CONFIRM", side: "BLACK" }, 409);
  await action(recorder, lost, { type: "DISPUTE", side: "BLACK" }, 409);
  lost = await action(recorder, lost, { type: "CONFIRM", side: "WHITE" }); expect(lost.status).toBe("OFFICIAL");
  let absent = await action(recorder, ms[3], { type: "ENTER_RESULT", result: "WHITE_FORFEIT" }); // Trắng vắng -> Đen xác nhận
  await action(recorder, absent, { type: "CONFIRM", side: "WHITE" }, 409);
  absent = await action(recorder, absent, { type: "CONFIRM", side: "BLACK" }); expect(absent.status).toBe("OFFICIAL");
  // 0-0F qua giao diện: không có kiosk, chính thức ngay khi trọng tài lưu
  await page.getByRole("button").filter({ has: page.getByText("Bàn 5", { exact: true }) }).click();
  await page.getByRole("button", { name: /^0 - 0F/ }).click();
  await expect(page.getByText("Cả hai vắng mặt: không cần kỳ thủ xác nhận, kết quả được ghi nhận ngay", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Lưu kết quả", exact: true }).click();
  await expect(page.getByText("Kết quả đã chính thức. Muốn sửa cần Trọng tài kỹ thuật mở lại.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Tiếp tục cho kỳ thủ xác nhận" })).toHaveCount(0);
  await expect.poll(async () => (await matches(recorder, tid))[4].status).toBe("OFFICIAL");
  const none = (await matches(recorder, tid))[4]; expect(none.result).toBe("DOUBLE_FORFEIT"); expect(none.whiteConfirmedAt).toBeNull(); expect(none.blackConfirmedAt).toBeNull();
});

test("05 — Không đồng ý → DISPUTED, dashboard cần xử lý, không công bố tỷ số", async ({ page, recorder, tech, tid }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let m = (await matches(recorder, tid))[0];
  m = await action(recorder, m, { type: "ENTER_RESULT", result: "DRAW" });
  m = await action(recorder, m, { type: "CONFIRM", side: "WHITE" });
  expect(m.status).toBe("AWAITING_CONFIRMATION");
  await loginPage(page, recorder, "/record");
  const select = page.getByRole("combobox", { name: "Giải đấu" }); if (await select.count()) await select.selectOption(tid);
  await page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) }).click();
  await page.getByRole("button", { name: "Tiếp tục cho kỳ thủ xác nhận" }).click();
  await page.getByRole("button", { name: "Tôi là kỳ thủ Đen – Tiếp tục" }).click();
  await page.getByRole("button", { name: "KHÔNG ĐỒNG Ý", exact: true }).click();
  await page.getByRole("button", { name: "CHẠM LẦN NỮA ĐỂ XÁC NHẬN" }).click();
  await expect.poll(async () => (await matches(recorder, tid))[0].status).toBe("DISPUTED");
  const live = await (await tech.get(`/api/tournaments/${tid}/live?view=projector`)).json();
  expect(live.rounds[0].matches[0].result).toBeNull();
  await page.getByRole("button", { name: "Trả máy cho trọng tài – Đóng" }).click();
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await page.getByRole("button", { name: /^Cần xử lý/ }).click();
  await expect(page.getByRole("article").filter({ hasText: "Bàn 1" })).toContainText("Có bất đồng");
});

test("06 — Projector: chỉ OFFICIAL, <5 giây, giờ đồng bộ/mất mạng, phân trang và chặn khách", async ({ page, tech, recorder, request, tid }, info) => {
  const anonymous = await request.get(`/projector/${tid}`, { maxRedirects: 0 }); expect(anonymous.status()).toBe(307); expect(anonymous.headers().location).toBe("/login");
  expect((await request.get(`/api/tournaments/${tid}/live?view=projector`)).status()).toBe(401);
  expect((await recorder.get(`/api/tournaments/${tid}/live?view=projector`)).status()).toBe(403);
  const noRole = await recorder.get(`/projector/${tid}`, { maxRedirects: 0 }); expect(noRole.headers().location).toBe("/record");
  let [one, two, three] = await matches(recorder, tid);
  one = await official(recorder, one);
  two = await action(recorder, two, { type: "ENTER_RESULT", result: "DRAW" });
  three = await action(recorder, three, { type: "ENTER_RESULT", result: "BLACK_WIN" });
  await action(recorder, three, { type: "DISPUTE", side: "WHITE" });
  await loginPage(page, tech, `/projector/${tid}`);
  await page.getByRole("checkbox", { name: "Tự động lật trang" }).uncheck();
  await expect(page.locator("tbody tr")).toHaveCount(40);
  await page.getByRole("combobox", { name: "Số bàn mỗi trang", exact: true }).selectOption("20");
  await expect(page.locator("table")).toHaveCount(2); await expect(page.locator("tbody tr")).toHaveCount(20);
  const board = (name: string) => page.locator("tbody tr").filter({ hasText: name });
  await expect(board(one.white.fullName)).toContainText("1 - 0");
  await expect(board(two.white.fullName)).toContainText("Chờ chốt"); await expect(board(two.white.fullName).locator("strong")).toHaveCount(0);
  await expect(board(three.white.fullName).locator("strong")).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText(/Đã đồng bộ \(Cập nhật cuối: \d{2}:\d{2}:\d{2}\)/);
  await expect(page.getByText("Điểm hiển thị từ dữ liệu đầu vòng (Tạm tính) - Hệ thống không tự tính bảng xếp hạng", { exact: true })).toBeVisible();
  const dashboard = await page.context().newPage(); await dashboard.goto("/technical"); await dashboard.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await expect(dashboard.getByRole("status")).toContainText("Đã đồng bộ");
  // Ghi ngay sau một lần poll để đo cả thời gian chờ poll tiếp theo, không reload trang.
  await page.waitForResponse((r) => r.url().includes("/live?view=projector") && r.ok());
  const start = performance.now();
  two = await action(recorder, two, { type: "CONFIRM", side: "WHITE" });
  await action(recorder, two, { type: "CONFIRM", side: "BLACK" });
  await expect(board(two.white.fullName)).toContainText("½ - ½", { timeout: 4900 });
  const elapsed = performance.now() - start; expect(elapsed).toBeLessThan(5000);
  await expect(dashboard.getByText("2/40 bàn chính thức · 1 cần xử lý", { exact: true })).toBeVisible();
  await info.attach("projector-latency-ms", { body: String(Math.round(elapsed)), contentType: "text/plain" });
  await dashboard.close();
  await page.getByRole("button", { name: "Trang sau", exact: true }).click(); await expect(page.getByText("Trang 2/2", { exact: true })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(20);
  await expect(page.locator("tbody tr").first().locator("td").first()).toHaveText("21");
  await page.getByRole("combobox", { name: "Số giây chuyển trang" }).selectOption("5");
  await page.getByRole("checkbox", { name: "Tự động lật trang" }).check();
  await expect(page.getByText("Trang 1/2", { exact: true })).toBeVisible({ timeout: 6000 });
  await page.getByRole("checkbox", { name: "Tự động lật trang" }).uncheck();
  const before = (await page.getByRole("status").innerText()).match(/Cập nhật cuối: (.*?)\)/)![1];
  await page.context().setOffline(true);
  await expect(page.getByRole("status")).toContainText(/Mất mạng|Mất kết nối|Failed to fetch/);
  await expect(page.getByRole("status")).toHaveClass(/bg-orange/);
  expect((await page.getByRole("status").innerText()).match(/Cập nhật cuối: (.*?)\)/)![1]).toBe(before);
  await page.context().setOffline(false); await expect(page.getByRole("status")).toContainText("Đã đồng bộ");
});

test("07 — Chỉ TTKT sửa OFFICIAL, bắt buộc lý do, audit đầy đủ + chống ghi đè", async ({ tech, recorder, tid }) => {
  let m = await official(recorder, (await matches(recorder, tid))[0]);
  const before = m; const started = Date.now();
  const a = { type: "EDIT_RESULT", result: "BLACK_WIN", mode: "CONFIRM", reason: "Đối chiếu phiếu biên bản" };
  const count = await db.auditLog.count({ where: { matchId: m.id } });
  await action(recorder, m, a, 403); await action(tech, m, { ...a, reason: " " }, 400);
  expect(await db.auditLog.count({ where: { matchId: m.id } })).toBe(count);
  m = await action(tech, m, a); expect(m.status).toBe("AWAITING_CONFIRMATION"); expect(m.whiteConfirmedAt).toBeNull(); expect(m.blackConfirmedAt).toBeNull();
  const log = await db.auditLog.findFirstOrThrow({ where: { matchId: m.id, action: "EDIT_RESULT" }, include: { user: true }, orderBy: { createdAt: "desc" } });
  expect(log.user.username).toBe("test-tech"); expect(log.reason).toBe(a.reason); expect(log.createdAt.getTime()).toBeGreaterThanOrEqual(started);
  expect(JSON.parse(log.oldValue!)).toMatchObject({ status: "OFFICIAL", result: before.result, whiteConfirmedAt: before.whiteConfirmedAt, blackConfirmedAt: before.blackConfirmedAt });
  expect(JSON.parse(log.newValue!)).toMatchObject({ status: "AWAITING_CONFIRMATION", result: "BLACK_WIN", whiteConfirmedAt: null, blackConfirmedAt: null, mode: "CONFIRM" });
  await action(tech, before, a, 409);
  m = await action(tech, m, { type: "APPROVE_EXCEPTION", reason: "Kỳ thủ đã rời khu vực" }); expect(m.status).toBe("OFFICIAL");
  m = await action(tech, m, { type: "REOPEN", reason: "Kiểm tra lại" }); expect(m.status).toBe("REOPENED");
  m = await action(tech, m, { ...a, mode: "EXCEPTION" }); expect(m.status).toBe("OFFICIAL");
  m = await action(tech, m, { type: "CANCEL_RESULT", reason: "Nhầm bàn" }); expect(m.result).toBeNull(); expect(m.status).toBe("REOPENED");
  const history = await (await tech.get(`/api/tournaments/${tid}/audit?matchId=${m.id}`)).json(); expect(history.logs.length).toBeGreaterThan(count);
  expect((await recorder.get(`/api/tournaments/${tid}/audit`)).status()).toBe(403);
});

test("08 — BYE không có Đen/xác nhận giả; đặc biệt hiển thị đúng, không có điểm thì ẩn cột", async ({ page, tech, recorder, tid }) => {
  const byeFile = sheet([["Ván 3"], header, [1, 81, "Miễn đấu tự động", "", "", "", "bye", ""]]);
  await upload(tech, tid, "pairing", byeFile, "commit", "bye.xlsx");
  const bye = (await matches(recorder, tid, 3))[0];
  expect(bye.result).toBe("BYE"); expect(bye.status).toBe("OFFICIAL"); expect(bye.black).toBeNull(); expect(bye.whiteConfirmedAt).toBeNull(); expect(bye.blackConfirmedAt).toBeNull();
  await action(recorder, bye, { type: "CONFIRM", side: "BLACK" }, 409);
  const byeAudit = await db.auditLog.findFirstOrThrow({ where: { matchId: bye.id } }); expect(byeAudit.action).toBe("APPROVE_EXCEPTION"); expect(byeAudit.reason).toContain("Miễn đấu");
  let reopenedBye = await action(tech, bye, { type: "CANCEL_RESULT", reason: "Kiểm tra luồng BYE" });
  reopenedBye = await action(recorder, reopenedBye, { type: "ENTER_RESULT", result: "BYE" });
  await action(recorder, reopenedBye, { type: "CONFIRM", side: "BLACK" }, 409);
  reopenedBye = await action(recorder, reopenedBye, { type: "CONFIRM", side: "WHITE" });
  expect(reopenedBye.status).toBe("OFFICIAL"); expect(reopenedBye.blackConfirmedAt).toBeNull();
  await loginPage(page, tech, `/projector/${tid}`);
  await expect(page.locator("tbody tr")).toContainText("BYE"); await expect(page.getByRole("columnheader", { name: "Điểm", exact: true })).toHaveCount(0);
  const ms = await matches(recorder, tid);
  for (const [i, result] of (["WHITE_FORFEIT", "BLACK_FORFEIT", "DOUBLE_FORFEIT"] as const).entries()) {
    const m = await action(tech, ms[i], { type: "EDIT_RESULT", result, mode: "EXCEPTION", reason: "Vắng mặt theo biên bản" }); expect(m.status).toBe("OFFICIAL");
  }
  await page.getByRole("combobox", { name: "Vòng đang chiếu" }).selectOption("2");
  for (const [i, score] of ["0 - 1F", "1 - 0F", "0 - 0F"].entries()) await expect(page.locator("tbody tr").filter({ hasText: ms[i].white.fullName })).toContainText(score);
});

test("09 — Xuất XML/Excel qua UI thật: đúng vòng/toàn giải, byte mẫu và sheet chính thức/đối soát", async ({ page, tech, recorder, tid }) => {
  // Dataset thường ở vòng 2; riêng xuất XML dùng round=1 như file kỳ vọng.
  // Không sửa byte nào của file XML kỳ vọng để che sai khác dữ liệu fixture.
  await upload(tech, tid, "pairing", pairingFile, "commit", "pairing.xls", { round: "1" });
  const ms = await matches(recorder, tid, 1);
  for (const [i, r] of resultRows.entries()) {
    expect(ms[i].white.startNo).toBe(Number(r.PlayerWhiteSNo)); expect(ms[i].black!.startNo).toBe(Number(r.PlayerBlackSNo));
    await action(tech, ms[i], { type: "EDIT_RESULT", result: RESULT_FROM_CODE[r.Res], mode: "EXCEPTION", reason: "Kết quả mẫu nghiệm thu" });
  }
  const xml = await tech.get(`/api/tournaments/${tid}/rounds/1/export-xml`);
  expect(xml.headers()["content-type"]).toContain("application/xml"); expect(await xml.body()).toEqual(resultsFile);
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  const exports = page.getByRole("region", { name: "Xuất kết quả", exact: true });
  const exportRound = page.getByRole("combobox", { name: "Vòng", exact: true });
  async function download(name: string, filename: string) {
    const event = page.waitForEvent("download");
    await exports.getByRole("link", { name, exact: true }).click();
    const file = await event;
    expect(await file.failure()).toBeNull(); expect(file.suggestedFilename()).toBe(filename);
    return { bytes: readFileSync((await file.path())!), url: new URL(file.url()) };
  }
  await expect(exportRound).toHaveValue("0");
  await expect(exports.getByRole("link", { name: "Xuất XML Vòng 1", exact: true })).toBeVisible();
  await expect(exports.getByRole("link", { name: "Xuất XML Vòng 2", exact: true })).toBeVisible();
  expect((await download("Xuất XML Vòng 1", "KetQua_Van1.xml")).bytes).toEqual(resultsFile);
  const roundTwo = await download("Xuất XML Vòng 2", "KetQua_Van2.xml");
  expect(roundTwo.url.pathname).toBe(`/api/tournaments/${tid}/rounds/2/export-xml`);
  expect(roundTwo.bytes.toString()).not.toContain("<Result Round="); // vòng 2 chưa có OFFICIAL
  const allExcel = await download("Xuất Excel (.xlsx)", "KetQua_ToanGiai.xlsx");
  expect(allExcel.url.searchParams.has("round")).toBe(false); expect(allExcel.url.searchParams.has("status")).toBe(false);
  const allWorkbook = XLSX.read(allExcel.bytes); expect(allWorkbook.SheetNames).toEqual(["Chính thức"]);
  expect(XLSX.utils.sheet_to_json(allWorkbook.Sheets["Chính thức"], { header: 1 })).toHaveLength(46);
  await exportRound.selectOption("1");
  await expect(exports.getByRole("link", { name: "Xuất XML Vòng 2", exact: true })).toHaveCount(0);
  expect((await download("Xuất XML Swiss-Manager (Vòng 1)", "KetQua_Van1.xml")).bytes).toEqual(resultsFile);
  const selectedExcel = await download("Xuất Excel (.xlsx)", "KetQua_Van1.xlsx");
  expect(selectedExcel.url.searchParams.get("round")).toBe("1");
  expect(XLSX.read(selectedExcel.bytes).SheetNames).toEqual(["Chính thức"]);
  const xlsx = await tech.get(`/api/tournaments/${tid}/export-xlsx?round=1`); expect(xlsx.headers()["content-type"]).toContain("spreadsheetml.sheet");
  const wb = XLSX.read(await xlsx.body()); expect(wb.SheetNames).toEqual(["Chính thức"]);
  const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Chính thức"], { header: 1, defval: "" });
  expect(rows).toHaveLength(46); expect(rows[5]).toEqual(["Vòng", "Bàn", "STT Trắng", "Mã Trắng", "Trắng", "CLB Trắng", "Kết quả", "STT Đen", "Mã Đen", "Đen", "CLB Đen", "Trạng thái"]);
  for (let i = 0; i < 40; i++) expect([rows[i + 6][0], rows[i + 6][1], rows[i + 6][2], rows[i + 6][4], rows[i + 6][6], rows[i + 6][7], rows[i + 6][9], rows[i + 6][11]]).toEqual([1, i + 1, ms[i].white.startNo, ms[i].white.fullName, resultRows[i].Res, ms[i].black!.startNo, ms[i].black!.fullName, "Chính thức"]);
  const fresh = await matches(recorder, tid, 1);
  await action(tech, fresh[0], { type: "EDIT_RESULT", result: "DRAW", mode: "CONFIRM", reason: "Đối soát" });
  let disputed = await action(tech, fresh[1], { type: "EDIT_RESULT", result: "DRAW", mode: "CONFIRM", reason: "Đối soát" });
  disputed = await action(recorder, disputed, { type: "DISPUTE", side: "WHITE" }); expect(disputed.status).toBe("DISPUTED");
  const check = XLSX.read(await (await tech.get(`/api/tournaments/${tid}/export-xlsx?round=1&status=OFFICIAL,AWAITING_CONFIRMATION,DISPUTED`)).body());
  expect(check.SheetNames).toEqual(["Chính thức", "Chờ xác nhận", "Có bất đồng"]);
  for (const [name, count] of [["Chính thức", 38], ["Chờ xác nhận", 1], ["Có bất đồng", 1]] as const) expect(XLSX.utils.sheet_to_json(check.Sheets[name], { header: 1 })).toHaveLength(6 + count);
  await exports.getByRole("combobox", { name: "Nội dung Excel", exact: true }).selectOption("reconcile");
  const reconciliation = await download("Xuất Excel (.xlsx)", "KetQua_Van1.xlsx");
  expect(reconciliation.url.searchParams.get("status")).toBe("OFFICIAL,AWAITING_CONFIRMATION,DISPUTED");
  const reconciliationBook = XLSX.read(reconciliation.bytes);
  expect(reconciliationBook.SheetNames).toEqual(["Chính thức", "Chờ xác nhận", "Có bất đồng"]);
  for (const [name, count] of [["Chính thức", 38], ["Chờ xác nhận", 1], ["Có bất đồng", 1]] as const) expect(XLSX.utils.sheet_to_json(reconciliationBook.Sheets[name], { header: 1 })).toHaveLength(6 + count);
  await page.getByRole("button", { name: "Lịch sử toàn giải", exact: true }).click();
  await exportRound.selectOption("0");
  expect((await download("Xuất Excel (.xlsx)", "KetQua_ToanGiai.xlsx")).url.searchParams.has("round")).toBe(false);
  await exports.getByRole("combobox", { name: "Nội dung Excel", exact: true }).selectOption("official");
  const officialOnly = XLSX.read((await download("Xuất Excel (.xlsx)", "KetQua_ToanGiai.xlsx")).bytes);
  expect(officialOnly.SheetNames).toEqual(["Chính thức"]);
  expect(XLSX.utils.sheet_to_json(officialOnly.Sheets["Chính thức"], { header: 1 })).toHaveLength(44);
});

test("10 — Đổi tên, logo, màu trực tiếp trên giao diện và lưu sau reload", async ({ page, tech, tid }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const projector = await page.context().newPage();
  await loginPage(projector, tech, `/projector/${tid}`);
  await expect(projector.getByRole("status")).toContainText("Đã đồng bộ");
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  const name = page.getByRole("textbox", { name: /Tên giải/i });
  await openSetup(page);
  await expect(name).toBeVisible();
  await name.fill("USCC Nghiệm thu nhận diện");
  await page.getByRole("textbox", { name: /Logo/i }).fill("/favicon.ico");
  await page.getByLabel(/Màu.*nhận diện/i).fill("#a855f7");
  await page.getByLabel(/Bắt đầu/).fill("2026-10-27T08:00");
  await page.getByLabel(/Kết thúc/).fill("2026-10-28T18:00");
  await page.getByLabel("Địa điểm", { exact: true }).fill("Hội trường USCC");
  await page.getByLabel("Đơn vị tổ chức", { exact: true }).fill("USCC");
  await page.getByLabel("Số vòng", { exact: true }).fill("8");
  await page.getByRole("button", { name: /Lưu.*(giải|cấu hình|thay đổi)/i }).click();
  await expect(page.getByText("Đã lưu cấu hình giải", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "USCC Nghiệm thu nhận diện", exact: true })).toBeVisible();
  await expect(projector.getByRole("heading", { level: 1 })).toHaveText("USCC Nghiệm thu nhận diện");
  await page.reload(); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await openSetup(page);
  await expect(name).toHaveValue("USCC Nghiệm thu nhận diện");
  const t = await (await tech.get(`/api/tournaments/${tid}`)).json();
  expect(t).toMatchObject({ name: "USCC Nghiệm thu nhận diện", logoUrl: "/favicon.ico", primaryColor: "#a855f7", location: "Hội trường USCC", organizer: "USCC", totalRounds: 8, startDate: "2026-10-27T01:00:00.000Z", endDate: "2026-10-28T11:00:00.000Z" });
  await page.goto(`/projector/${tid}`); await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.name);
  await expect(page.getByRole("img", { name: "Logo giải" })).toHaveAttribute("src", t.logoUrl);
  await expect(page.locator("main")).toHaveCSS("border-top-color", "rgb(168, 85, 247)");
  await projector.close();
});

test("11 — Offline giữ expectedVersion qua reload; 409 không xác nhận nhầm tỷ số TTKT vừa sửa", async ({ page, tech, recorder, tid }) => {
  let m = await action(recorder, (await matches(recorder, tid))[0], { type: "ENTER_RESULT", result: "WHITE_WIN" });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginPage(page, recorder, "/record");
  await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await page.getByRole("button").filter({ has: page.getByText("Bàn 1", { exact: true }) }).click();
  await page.getByRole("button", { name: "Tiếp tục cho kỳ thủ xác nhận" }).click();
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "XÁC NHẬN KẾT QUẢ", exact: true }).click();
  const queued = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("uscc:pendingOps:")).flatMap((k) => JSON.parse(localStorage.getItem(k)!)));
  expect(queued).toHaveLength(1); expect(queued[0].expectedVersion).toBe(m.resultVersion);
  const old = m;
  m = await action(tech, m, { type: "EDIT_RESULT", result: "BLACK_WIN", mode: "CONFIRM", reason: "TTKT sửa khi điện thoại mất mạng" });
  const logs = await db.auditLog.count({ where: { matchId: m.id } });
  const conflict = await action(recorder, old, { type: "CONFIRM", side: "BLACK" }, 409);
  expect(conflict.result).toBe("BLACK_WIN"); expect(conflict.whiteConfirmedAt).toBeNull();
  expect(await db.auditLog.count({ where: { matchId: m.id } })).toBe(logs);
  const response = page.waitForResponse((r) => r.url().includes(`/matches/${m.id}/actions`) && r.status() === 409);
  await page.context().setOffline(false); await response;
  await page.reload(); // lỗi và expectedVersion vẫn tồn tại trong localStorage sau tải lại
  await expect(page.getByRole("status")).toContainText("Phiên bản kết quả đã thay đổi");
  expect((await matches(recorder, tid))[0].status).toBe("AWAITING_CONFIRMATION");
  expect((await matches(recorder, tid))[0].whiteConfirmedAt).toBeNull();
  await page.getByRole("button", { name: "Bỏ thao tác này", exact: true }).click();
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("uscc:pendingOps:")).flatMap((k) => JSON.parse(localStorage.getItem(k)!)).length)).toBe(0);
  // Sửa lại cùng tỷ số cũng phải tăng version; không chỉ so giá trị result.
  const newer = await action(tech, m, { type: "EDIT_RESULT", result: "BLACK_WIN", mode: "CONFIRM", reason: "Yêu cầu xác nhận lại" });
  expect(newer.resultVersion).toBeGreaterThan(m.resultVersion);
  await action(recorder, m, { type: "CONFIRM", side: "WHITE" }, 409);
  m = await action(recorder, newer, { type: "CONFIRM", side: "WHITE" }); expect(m.status).toBe("OFFICIAL"); // 0-1: chỉ Trắng (người thua) xác nhận
});

test("12 — Re-import đổi cặp: matchId=null nhưng toàn bộ AuditLog vẫn thuộc giải/vòng/bàn và có UI", async ({ page, tech, recorder, tid }) => {
  const m = await official(recorder, (await matches(recorder, tid))[0]);
  const oldLogs = await db.auditLog.findMany({ where: { matchId: m.id } }); expect(oldLogs.length).toBeGreaterThan(0);
  const changed = sourceRows.map((r) => [...r]);
  [changed[0][1], changed[1][1]] = [changed[1][1], changed[0][1]];
  [changed[0][2], changed[1][2]] = [changed[1][2], changed[0][2]];
  await upload(tech, tid, "pairing", sheet([["Ván 2"], header, ...changed]), "commit", "changed.xlsx", { confirmOverwrite: "true" });
  const history = await (await tech.get(`/api/tournaments/${tid}/audit`)).json();
  for (const log of oldLogs) {
    const kept = history.logs.find((l: { id: string }) => l.id === log.id);
    expect(kept).toMatchObject({ tournamentId: tid, roundNumber: 2, board: 1, matchId: null, oldValue: log.oldValue, newValue: log.newValue });
  }
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await page.getByRole("button", { name: "Lịch sử toàn giải", exact: true }).click();
  await expect(page.getByRole("article").filter({ hasText: "Vòng 2 / Bàn 1 (Ván đã xóa)" }).first()).toBeVisible();
});

test("13 — Import UI preview/lỗi/commit; 409 khi KQ đổi sau Preview, không ghi dữ liệu hoặc log import", async ({ page, tech, recorder, tid }) => {
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await openSetup(page);
  const fileInput = page.getByLabel("File bốc thăm (.xls / .xlsx)", { exact: true });
  const invalid = sheet([["Ván 2"], header, [1, "x", "A", 0, "", 0, "B", 2]]);
  await fileInput.setInputFiles({ name: "bad.xlsx", mimeType: "application/octet-stream", buffer: invalid });
  await page.getByRole("button", { name: "Xem trước bốc thăm", exact: true }).click();
  await expect(page.getByText(/Lỗi dòng 3/)).toBeVisible(); await expect(page.getByRole("button", { name: "Nhập bốc thăm đã xem trước", exact: true })).toBeDisabled();
  const changed = sourceRows.map((r) => [...r]);
  [changed[0][1], changed[1][1]] = [changed[1][1], changed[0][1]];
  [changed[0][2], changed[1][2]] = [changed[1][2], changed[0][2]];
  const bytes = sheet([["Ván 2"], header, ...changed]);
  await fileInput.setInputFiles({ name: "changed.xlsx", mimeType: "application/octet-stream", buffer: bytes });
  await page.getByRole("button", { name: "Xem trước bốc thăm", exact: true }).click();
  await expect(page.getByText(/Cảnh báo ghi đè 2 bàn/)).toBeVisible();
  await page.getByRole("checkbox", { name: "Tôi xác nhận ghi đè các bàn nêu trên" }).check();
  const before = (await matches(recorder, tid))[0];
  const fresh = await action(recorder, before, { type: "ENTER_RESULT", result: "DRAW" });
  const logs = await db.importLog.count({ where: { tournamentId: tid } });
  const conflict = page.waitForResponse((r) => r.url().includes("/import/pairing") && r.status() === 409);
  await page.getByRole("button", { name: "Nhập bốc thăm đã xem trước", exact: true }).click(); await conflict;
  await expect(page.getByRole("alert").filter({ hasText: "Hãy chạy Xem trước lại" })).toBeVisible();
  expect((await matches(recorder, tid))[0]).toMatchObject({ id: fresh.id, result: "DRAW" }); expect(await db.importLog.count({ where: { tournamentId: tid } })).toBe(logs);
  await page.getByRole("button", { name: "Xem trước bốc thăm", exact: true }).click();
  await page.getByRole("checkbox", { name: "Tôi xác nhận ghi đè các bàn nêu trên" }).check();
  await page.getByRole("button", { name: "Nhập bốc thăm đã xem trước", exact: true }).click();
  await expect(page.getByText("Đã nhập vòng 2: 40 bàn", { exact: true })).toBeVisible();
  expect((await matches(recorder, tid))[0].white.fullName).toBe(String(changed[0][2]));
  const preview = await upload(tech, tid, "players", playersFile, "preview", "players.xml");
  await action(recorder, (await matches(recorder, tid))[2], { type: "ENTER_RESULT", result: "DRAW" });
  await upload(tech, tid, "players", playersFile, "commit", "players.xml", { previewToken: preview.previewToken }, 409);
});

test("14 — Export XLSX: chặn khóa prototype/enum sai bằng 400 thay vì 500", async ({ tech, tid }) => {
  for (const status of ["toString", "constructor", "__proto__", "OFFICIAL,toString", "BAD", ""]) {
    const r = await tech.get(`/api/tournaments/${tid}/export-xlsx?status=${encodeURIComponent(status)}`);
    expect(r.status()).toBe(400); expect((await r.json()).error).toContain("Trạng thái không hợp lệ");
  }
});

test("15 — Transaction import kiểm lại snapshot sau lập plan; token ràng buộc nội dung file và không được bỏ qua Preview", async ({ tech, recorder, tid }) => {
  try {
    const user = await db.user.findUniqueOrThrow({ where: { username: "test-tech" } });
    const pairingPlan = await planPairing(tid, parsePairingSheet(pairingFile), 2);
    const playersPlan = await planPlayers(tid, parsePlayersXml(playersFile.toString("utf8")));
    const imports = await db.importLog.count({ where: { tournamentId: tid } });
    await action(recorder, (await matches(recorder, tid))[0], { type: "ENTER_RESULT", result: "DRAW" });
    // Dùng cùng closure lập kế hoạch cũ: kiểm tra bên trong transaction, không chỉ ở route.
    await expect(pairingPlan!.commit(user, "pairing.xls", pairingPlan!.preview.previewToken)).rejects.toBeInstanceOf(ImportConflict);
    await expect(playersPlan.commit(user, "players.xml", playersPlan.preview.previewToken)).rejects.toBeInstanceOf(ImportConflict);
    expect(await db.importLog.count({ where: { tournamentId: tid } })).toBe(imports);
    const preview = await upload(tech, tid, "pairing", pairingFile);
    await upload(tech, tid, "pairing", pairingFile, "commit", "pairing.xls", { previewToken: "" }, 409);
    const changedPoints = sourceRows.map((r) => [...r]); changedPoints[0][3] = 99;
    await upload(tech, tid, "pairing", sheet([["Ván 2"], header, ...changedPoints]), "commit", "different.xlsx", { previewToken: preview.previewToken }, 409);
    await upload(tech, tid, "pairing", pairingFile, "commit", "pairing.xls", { previewToken: preview.previewToken });
  } finally { await prisma.$disconnect(); }
});

test("16 — Tùy chọn TTKT duyệt: đủ 2 xác nhận vẫn chờ, duyệt từng bàn/hàng loạt có audit, ngoại lệ vẫn chính thức", async ({ page, tech, recorder, tid }) => {
  const original = await (await tech.get(`/api/tournaments/${tid}`)).json(); expect(original.requireTechnicalApproval).toBe(false);
  expect((await tech.patch(`/api/tournaments/${tid}`, { data: { requireTechnicalApproval: "true" } })).status()).toBe(400);
  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await openSetup(page);
  await page.getByRole("checkbox", { name: "Trọng tài kỹ thuật duyệt trước khi lên máy chiếu", exact: true }).check();
  await page.getByRole("button", { name: "Lưu cấu hình giải", exact: true }).click();
  await expect(page.getByText("Đã lưu cấu hình giải", { exact: true })).toBeVisible();
  expect((await (await tech.get(`/api/tournaments/${tid}`)).json()).requireTechnicalApproval).toBe(true);
  await page.getByRole("button", { name: "Kết quả & công bố", exact: true }).click();
  let ms = await matches(recorder, tid);
  let first = await official(recorder, ms[0]);
  expect(first.status).toBe("AWAITING_CONFIRMATION"); expect(first.whiteConfirmedAt).toBeNull(); expect(first.blackConfirmedAt).not.toBeNull(); // 1-0: người thua (Đen) xác nhận là đủ
  const beforePublish = first;
  let second = await official(recorder, ms[1], "DRAW"); expect(second.status).toBe("AWAITING_CONFIRMATION");
  let partial = await action(recorder, ms[2], { type: "ENTER_RESULT", result: "DRAW" });
  partial = await action(recorder, partial, { type: "CONFIRM", side: "WHITE" });
  let disputed = await action(recorder, ms[3], { type: "ENTER_RESULT", result: "DRAW" });
  disputed = await action(recorder, disputed, { type: "DISPUTE", side: "WHITE" });
  await action(recorder, first, { type: "APPROVE_PUBLICATION" }, 403);
  await action(tech, partial, { type: "APPROVE_PUBLICATION" }, 409);
  await action(tech, disputed, { type: "APPROVE_PUBLICATION" }, 409);
  const projector = await page.context().newPage(); await projector.goto(`/projector/${tid}`);
  await projector.getByRole("checkbox", { name: "Tự động lật trang" }).uncheck();
  const projected = projector.locator("tbody tr").filter({ hasText: first.white.fullName });
  await expect(projected).toContainText("Chờ chốt"); await expect(projected.locator("strong")).toHaveCount(0);
  // Dùng context riêng để không đổi cookie của dashboard TTKT.
  const phoneContext = await page.context().browser()!.newContext({ baseURL: process.env.TEST_BASE_URL, storageState: await recorder.storageState(), viewport: { width: 390, height: 844 } });
  const recordingPage = await phoneContext.newPage();
  await recordingPage.goto("/record"); await recordingPage.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await recordingPage.getByRole("button").filter({ has: recordingPage.getByText("Bàn 1", { exact: true }) }).click();
  await expect(recordingPage.getByText("Đã đủ xác nhận kỳ thủ — chờ Trọng tài kỹ thuật duyệt công bố.", { exact: true })).toBeVisible();
  await expect(recordingPage.getByRole("button", { name: "Tiếp tục cho kỳ thủ xác nhận", exact: true })).toHaveCount(0);
  await phoneContext.close();
  await page.getByRole("button", { name: /^Cần xử lý/ }).click(); // bàn đã duyệt phải rời khỏi danh sách cần xử lý
  const article = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Vòng 2 · Bàn 1", exact: true }) });
  await article.getByRole("button", { name: "Duyệt công bố", exact: true }).click();
  await expect.poll(async () => (await matches(recorder, tid))[0].status).toBe("OFFICIAL");
  await expect(projected).toContainText("1 - 0");
  await expect(article).toHaveCount(0);
  await action(tech, beforePublish, { type: "APPROVE_PUBLICATION" }, 409);
  await page.getByRole("button", { name: "Duyệt nhanh tất cả bàn đã đủ xác nhận", exact: true }).click();
  await expect.poll(async () => (await matches(recorder, tid))[1].status).toBe("OFFICIAL");
  ms = await matches(recorder, tid); expect(ms[2].status).toBe("AWAITING_CONFIRMATION"); expect(ms[3].status).toBe("DISPUTED");
  for (const id of [first.id, second.id]) {
    const audit = await db.auditLog.findFirstOrThrow({ where: { matchId: id, action: "APPROVE_PUBLICATION" }, include: { user: true } });
    expect(audit.user.username).toBe("test-tech"); expect(JSON.parse(audit.oldValue!).status).toBe("AWAITING_CONFIRMATION"); expect(JSON.parse(audit.newValue!).status).toBe("OFFICIAL");
  }
  const exception = await action(tech, ms[3], { type: "APPROVE_EXCEPTION", reason: "Phân xử ngoại lệ" }); expect(exception.status).toBe("OFFICIAL");
  await upload(tech, tid, "pairing", sheet([["Ván 3"], header, [1, 81, "BYE duyệt ngoại lệ", "", "", "", "bye", ""]]), "commit", "bye.xlsx");
  expect((await matches(recorder, tid, 3))[0]).toMatchObject({ result: "BYE", status: "OFFICIAL", black: null });
  expect((await tech.patch(`/api/tournaments/${tid}`, { data: { requireTechnicalApproval: false } })).ok()).toBeTruthy();
  expect((await matches(recorder, tid))[2].status).toBe("AWAITING_CONFIRMATION");
  const next = await official(recorder, ms[4]); expect(next.status).toBe("OFFICIAL");
  first = (await matches(recorder, tid))[0]; expect(first.status).toBe("OFFICIAL");
  second = (await matches(recorder, tid))[1]; expect(second.status).toBe("OFFICIAL");
  await projector.close();
  const created = await tech.post("/api/tournaments", { data: { name: "Giải duyệt từ đầu", totalRounds: 7, requireTechnicalApproval: true } });
  expect(created.status()).toBe(201); expect((await created.json()).requireTechnicalApproval).toBe(true);
});

test("17 — Projector Light: 40+ bàn vừa laptop, tỉ lệ/zoom/cột/trang, cuộn tùy chọn và lưu cấu hình", async ({ page, tech, tid }, info) => {
  await loginPage(page, tech, `/projector/${tid}`);
  await expect(page.getByRole("status")).toContainText("Đã đồng bộ");
  await page.getByRole("checkbox", { name: "Tự động lật trang" }).uncheck();
  await page.getByRole("combobox", { name: "Chia trang theo", exact: true }).selectOption("pages");
  await page.getByRole("combobox", { name: "Số trang muốn chia", exact: true }).selectOption("1");
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(40);
  async function assertFits(count: number) {
    await expect(rows).toHaveCount(count);
    await expect.poll(() => page.evaluate(() => {
      const frame = document.querySelector('[data-testid="projector-frame"]')!.getBoundingClientRect();
      const area = document.querySelector('[data-testid="projector-boards"]')!.getBoundingClientRect();
      const footer = document.querySelector(".projector footer")!.getBoundingClientRect();
      const all = [...document.querySelectorAll("tbody tr")].map((r) => r.getBoundingClientRect());
      return frame.left >= -1 && frame.right <= innerWidth + 1 && frame.bottom <= innerHeight + 1 && footer.bottom <= innerHeight + 1 && all.every((r) => r.top >= area.top - 1 && r.bottom <= area.bottom + 1 && r.height > 0) && document.documentElement.scrollHeight <= innerHeight;
    })).toBe(true);
  }
  await expect(page.getByTestId("projector-frame")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  async function assertTableTypography() {
    const table = page.locator(".projector-table").first();
    const nameSize = await table.locator(".projector-player").first().evaluate((el) => getComputedStyle(el).fontSize);
    for (const th of await table.locator("th").all()) await expect(th).toHaveCSS("font-size", nameSize);
    const tables = page.locator(".projector-table");
    for (let i = 1; i < await tables.count(); i++) {
      await expect(tables.nth(i)).toHaveCSS("border-inline-start-width", "1px");
      await expect(tables.nth(i)).toHaveCSS("border-inline-start-color", "rgb(210, 210, 215)");
    }
  }
  await assertTableTypography();
  await expect(page.locator("main")).toHaveCSS("color", "rgb(29, 29, 31)");
  expect(await page.locator("body").evaluate((b) => getComputedStyle(b).fontFamily)).toContain("-apple-system");
  for (const [width, height] of [[1366, 768], [1280, 800], [1024, 768], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const cols of ["1", "2", "4"]) {
      await page.getByRole("combobox", { name: "Số cột", exact: true }).selectOption(cols);
      await page.getByRole("combobox", { name: "Cỡ hiển thị", exact: true }).selectOption("125");
      await assertFits(40);
      await assertTableTypography();
    }
  }
  for (const [aspect, ratio] of [["16:9", 16 / 9], ["16:10", 16 / 10], ["4:3", 4 / 3]] as const) {
    await page.getByRole("combobox", { name: "Tỉ lệ khung hình", exact: true }).selectOption(aspect);
    await assertFits(40);
    await expect.poll(async () => { const r = await page.getByTestId("projector-frame").boundingBox(); return Math.abs(r!.width / r!.height - ratio); }).toBeLessThan(0.01);
  }
  await page.getByRole("combobox", { name: "Tỉ lệ khung hình", exact: true }).selectOption("auto");
  await page.getByRole("combobox", { name: "Số cột", exact: true }).selectOption("1");
  await page.getByRole("checkbox", { name: "Cho phép cuộn dọc (giữ chữ lớn)", exact: true }).check();
  await expect.poll(() => page.getByTestId("projector-boards").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await rows.last().scrollIntoViewIfNeeded();
  const last = await rows.last().boundingBox(); const area = await page.getByTestId("projector-boards").boundingBox(); expect(last!.y + last!.height).toBeLessThanOrEqual(area!.y + area!.height + 1);
  await page.getByRole("checkbox", { name: "Cho phép cuộn dọc (giữ chữ lớn)", exact: true }).uncheck();
  await page.getByRole("combobox", { name: "Số trang muốn chia", exact: true }).selectOption("3");
  await page.getByRole("combobox", { name: "Số cột", exact: true }).selectOption("3");
  const boardNumbers: string[] = [];
  for (let i = 1; i <= 3; i++) {
    await page.getByRole("button", { name: `Trang ${i}`, exact: true }).click();
    boardNumbers.push(...await rows.locator("td:first-child").allTextContents());
    await assertFits(i === 1 ? 14 : 13);
  }
  expect(boardNumbers.map(Number)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  await page.getByRole("combobox", { name: "Chia trang theo", exact: true }).selectOption("boards");
  await page.getByRole("combobox", { name: "Số bàn mỗi trang", exact: true }).selectOption("16");
  await page.getByRole("combobox", { name: "Cỡ hiển thị", exact: true }).selectOption("85");
  await page.getByRole("combobox", { name: "Tỉ lệ khung hình", exact: true }).selectOption("16:10");
  await page.getByRole("combobox", { name: "Số giây chuyển trang", exact: true }).selectOption("15");
  await page.getByRole("button", { name: "Trang 2", exact: true }).click();
  await page.getByRole("button", { name: "Ẩn thanh điều khiển", exact: true }).click();
  await expect(page.getByRole("region", { name: "Thiết lập trình chiếu", exact: true })).toHaveCount(0);
  await expect.poll(() => page.getByTestId("projector-topbar").evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(30);
  await expect(page.getByRole("link", { name: "Điều hành giải đấu" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Hiện thanh điều khiển", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Hiện thanh điều khiển", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Hiện thanh điều khiển", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Số bàn mỗi trang", exact: true })).toHaveValue("16");
  await expect(page.getByRole("combobox", { name: "Cỡ hiển thị", exact: true })).toHaveValue("85");
  await expect(page.getByRole("combobox", { name: "Số cột", exact: true })).toHaveValue("3");
  await expect(page.getByRole("combobox", { name: "Tỉ lệ khung hình", exact: true })).toHaveValue("16:10");
  await expect(page.getByRole("combobox", { name: "Số giây chuyển trang", exact: true })).toHaveValue("15");
  await expect(page.getByRole("button", { name: "Trang 2", exact: true })).toHaveAttribute("aria-pressed", "true");
  await assertFits(16);
  await page.evaluate((id) => localStorage.setItem(`uscc:projector:${id}`, JSON.stringify({ columns: 999, scale: -10, perPage: 0, seconds: 0 })), tid);
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Số cột", exact: true })).toHaveValue("2");
  await expect(page.getByRole("combobox", { name: "Cỡ hiển thị", exact: true })).toHaveValue("100");
  await assertFits(40);
  await page.getByRole("checkbox", { name: "Tự động lật trang" }).uncheck();
  for (const scale of ["75", "85", "90", "100", "110", "125"]) {
    await page.getByRole("combobox", { name: "Cỡ hiển thị", exact: true }).selectOption(scale);
    await assertFits(40);
  }
  await upload(tech, tid, "pairing", sheet([["Ván 2"], header, ...sourceRows, ...[41, 42, 43].map((board, i) => [board, 81 + i * 2, `Kỳ thủ thêm Trắng ${board}`, 0, "", 0, `Kỳ thủ thêm Đen ${board}`, 82 + i * 2])]), "commit", "43-boards.xlsx");
  await page.getByRole("combobox", { name: "Số bàn mỗi trang", exact: true }).selectOption("40");
  await assertFits(40);
  await page.getByRole("button", { name: "Trang 2", exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.getByRole("combobox", { name: "Chia trang theo", exact: true }).selectOption("pages");
  await page.getByRole("combobox", { name: "Số trang muốn chia", exact: true }).selectOption("1");
  await page.getByRole("combobox", { name: "Số cột", exact: true }).selectOption("4");
  await page.getByRole("button", { name: "Ẩn thanh điều khiển", exact: true }).click();
  await assertFits(43);
  await page.screenshot({ path: info.outputPath("projector-light-43-boards.png") });
});

test("18 — Admin quản lý tài khoản; TTKT không có quyền user nhưng giữ quyền giải đấu", async ({ page, admin: tech, tech: technical, recorder, request, playwright }) => {
  const adminPassword = process.env.TEST_PASSWORD!;
  const password = `Initial-${randomUUID()}`;
  const nextPassword = `Changed-${randomUUID()}`;
  expect((await request.get("/api/users")).status()).toBe(401);
  expect((await recorder.get("/api/users")).status()).toBe(403);
  expect((await recorder.post("/api/users", { data: {} })).status()).toBe(403);
  const forbiddenPage = await recorder.get("/technical/users", { maxRedirects: 0 }); expect(forbiddenPage.headers().location).toBe("/");
  expect((await technical.get("/api/users")).status()).toBe(403);
  expect((await technical.post("/api/users", { data: {} })).status()).toBe(403);
  expect((await technical.patch("/api/users/nonexistent", { data: {} })).status()).toBe(403);
  const technicalUser = await db.user.findUniqueOrThrow({ where: { username: "test-tech" } });
  expect((await technical.patch(`/api/users/${technicalUser.id}`, { data: { fullName: technicalUser.fullName, role: "ADMIN", active: true, expectedVersion: technicalUser.sessionVersion, currentPassword: adminPassword } })).status()).toBe(403);
  expect((await technical.get("/technical/users", { maxRedirects: 0 })).headers().location).toBe("/");
  await loginPage(page, technical, "/technical");
  await expect(page.getByRole("link", { name: "Quản lý tài khoản", exact: true })).toHaveCount(0);
  const body = { username: "api-arbiter", fullName: "API trọng tài", role: "RECORDING_ARBITER", active: true, password, currentPassword: adminPassword };
  expect((await tech.post("/api/users", { data: { ...body, password: "short" } })).status()).toBe(400);
  expect((await tech.post("/api/users", { data: { ...body, role: "SUPERADMIN" } })).status()).toBe(400);
  expect((await tech.post("/api/users", { data: { ...body, currentPassword: "wrong" } })).status()).toBe(403);
  expect((await tech.post("/api/users", { headers: { origin: "https://untrusted.example" }, data: body })).status()).toBe(403);
  await loginPage(page, tech, "/technical");
  await page.getByRole("link", { name: "Quản lý tài khoản", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Quản lý tài khoản trọng tài");
  await page.getByRole("button", { name: "Tạo tài khoản", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "Tạo tài khoản trọng tài", exact: true });
  await createDialog.getByLabel("Tên đăng nhập", { exact: true }).fill("ui-arbiter");
  await createDialog.getByLabel("Họ tên", { exact: true }).fill("Trọng tài bàn UI");
  await createDialog.getByLabel("Mật khẩu mới", { exact: true }).fill(password);
  await createDialog.getByLabel("Nhập lại mật khẩu mới", { exact: true }).fill("mismatch");
  await createDialog.getByLabel("Mật khẩu hiện tại của bạn", { exact: true }).fill(adminPassword);
  await createDialog.getByRole("button", { name: "Lưu tài khoản", exact: true }).click();
  await expect(createDialog.getByRole("alert")).toContainText("không khớp");
  await createDialog.getByLabel("Nhập lại mật khẩu mới", { exact: true }).fill(password);
  await createDialog.getByRole("button", { name: "Lưu tài khoản", exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  const card = page.getByRole("article", { name: "Tài khoản ui-arbiter", exact: true });
  await expect(card).toContainText("Arbiter — Trọng tài ghi kết quả");
  let created = await db.user.findUniqueOrThrow({ where: { username: "ui-arbiter" } });
  expect(created.passwordHash).not.toBe(password); expect(await bcrypt.compare(password, created.passwordHash)).toBe(true);
  const actor = await db.user.findUniqueOrThrow({ where: { username: "test-admin" } });
  const logsBefore = await db.auditLog.count({ where: { action: "CREATE_USER" } });
  expect((await tech.post("/api/users", { data: { ...body, username: "UI-ARBITER" } })).status()).toBe(409);
  expect(await db.auditLog.count({ where: { action: "CREATE_USER" } })).toBe(logsBefore);
  const account = await playwright.request.newContext({ baseURL: process.env.TEST_BASE_URL });
  const backup = await playwright.request.newContext({ baseURL: process.env.TEST_BASE_URL });
  try {
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password } })).status()).toBe(200);
    expect((await account.get("/api/users")).status()).toBe(403);
    expect((await account.patch(`/api/users/${created.id}`, { data: {} })).status()).toBe(403);
    await card.getByRole("button", { name: "Sửa / Đổi mật khẩu", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Sửa tài khoản trọng tài", exact: true });
    await edit.getByLabel("Mật khẩu mới", { exact: true }).fill(nextPassword);
    await edit.getByLabel("Nhập lại mật khẩu mới", { exact: true }).fill(nextPassword);
    await edit.getByLabel("Mật khẩu hiện tại của bạn", { exact: true }).fill(adminPassword);
    await edit.getByRole("button", { name: "Lưu tài khoản", exact: true }).click();
    await expect(edit).toHaveCount(0);
    expect((await account.get("/api/tournaments")).status()).toBe(401);
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password } })).status()).toBe(401);
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password: nextPassword } })).status()).toBe(200);
    created = await db.user.findUniqueOrThrow({ where: { id: created.id } });
    // API không trả hash/password và không ghi secret vào audit.
    const listed = await (await tech.get("/api/users")).json();
    const publicAccount = listed.users.find((u: { id: string }) => u.id === created.id);
    expect(publicAccount).not.toHaveProperty("passwordHash"); expect(publicAccount).not.toHaveProperty("password");
    const changeLog = await db.auditLog.findFirstOrThrow({ where: { action: "CHANGE_PASSWORD" }, orderBy: { createdAt: "desc" } });
    expect(changeLog.userId).toBe(actor.id); expect(changeLog.newValue).toContain(created.id);
    for (const secret of [password, nextPassword, created.passwordHash]) expect(JSON.stringify(changeLog)).not.toContain(secret);
    const save = async (patch: object, status = 200) => { const r = await tech.patch(`/api/users/${created.id}`, { data: { fullName: created.fullName, role: created.role, active: created.active, expectedVersion: created.sessionVersion, currentPassword: adminPassword, ...patch } }); expect(r.status()).toBe(status); if (r.ok()) created = await db.user.findUniqueOrThrow({ where: { id: created.id } }); return r; };
    const oldVersion = created.sessionVersion;
    await save({ role: "TECHNICAL_ARBITER", fullName: "TTKT mới" });
    expect((await account.get("/api/tournaments")).status()).toBe(401);
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password: nextPassword } })).status()).toBe(200);
    expect((await account.get("/api/users")).status()).toBe(403);
    await save({ expectedVersion: oldVersion, active: false }, 409);
    await card.getByRole("button", { name: "Sửa / Đổi mật khẩu", exact: true }).click();
    // Tải lại danh sách vì thay đổi role vừa thực hiện qua API.
    await edit.getByRole("button", { name: "Hủy", exact: true }).click();
    await page.getByRole("button", { name: "Tải lại danh sách", exact: true }).click();
    await expect(card).toContainText("TTKT mới");
    await card.getByRole("button", { name: "Sửa / Đổi mật khẩu", exact: true }).click();
    await edit.getByRole("checkbox", { name: "Cho phép đăng nhập (bỏ chọn để khóa)", exact: true }).uncheck();
    await edit.getByLabel("Mật khẩu hiện tại của bạn", { exact: true }).fill(adminPassword);
    await edit.getByRole("button", { name: "Lưu tài khoản", exact: true }).click(); await expect(edit).toHaveCount(0);
    await expect(card).toContainText("Đã khóa");
    expect((await account.get("/api/tournaments")).status()).toBe(401);
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password: nextPassword } })).status()).toBe(401);
    created = await db.user.findUniqueOrThrow({ where: { id: created.id } });
    await save({ active: true, role: "RECORDING_ARBITER" });
    expect((await account.get("/api/tournaments")).status()).toBe(401); // mở khóa không hồi sinh cookie cũ
    expect((await account.post("/api/auth/login", { data: { username: "ui-arbiter", password: nextPassword } })).status()).toBe(200);
    // Tài khoản Admin cuối cùng: không được tự khóa/hạ quyền dù vẫn có TTKT hoạt động.
    for (const patch of [{ active: false }, { role: "RECORDING_ARBITER" }]) {
      expect((await tech.patch(`/api/users/${actor.id}`, { data: { fullName: actor.fullName, role: actor.role, active: true, expectedVersion: actor.sessionVersion, currentPassword: adminPassword, ...patch } })).status()).toBe(409);
    }
    await page.getByRole("button", { name: "Tạo tài khoản", exact: true }).click();
    await createDialog.getByLabel("Tên đăng nhập", { exact: true }).fill("backup-tech");
    await createDialog.getByLabel("Họ tên", { exact: true }).fill("TTKT dự phòng");
    await createDialog.getByLabel("Vai trò", { exact: true }).selectOption("ADMIN");
    await createDialog.getByLabel("Mật khẩu mới", { exact: true }).fill(password);
    await createDialog.getByLabel("Nhập lại mật khẩu mới", { exact: true }).fill(password);
    await createDialog.getByLabel("Mật khẩu hiện tại của bạn", { exact: true }).fill(adminPassword);
    await createDialog.getByRole("button", { name: "Lưu tài khoản", exact: true }).click(); await expect(createDialog).toHaveCount(0);
    expect((await backup.post("/api/auth/login", { data: { username: "backup-tech", password } })).status()).toBe(200);
    expect((await backup.get("/api/users")).status()).toBe(200);
    // Đổi mật khẩu chính mình cũng yêu cầu đăng nhập lại, cả cookie cũ không dùng lại được.
    const own = page.getByRole("article", { name: "Tài khoản test-admin", exact: true });
    await own.getByRole("button", { name: "Sửa / Đổi mật khẩu", exact: true }).click();
    await edit.getByLabel("Mật khẩu mới", { exact: true }).fill(nextPassword);
    await edit.getByLabel("Nhập lại mật khẩu mới", { exact: true }).fill(nextPassword);
    await edit.getByLabel("Mật khẩu hiện tại của bạn", { exact: true }).fill(adminPassword);
    await edit.getByRole("button", { name: "Lưu tài khoản", exact: true }).click(); await expect(page).toHaveURL(/\/login$/);
    expect((await tech.get("/api/users")).status()).toBe(401);
    expect((await backup.post("/api/auth/login", { data: { username: "test-admin", password: adminPassword } })).status()).toBe(401);
    expect((await backup.post("/api/auth/login", { data: { username: "test-admin", password: nextPassword } })).status()).toBe(200);
  } finally {
    // Khôi phục chỉ user test của runner, không ảnh hưởng các test khác/DB dev.
    await db.user.update({ where: { id: actor.id }, data: { passwordHash: await bcrypt.hash(adminPassword, 10), sessionVersion: { increment: 1 } } });
    await account.dispose(); await backup.dispose();
  }
});

test("19 — Admin kế thừa đầy đủ quyền TTKT: giải/import/kết quả/duyệt/projector/export/audit/xóa", async ({ page, admin, recorder }) => {
  const r = await admin.post("/api/tournaments", { data: { name: "Admin điều hành giải", totalRounds: 7 } });
  expect(r.status()).toBe(201); const t = await r.json();
  expect((await admin.patch(`/api/tournaments/${t.id}`, { data: { location: "CLB", requireTechnicalApproval: true } })).status()).toBe(200);
  await upload(admin, t.id, "pairing", pairingFile, "commit");
  expect((await admin.get(`/api/tournaments/${t.id}/imports`)).status()).toBe(200);
  const ms = await matches(admin, t.id);
  let m = await action(admin, ms[0], { type: "EDIT_RESULT", result: "DRAW", mode: "EXCEPTION", reason: "Admin phân xử" }); expect(m.status).toBe("OFFICIAL");
  m = await action(admin, m, { type: "REOPEN", reason: "Admin đối chiếu" }); expect(m.status).toBe("REOPENED");
  m = await action(admin, m, { type: "EDIT_RESULT", result: "WHITE_WIN", mode: "CONFIRM", reason: "Xác nhận lại" });
  m = await action(recorder, m, { type: "CONFIRM", side: "BLACK" });
  expect(m.status).toBe("AWAITING_CONFIRMATION");
  m = await action(admin, m, { type: "APPROVE_PUBLICATION" }); expect(m.status).toBe("OFFICIAL");
  let exception = await action(recorder, ms[1], { type: "ENTER_RESULT", result: "BLACK_FORFEIT" });
  exception = await action(admin, exception, { type: "APPROVE_EXCEPTION", reason: "Vắng mặt" }); expect(exception.status).toBe("OFFICIAL");
  expect((await admin.get(`/api/tournaments/${t.id}/live?view=projector`)).status()).toBe(200);
  expect((await admin.get(`/api/tournaments/${t.id}/audit`)).status()).toBe(200);
  expect((await admin.get(`/api/tournaments/${t.id}/rounds/2/export-xml`)).status()).toBe(200);
  expect((await admin.get(`/api/tournaments/${t.id}/export-xlsx`)).status()).toBe(200);
  await loginPage(page, admin, "/"); await expect(page).toHaveURL(/\/technical$/);
  await expect(page.getByRole("link", { name: "Quản lý tài khoản", exact: true })).toBeVisible();
  await page.goto(`/projector/${t.id}`); await expect(page.getByRole("heading", { name: t.name, exact: true })).toBeVisible();
  expect((await admin.delete(`/api/tournaments/${t.id}`, { data: { confirmName: t.name } })).status()).toBe(200);
});

test("20 — Visual review: desktop/mobile và bảng 40 bàn có kết quả chính thức", async ({ page, admin, recorder, tid }) => {
  mkdirSync(".impeccable/review", { recursive: true });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/login"); await page.screenshot({ path: ".impeccable/review/login-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: ".impeccable/review/login-mobile.png", fullPage: true });
  await admin.patch(`/api/tournaments/${tid}`, { data: { name: "Giải Cờ Vua USCC Mở Rộng 2026", organizer: "USCC Chess Club", location: "TP. Hồ Chí Minh" } });
  const ms = await matches(admin, tid);
  for (let i = 0; i < 28; i++) await action(admin, ms[i], { type: "EDIT_RESULT", result: ["WHITE_WIN", "DRAW", "BLACK_WIN"][i % 3], mode: "EXCEPTION", reason: "Dữ liệu test giao diện" });
  let disputed = await action(recorder, ms[28], { type: "ENTER_RESULT", result: "DRAW" });
  disputed = await action(recorder, disputed, { type: "DISPUTE", side: "WHITE" }); expect(disputed.status).toBe("DISPUTED");
  await loginPage(page, admin, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  // Mặc định "Tất cả bàn", đứng trước "Cần xử lý"
  const viewTabs = page.getByRole("group", { name: "Chế độ xem" }).getByRole("button");
  await expect(viewTabs.first()).toHaveText("Tất cả bàn"); await expect(viewTabs.first()).toHaveAttribute("aria-pressed", "true");
  await expect(viewTabs.nth(1)).toHaveText("Cần xử lý (1)");
  await expect(page.getByRole("article")).toHaveCount(40);
  await viewTabs.nth(1).click();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const topChrome = await page.locator(".tournament-bar").boundingBox();
  expect(topChrome!.y + topChrome!.height).toBeLessThan(190);
  const overview = await page.locator(".dashboard-overview").boundingBox();
  expect(overview!.height).toBeLessThan(120);
  await page.screenshot({ path: ".impeccable/review/technical-desktop.png", fullPage: true });
  await openSetup(page); await page.screenshot({ path: ".impeccable/review/setup-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: ".impeccable/review/technical-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Kết quả & công bố", exact: true }).click();
  await page.screenshot({ path: ".impeccable/review/technical-results-mobile.png", fullPage: true });
  const urgent = await page.getByRole("article").first().boundingBox();
  const exporting = await page.getByRole("region", { name: "Xuất kết quả", exact: true }).boundingBox();
  expect(urgent!.y).toBeLessThan(exporting!.y);
  await loginPage(page, admin, "/record"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await expect(page.locator(".record-match")).toHaveCount(40);
  await expect(page.getByRole("link", { name: "Quay lại giao diện kỹ thuật" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill("Bàn 12");
  await expect(page.locator(".record-match")).toHaveCount(1);
  await page.screenshot({ path: ".impeccable/review/record-mobile.png", fullPage: true });
  await page.getByRole("searchbox", { name: "Tìm bàn đấu" }).fill("");
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.screenshot({ path: ".impeccable/review/record-desktop.png", fullPage: true });
  await loginPage(page, admin, "/technical/users");
  await expect(page.getByRole("article").first()).toBeVisible();
  await page.screenshot({ path: ".impeccable/review/users-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: ".impeccable/review/users-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projector/${tid}`); await expect(page.locator("tbody tr")).toHaveCount(40);
  await page.getByRole("button", { name: "Ẩn thanh điều khiển", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Đã đồng bộ");
  await page.screenshot({ path: ".impeccable/review/projector-desktop.png" });
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect.poll(async () => { const box = await page.getByTestId("projector-frame").boundingBox(); return box!.x >= 0 && box!.y >= 0 && box!.x + box!.width <= 1367 && box!.y + box!.height <= 769; }).toBe(true);
  await page.screenshot({ path: ".impeccable/review/projector-laptop.png" });
  await page.getByRole("button", { name: "Hiện thanh điều khiển", exact: true }).click();
  await page.screenshot({ path: ".impeccable/review/projector-controls.png" });
});

test("21 — Nút quay lại giao diện kỹ thuật chỉ dành cho Admin và TTKT", async ({ page, admin, tech, recorder }) => {
  for (const [api, canReturn] of [[admin, true], [tech, true], [recorder, false]] as const) {
    await loginPage(page, api, "/record");
    const back = page.getByRole("link", { name: "Quay lại giao diện kỹ thuật" });
    if (canReturn) {
      await expect(back).toBeVisible();
      await expect(back).toHaveAttribute("href", "/technical");
    } else await expect(back).toHaveCount(0);
  }
});

test("22 — Bảng xếp hạng Swiss-Manager: nhập UI preview/commit, ghi đè cần xác nhận, chặn arbiter, chiếu projector", async ({ page, tech, recorder, tid }) => {
  const standingsFile = sample("Xếp hạng tạm thời-chung cuộc xuất ra..xls");
  // Oracle độc lập: đọc ô file mẫu trực tiếp
  const raw = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(standingsFile).Sheets.Sheet1, { header: 1, defval: "" });
  const expected = raw.slice(5, 85).map((r) => String(r[2]));
  expect(expected).toHaveLength(80);
  expect((await recorder.post(`/api/tournaments/${tid}/import/standings`, { multipart: { file: { name: "x.xls", mimeType: "application/octet-stream", buffer: standingsFile } } })).status()).toBe(403);

  await loginPage(page, tech, "/technical"); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  await openSetup(page);
  const input = page.getByLabel("File xếp hạng (.xls / .xlsx)", { exact: true });
  await input.setInputFiles({ name: "bad.xlsx", mimeType: "application/octet-stream", buffer: sheet([["Hạng", "STT", "Tên", "Điểm"], [1, 1, "A", "x"]]) });
  await page.getByRole("button", { name: "Xem trước bảng xếp hạng", exact: true }).click();
  await expect(page.getByText(/Lỗi dòng 2 D \(Điểm\)/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Nhập bảng xếp hạng đã xem trước", exact: true })).toBeDisabled();
  expect(await db.standings.count({ where: { tournamentId: tid } })).toBe(0);

  await input.setInputFiles({ name: "xep-hang.xls", mimeType: "application/octet-stream", buffer: standingsFile });
  await page.getByRole("button", { name: "Xem trước bảng xếp hạng", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Xếp hạng sau ván 1 · 80 kỳ thủ" })).toBeVisible();
  await page.getByRole("button", { name: "Nhập bảng xếp hạng đã xem trước", exact: true }).click();
  await expect(page.getByText(/Đã nhập Xếp hạng sau ván 1: 80 kỳ thủ/)).toBeVisible();
  const saved = await db.standings.findUniqueOrThrow({ where: { tournamentId: tid } });
  expect(JSON.parse(saved.rows).map((r: { name: string }) => r.name)).toEqual(expected);
  expect(await db.importLog.count({ where: { tournamentId: tid, kind: "STANDINGS", rowCount: 80, roundNumber: 1 } })).toBe(1);

  // Thay bảng cũ: thiếu xác nhận -> 409, không đổi dữ liệu; có xác nhận -> thay
  const v2 = sheet([["Xếp hạng sau ván 2"], ["Hạng", "STT", "Tên", "LĐ", "CLB", "Điểm", "BH:GP"], [1, 41, "Nguyễn Hồng Phúc (B)", "VIE", "UIT", "2", "1"]]);
  await upload(tech, tid, "standings", v2, "commit", "v2.xlsx", {}, 409);
  expect((await db.standings.findUniqueOrThrow({ where: { tournamentId: tid } })).title).toBe("Xếp hạng sau ván 1");
  await upload(tech, tid, "standings", standingsFile, "commit", "same.xls", { confirmOverwrite: "true" });

  // Projector: nút chuyển trên thanh trên cùng + link ?view=standings
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`/projector/${tid}`);
  await expect(page.getByRole("table", { name: "Bàn đấu cột 1" })).toBeVisible();
  await page.getByRole("button", { name: "Xem bảng xếp hạng", exact: true }).click();
  const col1 = page.getByRole("table", { name: "Bảng xếp hạng cột 1" });
  await expect(col1).toBeVisible();
  await expect(page.getByText("Xếp hạng sau ván 1", { exact: true })).toBeVisible();
  await expect(col1.getByRole("columnheader", { name: "BH:GP" })).toBeVisible();
  await expect(col1.getByRole("row").nth(1)).toContainText("Bạch Triều Vĩ");
  // Mặc định 80 người/1 trang, 2 cột x 40 dòng; nhãn là "người" chứ không phải "bàn"
  await expect(page.getByRole("table", { name: /Bảng xếp hạng cột/ }).getByRole("row")).toHaveCount(2 + 80);
  await expect(page.getByRole("table", { name: "Bảng xếp hạng cột 2" }).getByRole("row").last()).toContainText("Văn Huy Tài");
  await expect(page.getByRole("combobox", { name: "Số người mỗi trang" })).toHaveValue("80");
  await expect(page.getByRole("combobox", { name: "Chia trang theo" }).locator("option[value=boards]")).toHaveText("Số người mỗi trang");
  // 80 người: tiêu đề Hạng/Kỳ thủ/CLB/Điểm/BH:GP không bị cắt, bảng không tràn khung
  const clipped = await page.locator(".projector-table th").evaluateAll((ths) => ths.filter((th) => th.scrollWidth > th.clientWidth + 1 || th.scrollHeight > th.clientHeight + 1).map((th) => th.textContent));
  expect(clipped).toEqual([]);
  // Hạng/hệ số phụ không to hơn tên kỳ thủ khi chữ thu nhỏ cho 80 dòng
  const sizes = await page.locator(".projector-table tbody tr").first().locator("td").evaluateAll((tds) => tds.map((td) => parseFloat(getComputedStyle(td).fontSize)));
  expect(Math.max(sizes[0], sizes[4])).toBeLessThanOrEqual(sizes[1]);
  const box = await page.getByTestId("projector-boards").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
  await page.screenshot({ path: "test-results/acceptance/standings-projector-80.png" });
  await page.getByRole("combobox", { name: "Số người mỗi trang" }).selectOption("40");
  await expect(page.getByRole("table", { name: /Bảng xếp hạng cột/ }).getByRole("row")).toHaveCount(2 + 40);
  await page.getByRole("button", { name: "Trang 2", exact: true }).click();
  await expect(page.getByRole("table", { name: "Bảng xếp hạng cột 2" }).getByRole("row").last()).toContainText("Văn Huy Tài");
  await page.getByRole("combobox", { name: "Số người mỗi trang" }).selectOption("80");
  await page.getByRole("button", { name: "Xem bàn đấu", exact: true }).click();
  await expect(page.getByRole("table", { name: "Bàn đấu cột 1" })).toBeVisible();

  await page.goto(`/technical`); await page.getByRole("combobox", { name: "Giải đấu" }).selectOption(tid);
  const link = page.getByRole("link", { name: "Chiếu bảng xếp hạng ↗" });
  expect(await link.getAttribute("href")).toBe(`/projector/${tid}?view=standings`);
  await page.goto(`/projector/${tid}?view=standings`);
  await expect(page.getByRole("table", { name: "Bảng xếp hạng cột 1" })).toBeVisible();
  await page.screenshot({ path: "test-results/acceptance/standings-projector-1366.png" });

  // Xóa giải cascade luôn bảng xếp hạng
  const t = await db.tournament.findUniqueOrThrow({ where: { id: tid } });
  expect((await tech.delete(`/api/tournaments/${tid}`, { data: { confirmName: t.name } })).ok()).toBeTruthy();
  expect(await db.standings.count({ where: { tournamentId: tid } })).toBe(0);
});

test("23 — File thật Swiss-Manager: bốc thăm có miễn đấu trống ô Bàn + chân trang chess-results; xếp hạng chung cuộc 5 hệ số phụ hiển thị đủ cột", async ({ page, tech }) => {
  const footer = [["Chương trìnhSwiss-Manager được phát triển và bản quyền © của DI.Heinz Herzog, 1130 Vienna Jodlgasse 7/4/10,"], ["Mail:h.herzog@swiss-manager.at, Trang chủ http://swiss-manager.at, Người dùng:CLB, 05.06.2026"], ["Bạn có thể xem chi tiết kết quả giải trên http://chess-results.com"]];
  const created = await tech.post("/api/tournaments", { data: { name: `File thật ${randomUUID()}`, totalRounds: 7 } });
  const tid = (await created.json()).id;
  const n = 35, clubs = ["Vật Lý - Vật Lý Kỹ Thuật", "Khoa Học Và Công Nghệ Vật Lí", "Công Nghệ Thông Tin", "Điện tử Viễn thông", "Môi Trường"];
  const name = (i: number) => `Nguyễn Trần Kỳ Thủ Số ${i}`;
  const boards = Array.from({ length: 17 }, (_, i) => [i + 1, i + 1, name(i + 1), "0", "", "0", name(i + 19), i + 19]);
  const pairing = sheet([["Giải Chào mừng 20/11"], [], ["Ván 1 "], [], header, ...boards, ["", 18, name(18), "0", "", "", "Miễn đấu", ""], [], ...footer]);
  const preview = await upload(tech, tid, "pairing", pairing, "preview", "boc-tham.xlsx");
  expect(preview.errors).toEqual([]); expect(preview.summary.boards).toBe(18);
  expect(preview.warnings.map((w: { message: string }) => w.message).join()).toContain("tự gán Bàn 18");
  await upload(tech, tid, "pairing", pairing, "commit", "boc-tham.xlsx");
  const ms = await matches(tech, tid, 1);
  expect(ms).toHaveLength(18);
  expect(ms[17]).toMatchObject({ board: 18, black: null, status: "OFFICIAL", result: "BYE" });

  const standings = sheet([["Giải Chào mừng 20/11"], [], ["Xếp hạng sau cùng"], [],
    ["Hạng", "STT", "Tên", "LĐ", "CLB", "Điểm", "DE", "BH:GP", "WIN:MP/P", "BWG:MP", "BPG:MP"],
    ...Array.from({ length: n }, (_, i) => [i === n - 1 ? "" : i + 1, i + 1, name(i + 1), "VLH", clubs[i % clubs.length], i ? String(Math.max(0, 6 - Math.floor(i / 5))) : "6½", "0", i % 2 ? "31.5" : "35", "6", "3", "4"]),
    [], [], [], ...footer]);
  const sp = await upload(tech, tid, "standings", standings, "commit", "xep-hang.xlsx");
  expect(sp.title).toBe("Xếp hạng sau cùng"); expect(sp.rows).toHaveLength(n);

  for (const size of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(size);
    await loginPage(page, tech, `/projector/${tid}?view=standings`);
    const table = page.getByRole("table", { name: "Bảng xếp hạng cột 1" });
    await expect(table).toBeVisible();
    await expect(page.getByText("Xếp hạng sau cùng", { exact: true })).toBeVisible();
    await expect(page.getByRole("table", { name: /Bảng xếp hạng cột/ }).getByRole("row")).toHaveCount(2 + n);
    for (const l of ["DE", "BH:GP", "WIN:MP/P", "BWG:MP", "BPG:MP"]) await expect(table.getByRole("columnheader", { name: l, exact: true })).toBeVisible();
    // mọi tiêu đề vừa ô; tên kỳ thủ không bị ép về 0 và không bị cắt; bảng không tràn ngang/dọc
    const clipped = await page.locator(".projector-table th").evaluateAll((ths) => ths.filter((th) => th.scrollWidth > th.clientWidth + 1).map((th) => th.textContent));
    expect(clipped).toEqual([]);
    const names = await page.locator(".projector-table tbody .projector-player").evaluateAll((tds) => tds.map((td) => ({ w: td.clientWidth, cut: td.scrollWidth > td.clientWidth + 1 })));
    expect(Math.min(...names.map((x) => x.w))).toBeGreaterThan(120); expect(names.filter((x) => x.cut)).toEqual([]);
    const area = await page.getByTestId("projector-boards").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }));
    expect(area.sw).toBeLessThanOrEqual(area.cw + 1); expect(area.sh).toBeLessThanOrEqual(area.ch + 1);
    const rowBox = await table.getByRole("row").nth(1).boundingBox(); const tableBox = await table.boundingBox();
    expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(tableBox!.x + tableBox!.width + 1);
    await page.screenshot({ path: `test-results/acceptance/standings-real-${size.width}.png` });
  }
});
