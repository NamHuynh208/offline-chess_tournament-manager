// Chạy: npm test — kiểm tra parser/exporter với 3 file thật trong samples/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as XLSX from "xlsx";
import { XMLParser } from "fast-xml-parser";
import { buildResultsWorkbook, buildResultsXml, nameKey, parsePairingSheet, parsePlayersXml, parseStandingsSheet, type ExportMatch } from "../src/lib/swiss-manager";
import { parseProjectorSettings } from "../src/lib/projector";
import { RESULT_FROM_CODE } from "../src/lib/results";

const sample = (f: string) => readFileSync(new URL(`../samples/${f}`, import.meta.url));
const test = (name: string, fn: () => void) => {
  fn();
  console.log(`✔ ${name}`);
};

// 1. XML danh sách kỳ thủ
const players = parsePlayersXml(sample("Nhập_danh_sách_ban_đầu(không cần quan tâm).xml").toString("utf8"));
test("XML danh sách: 80 kỳ thủ, không lỗi, đủ CLB/Liên đoàn", () => {
  assert.deepEqual(players.errors, []);
  assert.equal(players.players.length, 80);
  assert.deepEqual(players.players[0], {
    uniqueId: "1", lastName: "Nguyễn", firstName: "Hồng Phúc (B)", fullName: "Nguyễn Hồng Phúc (B)",
    club: "UIT", federation: "VIE", rating: 0,
  });
});

// 2. XLS bốc thăm
const pairing = parsePairingSheet(sample("Kết quả bốc thăm xuất ra.xls"));
test("XLS bốc thăm: dò header dòng 5, vòng 1, đúng 40 bàn, bỏ dòng bản quyền", () => {
  assert.deepEqual(pairing.errors, []);
  assert.equal(pairing.headerRow, 5);
  assert.equal(pairing.round, 1);
  assert.equal(pairing.rows.length, 40);
  assert.deepEqual(pairing.rows.map((r) => r.board), Array.from({ length: 40 }, (_, i) => i + 1));
  assert.deepEqual(pairing.rows[0], { row: 6, board: 1, whiteSNo: 1, whiteName: "Bạch Triều Vĩ", whitePoints: 0, blackSNo: 41, blackName: "Nguyễn Hồng Phúc (B)", blackPoints: 0 });
  assert.deepEqual(pairing.rows[39], { row: 45, board: 40, whiteSNo: 80, whiteName: "Võ Phạm Thiên Phúc", whitePoints: 0, blackSNo: 40, blackName: "Nguyễn Hồng Phúc (A)", blackPoints: 0 });
  const snos = pairing.rows.flatMap((r) => [r.whiteSNo, r.blackSNo]).sort((a, b) => a! - b!);
  assert.deepEqual(snos, Array.from({ length: 80 }, (_, i) => i + 1));
});
test("Mọi tên trong XLS khớp đúng 1 kỳ thủ trong XML (STT ≠ PlayerUniqueId)", () => {
  const byName = new Map(players.players.map((p) => [nameKey(p.fullName), p]));
  assert.equal(byName.size, 80);
  for (const r of pairing.rows) for (const n of [r.whiteName, r.blackName!]) assert.ok(byName.has(nameKey(n)), n);
  assert.equal(byName.get(nameKey("Nguyễn Hồng Phúc (B)"))!.uniqueId, "1"); // nhưng STT = 41
});

// 3. Lỗi chi tiết theo dòng/cột + mapping cột thủ công
const sheetBytes = (aoa: unknown[][]) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "S");
  return new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
};
const H = ["Bàn", "STT", "White", "Điểm", "KQ", "Điểm", "Black", "STT"];
test("Báo lỗi trùng bàn, sai số, trùng kỳ thủ; nhận BYE", () => {
  const p = parsePairingSheet(sheetBytes([
    ["Ván 3"], H,
    [1, 1, "A", 0, "", 0, "B", 2],
    [1, 3, "C", 0, "", 0, "D", 4],
    [2, "x", "E", 0, "", 0, "F", 6],
    [3, 7, "G", 0, "", 0, "H", 1],
    [4, 9, "I", "1,5", "", "", "bye", ""],
    ["Chương trìnhSwiss-Manager được phát triển..."],
  ]));
  assert.equal(p.round, 3);
  assert.deepEqual(p.errors, [
    { row: 4, column: "A (Bàn)", message: "Trùng số bàn 1 (đã có ở dòng 3)" },
    { row: 5, column: "B (STT (Trắng))", message: 'Không phải số nguyên dương: "x"' },
    { row: 6, column: "STT (Đen)", message: "Kỳ thủ STT 1 xuất hiện nhiều lần (đã có ở dòng 3)" },
  ]);
  assert.deepEqual(p.rows.at(-1), { row: 7, board: 4, whiteSNo: 9, whiteName: "I", whitePoints: 1.5, blackSNo: null, blackName: null, blackPoints: null });
});
test("Thiếu cột -> lỗi; chỉnh mapping cột thủ công -> đọc được", () => {
  assert.deepEqual(parsePairingSheet(sheetBytes([["Bàn", "White", "#"], [1, "A", "B"]])).errors.map((e) => e.column), ["Black"]);
  const aoa = [["Bàn", "#", "White", "Black", "#"], [1, 1, "A", "B", 2]];
  assert.equal(parsePairingSheet(sheetBytes(aoa)).rows[0].blackSNo, null); // không nhận ra STT -> khớp theo tên
  const p = parsePairingSheet(sheetBytes(aoa), { columns: { whiteSNo: 1, blackSNo: 4 } });
  assert.deepEqual(p.errors, []);
  assert.equal(p.rows[0].blackSNo, 2);
});
test("Bốc thăm thật có kỳ thủ vắng: 'Miễn đấu' giữ là BYE, Đen ghi '-' bị bỏ hẳn", () => {
  const p = parsePairingSheet(sample("Bốc thăm có kỳ thủ vắng.xls"));
  assert.deepEqual(p.errors, []);
  assert.equal(p.round, 3);
  assert.equal(p.rows.length, 17);
  assert.deepEqual(p.rows.at(-1), { row: 22, board: 17, whiteSNo: 28, whiteName: "Trần Kim Quyên", whitePoints: 0, blackSNo: null, blackName: null, blackPoints: null });
  assert.deepEqual(p.warnings.map((w) => w.row), [23, 24]);
  assert.deepEqual(p.absent, [{ row: 23, startNo: 9, name: "Hoàng Gia Hưng" }, { row: 24, startNo: 11, name: "Huỳnh Minh Triết" }]);
  assert.ok(!p.rows.some((r) => ["Hoàng Gia Hưng", "Huỳnh Minh Triết"].includes(r.whiteName)));
});
test("Bốc thăm chess-results (.xlsx, tiêu đề Bo./Pts./Result, không có STT): đọc theo tên", () => {
  const p = parsePairingSheet(sample("Bốc thăm chess-results.xlsx"));
  assert.deepEqual(p.errors, []);
  assert.equal(p.round, 1);
  assert.equal(p.rows.length, 10);
  assert.deepEqual(p.rows[0], { row: 7, board: 1, whiteSNo: null, whiteName: "Đặng Ngọc Ngân Giang", whitePoints: 0, blackSNo: null, blackName: "Nguyễn Phú An", blackPoints: 0 });
  assert.equal(p.rows.at(-1)!.board, 10); // bỏ dòng trống + 2 dòng chân trang chess-results
  assert.ok(p.warnings.some((w) => w.message.includes("không có cột STT")));
  // tiêu đề tiếng Anh có No. vẫn lấy STT; không STT thì trùng tên là lỗi, miễn đấu nhận theo tên
  const en = parsePairingSheet(sheetBytes([["Round 4"], ["Bo.", "No.", "White", "Pts.", "Result", "Pts.", "Black", "No."], [1, 5, "A", 1, "", "1½", "B", 9]]));
  assert.deepEqual([en.round, en.rows[0].whiteSNo, en.rows[0].blackSNo, en.rows[0].blackPoints], [4, 5, 9, 1.5]);
  const dup = parsePairingSheet(sheetBytes([["Bo.", "White", "Black"], [1, "A", "B"], [2, "a", "C"], [3, "D", "bye"]]));
  assert.deepEqual(dup.errors.map((e) => e.row), [3]);
  assert.equal(dup.rows.at(-1)!.blackName, null);
});

// 4. Xuất XML Swiss-Manager khớp từng byte với file mẫu
const resultsXml = sample("Kết_quả_sau_khi_đấu_nhập_vào_SM.xml").toString("utf8");
const parsedResults = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", isArray: () => true, parseAttributeValue: false })
  .parse(resultsXml).Results[0].Result as Record<string, string>[];
const official: ExportMatch[] = parsedResults.map((r, i) => ({
  round: Number(r.Round), board: i + 1, status: "OFFICIAL", result: RESULT_FROM_CODE[r.Res],
  white: { startNo: Number(r.PlayerWhiteSNo), fullName: `W${i}` },
  black: { startNo: Number(r.PlayerBlackSNo), fullName: `B${i}` },
}));
test("XML kết quả: sinh lại giống hệt file mẫu (40 ván, CRLF, UTF-8)", () => {
  assert.equal(official.length, 40);
  assert.ok(official.every((m) => m.result), "mọi mã Res đều map được");
  assert.equal(buildResultsXml([...official].reverse()), resultsXml);
});
test("XML kết quả: bỏ ván chưa OFFICIAL và BYE", () => {
  const extra: ExportMatch[] = [
    { ...official[0], board: 41, status: "DISPUTED" },
    { ...official[0], board: 42, status: "AWAITING_CONFIRMATION" },
    { ...official[0], board: 43, result: "BYE", black: null },
  ];
  assert.equal(buildResultsXml([...official, ...extra]), resultsXml);
});

// 5. Excel FR-09
test("Excel: 1 sheet / trạng thái, có thông tin giải + dữ liệu ván", () => {
  const ms: ExportMatch[] = [...official.slice(0, 3), { ...official[3], status: "DISPUTED" }];
  const wb = XLSX.read(buildResultsWorkbook({ tournamentName: "USCC 2026", scope: "Vòng 1", generatedAt: "27/10/2026 10:00:00" }, ["OFFICIAL", "DISPUTED"], ms));
  assert.deepEqual(wb.SheetNames, ["Chính thức", "Có bất đồng"]);
  const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Chính thức"], { header: 1 });
  assert.deepEqual(rows[0], ["Giải", "USCC 2026"]);
  assert.equal(rows[5][0], "Vòng");
  assert.equal(rows.length, 6 + 3);
  assert.deepEqual(rows[6], [1, 1, 1, "", "W0", "", "1/2", 41, "", "B0", "", "Chính thức"]);
  assert.equal(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Có bất đồng"], { header: 1 }).length, 6 + 1);
});
test("Excel: miễn đấu ghi 1 điểm; kỳ thủ vắng thêm cuối sheet Chính thức với 0 điểm, không vào sheet khác", () => {
  const ms: ExportMatch[] = [official[0], { ...official[1], board: 2, result: "BYE", black: null }];
  const wb = XLSX.read(buildResultsWorkbook({ tournamentName: "T", scope: "Vòng 3", generatedAt: "x" }, ["OFFICIAL", "DISPUTED"], ms, [{ round: 3, startNo: 9, fullName: "Hoàng Gia Hưng" }]));
  const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Chính thức"], { header: 1, defval: "" });
  assert.equal(rows[7][6], "1 (miễn đấu)");
  assert.deepEqual(rows[8], [3, "", 9, "", "Hoàng Gia Hưng", "", "0 (vắng)", "", "", "(vắng)", "", "Vắng"]);
  assert.equal(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Có bất đồng"], { header: 1 }).length, 6);
});

// 6. Bảng xếp hạng Swiss-Manager
test("XLS xếp hạng: tiêu đề/ván, 80 kỳ thủ, đồng hạng kế thừa hạng dòng trên, cột phụ BH:GP, bỏ dòng bản quyền", () => {
  const s = parseStandingsSheet(sample("Xếp hạng tạm thời-chung cuộc xuất ra..xls"));
  assert.deepEqual(s.errors, []);
  assert.equal(s.title, "Xếp hạng sau ván 1");
  assert.equal(s.round, 1);
  assert.deepEqual(s.tiebreakLabels, ["BH:GP"]);
  assert.equal(s.rows.length, 80);
  assert.deepEqual(s.rows[0], { row: 6, rank: 1, startNo: 1, name: "Bạch Triều Vĩ", federation: "VIE", club: "IUC", points: "1", tiebreaks: ["0"] });
  assert.equal(s.rows[1].rank, 1); // ô Hạng trống = đồng hạng
  assert.deepEqual(s.rows.at(-1), { row: 85, rank: 42, startNo: 79, name: "Văn Huy Tài", federation: "VIE", club: "FPT", points: "0", tiebreaks: ["1"] });
  assert.ok(s.rows.every((r, i) => i === 0 || r.rank >= s.rows[i - 1].rank));
});
test("XLS xếp hạng: báo lỗi dòng/cột (hạng đầu trống, điểm sai, trùng STT) và tiêu đề tiếng Anh", () => {
  const bad = parseStandingsSheet(sheetBytes([["Hạng", "STT", "Tên", "Điểm"], ["", 1, "A", "1"], [2, 2, "B", "x"], [3, 2, "C", "1½"]]));
  assert.deepEqual(bad.errors.map((e) => [e.row, e.column]), [[2, "A (Hạng)"], [3, "D (Điểm)"], [4, "B (STT)"]]);
  const en = parseStandingsSheet(sheetBytes([["Final ranking after round 7"], ["Rk.", "SNo", "Name", "FED", "Club", "Pts.", "TB1", "TB2"], [1, 4, "D", "VIE", "X", "6½", "30", "25"]]));
  assert.deepEqual([en.round, en.tiebreakLabels, en.rows[0].points], [7, ["TB1", "TB2"], "6½"]);
  assert.match(parseStandingsSheet(sheetBytes([["Bàn", "White"]])).errors[0].message, /tiêu đề bảng xếp hạng/);
});
// Cấu trúc file thật của giải (11/2026): dòng miễn đấu trống ô Bàn, thêm dòng chân trang chess-results, xếp hạng chung cuộc nhiều hệ số phụ
const FOOTER = [
  ["Chương trìnhSwiss-Manager được phát triển và bản quyền © của DI.Heinz Herzog, 1130 Vienna Jodlgasse 7/4/10,"],
  ["Mail:h.herzog@swiss-manager.at, Trang chủ http://swiss-manager.at, Người dùng:CLB, 05.06.2026"],
  ["Bạn có thể xem chi tiết kết quả giải trên http://chess-results.com"],
];
test("XLS bốc thăm thật: miễn đấu trống ô Bàn được gán bàn kế tiếp, bỏ cả 3 dòng chân trang", () => {
  const p = parsePairingSheet(sheetBytes([["Giải Chào mừng 20/11"], [], ["Ván 1 "], [], H,
    [1, 19, "A", "0", "", "0", "B", 1], [2, 2, "C", "0", "", "0", "D", 20],
    ["", 16, "E", "0", "", "", "Miễn đấu", ""], [], ...FOOTER]));
  assert.deepEqual(p.errors, []);
  assert.equal(p.round, 1);
  assert.deepEqual(p.rows.map((r) => r.board), [1, 2, 3]);
  assert.deepEqual(p.rows[2], { row: 8, board: 3, whiteSNo: 16, whiteName: "E", whitePoints: 0, blackSNo: null, blackName: null, blackPoints: null });
  assert.match(p.warnings[0].message, /tự gán Bàn 3/);
  // dòng thường thiếu số bàn vẫn là lỗi
  assert.deepEqual(parsePairingSheet(sheetBytes([H, ["", 1, "A", 0, "", 0, "B", 2]])).errors.map((e) => e.column), ["A (Bàn)"]);
});
test("XLS xếp hạng thật: 'Xếp hạng sau cùng' (không có số ván), 5 hệ số phụ, CLB tên dài, dòng trống + chân trang cuối file", () => {
  const s = parseStandingsSheet(sheetBytes([["Giải Chào mừng 20/11"], [], ["Xếp hạng sau cùng"], [],
    ["Hạng", "STT", "Tên", "LĐ", "CLB", "Điểm", "DE", "BH:GP", "WIN:MP/P", "BWG:MP", "BPG:MP"],
    [1, 15, "A", "VLH", "Vật Lý - Vật Lý Kỹ Thuật", "6½", "0", "35", "6", "3", "4"],
    [2, 9, "B", "FIT", "Công Nghệ Thông Tin", "0", "0", "0", "0", "0", "0"], ["", 11, "C", "TTH", "Toán - Tin Học", "0", "0", "0", "0", "0", "0"],
    [], [], ...FOOTER]));
  assert.deepEqual(s.errors, []);
  assert.equal(s.title, "Xếp hạng sau cùng"); assert.equal(s.round, null);
  assert.deepEqual(s.tiebreakLabels, ["DE", "BH:GP", "WIN:MP/P", "BWG:MP", "BPG:MP"]);
  assert.deepEqual(s.rows.map((r) => [r.rank, r.club, r.points]), [[1, "Vật Lý - Vật Lý Kỹ Thuật", "6½"], [2, "Công Nghệ Thông Tin", "0"], [2, "Toán - Tin Học", "0"]]);
  assert.deepEqual(s.rows[0].tiebreaks, ["0", "35", "6", "3", "4"]);
});
test("Projector: chế độ xem chỉ nhận boards/standings từ localStorage", () => {
  assert.equal(parseProjectorSettings({ view: "standings" }).view, "standings");
  assert.equal(parseProjectorSettings({ view: "<script>" }).view, "boards");
  assert.equal(parseProjectorSettings({}).standingsPerPage, 80);
  assert.equal(parseProjectorSettings({ standingsPerPage: 40 }).standingsPerPage, 40);
  assert.equal(parseProjectorSettings({ standingsPerPage: 1e9 }).standingsPerPage, 80);
});

console.log("\nTất cả kiểm thử đều PASS");
