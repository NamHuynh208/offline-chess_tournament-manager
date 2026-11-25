// Đọc/ghi file Swiss-Manager. Module thuần (không đụng DB) để test trực tiếp với samples/.
import * as XLSX from "xlsx";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { MatchStatus, ResultType } from "@prisma/client";
import { SM_CODE, STATUS_LABEL } from "./results";

/** row: số dòng Excel (1-based) với .xls, thứ tự thẻ <Player> với XML */
export type Issue = { row?: number; column?: string; message: string };

export const normName = (s: unknown) => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
export const nameKey = (s: unknown) => normName(s).toLocaleLowerCase("vi");

// ---------- Đầu vào 1: XML danh sách kỳ thủ ----------

export type ParsedPlayer = {
  uniqueId: string;
  lastName: string;
  firstName: string;
  fullName: string;
  club: string | null;
  federation: string | null;
  rating: number | null;
};

export function parsePlayersXml(xml: string) {
  const errors: Issue[] = [];
  const v = XMLValidator.validate(xml);
  if (v !== true) return { players: [], errors: [{ row: v.err.line, message: `XML không hợp lệ: ${v.err.msg}` }] };

  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", parseAttributeValue: false, isArray: (n) => n === "Player" }).parse(xml);
  const list: Record<string, string>[] | undefined = doc?.Players?.Player;
  if (!Array.isArray(list)) return { players: [], errors: [{ message: 'Không tìm thấy <Players><Player ... /></Players>' }] };

  const seen = new Map<string, number>();
  const players: ParsedPlayer[] = [];
  list.forEach((p, i) => {
    const row = i + 1;
    const uniqueId = normName(p.PlayerUniqueId);
    const lastName = normName(p.Lastname);
    const firstName = normName(p.Firstname);
    const rating = normName(p.Rating) === "" ? null : Number(p.Rating);
    if (!uniqueId) errors.push({ row, column: "PlayerUniqueId", message: "Thiếu mã kỳ thủ" });
    else if (seen.has(uniqueId)) errors.push({ row, column: "PlayerUniqueId", message: `Trùng mã kỳ thủ ${uniqueId} (đã có ở Player #${seen.get(uniqueId)})` });
    if (!lastName && !firstName) errors.push({ row, column: "Lastname/Firstname", message: "Thiếu họ tên" });
    if (rating !== null && !Number.isInteger(rating)) errors.push({ row, column: "Rating", message: `Rating không hợp lệ: "${p.Rating}"` });
    seen.set(uniqueId, row);
    players.push({
      uniqueId,
      lastName,
      firstName,
      fullName: normName(`${lastName} ${firstName}`),
      club: normName(p.Club) || null,
      federation: normName(p.Federation) || null,
      rating,
    });
  });
  return { players, errors };
}

// ---------- Đầu vào 2: .xls/.xlsx bốc thăm 1 vòng ----------

/** Chỉ số cột (0-based, tính từ cột đầu của vùng dữ liệu sheet). whiteSNo/blackSNo = -1: file không có STT (vd chess-results), khớp kỳ thủ theo tên */
export type ColumnMap = { board: number; whiteSNo: number; whiteName: number; blackName: number; blackSNo: number };
export const COLUMN_LABEL: Record<keyof ColumnMap, string> = {
  board: "Bàn",
  whiteSNo: "STT (Trắng)",
  whiteName: "White",
  blackName: "Black",
  blackSNo: "STT (Đen)",
};
/** blackSNo/blackName = null nghĩa là BYE (miễn đấu). Points = điểm trước vòng (null nếu không đọc được) */
export type PairingRow = {
  row: number;
  board: number;
  whiteSNo: number | null;
  whiteName: string;
  whitePoints: number | null;
  blackSNo: number | null;
  blackName: string | null;
  blackPoints: number | null;
};
/** Kỳ thủ vắng / không xếp cặp (Đen ghi "-"): không tạo ván, chỉ xuất 0 điểm trong Excel */
export type AbsentRow = { row: number; startNo: number | null; name: string };

// "1,5" / "1.5" / "1½" / "½"; cột Điểm không bắt buộc nên sai định dạng chỉ cho null
const parsePoints = (v: string | undefined) => {
  const s = (v ?? "").replace("½", ".5").replace(",", ".");
  return s && Number.isFinite(Number(s)) ? Number(s) : null;
};

const COPYRIGHT = /^(Chương\s*trình\s*Swiss-Manager|Mail:\s*h\.herzog)/i;
/** Dòng trống hoặc chân trang Swiss-Manager (bản quyền, "Bạn có thể xem chi tiết... chess-results.com"): chỉ có chữ ở cột đầu */
const isFooter = (cells: string[]) => {
  const filled = cells.filter(Boolean);
  return !filled.length || COPYRIGHT.test(filled[0]) || (filled.length === 1 && cells[0] === filled[0] && !/^\d+$/.test(filled[0]));
};
const BYE_NAME = /^(|bye|miễn đấu|không đấu|spielfrei)$/i;
// Swiss-Manager ghi "-" ở cột Đen cho kỳ thủ vắng / không xếp cặp vòng này: không phải ván đấu, bỏ hẳn
const ABSENT_NAME = /^-+$/;

// Tên cột theo ngôn ngữ/nguồn xuất (Swiss-Manager VI/EN, chess-results); so không phân biệt hoa thường, bỏ dấu chấm cuối
const PAIRING_HEADERS = {
  board: ["bàn", "bo", "board", "brd", "bd"],
  sno: ["stt", "no", "sno", "snr", "nr"],
  white: ["white", "trắng"],
  black: ["black", "đen"],
  points: ["điểm", "pts", "points"],
};
const headerKey = (s: unknown) => nameKey(s).replace(/\.$/, "");

export function parsePairingSheet(data: Uint8Array, opts: { headerRow?: number; columns?: Partial<ColumnMap> } = {}) {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  let sheet: XLSX.WorkSheet | undefined;
  try {
    const wb = XLSX.read(data, { type: "array" });
    sheet = wb.Sheets[wb.SheetNames[0]];
  } catch (e) {
    errors.push({ message: `Không đọc được file Excel: ${(e as Error).message}` });
  }
  if (!sheet?.["!ref"]) return { round: null, headerRow: null, header: [], columns: null, rows: [], absent: [], errors: errors.length ? errors : [{ message: "Sheet trống" }], warnings };

  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "", raw: true, blankrows: true });
  const off = XLSX.utils.decode_range(sheet["!ref"]).s;
  const excelRow = (i: number) => i + off.r + 1;
  const colName = (c: number) => XLSX.utils.encode_col(c + off.c);

  const headerIdx =
    opts.headerRow !== undefined
      ? opts.headerRow - 1 - off.r
      : rows.findIndex((r) => r.some((c) => PAIRING_HEADERS.board.includes(headerKey(c))) && r.some((c) => [...PAIRING_HEADERS.white, ...PAIRING_HEADERS.black].includes(headerKey(c))));
  if (headerIdx < 0 || headerIdx >= rows.length) {
    errors.push({ row: opts.headerRow, message: "Không tìm thấy dòng tiêu đề (dòng có 'Bàn'/'Bo.' và 'White'/'Black')" });
    return { round: null, headerRow: null, header: [], columns: null, rows: [], absent: [], errors, warnings };
  }

  const header = rows[headerIdx].map(normName);
  const cols = (labels: string[]) => header.flatMap((h, i) => (labels.includes(headerKey(h)) ? [i] : []));
  const stt = cols(PAIRING_HEADERS.sno);
  const pts = cols(PAIRING_HEADERS.points); // Điểm trái = Trắng, phải = Đen
  // STT bên trái = Trắng, STT bên phải = Đen; thiếu STT thì -1 (khớp theo tên)
  const columns: ColumnMap = {
    board: cols(PAIRING_HEADERS.board)[0] ?? -1,
    whiteSNo: stt.length >= 2 ? stt[0] : -1,
    whiteName: cols(PAIRING_HEADERS.white)[0] ?? -1,
    blackName: cols(PAIRING_HEADERS.black)[0] ?? -1,
    blackSNo: stt.length >= 2 ? stt[stt.length - 1] : -1,
    ...opts.columns,
  };
  for (const k of ["board", "whiteName", "blackName"] as const) {
    if (!Number.isInteger(columns[k]) || columns[k] < 0) errors.push({ row: excelRow(headerIdx), column: COLUMN_LABEL[k], message: `Thiếu cột "${COLUMN_LABEL[k]}"` });
  }
  const hasSNo = columns.whiteSNo >= 0 && columns.blackSNo >= 0;
  if (!hasSNo) warnings.push({ row: excelRow(headerIdx), message: "File không có cột STT: kỳ thủ sẽ được khớp theo tên" });

  let round: number | null = null;
  for (const r of rows.slice(0, headerIdx)) {
    const m = r.map(normName).join(" ").match(/\b(?:Ván|Round)\s+(\d+)/i);
    if (m) round = Number(m[1]);
  }
  if (errors.length) return { round, headerRow: excelRow(headerIdx), header, columns, rows: [], absent: [], errors, warnings };

  const pairings: PairingRow[] = [];
  const absent: AbsentRow[] = [];
  const boards = new Map<number, number>();
  const snos = new Map<number, number>();
  const names = new Map<string, { sno: number; row: number }>();

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const cells = r.map(normName);
    if (isFooter(cells)) continue;

    const row = excelRow(i);
    const rowErrors: Issue[] = [];
    const int = (k: keyof ColumnMap) => {
      const v = cells[columns[k]] ?? "";
      if (/^\d+$/.test(v) && Number(v) > 0) return Number(v);
      rowErrors.push({ row, column: `${colName(columns[k])} (${COLUMN_LABEL[k]})`, message: v ? `Không phải số nguyên dương: "${v}"` : "Ô trống" });
      return 0;
    };
    const rawBlackName = cells[columns.blackName] ?? "";
    const noBlackSNo = !hasSNo || (cells[columns.blackSNo] ?? "") === "";
    if (noBlackSNo && ABSENT_NAME.test(rawBlackName)) {
      const sno = cells[columns.whiteSNo] ?? "";
      absent.push({ row, startNo: hasSNo && /^\d+$/.test(sno) ? Number(sno) : null, name: cells[columns.whiteName] ?? "" });
      warnings.push({ row, message: `"${cells[columns.whiteName]}" vắng / không xếp cặp vòng này (cột Đen ghi "-"): không hiện ván, chỉ ghi 0 điểm trong file Excel xuất` });
      continue;
    }
    const isBye = noBlackSNo && BYE_NAME.test(rawBlackName);
    // Swiss-Manager để trống ô Bàn ở dòng miễn đấu: tạm 0, gán số bàn kế tiếp sau khi đọc hết
    const board = isBye && !cells[columns.board] ? 0 : int("board");
    const whiteSNo = hasSNo ? int("whiteSNo") : null;
    const whiteName = cells[columns.whiteName] ?? "";
    if (!whiteName) rowErrors.push({ row, column: `${colName(columns.whiteName)} (White)`, message: "Thiếu tên kỳ thủ Trắng" });
    const blackSNo = isBye || !hasSNo ? null : int("blackSNo");
    const blackName = isBye ? null : rawBlackName;
    if (!isBye && !blackName) rowErrors.push({ row, column: `${colName(columns.blackName)} (Black)`, message: "Thiếu tên kỳ thủ Đen" });

    if (board && boards.has(board)) rowErrors.push({ row, column: `${colName(columns.board)} (Bàn)`, message: `Trùng số bàn ${board} (đã có ở dòng ${boards.get(board)})` });
    for (const [sno, name, side] of [[whiteSNo, whiteName, "Trắng"], [blackSNo, blackName, "Đen"]] as const) {
      if (!hasSNo && name) {
        // không có STT thì tên là khóa duy nhất: trùng tên không phân biệt được 2 người
        const prev = names.get(nameKey(name));
        if (prev) rowErrors.push({ row, column: side, message: `Tên "${name}" xuất hiện nhiều lần (đã có ở dòng ${prev.row}); file không có STT nên không phân biệt được` });
        names.set(nameKey(name), { sno: 0, row });
      }
      if (!sno || !name) continue;
      if (snos.has(sno)) rowErrors.push({ row, column: `STT (${side})`, message: `Kỳ thủ STT ${sno} xuất hiện nhiều lần (đã có ở dòng ${snos.get(sno)})` });
      const prev = names.get(nameKey(name));
      if (prev && prev.sno !== sno) warnings.push({ row, message: `Trùng tên "${name}" với STT ${prev.sno} ở dòng ${prev.row}` });
      snos.set(sno, row);
      names.set(nameKey(name), { sno, row });
    }
    if (board) boards.set(board, row);

    if (rowErrors.length) errors.push(...rowErrors);
    else
      pairings.push({
        row,
        board,
        whiteSNo,
        whiteName,
        whitePoints: pts.length >= 2 ? parsePoints(cells[pts[0]]) : null,
        blackSNo,
        blackName,
        blackPoints: pts.length >= 2 && !isBye ? parsePoints(cells[pts[pts.length - 1]]) : null,
      });
  }
  let lastBoard = Math.max(0, ...boards.keys());
  for (const p of pairings) {
    if (p.board) continue;
    p.board = ++lastBoard;
    warnings.push({ row: p.row, message: `Dòng miễn đấu của "${p.whiteName}" không có số bàn trong file, tự gán Bàn ${p.board}` });
  }
  if (!pairings.length && !errors.length) errors.push({ message: "Không có ván đấu nào sau dòng tiêu đề" });

  return { round, headerRow: excelRow(headerIdx), header, columns, rows: pairings, absent, errors, warnings };
}

// ---------- Đầu vào 3: .xls/.xlsx bảng xếp hạng (tạm thời / chung cuộc) ----------

/** Điểm/hệ số phụ giữ nguyên chuỗi trong file (vd "1½", "0") để hiển thị đúng như Swiss-Manager */
export type StandingRow = { row: number; rank: number; startNo: number | null; name: string; federation: string | null; club: string | null; points: string; tiebreaks: string[] };

// Tiếng Việt + tiếng Anh vì Swiss-Manager xuất theo ngôn ngữ giao diện
const STANDING_HEADERS = {
  rank: ["Hạng", "Rk.", "Rk", "Rank"],
  startNo: ["STT", "SNo", "Snr", "No."],
  name: ["Tên", "Name"],
  federation: ["LĐ", "FED", "Fed"],
  club: ["CLB", "Club", "Club/City"],
  points: ["Điểm", "Pts.", "Pts", "Points"],
};

export function parseStandingsSheet(data: Uint8Array) {
  const errors: Issue[] = [];
  const empty = { title: "", round: null as number | null, headerRow: null as number | null, tiebreakLabels: [] as string[], rows: [] as StandingRow[] };
  let sheet: XLSX.WorkSheet | undefined;
  try {
    const wb = XLSX.read(data, { type: "array" });
    sheet = wb.Sheets[wb.SheetNames[0]];
  } catch (e) {
    errors.push({ message: `Không đọc được file Excel: ${(e as Error).message}` });
  }
  if (!sheet?.["!ref"]) return { ...empty, errors: errors.length ? errors : [{ message: "Sheet trống" }] };

  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "", raw: false, blankrows: true });
  const off = XLSX.utils.decode_range(sheet["!ref"]).s;
  const excelRow = (i: number) => i + off.r + 1;
  const colName = (c: number) => XLSX.utils.encode_col(c + off.c);
  const find = (header: string[], names: string[]) => header.findIndex((h) => names.some((n) => n.toLowerCase() === h.toLowerCase()));

  const headerIdx = rows.findIndex((r) => {
    const h = r.map(normName);
    return find(h, STANDING_HEADERS.name) >= 0 && find(h, STANDING_HEADERS.points) >= 0 && find(h, STANDING_HEADERS.rank) >= 0;
  });
  if (headerIdx < 0) return { ...empty, errors: [{ message: "Không tìm thấy dòng tiêu đề bảng xếp hạng (dòng có 'Hạng', 'Tên', 'Điểm')" }] };

  const header = rows[headerIdx].map(normName);
  const col = Object.fromEntries(Object.entries(STANDING_HEADERS).map(([k, names]) => [k, find(header, names)])) as Record<keyof typeof STANDING_HEADERS, number>;
  // mọi cột có tiêu đề nằm sau "Điểm" là hệ số phụ (BH, GP, SB...)
  const tiebreakCols = header.flatMap((h, i) => (i > col.points && h ? [i] : []));

  let title = "";
  let round: number | null = null;
  for (const r of rows.slice(0, headerIdx)) {
    const text = r.map(normName).filter(Boolean).join(" ");
    const m = text.match(/\b(?:ván|round)\s+(\d+)/i);
    // "Xếp hạng sau ván 3" (tạm thời) hoặc "Xếp hạng sau cùng" (chung cuộc, không có số ván)
    if (m || /xếp hạng|rank|standing/i.test(text)) title = text;
    if (m) round = Number(m[1]);
  }

  const standings: StandingRow[] = [];
  const snos = new Map<number, number>();
  let lastRank = 0;
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const cells = rows[i].map(normName);
    if (isFooter(cells)) continue;
    const row = excelRow(i);
    const rowErrors: Issue[] = [];
    const rankText = cells[col.rank] ?? "";
    // Swiss-Manager để trống ô Hạng khi đồng hạng với dòng trên
    let rank = lastRank;
    if (rankText) {
      if (/^\d+$/.test(rankText) && Number(rankText) > 0) rank = Number(rankText);
      else rowErrors.push({ row, column: `${colName(col.rank)} (Hạng)`, message: `Không phải số nguyên dương: "${rankText}"` });
    } else if (!lastRank) rowErrors.push({ row, column: `${colName(col.rank)} (Hạng)`, message: "Dòng đầu tiên phải có hạng" });
    const name = cells[col.name] ?? "";
    if (!name) rowErrors.push({ row, column: `${colName(col.name)} (Tên)`, message: "Thiếu tên kỳ thủ" });
    const points = cells[col.points] ?? "";
    if (parsePoints(points) === null) rowErrors.push({ row, column: `${colName(col.points)} (Điểm)`, message: points ? `Điểm không hợp lệ: "${points}"` : "Thiếu điểm" });
    const snoText = col.startNo >= 0 ? cells[col.startNo] ?? "" : "";
    const startNo = /^\d+$/.test(snoText) ? Number(snoText) : null;
    if (snoText && startNo === null) rowErrors.push({ row, column: `${colName(col.startNo)} (STT)`, message: `Không phải số: "${snoText}"` });
    if (startNo !== null && snos.has(startNo)) rowErrors.push({ row, column: `${colName(col.startNo)} (STT)`, message: `STT ${startNo} xuất hiện nhiều lần (đã có ở dòng ${snos.get(startNo)})` });
    if (startNo !== null) snos.set(startNo, row);
    if (rank) lastRank = rank;

    if (rowErrors.length) errors.push(...rowErrors);
    else
      standings.push({
        row,
        rank,
        startNo,
        name,
        federation: col.federation >= 0 ? cells[col.federation] || null : null,
        club: col.club >= 0 ? cells[col.club] || null : null,
        points,
        tiebreaks: tiebreakCols.map((c) => cells[c] ?? ""),
      });
  }
  if (!standings.length && !errors.length) errors.push({ message: "Không có kỳ thủ nào sau dòng tiêu đề" });
  return { title: title || "Bảng xếp hạng", round, headerRow: excelRow(headerIdx), tiebreakLabels: tiebreakCols.map((c) => header[c]), rows: standings, errors };
}

// ---------- Đầu ra 1: XML kết quả nhập lại Swiss-Manager ----------

export type ExportMatch = {
  round: number;
  board: number;
  status: MatchStatus;
  result: ResultType | null;
  white: { startNo: number | null; uniqueId?: string | null; fullName: string; club?: string | null };
  black: { startNo: number | null; uniqueId?: string | null; fullName: string; club?: string | null } | null;
};

/** Chỉ ván OFFICIAL. BYE bỏ qua: Swiss-Manager đã tự xếp miễn đấu khi bốc thăm. Định dạng giống hệt file mẫu (CRLF). */
export function buildResultsXml(matches: ExportMatch[]) {
  const lines = matches
    .filter((m) => m.status === "OFFICIAL" && m.result && m.result !== "BYE" && m.white.startNo && m.black?.startNo)
    .sort((a, b) => a.round - b.round || a.board - b.board)
    .map((m) => `  <Result Round="${m.round}" PlayerWhiteSNo="${m.white.startNo}" PlayerBlackSNo="${m.black!.startNo}" Res="${SM_CODE[m.result!]}" />`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Results>", ...lines, "</Results>", ""].join("\r\n");
}

// ---------- Đầu ra 2: Excel kết quả (FR-09) ----------

const XLSX_HEADER = ["Vòng", "Bàn", "STT Trắng", "Mã Trắng", "Trắng", "CLB Trắng", "Kết quả", "STT Đen", "Mã Đen", "Đen", "CLB Đen", "Trạng thái"];

/** Mỗi trạng thái được chọn là 1 sheet riêng để đối soát */
/** absent: kỳ thủ vắng theo vòng, nằm cuối sheet Chính thức với 0 điểm. Miễn đấu ghi rõ được 1 điểm. */
export function buildResultsWorkbook(info: { tournamentName: string; scope: string; generatedAt: string }, statuses: MatchStatus[], matches: ExportMatch[], absent: { round: number; startNo: number | null; fullName: string }[] = []) {
  const wb = XLSX.utils.book_new();
  for (const status of statuses) {
    const rows: (string | number)[][] = matches
      .filter((m) => m.status === status)
      .sort((a, b) => a.round - b.round || a.board - b.board)
      .map((m) => [
        m.round,
        m.board,
        m.white.startNo ?? "",
        m.white.uniqueId ?? "",
        m.white.fullName,
        m.white.club ?? "",
        m.result === "BYE" ? "1 (miễn đấu)" : m.result ? SM_CODE[m.result] : "",
        m.black?.startNo ?? "",
        m.black?.uniqueId ?? "",
        m.black?.fullName ?? "(miễn đấu)",
        m.black?.club ?? "",
        STATUS_LABEL[m.status],
      ]);
    if (status === "OFFICIAL")
      for (const a of [...absent].sort((x, y) => x.round - y.round)) rows.push([a.round, "", a.startNo ?? "", "", a.fullName, "", "0 (vắng)", "", "", "(vắng)", "", "Vắng"]);
    const ws = XLSX.utils.aoa_to_sheet([
      ["Giải", info.tournamentName],
      ["Phạm vi", info.scope],
      ["Trạng thái", STATUS_LABEL[status]],
      ["Thời điểm tạo", info.generatedAt],
      [],
      XLSX_HEADER,
      ...rows,
    ]);
    ws["!cols"] = XLSX_HEADER.map((h) => ({ wch: ["Trắng", "Đen"].includes(h) ? 28 : 12 }));
    XLSX.utils.book_append_sheet(wb, ws, STATUS_LABEL[status]);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}
