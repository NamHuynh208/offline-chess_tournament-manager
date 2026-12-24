// Dữ liệu bịa cho bản demo: không có kỳ thủ, câu lạc bộ hay giải nào có thật. Mọi ngày giờ tính theo `now`.
const HOUR = 3600e3, DAY = 24 * HOUR;
const LAST = ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Phan", "Vũ", "Đặng", "Bùi", "Đỗ", "Hồ", "Ngô", "Dương", "Lý"];
const MIDDLE = ["Minh", "Gia", "Thanh", "Hoài", "Nhật", "Bảo", "Khánh", "Quốc", "Thùy", "Đức", "Ngọc"];
const FIRST = ["An", "Bình", "Châu", "Duy", "Giang", "Hà", "Huy", "Khoa", "Lam", "Linh", "Mai", "Nam", "Nhi", "Phong", "Quân", "Sơn", "Thảo", "Trí", "Uyên", "Vy"];
const CLUBS = ["CLB Mã Trắng", "CLB Tốt Thép", "CLB Sông Xanh", "CLB Xe Đêm", "ĐH Mẫu Số Một", "THPT Hoa Phượng", "Tự do"];

/** Ngẫu nhiên có hạt giống: mỗi lần seed ra cùng một bộ dữ liệu */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const makePlayers = (tid, count, offset) =>
  Array.from({ length: count }, (_, i) => {
    const n = i + offset;
    const lastName = `${LAST[n % LAST.length]} ${MIDDLE[(n * 3) % MIDDLE.length]}`, firstName = FIRST[(n * 7) % FIRST.length];
    return { id: `${tid}-p${i + 1}`, tournamentId: tid, startNo: i + 1, uniqueId: String(900001 + n), lastName, firstName, fullName: `${lastName} ${firstName}`, club: CLUBS[(n * 5) % CLUBS.length], federation: "VIE", rating: 2050 - i * 18 };
  });

/** Bốc thăm kiểu Thụy Sĩ giản lược: ghép người gần điểm nhất chưa gặp nhau; lẻ người thì người thấp điểm nhất chưa miễn đấu nghỉ. */
function pair(players, st) {
  const order = [...players].sort((a, b) => st[b.id].points - st[a.id].points || a.startNo - b.startNo);
  const bye = order.length % 2 ? order.splice(order.findLastIndex((p) => !st[p.id].bye), 1)[0] : null;
  const solve = (rest) => {
    if (!rest.length) return [];
    const [a, ...others] = rest;
    for (const b of others) {
      if (st[a.id].met.includes(b.id)) continue;
      const tail = solve(others.filter((p) => p !== b));
      if (tail) return [st[a.id].whites <= st[b.id].whites ? [a, b] : [b, a], ...tail];
    }
    return null;
  };
  return [...solve(order), ...(bye ? [[bye, null]] : [])];
}

const SCORE = { WHITE_WIN: [1, 0], BLACK_WIN: [0, 1], DRAW: [0.5, 0.5], WHITE_FORFEIT: [0, 1], BLACK_FORFEIT: [1, 0], DOUBLE_FORFEIT: [0, 0], BYE: [1, 0] };
/** Ai phải xác nhận, giống confirmers() trong src/lib/match-state.ts */
const CONFIRMERS = { WHITE_WIN: ["BLACK"], WHITE_FORFEIT: ["BLACK"], BLACK_WIN: ["WHITE"], BLACK_FORFEIT: ["WHITE"], BYE: ["WHITE"], DRAW: ["WHITE", "BLACK"], DOUBLE_FORFEIT: [] };

function standings(tid, players, st, title, roundNumber, fileName, importedAt) {
  const table = players
    .map((p) => {
      const met = st[p.id].met.map((id) => st[id].points).sort((a, b) => a - b);
      const sum = (xs) => xs.reduce((a, b) => a + b, 0);
      return { p, pts: st[p.id].points, bh: sum(met), cut: sum(met.slice(1)), wins: st[p.id].wins };
    })
    .sort((a, b) => b.pts - a.pts || b.cut - a.cut || b.bh - a.bh || b.wins - a.wins || a.p.startNo - b.p.startNo);
  const text = (n) => String(n).replace(".", ",");
  const rows = table.map(({ p, pts, bh, cut, wins }, i) => ({ row: i + 6, rank: i + 1, startNo: p.startNo, name: p.fullName, federation: "VIE", club: p.club, points: text(pts), tiebreaks: [text(cut), text(bh), String(wins)] }));
  return { tournamentId: tid, title, roundNumber, tiebreakLabels: JSON.stringify(["BH:C1", "BH", "Thắng"]), rows: JSON.stringify(rows), fileName, importedAt };
}

/** Các bàn chưa xong của vòng đang đấu, theo số bàn; bàn khác trong vòng thì đã chính thức hoặc chưa có kết quả */
const LIVE = {
  1: { status: "PENDING_RESULT" },
  2: { status: "AWAITING_CONFIRMATION", result: "WHITE_WIN" },
  3: { status: "DISPUTED", result: "BLACK_WIN" },
  4: { status: "PENDING_RESULT" },
  6: { status: "AWAITING_CONFIRMATION", result: "DRAW", whiteOnly: true },
  7: { status: "PENDING_RESULT" },
  8: { status: "PENDING_RESULT" },
  9: { status: "AWAITING_CONFIRMATION", result: "BLACK_WIN", exceptionReason: "Kỳ thủ Trắng đã rời phòng thi đấu, chưa kịp xác nhận" },
  11: { status: "PENDING_RESULT" },
  12: { status: "REOPENED", result: "WHITE_WIN", reason: "Ghi nhầm bên thắng, cần đối chiếu biên bản" },
  14: { status: "PENDING_RESULT" },
  15: { status: "PENDING_RESULT" },
  16: { status: "PENDING_RESULT" },
  18: { status: "PENDING_RESULT" },
  19: { status: "PENDING_RESULT" },
};

export const DEMO_USER = { id: "demo-user", sessionVersion: 0 };

export async function seed(db, now = new Date()) {
  const at = (ms) => new Date(ms);
  // 0 giờ hôm nay theo giờ Việt Nam (UTC+7, không đổi giờ mùa)
  const today = Math.floor((now.getTime() + 7 * HOUR) / DAY) * DAY - 7 * HOUR;
  const users = [
    { id: DEMO_USER.id, username: "khach", fullName: "Khách tham quan", role: "ADMIN" },
    { id: "demo-tech", username: "ttkt.mau", fullName: "Trọng tài kỹ thuật mẫu", role: "TECHNICAL_ARBITER" },
    { id: "demo-rec1", username: "ghi.ban1", fullName: "Trọng tài bàn 1–10 (mẫu)", role: "RECORDING_ARBITER" },
    { id: "demo-rec2", username: "ghi.ban2", fullName: "Trọng tài bàn 11–21 (mẫu)", role: "RECORDING_ARBITER" },
    { id: "demo-rec3", username: "ghi.cu", fullName: "Trọng tài mùa trước (mẫu)", role: "RECORDING_ARBITER", active: false },
  ];
  // passwordHash không phải chuỗi bcrypt nên không mật khẩu nào khớp; server demo tự đăng nhập cho khách.
  await db.user.createMany({ data: users.map((u, i) => ({ passwordHash: "-", createdAt: at(today - (60 - i) * DAY), ...u })) });

  const tournaments = [
    { id: "demo-done", name: "Giải Mùa Thu Mã Trắng (mẫu)", startDate: at(today - 13 * DAY + 8 * HOUR), endDate: at(today - 12 * DAY + 17 * HOUR), location: "Nhà văn hóa Mẫu, Hội trường A", organizer: "CLB Mã Trắng", totalRounds: 7, primaryColor: "#b45309", createdAt: at(today - 30 * DAY), count: 30, offset: 0, rounds: 7 },
    { id: "demo-soon", name: "Cúp Tân Binh Đầu Năm (mẫu)", startDate: at(today + 3 * DAY + 8 * HOUR), endDate: at(today + 3 * DAY + 18 * HOUR), location: "Sân trường Hoa Phượng", organizer: "THPT Hoa Phượng", totalRounds: 5, primaryColor: "#7c3aed", requireTechnicalApproval: true, createdAt: at(today - 6 * DAY), count: 24, offset: 90, rounds: 0 },
    { id: "demo-live", name: "Giải Cờ Nhanh Sinh Viên Mở Rộng (mẫu)", startDate: at(today - DAY + 8 * HOUR), endDate: at(today + DAY + 18 * HOUR), location: "Nhà thi đấu Mẫu, Phòng 201", organizer: "Ban tổ chức mẫu", totalRounds: 7, primaryColor: "#0369a1", createdAt: at(today - 5 * DAY), count: 41, offset: 40, rounds: 4 },
  ];

  for (const { count, offset, rounds, ...t } of tournaments) {
    const rnd = random(offset + 7);
    const players = makePlayers(t.id, count, offset);
    await db.tournament.create({ data: t });
    await db.player.createMany({ data: players });
    const st = Object.fromEntries(players.map((p) => [p.id, { points: 0, wins: 0, whites: 0, met: [], bye: false }]));
    const roundRows = [], matches = [], logs = [];
    let table = null;

    for (let number = 1; number <= rounds; number++) {
      const live = t.id === "demo-live" && number === 4;
      // giải đã xong: 4 vòng ngày đầu, 3 vòng ngày sau; giải đang đấu: 3 vòng hôm qua, vòng 4 vừa bắt đầu
      const start = live ? now.getTime() - HOUR : t.startDate.getTime() + (number > 4 ? DAY + (number - 5) * 2.5 * HOUR : (number - 1) * 2.5 * HOUR);
      const roundId = `${t.id}-r${number}`;
      roundRows.push({ id: roundId, tournamentId: t.id, number, sourceFile: `BocTham_Van${number}.xls`, importedAt: at(start - 20 * 60e3) });
      if (live) {
        table = standings(t.id, players, st, `Xếp hạng sau ván ${number - 1}`, number - 1, `XepHang_Van${number - 1}.xls`, at(start - 30 * 60e3));
        // một người báo vắng: file bốc thăm ghi "-" ở cột Đen, không có ván
        const absent = players[37];
        roundRows.at(-1).absentees = JSON.stringify([{ row: 27, startNo: absent.startNo, name: absent.fullName }]);
      }
      const before = Object.fromEntries(players.map((p) => [p.id, st[p.id].points]));
      const pairs = pair(live ? players.filter((p) => p !== players[37]) : players, st);

      pairs.forEach(([white, black], i) => {
        const board = i + 1;
        const spec = live ? LIVE[board] ?? { status: "OFFICIAL" } : { status: "OFFICIAL" };
        let result = spec.result ?? null;
        if (spec.status === "OFFICIAL") {
          const edge = black ? 0.5 + (white.rating - black.rating) / 900 : 0, r = rnd();
          result = !black ? "BYE" : r < 0.02 ? "BLACK_FORFEIT" : r < 0.035 ? "WHITE_FORFEIT" : r < 0.2 ? "DRAW" : rnd() < edge ? "WHITE_WIN" : "BLACK_WIN";
        }
        if (!live) {
          st[white.id].points += SCORE[result][0];
          st[white.id].wins += result === "WHITE_WIN" ? 1 : 0;
          st[white.id].whites++;
          if (black) {
            st[black.id].points += SCORE[result][1];
            st[black.id].wins += result === "BLACK_WIN" ? 1 : 0;
            st[white.id].met.push(black.id);
            st[black.id].met.push(white.id);
          } else st[white.id].bye = true;
        }

        const id = `${roundId}-b${board}`, userId = board <= 10 ? "demo-rec1" : "demo-rec2";
        let clock = start + (live ? 12 + ((board * 7) % 35) : 35 + rnd() * 50) * 60e3;
        let state = { resultVersion: 0, status: "PENDING_RESULT", result: null, whiteConfirmedAt: null, blackConfirmedAt: null, exceptionReason: null };
        const step = (action, patch, extra = {}) => {
          const next = { ...state, ...patch };
          logs.push({ id: `${id}-l${logs.length}`, tournamentId: t.id, roundNumber: number, board, matchId: id, userId, action, oldValue: JSON.stringify(state), newValue: JSON.stringify(next), createdAt: at(clock), ...extra });
          state = next;
          clock += 60e3;
        };
        const enteredAt = result ? at(clock) : null;
        if (result === "BYE") step("APPROVE_EXCEPTION", { status: "OFFICIAL", result }, { userId: "demo-tech" });
        else if (result) {
          step("ENTER_RESULT", { resultVersion: 1, status: "AWAITING_CONFIRMATION", result });
          if (spec.status === "DISPUTED") step("DISPUTE", { status: "DISPUTED" });
          else if (spec.exceptionReason) step("REQUEST_EXCEPTION", { exceptionReason: spec.exceptionReason }, { reason: spec.exceptionReason });
          else if (spec.status !== "AWAITING_CONFIRMATION" || spec.whiteOnly) {
            const sides = spec.whiteOnly ? ["WHITE"] : CONFIRMERS[result];
            sides.forEach((side, n) => step(`CONFIRM_${side}`, { [side === "WHITE" ? "whiteConfirmedAt" : "blackConfirmedAt"]: at(clock).toISOString(), ...(!spec.whiteOnly && n === sides.length - 1 && { status: "OFFICIAL" }) }));
          }
          if (spec.status === "REOPENED") step("REOPEN", { resultVersion: 2, status: "REOPENED", whiteConfirmedAt: null, blackConfirmedAt: null }, { userId: "demo-tech", reason: spec.reason });
        }
        matches.push({ id, roundId, board, whitePlayerId: white.id, blackPlayerId: black?.id ?? null, whitePoints: before[white.id], blackPoints: black ? before[black.id] : null, ...state, enteredAt, enteredById: result ? (result === "BYE" ? "demo-tech" : userId) : null });
      });
    }
    if (t.id === "demo-done") table = standings(t.id, players, st, "Xếp hạng sau cùng", null, "XepHang_ChungCuoc.xls", at(t.endDate.getTime()));
    await db.round.createMany({ data: roundRows });
    await db.match.createMany({ data: matches });
    await db.auditLog.createMany({ data: logs });
    if (table) await db.standings.create({ data: table });
  }
}
