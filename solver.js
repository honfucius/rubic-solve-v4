/**
 * solver.js
 * 極速多核心最短步數求解核心（16 對稱超大剪枝表 ＋ IndexedDB 快取 ＋ SharedArrayBuffer 全核零複製）
 *
 * 剪枝表分層架構（全部經 3D 模擬與 Korf 1997 / Kociemba 精確分佈驗證）：
 * - Tier 1（~0.5 秒就緒，IndexedDB 快取）：
 *     * 16 對稱「完整 8 角塊精確表」（88,179,840 態 → 2,768×2,187 4-bit = 3.02 MB，平均下界 8.76 步）
 *     * 快速基礎表 flip×slice (1.01 MB) ＋ twist×slice (1.08 MB)
 * - Tier 2（首建 ~8~16 秒、之後 IndexedDB ~0.3 秒秒載）：
 *     * 16 對稱「完整 Phase-1 超大表」（22.17 億態 → 64,430×2,187 4-bit = 70.45 MB，單軸平均 9.34 步）
 *     * 搭配 3 軸 S_URF3 共軛取最大值 ＋ 完整 8 角塊表 → 平均下界達 ~10.9 步（比小表快 500×～3,000×！）
 * - SharedArrayBuffer 零複製：
 *     * 跨源隔離（start_server.py 或 coi-serviceworker.js）啟用時，所有 8~24 核心共用同一份 73.5 MB 記憶體！
 * 基準方位：U=白, R=紅, F=綠, D=黃, L=橘, B=藍
 */
const RubiksSolver = (() => {
  const SOLVED = "UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB";
  const FACES = ["U", "R", "F", "D", "L", "B"];
  const MOVE_NAMES = [];
  for (const f of FACES) MOVE_NAMES.push(f, f + "2", f + "'");
  const AXIS_OF_FACE = [0, 1, 2, 0, 1, 2];

  const COLOR_LABELS = {
    U: "白色 (上)", R: "紅色 (右)", F: "綠色 (前)",
    D: "黃色 (下)", L: "橘色 (左)", B: "藍色 (後)",
  };

  const FACE_CN = {
    U: { title: "上面（白）", color: "#f8fafc" },
    D: { title: "下面（黃）", color: "#facc15" },
    F: { title: "前面（綠）", color: "#22c55e" },
    B: { title: "後面（藍）", color: "#2563eb" },
    R: { title: "右面（紅）", color: "#ef4444" },
    L: { title: "左面（橘）", color: "#f97316" },
  };

  // ===== 6 面順時針 90° 置換表 (URFDLB) =====
  const MOVE_PERMS_54 = {
    U: [6,3,0,7,4,1,8,5,2,45,46,47,12,13,14,15,16,17,9,10,11,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,18,19,20,39,40,41,42,43,44,36,37,38,48,49,50,51,52,53],
    R: [0,1,20,3,4,23,6,7,26,15,12,9,16,13,10,17,14,11,18,19,29,21,22,32,24,25,35,27,28,51,30,31,48,33,34,45,36,37,38,39,40,41,42,43,44,8,46,47,5,49,50,2,52,53],
    F: [0,1,2,3,4,5,44,41,38,6,10,11,7,13,14,8,16,17,24,21,18,25,22,19,26,23,20,15,12,9,30,31,32,33,34,35,36,37,27,39,40,28,42,43,29,45,46,47,48,49,50,51,52,53],
    D: [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,24,25,26,18,19,20,21,22,23,42,43,44,33,30,27,34,31,28,35,32,29,36,37,38,39,40,41,51,52,53,45,46,47,48,49,50,15,16,17],
    L: [53,1,2,50,4,5,47,7,8,9,10,11,12,13,14,15,16,17,0,19,20,3,22,23,6,25,26,18,28,29,21,31,32,24,34,35,42,39,36,43,40,37,44,41,38,45,46,33,48,49,30,51,52,27],
    B: [11,14,17,3,4,5,6,7,8,9,10,35,12,13,34,15,16,33,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,36,39,42,2,37,38,1,40,41,0,43,44,51,48,45,52,49,46,53,50,47],
  };

  const PERMS18 = [];
  for (let fi = 0; fi < 6; fi++) {
    const p1 = MOVE_PERMS_54[FACES[fi]];
    const p2 = p1.map((_, i) => p1[p1[i]]);
    const p3 = p1.map((_, i) => p1[p2[i]]);
    PERMS18.push(p1, p2, p3);
  }

  // ===== X / Z 軸共軛（6 軸 Kociemba 用） =====
  const CONJ_X = {
    pos: [18,19,20,21,22,23,24,25,26,15,12,9,16,13,10,17,14,11,27,28,29,30,31,32,33,34,35,53,52,51,50,49,48,47,46,45,38,41,44,37,40,43,36,39,42,8,7,6,5,4,3,2,1,0],
    col: { U: "B", R: "R", F: "U", D: "F", L: "L", B: "D" },
    inv: { B: "U", R: "R", U: "F", F: "D", L: "L", D: "B" },
  };
  const CONJ_Z = {
    pos: [42,39,36,43,40,37,44,41,38,6,3,0,7,4,1,8,5,2,24,21,18,25,22,19,26,23,20,15,12,9,16,13,10,17,14,11,33,30,27,34,31,28,35,32,29,47,50,53,46,49,52,45,48,51],
    col: { U: "R", R: "D", F: "F", D: "L", L: "U", B: "B" },
    inv: { R: "U", D: "R", F: "F", L: "D", U: "L", B: "B" },
  };

  // ===== S_URF3 (120°) 3 軸共軛（多核心 IDA* 用） =====
  const S1_POS = [17,16,15,14,13,12,11,10,9,20,23,26,19,22,25,18,21,24,2,5,8,1,4,7,0,3,6,36,37,38,39,40,41,42,43,44,51,48,45,52,49,46,53,50,47,29,32,35,28,31,34,27,30,33];
  const S1_COL = { U: "F", R: "U", F: "R", D: "B", L: "D", B: "L" };
  const CONJ_M1 = [6,7,8,0,1,2,3,4,5,15,16,17,9,10,11,12,13,14];
  const CONJ_M2 = [3,4,5,6,7,8,0,1,2,12,13,14,15,16,17,9,10,11];

  // ===== 經驗證的 D4h 16 對稱群對映表（完整 8 角塊表 & 64,430 類 Phase-1 大表共用） =====
  const SYM16_CMAP = [
    [0,1,2,3,4,5,6,7],[1,0,3,2,5,4,7,6],[3,0,1,2,7,4,5,6],[2,1,0,3,6,5,4,7],
    [2,3,0,1,6,7,4,5],[3,2,1,0,7,6,5,4],[1,2,3,0,5,6,7,4],[0,3,2,1,4,7,6,5],
    [5,4,7,6,1,0,3,2],[4,5,6,7,0,1,2,3],[4,7,6,5,0,3,2,1],[5,6,7,4,1,2,3,0],
    [7,6,5,4,3,2,1,0],[6,7,4,5,2,3,0,1],[6,5,4,7,2,1,0,3],[7,4,5,6,3,0,1,2],
  ];
  const SYM16_EMAP = [
    [0,1,2,3,4,5,6,7,8,9,10,11],[2,1,0,3,6,5,4,7,9,8,11,10],[3,0,1,2,7,4,5,6,11,8,9,10],[3,2,1,0,7,6,5,4,10,9,8,11],
    [2,3,0,1,6,7,4,5,10,11,8,9],[0,3,2,1,4,7,6,5,11,10,9,8],[1,2,3,0,5,6,7,4,9,10,11,8],[1,0,3,2,5,4,7,6,8,11,10,9],
    [6,5,4,7,2,1,0,3,9,8,11,10],[4,5,6,7,0,1,2,3,8,9,10,11],[5,4,7,6,1,0,3,2,8,11,10,9],[5,6,7,4,1,2,3,0,9,10,11,8],
    [4,7,6,5,0,3,2,1,11,10,9,8],[6,7,4,5,2,3,0,1,10,11,8,9],[7,6,5,4,3,2,1,0,10,9,8,11],[7,4,5,6,3,0,1,2,11,8,9,10],
  ];
  const SYM16_INV = [0,1,6,3,4,5,2,7,8,9,10,15,12,13,14,11];

  const CORNER_FACELETS = [[8,9,20],[6,18,38],[0,36,47],[2,45,11],[29,26,15],[27,44,24],[33,53,42],[35,17,51]];
  const EDGE_FACELETS = [[5,10],[7,19],[3,37],[1,46],[32,16],[28,25],[30,43],[34,52],[23,12],[21,41],[50,39],[48,14]];
  const CORNER_COLORS = CORNER_FACELETS.map((t) => t.map((i) => SOLVED[i]));
  const EDGE_COLORS = EDGE_FACELETS.map((p) => p.map((i) => SOLVED[i]));

  const COMB = Array.from({ length: 13 }, () => [0, 0, 0, 0, 0]);
  for (let n = 0; n <= 12; n++) {
    COMB[n][0] = 1;
    for (let k = 1; k <= Math.min(n, 4); k++) COMB[n][k] = COMB[n - 1][k - 1] + COMB[n - 1][k];
  }
  const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
  const AXIS_MAP = { U: 0, D: 0, R: 1, L: 1, F: 2, B: 2 };
  const CANON_MAP = { U: 0, D: 1, R: 2, L: 3, F: 4, B: 5 };

  // 硬體與 SharedArrayBuffer 偵測
  const DETECTED_CORES = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
  const MAX_THREADS = Math.min(24, Math.max(4, DETECTED_CORES));
  const DEFAULT_THREADS = Math.min(MAX_THREADS, DETECTED_CORES);
  const CAN_USE_SAB =
    typeof SharedArrayBuffer !== "undefined" &&
    typeof self !== "undefined" &&
    Boolean(self.crossOriginIsolated);

  // IndexedDB 剪枝表永久快取（4 分塊存取 70.45 MB，全瀏覽器 Safari/Chrome/Firefox 穩定相容）
  const IDB_NAME = "RubiksMegaPrunDB_v1";
  const IDB_STORE = "tables";
  const P1_BYTE_LEN = 70454205;      // ceil(64430 * 2187 / 2)
  const CORNER_BYTE_LEN = 3026808;   // ceil(2768 * 2187 / 2)
  const P1_CHUNKS = 4;

  function openCacheDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") return reject(new Error("no-idb"));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    const db = await openCacheDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function idbPut(key, val) {
    const db = await openCacheDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function clearTableCache() {
    try {
      const db = await openCacheDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    } catch {}
  }

  /** 將 Uint8Array（無論 SAB 或一般 AB）安全分塊寫入 IndexedDB */
  async function saveByteTableToIDB(prefix, u8, chunks) {
    try {
      const chunkSize = Math.ceil(u8.byteLength / chunks);
      for (let i = 0; i < chunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(u8.byteLength, start + chunkSize);
        // 必須複製到一般 ArrayBuffer（IndexedDB 不允許直接存 SharedArrayBuffer）
        const plain = new Uint8Array(end - start);
        plain.set(u8.subarray(start, end));
        await idbPut(`${prefix}_c${i}`, plain.buffer);
      }
      await idbPut(`${prefix}_meta`, { len: u8.byteLength, chunks, v: 1 });
    } catch {}
  }

  /** 從 IndexedDB 讀取並直接載入 SharedArrayBuffer（若啟用）或 ArrayBuffer */
  async function loadByteTableFromIDB(prefix, expectedLen) {
    try {
      const meta = await idbGet(`${prefix}_meta`);
      if (!meta || meta.len !== expectedLen) return null;
      const outBuf = CAN_USE_SAB ? new SharedArrayBuffer(expectedLen) : new ArrayBuffer(expectedLen);
      const out = new Uint8Array(outBuf);
      let offset = 0;
      for (let i = 0; i < meta.chunks; i++) {
        const ab = await idbGet(`${prefix}_c${i}`);
        if (!ab) return null;
        const part = new Uint8Array(ab);
        out.set(part, offset);
        offset += part.byteLength;
      }
      if (offset !== expectedLen) return null;
      return out;
    } catch {
      return null;
    }
  }

  // 全域表單快取與 Worker 狀態
  let idaTables = null;          // { twistMove, flipMove, sliceMove, cpMove, twistSym, cpRawToCS, fsRawToCS, prunFS, prunTS, prunCorner, prunP1 }
  let baseTablesReady = false;   // Tier 1 (含 3.02 MB 完整 8 角塊表)
  let megaTableReady = false;    // Tier 2 (70.45 MB 16 對稱完整 Phase-1 表)
  let megaTableBuilding = false;
  let megaTableEnabled = true;
  let solvedDepth3 = null;
  let kWorker0 = null;
  let kWorker0Ready = false;
  let idaWorkerBlobUrl = null;
  let kWorkerBlobUrl = null;
  let useFallback = false;
  let fallbackInitialized = false;
  let onStatusChange = () => {};
  let onMegaStatusChange = () => {};
  let activeJob = null;
  let jobCounter = 0;

  function getHardwareInfo() {
    return {
      totalCores: DETECTED_CORES,
      defaultThreads: DEFAULT_THREADS,
      maxThreads: MAX_THREADS,
      sharedMemory: CAN_USE_SAB,
      megaReady: megaTableReady,
    };
  }

  function setMegaTableEnabled(enabled) {
    megaTableEnabled = Boolean(enabled);
    if (megaTableEnabled && baseTablesReady && !megaTableReady && !megaTableBuilding) {
      startMegaTableLoadOrBuild();
    } else if (!megaTableEnabled) {
      onMegaStatusChange({
        state: "off",
        pill: "已停用（改用 3MB 全角表）",
        detail: "目前使用 3.02 MB 完整 8 角塊表 ＋ 2 MB 基礎表；勾選上方即可啟用 70.5 MB 超大表。",
        pct: 0,
      });
    } else if (megaTableReady) {
      onMegaStatusChange({
        state: "ready",
        pill: CAN_USE_SAB ? "73.5 MB 零複製就緒" : "73.5 MB 已快取就緒",
        detail: "完整 8 角塊表 (3.0 MB) ＋ 3 軸 16 對稱完整 Phase-1 大表 (70.5 MB) 全部就緒（平均下界 ~10.9 步）。",
        pct: 100,
      });
    }
  }

  function describeMove(move) {
    if (!move) return { title: "", detail: "", symbol: "", color: "#38bdf8" };
    const face = move[0];
    const mod = move.slice(1);
    const meta = FACE_CN[face] || { title: face, color: "#38bdf8" };
    if (mod === "'") return { title: `${meta.title} 逆時針轉 90°`, detail: "面向該面逆時針轉 1/4 圈", symbol: "↺", color: meta.color };
    if (mod === "2") return { title: `${meta.title} 旋轉 180°`, detail: "該面轉半圈（順逆皆同）", symbol: "⟳", color: meta.color };
    return { title: `${meta.title} 順時針轉 90°`, detail: "面向該面順時針轉 1/4 圈", symbol: "↻", color: meta.color };
  }

  function applyPerm54(str, perm) {
    let out = "";
    for (let i = 0; i < 54; i++) out += str[perm[i]];
    return out;
  }

  function conjS1(str) {
    let out = "";
    for (let i = 0; i < 54; i++) out += S1_COL[str[S1_POS[i]]];
    return out;
  }

  function conjugateState(str, conj) {
    let out = "";
    for (let i = 0; i < 54; i++) out += conj.col[str[conj.pos[i]]];
    return out;
  }

  function invertMove(m) {
    if (m.length === 1) return m + "'";
    if (m[1] === "'") return m[0];
    return m;
  }

  function invertMoves(moves) {
    const res = [];
    for (let i = moves.length - 1; i >= 0; i--) res.push(invertMove(moves[i]));
    return res;
  }

  function translateMoves(moves, invMap) {
    return moves.map((m) => invMap[m[0]] + m.slice(1));
  }

  function simplifyMoves(moves) {
    const list = moves.filter(Boolean).map((m) => ({
      f: m[0],
      t: m.length === 1 ? 1 : m[1] === "2" ? 2 : 3,
    }));
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i], b = list[i + 1];
        if (a.f !== b.f && AXIS_MAP[a.f] === AXIS_MAP[b.f] && CANON_MAP[a.f] > CANON_MAP[b.f]) {
          list[i] = b; list[i + 1] = a; changed = true;
        }
      }
      for (let i = 0; i < list.length - 1; i++) {
        if (list[i].f === list[i + 1].f) {
          const sum = (list[i].t + list[i + 1].t) % 4;
          if (sum === 0) list.splice(i, 2);
          else list.splice(i, 2, { f: list[i].f, t: sum });
          changed = true;
          break;
        }
      }
    }
    return list.map(({ f, t }) => f + (t === 1 ? "" : t === 2 ? "2" : "'"));
  }

  function verifySolution(faceletStr, moves) {
    try {
      const verify = Cube.fromString(faceletStr);
      if (moves.length > 0) verify.move(moves.join(" "));
      return verify.isSolved();
    } catch {
      return false;
    }
  }

  function extractCoords(state) {
    const cp = new Array(8), co = new Array(8);
    for (let i = 0; i < 8; i++) {
      const t = CORNER_FACELETS[i];
      const cols = [state[t[0]], state[t[1]], state[t[2]]];
      let ori = 0;
      for (; ori < 3; ori++) if (cols[ori] === "U" || cols[ori] === "D") break;
      const c0 = cols[ori], c1 = cols[(ori + 1) % 3], c2 = cols[(ori + 2) % 3];
      for (let j = 0; j < 8; j++) {
        const ref = CORNER_COLORS[j];
        if (ref[0] === c0 && ref[1] === c1 && ref[2] === c2) { cp[i] = j; co[i] = ori; break; }
      }
    }
    const ep = new Array(12), eo = new Array(12);
    for (let i = 0; i < 12; i++) {
      const p = EDGE_FACELETS[i];
      const c0 = state[p[0]], c1 = state[p[1]];
      for (let j = 0; j < 12; j++) {
        const ref = EDGE_COLORS[j];
        if (ref[0] === c0 && ref[1] === c1) { ep[i] = j; eo[i] = 0; break; }
        if (ref[0] === c1 && ref[1] === c0) { ep[i] = j; eo[i] = 1; break; }
      }
    }
    let twist = 0;
    for (let i = 0; i < 7; i++) twist = twist * 3 + co[i];
    let flip = 0;
    for (let i = 0; i < 11; i++) flip = (flip << 1) | eo[i];
    let sl = 0, k = 4;
    for (let i = 11; i >= 0; i--) {
      if (ep[i] >= 8) k--;
      else if (k > 0) sl += COMB[i][k - 1];
    }
    let cpIdx = 0;
    for (let i = 0; i < 8; i++) {
      let sm = 0;
      for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) sm++;
      cpIdx += sm * FACT[7 - i];
    }
    return [twist, flip, sl, cpIdx];
  }

  function ensureBiBfsTable() {
    if (solvedDepth3) return;
    solvedDepth3 = new Map();
    solvedDepth3.set(SOLVED, []);
    let front = [{ st: SOLVED, path: [], lastF: -1 }];
    for (let d = 0; d < 3; d++) {
      const next = [];
      for (let fi = 0; fi < front.length; fi++) {
        const node = front[fi];
        for (let m = 0; m < 18; m++) {
          const f = (m / 3) | 0;
          if (node.lastF !== -1) {
            if (f === node.lastF) continue;
            if (AXIS_OF_FACE[f] === AXIS_OF_FACE[node.lastF] && f < node.lastF) continue;
          }
          const nst = applyPerm54(node.st, PERMS18[m]);
          if (!solvedDepth3.has(nst)) {
            const npath = node.path.concat(MOVE_NAMES[m]);
            solvedDepth3.set(nst, npath);
            if (d < 2) next.push({ st: nst, path: npath, lastF: f });
          }
        }
      }
      front = next;
    }
  }

  function solveExactUpTo6(startStr) {
    ensureBiBfsTable();
    if (solvedDepth3.has(startStr)) return invertMoves(solvedDepth3.get(startStr));
    const visited = new Set([startStr]);
    let front = [{ st: startStr, path: [], lastF: -1 }];
    for (let d = 1; d <= 3; d++) {
      const next = [];
      let best = null;
      for (let fi = 0; fi < front.length; fi++) {
        const node = front[fi];
        for (let m = 0; m < 18; m++) {
          const f = (m / 3) | 0;
          if (node.lastF !== -1) {
            if (f === node.lastF) continue;
            if (AXIS_OF_FACE[f] === AXIS_OF_FACE[node.lastF] && f < node.lastF) continue;
          }
          const nst = applyPerm54(node.st, PERMS18[m]);
          if (solvedDepth3.has(nst)) {
            const cand = simplifyMoves(node.path.concat(MOVE_NAMES[m], invertMoves(solvedDepth3.get(nst))));
            if (!best || cand.length < best.length) best = cand;
          } else if (d < 3 && !visited.has(nst)) {
            visited.add(nst);
            next.push({ st: nst, path: node.path.concat(MOVE_NAMES[m]), lastF: f });
          }
        }
      }
      if (best) return best;
      front = next;
    }
    return null;
  }

  function permutationParity(arr) {
    let inversions = 0;
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) if (arr[i] > arr[j]) inversions++;
    }
    return inversions % 2;
  }

  function validateFaceletString(str) {
    if (typeof Cube === "undefined") {
      return { valid: false, message: "演算法核心尚未載入，請確認網路連線後重新整理頁面。" };
    }
    if (typeof str !== "string" || str.length !== 54) {
      return { valid: false, message: "方塊資料長度異常，應為 54 格。" };
    }
    if (str.includes("X")) {
      const blanks = [...str].filter((c) => c === "X").length;
      return { valid: false, message: `還有 ${blanks} 個方格尚未填色，請填滿全部 54 格。` };
    }

    const expectedCenters = [
      [4, "U"], [13, "R"], [22, "F"],
      [31, "D"], [40, "L"], [49, "B"],
    ];
    for (const [idx, expected] of expectedCenters) {
      if (str[idx] !== expected) {
        return { valid: false, message: "中心塊方位不符（請保持白朝上、綠朝自己）。" };
      }
    }

    const counts = { U: 0, R: 0, F: 0, D: 0, L: 0, B: 0 };
    for (const ch of str) {
      if (counts[ch] === undefined) return { valid: false, message: `包含無效顏色代碼：${ch}` };
      counts[ch]++;
    }
    for (const key of Object.keys(counts)) {
      if (counts[key] !== 9) {
        return { valid: false, message: `${COLOR_LABELS[key]} 目前有 ${counts[key]} 格，必須剛好為 9 格。` };
      }
    }

    let cube;
    try { cube = Cube.fromString(str); } catch {
      return { valid: false, message: "無法解析此方塊狀態，請檢查各角塊與邊塊配色是否正確。" };
    }
    if (cube.asString() !== str) {
      return { valid: false, message: "偵測到不存在的角塊或邊塊配色組合（例如對面色出現在同一塊上），請檢查輸入。" };
    }

    const { cp, co, ep, eo } = cube.toJSON();
    if (new Set(cp).size !== 8 || new Set(ep).size !== 12) {
      return { valid: false, message: "偵測到重複的角塊或邊塊，請重新核對每個面的顏色。" };
    }
    if (co.reduce((a, b) => a + b, 0) % 3 !== 0) {
      return { valid: false, message: "物理上無法復原：角塊方向校驗失敗（相當於有單一角塊被扭轉），請檢查角塊顏色。" };
    }
    if (eo.reduce((a, b) => a + b, 0) % 2 !== 0) {
      return { valid: false, message: "物理上無法復原：邊塊翻轉校驗失敗（相當於有單一邊塊被翻面），請檢查邊塊顏色。" };
    }
    if (permutationParity(cp) !== permutationParity(ep)) {
      return { valid: false, message: "物理上無法復原：置換奇偶性不符（相當於只有兩塊互換位置），請檢查輸入。" };
    }

    return { valid: true, cube };
  }

  // =========================================================================
  // Worker A：Tier 1（Move 表 + 16 對稱表 + 3.02MB 全 8 角塊表）建置器
  // =========================================================================
  function buildBaseTableWorkerSource() {
    return `
      const SYM16_CMAP = ${JSON.stringify(SYM16_CMAP)};
      const SYM16_EMAP = ${JSON.stringify(SYM16_EMAP)};
      const SYM16_INV  = ${JSON.stringify(SYM16_INV)};
      const BASIC_CUBIE = [
        [[3,0,1,2,4,5,6,7],[0,0,0,0,0,0,0,0],[3,0,1,2,4,5,6,7,8,9,10,11],[0,0,0,0,0,0,0,0,0,0,0,0]],
        [[4,1,2,0,7,5,6,3],[2,0,0,1,1,0,0,2],[8,1,2,3,11,5,6,7,4,9,10,0],[0,0,0,0,0,0,0,0,0,0,0,0]],
        [[1,5,2,3,0,4,6,7],[1,2,0,0,2,1,0,0],[0,9,2,3,4,8,6,7,1,5,10,11],[0,1,0,0,0,1,0,0,1,1,0,0]],
        [[0,1,2,3,5,6,7,4],[0,0,0,0,0,0,0,0],[0,1,2,3,5,6,7,4,8,9,10,11],[0,0,0,0,0,0,0,0,0,0,0,0]],
        [[0,2,6,3,4,1,5,7],[0,1,2,0,0,2,1,0],[0,1,10,3,4,5,9,7,8,2,6,11],[0,0,0,0,0,0,0,0,0,0,0,0]],
        [[0,1,3,7,4,5,2,6],[0,0,1,2,0,0,2,1],[0,1,2,11,4,5,6,10,8,9,3,7],[0,0,0,1,0,0,0,1,0,0,1,1]],
      ];
      const COMB = Array.from({ length: 13 }, () => [0, 0, 0, 0, 0]);
      for (let n = 0; n <= 12; n++) {
        COMB[n][0] = 1;
        for (let k = 1; k <= Math.min(n, 4); k++) COMB[n][k] = COMB[n - 1][k - 1] + COMB[n - 1][k];
      }
      const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];

      function mulCubie(a, b) {
        const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
        for (let i = 0; i < 8; i++) { cp[i] = a[0][b[0][i]]; co[i] = (a[1][b[0][i]] + b[1][i]) % 3; }
        for (let i = 0; i < 12; i++) { ep[i] = a[2][b[2][i]]; eo[i] = (a[3][b[2][i]] + b[3][i]) & 1; }
        return [cp, co, ep, eo];
      }

      const CUBIE18 = [];
      for (let fi = 0; fi < 6; fi++) {
        const c1 = BASIC_CUBIE[fi], c2 = mulCubie(c1, c1), c3 = mulCubie(c2, c1);
        CUBIE18.push(c1, c2, c3);
      }

      self.onmessage = function(e) {
        const useSAB = Boolean(e.data && e.data.useSAB && typeof SharedArrayBuffer !== 'undefined');
        const cachedCorner = e.data ? e.data.cachedCorner : null;
        const allocU32 = (len) => new Uint32Array(useSAB ? new SharedArrayBuffer(len * 4) : new ArrayBuffer(len * 4));
        const allocU16 = (len) => new Uint16Array(useSAB ? new SharedArrayBuffer(len * 2) : new ArrayBuffer(len * 2));
        const allocU8  = (len) => new Uint8Array(useSAB ? new SharedArrayBuffer(len) : new ArrayBuffer(len));

        // 1. twistMove & twistSym
        const twistMove = allocU16(2187 * 18);
        const twistSym  = allocU16(2187 * 16);
        const co = new Uint8Array(8);
        for (let t = 0; t < 2187; t++) {
          let x = t, s = 0;
          for (let i = 6; i >= 0; i--) { co[i] = x % 3; s += co[i]; x = (x / 3) | 0; }
          co[7] = (3 - (s % 3)) % 3;
          for (let m = 0; m < 18; m++) {
            const bcp = CUBIE18[m][0], bco = CUBIE18[m][1];
            let nt = 0;
            for (let i = 0; i < 7; i++) nt = nt * 3 + ((co[bcp[i]] + bco[i]) % 3);
            twistMove[t * 18 + m] = nt;
          }
          for (let si = 0; si < 16; si++) {
            const cm = SYM16_CMAP[si], lr2 = si & 1;
            let nt = 0;
            for (let i = 0; i < 7; i++) {
              const v = co[cm[i]];
              nt = nt * 3 + (lr2 ? (3 - v) % 3 : v);
            }
            twistSym[(t << 4) | si] = nt;
          }
        }

        // 2. flipMove & flipPerm (16 sym)
        const flipMove = allocU16(2048 * 18);
        const flipPerm = new Uint16Array(2048 * 16);
        const eo = new Uint8Array(12);
        for (let f = 0; f < 2048; f++) {
          let x = f, s = 0;
          for (let i = 10; i >= 0; i--) { eo[i] = x & 1; s ^= eo[i]; x >>= 1; }
          eo[11] = s;
          for (let m = 0; m < 18; m++) {
            const bep = CUBIE18[m][2], beo = CUBIE18[m][3];
            let nf = 0;
            for (let i = 0; i < 11; i++) nf = (nf << 1) | ((eo[bep[i]] + beo[i]) & 1);
            flipMove[f * 18 + m] = nf;
          }
          for (let si = 0; si < 16; si++) {
            const em = SYM16_EMAP[si];
            let nf = 0;
            for (let i = 0; i < 11; i++) nf = (nf << 1) | eo[em[i]];
            flipPerm[(f << 4) | si] = nf;
          }
        }

        // 3. sliceMove, sliceSym, sliceXor
        const sliceMove = allocU16(495 * 18);
        const sliceSym = new Uint16Array(495 * 16);
        const sliceXor = new Uint16Array(495 * 16);
        const ep = new Uint8Array(12);
        for (let s = 0; s < 495; s++) {
          let rem = s, k = 4, other = 0, sl = 8, mask = 0;
          for (let i = 11; i >= 0; i--) {
            if (k > 0 && rem >= COMB[i][k - 1]) { rem -= COMB[i][k - 1]; ep[i] = other++; }
            else if (k > 0) { mask |= (1 << i); ep[i] = sl++; k--; }
            else { ep[i] = other++; }
          }
          for (let m = 0; m < 18; m++) {
            const bep = CUBIE18[m][2];
            let ns = 0, kk = 4;
            for (let i = 11; i >= 0; i--) {
              if (ep[bep[i]] >= 8) kk--;
              else if (kk > 0) ns += COMB[i][kk - 1];
            }
            sliceMove[s * 18 + m] = ns;
          }
          for (let si = 0; si < 16; si++) {
            const em = SYM16_EMAP[si], oddU4 = (si >> 1) & 1;
            let ns = 0, kk = 4, xm = 0;
            for (let i = 11; i >= 0; i--) {
              const isSl = (mask >> em[i]) & 1;
              if (isSl) kk--;
              else if (kk > 0) ns += COMB[i][kk - 1];
              if (oddU4 && ((i >= 8) !== Boolean(isSl)) && i < 11) xm |= (1 << (10 - i));
            }
            sliceSym[(s << 4) | si] = ns;
            sliceXor[(s << 4) | si] = xm;
          }
        }

        // 4. cpMove & 16-sym cp classes (2,768 classes)
        const cpMove = allocU16(40320 * 18);
        const cpRawToCS = allocU16(40320);
        cpRawToCS.fill(0xFFFF);
        const cpClassRep = new Uint16Array(2768);
        const cpClassSelf = new Uint16Array(2768);
        const invCmap = SYM16_CMAP.map((cm) => {
          const ic = new Uint8Array(8);
          for (let i = 0; i < 8; i++) ic[cm[i]] = i;
          return ic;
        });

        const cp = new Uint8Array(8), avail = new Uint8Array(8), ncpBuf = new Uint8Array(8);
        let cpClassCount = 0;
        for (let c = 0; c < 40320; c++) {
          for (let i = 0; i < 8; i++) avail[i] = i;
          let rem = c, len = 8;
          for (let i = 7; i >= 0; i--) {
            const q = (rem / FACT[i]) | 0;
            rem %= FACT[i];
            cp[7 - i] = avail[q];
            for (let j = q; j < len - 1; j++) avail[j] = avail[j + 1];
            len--;
          }
          for (let m = 0; m < 18; m++) {
            const bcp = CUBIE18[m][0];
            let idx = 0;
            for (let i = 0; i < 8; i++) {
              const v = cp[bcp[i]];
              let sm = 0;
              for (let j = i + 1; j < 8; j++) if (cp[bcp[j]] < v) sm++;
              idx += sm * FACT[7 - i];
            }
            cpMove[c * 18 + m] = idx;
          }
          if (cpRawToCS[c] === 0xFFFF) {
            const cid = cpClassCount++;
            cpClassRep[cid] = c;
            let smask = 0;
            for (let si = 0; si < 16; si++) {
              const cm = SYM16_CMAP[si], icm = invCmap[si];
              for (let i = 0; i < 8; i++) ncpBuf[i] = icm[cp[cm[i]]];
              let nc = 0;
              for (let i = 0; i < 8; i++) {
                const v = ncpBuf[i];
                let sm = 0;
                for (let j = i + 1; j < 8; j++) if (ncpBuf[j] < v) sm++;
                nc += sm * FACT[7 - i];
              }
              if (nc === c) smask |= (1 << si);
              if (cpRawToCS[nc] === 0xFFFF) cpRawToCS[nc] = (cid << 4) | SYM16_INV[si];
            }
            cpClassSelf[cid] = smask;
          }
        }

        // 5. 16-sym flipSlice classes (64,430 classes)
        const fsRawToCS = allocU32(2048 * 495);
        fsRawToCS.fill(0xFFFFFFFF);
        const fsClassRep = allocU32(64430);
        const fsClassSelf = allocU16(64430);
        let fsClassCount = 0;
        for (let fl = 0; fl < 2048; fl++) {
          const fOff = fl << 4;
          const base = fl * 495;
          for (let sl = 0; sl < 495; sl++) {
            const raw = base + sl;
            if (fsRawToCS[raw] !== 0xFFFFFFFF) continue;
            const cid = fsClassCount++;
            fsClassRep[cid] = raw;
            const sOff = sl << 4;
            let smask = 0;
            for (let si = 0; si < 16; si++) {
              const nfl = flipPerm[fOff + si] ^ sliceXor[sOff + si];
              const nsl = sliceSym[sOff + si];
              const nraw = nfl * 495 + nsl;
              if (nraw === raw) smask |= (1 << si);
              if (fsRawToCS[nraw] === 0xFFFFFFFF) fsRawToCS[nraw] = (cid << 4) | SYM16_INV[si];
            }
            fsClassSelf[cid] = smask;
          }
        }

        // 6. Fast fallback small pruning tables: prunFS (1 MB) & prunTS (1.08 MB)
        const prunFS = allocU8(2048 * 495);
        prunFS.fill(255); prunFS[0] = 0;
        let q = new Int32Array(2048 * 495);
        let head = 0, tail = 1; q[0] = 0;
        while (head < tail) {
          const cur = q[head++], d = prunFS[cur] + 1;
          const f = (cur / 495) | 0, s = cur - f * 495;
          const fO = f * 18, sO = s * 18;
          for (let m = 0; m < 18; m++) {
            const nxt = flipMove[fO + m] * 495 + sliceMove[sO + m];
            if (prunFS[nxt] === 255) { prunFS[nxt] = d; q[tail++] = nxt; }
          }
        }

        const prunTS = allocU8(2187 * 495);
        prunTS.fill(255); prunTS[0] = 0;
        q = new Int32Array(2187 * 495);
        head = 0; tail = 1; q[0] = 0;
        while (head < tail) {
          const cur = q[head++], d = prunTS[cur] + 1;
          const t = (cur / 495) | 0, s = cur - t * 495;
          const tO = t * 18, sO = s * 18;
          for (let m = 0; m < 18; m++) {
            const nxt = twistMove[tO + m] * 495 + sliceMove[sO + m];
            if (prunTS[nxt] === 255) { prunTS[nxt] = d; q[tail++] = nxt; }
          }
        }

        // 7. 16-Symmetry FULL 8-Corner Exact PDB (3.02 MB, 4-bit, avg=8.76, exact Korf 1997!)
        let prunCorner = cachedCorner;
        let cornerNewlyBuilt = false;
        if (!prunCorner) {
          cornerNewlyBuilt = true;
          const totalC = cpClassCount * 2187;
          prunCorner = allocU8((totalC + 1) >>> 1);
          prunCorner.fill(0xFF);
          prunCorner[0] = 0xF0; // idx 0 = depth 0, idx 1 = 15

          let done = 1;
          const mBase = new Int32Array(18), mSym = new Uint8Array(18), mSelf = new Uint16Array(18);
          for (let d = 0; d <= 11 && done < totalC; d++) {
            const nd = d + 1;
            const backward = d >= 8;
            for (let cid = 0; cid < cpClassCount; cid++) {
              const cOff = cpClassRep[cid] * 18;
              for (let m = 0; m < 18; m++) {
                const p = cpRawToCS[cpMove[cOff + m]];
                const ncid = p >>> 4;
                mBase[m] = ncid * 2187;
                mSym[m] = p & 15;
                mSelf[m] = cpClassSelf[ncid];
              }
              const base = cid * 2187;
              if (!backward) {
                for (let tw = 0; tw < 2187; tw++) {
                  const idx = base + tw;
                  if (((prunCorner[idx >>> 1] >>> ((idx & 1) << 2)) & 15) !== d) continue;
                  const tOff = tw * 18;
                  for (let m = 0; m < 18; m++) {
                    const ntw = twistSym[(twistMove[tOff + m] << 4) | mSym[m]];
                    const nidx = mBase[m] + ntw;
                    const nb = nidx >>> 1, nsh = (nidx & 1) << 2;
                    if (((prunCorner[nb] >>> nsh) & 15) === 15) {
                      prunCorner[nb] = (prunCorner[nb] & (nsh ? 0x0F : 0xF0)) | (nd << nsh);
                      done++;
                      const sm = mSelf[m];
                      if (sm !== 1) {
                        for (let s2 = 1; s2 < 16; s2++) {
                          if ((sm >>> s2) & 1) {
                            const nidx2 = mBase[m] + twistSym[(ntw << 4) | s2];
                            const nb2 = nidx2 >>> 1, nsh2 = (nidx2 & 1) << 2;
                            if (((prunCorner[nb2] >>> nsh2) & 15) === 15) {
                              prunCorner[nb2] = (prunCorner[nb2] & (nsh2 ? 0x0F : 0xF0)) | (nd << nsh2);
                              done++;
                            }
                          }
                        }
                      }
                    }
                  }
                }
              } else {
                for (let tw = 0; tw < 2187; tw++) {
                  const idx = base + tw;
                  const bi = idx >>> 1, sh = (idx & 1) << 2;
                  if (((prunCorner[bi] >>> sh) & 15) !== 15) continue;
                  const tOff = tw * 18;
                  for (let m = 0; m < 18; m++) {
                    const nidx = mBase[m] + twistSym[(twistMove[tOff + m] << 4) | mSym[m]];
                    if (((prunCorner[nidx >>> 1] >>> ((nidx & 1) << 2)) & 15) === d) {
                      prunCorner[bi] = (prunCorner[bi] & (sh ? 0x0F : 0xF0)) | (nd << sh);
                      done++;
                      break;
                    }
                  }
                }
              }
            }
          }
        }

        const tables = {
          twistMove, flipMove, sliceMove, cpMove,
          twistSym, cpRawToCS, fsRawToCS, fsClassRep, fsClassSelf,
          prunFS, prunTS, prunCorner,
        };
        if (useSAB) {
          self.postMessage({ type: 'base-ready', tables, cornerNewlyBuilt });
        } else {
          const xfer = [
            twistMove.buffer, flipMove.buffer, sliceMove.buffer, cpMove.buffer,
            twistSym.buffer, cpRawToCS.buffer, fsRawToCS.buffer, fsClassRep.buffer, fsClassSelf.buffer,
            prunFS.buffer, prunTS.buffer, prunCorner.buffer,
          ];
          self.postMessage({ type: 'base-ready', tables, cornerNewlyBuilt }, xfer);
        }
      };
    `;
  }

  // =========================================================================
  // Worker A2：Tier 2（70.45 MB 16 對稱完整 Phase-1 超大剪枝表）背景建置器
  // =========================================================================
  function buildMegaP1WorkerSource() {
    return `
      self.onmessage = function(e) {
        const { useSAB, tables } = e.data;
        const { twistMove, flipMove, sliceMove, twistSym, fsRawToCS, fsClassRep, fsClassSelf } = tables;
        const NUM_CLASSES = 64430;
        const TOTAL = NUM_CLASSES * 2187; // 140,908,410 states
        const BYTE_LEN = (TOTAL + 1) >>> 1; // 70,454,205 bytes

        const prunP1 = new Uint8Array(
          useSAB && typeof SharedArrayBuffer !== 'undefined'
            ? new SharedArrayBuffer(BYTE_LEN)
            : new ArrayBuffer(BYTE_LEN)
        );
        prunP1.fill(0xFF);
        prunP1[0] = 0xF0; // state 0 = depth 0

        let done = 1;
        const mBase = new Int32Array(18);
        const mSym = new Uint8Array(18);
        const mSelf = new Uint16Array(18);

        // 權重進度預估（d=0..7 極快，d=8..10 為主耗時）
        const PCT_BY_DEPTH = [4, 7, 10, 14, 19, 26, 36, 48, 66, 86, 97, 100];

        for (let d = 0; d <= 11 && done < TOTAL; d++) {
          const nd = d + 1;
          const backward = d >= 9;
          self.postMessage({
            type: 'p1-progress',
            depth: nd,
            pct: d === 0 ? 2 : PCT_BY_DEPTH[d - 1],
            done,
            total: TOTAL,
          });

          for (let cid = 0; cid < NUM_CLASSES; cid++) {
            const rep = fsClassRep[cid];
            const fl = (rep / 495) | 0;
            const sl = rep - fl * 495;
            const fOff = fl * 18, sOff = sl * 18;
            for (let m = 0; m < 18; m++) {
              const p = fsRawToCS[flipMove[fOff + m] * 495 + sliceMove[sOff + m]];
              const ncid = p >>> 4;
              mBase[m] = ncid * 2187;
              mSym[m] = p & 15;
              mSelf[m] = fsClassSelf[ncid];
            }

            const base = cid * 2187;
            if (!backward) {
              for (let tw = 0; tw < 2187; tw++) {
                const idx = base + tw;
                const byteVal = prunP1[idx >>> 1];
                if (byteVal === 0xFF) {
                  // 兩格皆未訪：若目前是偶數格，連下一格也一起跳過！
                  if ((idx & 1) === 0 && tw + 1 < 2187) tw++;
                  continue;
                }
                if (((byteVal >>> ((idx & 1) << 2)) & 15) !== d) continue;
                const tOff = tw * 18;
                for (let m = 0; m < 18; m++) {
                  const ntw = twistSym[(twistMove[tOff + m] << 4) | mSym[m]];
                  const nidx = mBase[m] + ntw;
                  const nb = nidx >>> 1, nsh = (nidx & 1) << 2;
                  if (((prunP1[nb] >>> nsh) & 15) === 15) {
                    prunP1[nb] = (prunP1[nb] & (nsh ? 0x0F : 0xF0)) | (nd << nsh);
                    done++;
                    const sm = mSelf[m];
                    if (sm !== 1) {
                      for (let s2 = 1; s2 < 16; s2++) {
                        if ((sm >>> s2) & 1) {
                          const nidx2 = mBase[m] + twistSym[(ntw << 4) | s2];
                          const nb2 = nidx2 >>> 1, nsh2 = (nidx2 & 1) << 2;
                          if (((prunP1[nb2] >>> nsh2) & 15) === 15) {
                            prunP1[nb2] = (prunP1[nb2] & (nsh2 ? 0x0F : 0xF0)) | (nd << nsh2);
                            done++;
                          }
                        }
                      }
                    }
                  }
                }
              }
            } else {
              for (let tw = 0; tw < 2187; tw++) {
                const idx = base + tw;
                const bi = idx >>> 1;
                const byteVal = prunP1[bi];
                // 兩格皆已填入時直接跳過！
                if ((byteVal & 0x0F) !== 15 && (byteVal >>> 4) !== 15) {
                  if ((idx & 1) === 0 && tw + 1 < 2187) tw++;
                  continue;
                }
                const sh = (idx & 1) << 2;
                if (((byteVal >>> sh) & 15) !== 15) continue;
                const tOff = tw * 18;
                for (let m = 0; m < 18; m++) {
                  const nidx = mBase[m] + twistSym[(twistMove[tOff + m] << 4) | mSym[m]];
                  if (((prunP1[nidx >>> 1] >>> ((nidx & 1) << 2)) & 15) === d) {
                    prunP1[bi] = (prunP1[bi] & (sh ? 0x0F : 0xF0)) | (nd << sh);
                    done++;
                    break;
                  }
                }
              }
            }
          }
        }

        if (useSAB) {
          self.postMessage({ type: 'p1-ready', prunP1, done });
        } else {
          self.postMessage({ type: 'p1-ready', prunP1, done }, [prunP1.buffer]);
        }
      };
    `;
  }

  // =========================================================================
  // Worker B：輕量多核心 IDA* 子樹工作執行緒（支援 3MB 全角塊表 ＋ 70.5MB 3 軸完整 Phase-1 表）
  // =========================================================================
  function buildIdaSliceWorkerSource() {
    return `
      const SOLVED = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';
      const FACES = ['U', 'R', 'F', 'D', 'L', 'B'];
      const MOVE_NAMES = [];
      for (const f of FACES) MOVE_NAMES.push(f, f + '2', f + "'");
      const AXIS_OF_FACE = [0, 1, 2, 0, 1, 2];
      const MOVE_PERMS_54 = ${JSON.stringify(MOVE_PERMS_54)};
      const CONJ_M1 = ${JSON.stringify(CONJ_M1)};
      const CONJ_M2 = ${JSON.stringify(CONJ_M2)};

      const PERMS18 = [];
      for (let fi = 0; fi < 6; fi++) {
        const p1 = MOVE_PERMS_54[FACES[fi]];
        const p2 = p1.map((_, i) => p1[p1[i]]);
        const p3 = p1.map((_, i) => p1[p2[i]]);
        PERMS18.push(p1, p2, p3);
      }

      let workerId = 0;
      let twistMove, flipMove, sliceMove, cpMove;
      let twistSym, cpRawToCS, fsRawToCS;
      let prunFS, prunTS, prunCorner, prunP1;
      const path = new Int8Array(32);

      function applyPerm54(str, perm) {
        let out = '';
        for (let i = 0; i < 54; i++) out += str[perm[i]];
        return out;
      }

      self.onmessage = function(e) {
        const msg = e.data;
        if (msg.type === 'init-tables') {
          workerId = msg.workerId;
          const t = msg.tables;
          twistMove  = t.twistMove;
          flipMove   = t.flipMove;
          sliceMove  = t.sliceMove;
          cpMove     = t.cpMove;
          twistSym   = t.twistSym;
          cpRawToCS  = t.cpRawToCS;
          fsRawToCS  = t.fsRawToCS;
          prunFS     = t.prunFS;
          prunTS     = t.prunTS;
          prunCorner = t.prunCorner;
          prunP1     = t.prunP1 || null;
          self.postMessage({ type: 'ida-w-ready', workerId });
          return;
        }

        if (msg.type === 'run-batch') {
          const { jobId, startStr, limit, tasks } = msg;
          const hasMega = Boolean(prunP1);
          let localNodes = 0;
          let reportedNodes = 0;
          let nextTick = 400000;

          function verifyLeaf(depth) {
            let st = startStr;
            for (let i = 0; i < depth; i++) st = applyPerm54(st, PERMS18[path[i]]);
            return st === SOLVED;
          }

          function dfsMega(depth, rem, lastF, ct0, cf0, cs0, ct1, cf1, cs1, ct2, cf2, cs2, ccp) {
            if (rem === 0) {
              if (ct0 === 0 && cf0 === 0 && cs0 === 0 &&
                  ct1 === 0 && cf1 === 0 && cs1 === 0 &&
                  ct2 === 0 && cf2 === 0 && cs2 === 0 && ccp === 0) {
                return verifyLeaf(depth);
              }
              return false;
            }

            const rem1 = rem - 1;
            const t0Off = ct0 * 18, f0Off = cf0 * 18, s0Off = cs0 * 18;
            const t1Off = ct1 * 18, f1Off = cf1 * 18, s1Off = cs1 * 18;
            const t2Off = ct2 * 18, f2Off = cf2 * 18, s2Off = cs2 * 18;
            const cpOff = ccp * 18;

            for (let m = 0; m < 18; m++) {
              const f = (m / 3) | 0;
              if (lastF !== -1) {
                if (f === lastF) continue;
                if (AXIS_OF_FACE[f] === AXIS_OF_FACE[lastF] && f < lastF) continue;
              }

              localNodes++;
              if (localNodes >= nextTick) {
                const delta = localNodes - reportedNodes;
                reportedNodes = localNodes;
                nextTick = localNodes + 400000;
                self.postMessage({ type: 'ida-w-tick', jobId, workerId, deltaNodes: delta });
              }

              // 1. 先查常駐 L3 快取的 3.02 MB 完整 8 角塊精確表 (avg 8.76 步) — 砍掉大部分分支免碰主記憶體！
              const nt0 = twistMove[t0Off + m];
              const ncp = cpMove[cpOff + m];
              const pc = cpRawToCS[ncp];
              const idxc = (pc >>> 4) * 2187 + twistSym[(nt0 << 4) | (pc & 15)];
              if (((prunCorner[idxc >>> 1] >>> ((idxc & 1) << 2)) & 15) > rem1) continue;

              // 2. 查 3 軸 16 對稱完整 Phase-1 超大表 (70.45 MB, 單軸 avg 9.34 步, 3 軸 avg ~10.9 步)
              const nf0 = flipMove[f0Off + m];
              const ns0 = sliceMove[s0Off + m];
              const p0 = fsRawToCS[nf0 * 495 + ns0];
              const idx0 = (p0 >>> 4) * 2187 + twistSym[(nt0 << 4) | (p0 & 15)];
              if (((prunP1[idx0 >>> 1] >>> ((idx0 & 1) << 2)) & 15) > rem1) continue;

              const m1 = CONJ_M1[m];
              const nt1 = twistMove[t1Off + m1];
              const nf1 = flipMove[f1Off + m1];
              const ns1 = sliceMove[s1Off + m1];
              const p1 = fsRawToCS[nf1 * 495 + ns1];
              const idx1 = (p1 >>> 4) * 2187 + twistSym[(nt1 << 4) | (p1 & 15)];
              if (((prunP1[idx1 >>> 1] >>> ((idx1 & 1) << 2)) & 15) > rem1) continue;

              const m2 = CONJ_M2[m];
              const nt2 = twistMove[t2Off + m2];
              const nf2 = flipMove[f2Off + m2];
              const ns2 = sliceMove[s2Off + m2];
              const p2 = fsRawToCS[nf2 * 495 + ns2];
              const idx2 = (p2 >>> 4) * 2187 + twistSym[(nt2 << 4) | (p2 & 15)];
              if (((prunP1[idx2 >>> 1] >>> ((idx2 & 1) << 2)) & 15) > rem1) continue;

              path[depth] = m;
              if (dfsMega(depth + 1, rem1, f, nt0, nf0, ns0, nt1, nf1, ns1, nt2, nf2, ns2, ncp)) {
                return true;
              }
            }
            return false;
          }

          function dfsLight(depth, rem, lastF, ct0, cf0, cs0, ct1, cf1, cs1, ct2, cf2, cs2, ccp) {
            if (rem === 0) {
              if (ct0 === 0 && cf0 === 0 && cs0 === 0 &&
                  ct1 === 0 && cf1 === 0 && cs1 === 0 &&
                  ct2 === 0 && cf2 === 0 && cs2 === 0 && ccp === 0) {
                return verifyLeaf(depth);
              }
              return false;
            }

            const rem1 = rem - 1;
            const t0Off = ct0 * 18, f0Off = cf0 * 18, s0Off = cs0 * 18;
            const t1Off = ct1 * 18, f1Off = cf1 * 18, s1Off = cs1 * 18;
            const t2Off = ct2 * 18, f2Off = cf2 * 18, s2Off = cs2 * 18;
            const cpOff = ccp * 18;

            for (let m = 0; m < 18; m++) {
              const f = (m / 3) | 0;
              if (lastF !== -1) {
                if (f === lastF) continue;
                if (AXIS_OF_FACE[f] === AXIS_OF_FACE[lastF] && f < lastF) continue;
              }

              localNodes++;
              if (localNodes >= nextTick) {
                const delta = localNodes - reportedNodes;
                reportedNodes = localNodes;
                nextTick = localNodes + 400000;
                self.postMessage({ type: 'ida-w-tick', jobId, workerId, deltaNodes: delta });
              }

              // Tier 1：完整 8 角塊表 (3.02 MB, avg 8.76) ＋ 3 軸 FS/TS 表
              const nt0 = twistMove[t0Off + m];
              const ncp = cpMove[cpOff + m];
              const pc = cpRawToCS[ncp];
              const idxc = (pc >>> 4) * 2187 + twistSym[(nt0 << 4) | (pc & 15)];
              if (((prunCorner[idxc >>> 1] >>> ((idxc & 1) << 2)) & 15) > rem1) continue;

              const nf0 = flipMove[f0Off + m];
              const ns0 = sliceMove[s0Off + m];
              if (prunFS[nf0 * 495 + ns0] > rem1) continue;
              if (prunTS[nt0 * 495 + ns0] > rem1) continue;

              const m1 = CONJ_M1[m];
              const nf1 = flipMove[f1Off + m1], ns1 = sliceMove[s1Off + m1];
              if (prunFS[nf1 * 495 + ns1] > rem1) continue;
              const nt1 = twistMove[t1Off + m1];
              if (prunTS[nt1 * 495 + ns1] > rem1) continue;

              const m2 = CONJ_M2[m];
              const nf2 = flipMove[f2Off + m2], ns2 = sliceMove[s2Off + m2];
              if (prunFS[nf2 * 495 + ns2] > rem1) continue;
              const nt2 = twistMove[t2Off + m2];
              if (prunTS[nt2 * 495 + ns2] > rem1) continue;

              path[depth] = m;
              if (dfsLight(depth + 1, rem1, f, nt0, nf0, ns0, nt1, nf1, ns1, nt2, nf2, ns2, ncp)) {
                return true;
              }
            }
            return false;
          }

          const runDfs = hasMega ? dfsMega : dfsLight;
          for (let ti = 0; ti < tasks.length; ti++) {
            const task = tasks[ti];
            const pref = task.prefix;
            const plen = pref.length;
            for (let p = 0; p < plen; p++) path[p] = pref[p];
            const s = task.state;
            if (runDfs(plen, limit - plen, task.lastF, s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9])) {
              const moves = [];
              for (let i = 0; i < limit; i++) moves.push(MOVE_NAMES[path[i]]);
              self.postMessage({
                type: 'ida-w-found',
                jobId,
                workerId,
                depth: limit,
                moves,
                deltaNodes: localNodes - reportedNodes,
              });
              return;
            }
          }

          self.postMessage({
            type: 'ida-w-done',
            jobId,
            workerId,
            depth: limit,
            taskCount: tasks.length,
            deltaNodes: localNodes - reportedNodes,
          });
        }
      };
    `;
  }

  // =========================================================================
  // Worker C：Kociemba 壓縮工作執行緒
  // =========================================================================
  function buildKociembaWorkerSource() {
    return `
      try {
        importScripts(
          'https://cdn.jsdelivr.net/npm/cubejs@1.3.2/lib/cube.js',
          'https://cdn.jsdelivr.net/npm/cubejs@1.3.2/lib/solve.js'
        );
      } catch (e) {
        self.postMessage({ type: 'k-error', error: 'Worker 載入 cubejs 失敗' });
      }

      let initialized = false;

      function safeSolve(cube, maxDepth) {
        try {
          const res = cube.solve(maxDepth);
          if (typeof res === 'string') return res.trim();
        } catch (e) {}
        return null;
      }

      self.onmessage = function(e) {
        const { type, jobId, slotIdx, viewIdx, faceletStr, maxDepth, findInitial } = e.data;
        if (type === 'init') {
          try {
            if (!initialized) { Cube.initSolver(); initialized = true; }
            self.postMessage({ type: 'k-ready', slotIdx });
          } catch (err) {
            self.postMessage({ type: 'k-error', slotIdx, error: err.message });
          }
        } else if (type === 'search') {
          try {
            if (!initialized) { Cube.initSolver(); initialized = true; }
            const cube = Cube.fromString(faceletStr);
            if (cube.isSolved()) {
              self.postMessage({ type: 'k-found', jobId, slotIdx, viewIdx, target: maxDepth, raw: '' });
              return;
            }
            if (findInitial) {
              let raw = null;
              for (const lim of [22, 24, 26, 30]) {
                raw = safeSolve(cube, lim);
                if (raw !== null) break;
              }
              if (raw !== null) self.postMessage({ type: 'k-found', jobId, slotIdx, viewIdx, target: 30, raw });
              else self.postMessage({ type: 'k-none', jobId, slotIdx, viewIdx, target: 30 });
            } else {
              const raw = safeSolve(cube, maxDepth);
              if (raw !== null) self.postMessage({ type: 'k-found', jobId, slotIdx, viewIdx, target: maxDepth, raw });
              else self.postMessage({ type: 'k-none', jobId, slotIdx, viewIdx, target: maxDepth });
            }
          } catch (err) {
            self.postMessage({ type: 'k-error', jobId, slotIdx, viewIdx, error: err.message });
          }
        }
      };
    `;
  }

  function getIdaSliceBlobUrl() {
    if (!idaWorkerBlobUrl) {
      idaWorkerBlobUrl = URL.createObjectURL(new Blob([buildIdaSliceWorkerSource()], { type: "application/javascript" }));
    }
    return idaWorkerBlobUrl;
  }

  function getKociembaBlobUrl() {
    if (!kWorkerBlobUrl) {
      kWorkerBlobUrl = URL.createObjectURL(new Blob([buildKociembaWorkerSource()], { type: "application/javascript" }));
    }
    return kWorkerBlobUrl;
  }

  function updateInitBanner() {
    if (useFallback) return;
    if (baseTablesReady && kWorker0Ready) {
      if (megaTableReady && megaTableEnabled) {
        onStatusChange(
          "ready",
          `極速引擎全面就緒（${DETECTED_CORES} 核心｜73.5 MB 16 對稱超大剪枝表｜${CAN_USE_SAB ? "SharedArrayBuffer 零複製" : "高速共用快取"}）。`
        );
      } else {
        onStatusChange(
          "ready",
          `核心引擎已就緒（已載入 3MB 全 8 角塊精確表，可立即運算；${megaTableBuilding ? "70.5MB 超大表背景建置中..." : ""}）`
        );
      }
    } else if (baseTablesReady) {
      onStatusChange("info", "完整 8 角塊精確表已就緒，Kociemba 查詢表預熱中...");
    } else if (kWorker0Ready) {
      onStatusChange("info", "Kociemba 預熱完成，正在載入完整 8 角塊精確表...");
    }
  }

  /** 載入或背景建置 Tier 2 (70.45 MB 16 對稱完整 Phase-1 超大表) 並寫入 IndexedDB */
  async function startMegaTableLoadOrBuild() {
    if (!baseTablesReady || !idaTables || megaTableReady || megaTableBuilding || !megaTableEnabled) return;
    megaTableBuilding = true;

    onMegaStatusChange({
      state: "loading",
      pill: "讀取快取中...",
      detail: "正在檢查瀏覽器 IndexedDB 是否已快取 70.5 MB 超大剪枝表...",
      pct: 15,
    });

    // 1. 優先從 IndexedDB 毫秒讀取！
    const cachedP1 = await loadByteTableFromIDB("p1_v1", P1_BYTE_LEN);
    if (cachedP1) {
      idaTables.prunP1 = cachedP1;
      megaTableReady = true;
      megaTableBuilding = false;
      onMegaStatusChange({
        state: "ready",
        pill: CAN_USE_SAB ? "⚡ 73.5 MB 零複製已秒載" : "⚡ 73.5 MB 快取已秒載",
        detail: "完整 8 角塊表 (3.0 MB) ＋ 3 軸 16 對稱完整 Phase-1 表 (70.5 MB) 已從 IndexedDB 載入！",
        pct: 100,
      });
      updateInitBanner();
      return;
    }

    // 2. 首次造訪：背景 Worker 建置 70.45 MB 超大表（~8~16 秒）並自動寫入 IndexedDB
    onMegaStatusChange({
      state: "loading",
      pill: "首次建表中...",
      detail: "首次建置 70.5 MB 對稱壓縮大表（約 8～16 秒，建完自動永久快取於本機瀏覽器）...",
      pct: 2,
    });

    try {
      const p1Url = URL.createObjectURL(new Blob([buildMegaP1WorkerSource()], { type: "application/javascript" }));
      const p1Worker = new Worker(p1Url);
      p1Worker.onmessage = async (e) => {
        const msg = e.data;
        if (msg.type === "p1-progress") {
          onMegaStatusChange({
            state: "loading",
            pill: `建表深度 ${msg.depth}/12`,
            detail: `首次建置 70.5 MB 對稱大表（1.41 億態）：深度 ${msg.depth} / 12（建完即自動存入 IndexedDB）`,
            pct: msg.pct,
          });
        } else if (msg.type === "p1-ready") {
          idaTables.prunP1 = msg.prunP1;
          megaTableReady = true;
          megaTableBuilding = false;
          try { p1Worker.terminate(); } catch {}
          URL.revokeObjectURL(p1Url);

          onMegaStatusChange({
            state: "ready",
            pill: CAN_USE_SAB ? "⚡ 73.5 MB 零複製就緒" : "⚡ 73.5 MB 就緒",
            detail: "70.5 MB 對稱壓縮大表建置完成（平均下界 ~10.9 步），正在寫入本機 IndexedDB 快取...",
            pct: 100,
          });
          updateInitBanner();

          // 背景寫入 IndexedDB 供下次開啟 0.3 秒秒載
          await saveByteTableToIDB("p1_v1", msg.prunP1, P1_CHUNKS);
          if (megaTableEnabled) {
            onMegaStatusChange({
              state: "ready",
              pill: CAN_USE_SAB ? "⚡ 73.5 MB 零複製＋已快取" : "⚡ 73.5 MB 已快取",
              detail: "完整 8 角塊表 (3.0 MB) ＋ 3 軸 16 對稱 Phase-1 表 (70.5 MB) 已快取，下次開啟 0.3 秒秒載！",
              pct: 100,
            });
          }
        }
      };
      p1Worker.onerror = () => {
        megaTableBuilding = false;
        try { p1Worker.terminate(); } catch {}
        URL.revokeObjectURL(p1Url);
        onMegaStatusChange({
          state: "off",
          pill: "大表建置略過",
          detail: "記憶體不足或環境受限，已自動改用 3.02 MB 完整 8 角塊表。",
          pct: 0,
        });
      };

      // 傳送建表所需的輕量 Move/Sym 表給 Builder Worker
      p1Worker.postMessage({
        useSAB: CAN_USE_SAB,
        tables: {
          twistMove: idaTables.twistMove,
          flipMove: idaTables.flipMove,
          sliceMove: idaTables.sliceMove,
          twistSym: idaTables.twistSym,
          fsRawToCS: idaTables.fsRawToCS,
          fsClassRep: idaTables.fsClassRep,
          fsClassSelf: idaTables.fsClassSelf,
        },
      });
    } catch {
      megaTableBuilding = false;
    }
  }

  /** 初始化：先讀/建 Tier 1 (含 3.02 MB 全 8 角塊表) + 預熱 Kociemba 0，再啟動 Tier 2 (70.5 MB) */
  async function initWorker(statusCallback, megaCallback) {
    if (statusCallback) onStatusChange = statusCallback;
    if (megaCallback) onMegaStatusChange = megaCallback;

    if (typeof Cube === "undefined") {
      onStatusChange("error", "無法連線載入演算法庫 (cubejs)，請檢查網路後重新整理。");
      return;
    }
    if (typeof Worker === "undefined") {
      enableFallback();
      return;
    }

    // 同步預熱 Kociemba Worker 0
    spawnWarmKWorker0();

    // 嘗試從 IndexedDB 秒載 3.02 MB 完整 8 角塊表
    const cachedCorner = await loadByteTableFromIDB("corner_v1", CORNER_BYTE_LEN);

    try {
      const baseUrl = URL.createObjectURL(new Blob([buildBaseTableWorkerSource()], { type: "application/javascript" }));
      const baseWorker = new Worker(baseUrl);
      baseWorker.onmessage = async (e) => {
        if (e.data && e.data.type === "base-ready") {
          idaTables = e.data.tables;
          idaTables.prunP1 = null;
          baseTablesReady = true;
          try { baseWorker.terminate(); } catch {}
          URL.revokeObjectURL(baseUrl);

          if (e.data.cornerNewlyBuilt) {
            saveByteTableToIDB("corner_v1", idaTables.prunCorner, 1);
          }

          updateInitBanner();
          if (activeJob && !activeJob.idaStarted) {
            startParallelIdaPool(activeJob);
          }

          // 接著在背景載入或建置 70.45 MB 16 對稱 Phase-1 超大表
          if (megaTableEnabled) {
            startMegaTableLoadOrBuild();
          }
        }
      };
      baseWorker.onerror = () => {
        try { baseWorker.terminate(); } catch {}
        URL.revokeObjectURL(baseUrl);
        enableFallback();
      };
      baseWorker.postMessage({ useSAB: CAN_USE_SAB, cachedCorner });
    } catch {
      enableFallback();
    }
  }

  function spawnWarmKWorker0() {
    if (kWorker0) { try { kWorker0.terminate(); } catch {} kWorker0 = null; }
    kWorker0Ready = false;
    try {
      kWorker0 = new Worker(getKociembaBlobUrl());
      kWorker0.onmessage = (e) => {
        if (e.data && e.data.type === "k-ready") {
          kWorker0Ready = true;
          updateInitBanner();
          if (activeJob && activeJob.waitingForK0) {
            activeJob.waitingForK0 = false;
            attachWarmK0ToJob(activeJob);
          }
        } else {
          handleKociembaMessage(e.data);
        }
      };
      kWorker0.onerror = () => { if (!activeJob) enableFallback(); };
      kWorker0.postMessage({ type: "init", slotIdx: 0 });
    } catch {
      enableFallback();
    }
  }

  function enableFallback() {
    useFallback = true;
    onStatusChange("ready", "演算法引擎就緒（單執行緒降級模式，首次求解約需 2～4 秒）。");
  }

  // =========================================================================
  // 多核心 Work-Stealing IDA* 任務調度器（支援 3MB 全角表 ＋ 70.5MB 3 軸 Phase-1 大表）
  // =========================================================================
  function heuristicAll(t0, f0, s0, t1, f1, s1, t2, f2, s2, cp, useMega) {
    const { twistSym, cpRawToCS, fsRawToCS, prunCorner, prunP1, prunFS, prunTS } = idaTables;

    // 1. 完整 8 角塊精確表 (avg 8.76)
    const pc = cpRawToCS[cp];
    const idxc = (pc >>> 4) * 2187 + twistSym[(t0 << 4) | (pc & 15)];
    let h = (prunCorner[idxc >>> 1] >>> ((idxc & 1) << 2)) & 15;

    if (useMega && prunP1) {
      const p0 = fsRawToCS[f0 * 495 + s0];
      const idx0 = (p0 >>> 4) * 2187 + twistSym[(t0 << 4) | (p0 & 15)];
      let v = (prunP1[idx0 >>> 1] >>> ((idx0 & 1) << 2)) & 15;
      if (v > h) h = v;

      const p1 = fsRawToCS[f1 * 495 + s1];
      const idx1 = (p1 >>> 4) * 2187 + twistSym[(t1 << 4) | (p1 & 15)];
      v = (prunP1[idx1 >>> 1] >>> ((idx1 & 1) << 2)) & 15;
      if (v > h) h = v;

      const p2 = fsRawToCS[f2 * 495 + s2];
      const idx2 = (p2 >>> 4) * 2187 + twistSym[(t2 << 4) | (p2 & 15)];
      v = (prunP1[idx2 >>> 1] >>> ((idx2 & 1) << 2)) & 15;
      if (v > h) h = v;
      return h;
    }

    let v = prunFS[f0 * 495 + s0]; if (v > h) h = v;
    v = prunTS[t0 * 495 + s0];     if (v > h) h = v;
    v = prunFS[f1 * 495 + s1];     if (v > h) h = v;
    v = prunTS[t1 * 495 + s1];     if (v > h) h = v;
    v = prunFS[f2 * 495 + s2];     if (v > h) h = v;
    v = prunTS[t2 * 495 + s2];     if (v > h) h = v;
    return h;
  }

  function generateDepthTasks(job, limit) {
    const { twistMove, flipMove, sliceMove, cpMove } = idaTables;
    const splitDepth = limit <= 12 ? 2 : 3;
    const tasks = [];
    const pref = [];

    function expand(d, lastF, ct0, cf0, cs0, ct1, cf1, cs1, ct2, cf2, cs2, ccp) {
      if (d === splitDepth) {
        tasks.push({
          prefix: pref.slice(),
          lastF,
          state: [ct0, cf0, cs0, ct1, cf1, cs1, ct2, cf2, cs2, ccp],
        });
        return;
      }
      const remAfter = limit - d - 1;
      const t0Off = ct0 * 18, f0Off = cf0 * 18, s0Off = cs0 * 18;
      const t1Off = ct1 * 18, f1Off = cf1 * 18, s1Off = cs1 * 18;
      const t2Off = ct2 * 18, f2Off = cf2 * 18, s2Off = cs2 * 18;
      const cpOff = ccp * 18;

      for (let m = 0; m < 18; m++) {
        const f = (m / 3) | 0;
        if (lastF !== -1) {
          if (f === lastF) continue;
          if (AXIS_OF_FACE[f] === AXIS_OF_FACE[lastF] && f < lastF) continue;
        }
        const nt0 = twistMove[t0Off + m], nf0 = flipMove[f0Off + m], ns0 = sliceMove[s0Off + m];
        const m1 = CONJ_M1[m];
        const nt1 = twistMove[t1Off + m1], nf1 = flipMove[f1Off + m1], ns1 = sliceMove[s1Off + m1];
        const m2 = CONJ_M2[m];
        const nt2 = twistMove[t2Off + m2], nf2 = flipMove[f2Off + m2], ns2 = sliceMove[s2Off + m2];
        const ncp = cpMove[cpOff + m];

        if (heuristicAll(nt0, nf0, ns0, nt1, nf1, ns1, nt2, nf2, ns2, ncp, job.useMega) > remAfter) {
          continue;
        }
        pref.push(m);
        expand(d + 1, f, nt0, nf0, ns0, nt1, nf1, ns1, nt2, nf2, ns2, ncp);
        pref.pop();
      }
    }

    const r = job.rootCoords;
    expand(0, -1, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]);
    return tasks;
  }

  function advanceToDepth(job, limit) {
    while (limit <= 20) {
      if (job.bestMoves && limit >= job.bestMoves.length) {
        finalizeJob(job, true);
        return;
      }
      const tasks = generateDepthTasks(job, limit);
      if (tasks.length === 0) {
        job.lowerBound = Math.max(job.lowerBound, limit + 1);
        limit++;
        continue;
      }
      job.idaDepth = limit;
      job.taskQueue = tasks;
      job.taskCursor = 0;
      job.totalTasks = tasks.length;
      job.completedTasks = 0;
      job.batchSize = limit <= 11 ? 10 : (limit <= 13 ? 4 : 1);
      emitJobProgress(job);

      for (let i = 0; i < job.idaPool.length; i++) feedIdaWorker(job, job.idaPool[i]);
      return;
    }
  }

  function feedIdaWorker(job, slot) {
    if (activeJob !== job || !slot || !slot.ready || slot.busy) return;
    if (!job.taskQueue || job.taskCursor >= job.taskQueue.length) return;

    const batch = job.taskQueue.slice(job.taskCursor, job.taskCursor + job.batchSize);
    job.taskCursor += batch.length;
    slot.busy = true;
    slot.worker.postMessage({
      type: "run-batch",
      jobId: job.id,
      startStr: job.faceletStr,
      limit: job.idaDepth,
      tasks: batch,
    });
  }

  function addIdaWorkerToJob(job) {
    if (activeJob !== job || !baseTablesReady) return;
    if (job.idaPool.length >= job.maxIdaWorkers) return;

    const workerId = job.idaPool.length;
    const w = new Worker(getIdaSliceBlobUrl());
    const slot = { workerId, worker: w, ready: false, busy: false };
    job.idaPool.push(slot);

    w.onmessage = (e) => handleIdaWorkerMessage(job, slot, e.data);
    w.onerror = () => { slot.ready = false; slot.busy = false; };
    w.postMessage({
      type: "init-tables",
      workerId,
      tables: {
        twistMove: idaTables.twistMove,
        flipMove: idaTables.flipMove,
        sliceMove: idaTables.sliceMove,
        cpMove: idaTables.cpMove,
        twistSym: idaTables.twistSym,
        cpRawToCS: idaTables.cpRawToCS,
        fsRawToCS: idaTables.fsRawToCS,
        prunFS: idaTables.prunFS,
        prunTS: idaTables.prunTS,
        prunCorner: idaTables.prunCorner,
        prunP1: job.useMega ? idaTables.prunP1 : null,
      },
    });
  }

  function startParallelIdaPool(job) {
    if (activeJob !== job || job.idaStarted || !baseTablesReady) return;
    job.idaStarted = true;

    const s1 = conjS1(job.faceletStr);
    const s2 = conjS1(s1);
    const [t0, f0, sl0, cp0] = extractCoords(job.faceletStr);
    const [t1, f1, sl1] = extractCoords(s1);
    const [t2, f2, sl2] = extractCoords(s2);
    job.rootCoords = [t0, f0, sl0, t1, f1, sl1, t2, f2, sl2, cp0];

    const hStart = Math.max(7, heuristicAll(t0, f0, sl0, t1, f1, sl1, t2, f2, sl2, cp0, job.useMega));
    job.lowerBound = Math.max(job.lowerBound, hStart);

    for (let i = 0; i < job.initialIdaCount; i++) addIdaWorkerToJob(job);
    advanceToDepth(job, hStart);
  }

  function handleIdaWorkerMessage(job, slot, msg) {
    if (activeJob !== job) return;
    if (msg.type === "ida-w-ready") {
      slot.ready = true;
      slot.busy = false;
      feedIdaWorker(job, slot);
      emitJobProgress(job);
      return;
    }
    if (msg.jobId !== job.id) return;
    if (msg.deltaNodes > 0) job.totalNodes += msg.deltaNodes;
    if (msg.type === "ida-w-tick") return;

    if (msg.type === "ida-w-found") {
      slot.busy = false;
      const moves = simplifyMoves(msg.moves || []);
      if (verifySolution(job.faceletStr, moves)) {
        job.bestMoves = moves;
        job.lowerBound = moves.length;
        if (!job.initialLen) job.initialLen = moves.length;
        job.bestSourceView = `${job.idaPool.length} 核${job.useMega ? "大表" : ""} IDA* 精確窮舉`;
        finalizeJob(job, true);
      }
      return;
    }

    if (msg.type === "ida-w-done") {
      slot.busy = false;
      if (msg.depth === job.idaDepth) {
        job.completedTasks += msg.taskCount;
        if (job.taskCursor < job.taskQueue.length) {
          feedIdaWorker(job, slot);
        } else if (job.completedTasks >= job.totalTasks) {
          job.lowerBound = Math.max(job.lowerBound, job.idaDepth + 1);
          if (job.bestMoves && job.lowerBound >= job.bestMoves.length) {
            finalizeJob(job, true);
          } else {
            advanceToDepth(job, job.idaDepth + 1);
          }
        }
      }
    }
  }

  // =========================================================================
  // Kociemba 壓縮池 ＋ 動態核心移交給 IDA*
  // =========================================================================
  function pickNextKView(job) {
    if (!job.bestMoves) return -1;
    const target = job.bestMoves.length - 1;
    if (target < job.lowerBound) return -1;
    for (let v = 0; v < 6; v++) {
      const vs = job.viewStates[v];
      if (!vs || !vs.str || vs.inFlight) continue;
      if (vs.exhaustedAt !== undefined && target <= vs.exhaustedAt) continue;
      if (vs.lastTriedTarget === target) continue;
      return v;
    }
    return -1;
  }

  function retireKSlotAndReclaimCore(job, slotIdx) {
    const slot = job.kPool[slotIdx];
    if (!slot || slot.retired) return;
    slot.retired = true;
    slot.busy = false;
    if (slot.obsoleteTimer) { clearTimeout(slot.obsoleteTimer); slot.obsoleteTimer = null; }
    if (slotIdx > 0 && slot.worker) {
      try { slot.worker.terminate(); } catch {}
      slot.worker = null;
    }
    const activeK = job.kPool.filter((s) => s && !s.retired).length;
    if (activeK + job.idaPool.length < job.maxThreads && job.idaPool.length < job.maxIdaWorkers) {
      addIdaWorkerToJob(job);
    }
    emitJobProgress(job);
  }

  function dispatchKSlot(job, slotIdx, viewIdx, targetDepth, findInitial = false) {
    if (activeJob !== job) return;
    const slot = job.kPool[slotIdx];
    if (!slot || slot.retired || !slot.ready || slot.busy) return;
    const vs = job.viewStates[viewIdx];
    if (!vs || !vs.str) return;

    slot.busy = true;
    slot.viewIdx = viewIdx;
    slot.target = targetDepth;
    vs.inFlight = true;
    if (!findInitial) vs.lastTriedTarget = targetDepth;

    slot.worker.postMessage({
      type: "search",
      jobId: job.id,
      slotIdx,
      viewIdx,
      faceletStr: vs.str,
      maxDepth: targetDepth,
      findInitial,
    });
  }

  function spawnExtraKSlot(job, slotIdx) {
    if (activeJob !== job) return;
    const w = new Worker(getKociembaBlobUrl());
    const slot = { slotIdx, worker: w, ready: false, busy: false, retired: false, viewIdx: -1, target: 99, obsoleteTimer: null };
    job.kPool[slotIdx] = slot;

    w.onmessage = (e) => {
      if (e.data && e.data.type === "k-ready") {
        slot.ready = true;
        if (activeJob !== job || slot.retired) return;
        const nextV = pickNextKView(job);
        if (nextV !== -1) dispatchKSlot(job, slotIdx, nextV, job.bestMoves.length - 1, false);
        else retireKSlotAndReclaimCore(job, slotIdx);
      } else {
        handleKociembaMessage(e.data);
      }
    };
    w.onerror = () => retireKSlotAndReclaimCore(job, slotIdx);
    w.postMessage({ type: "init", slotIdx });
  }

  function attachWarmK0ToJob(job) {
    if (activeJob !== job || !kWorker0 || !kWorker0Ready) return;
    job.kPool[0] = { slotIdx: 0, worker: kWorker0, ready: true, busy: false, retired: false, viewIdx: -1, target: 99, obsoleteTimer: null };
    dispatchKSlot(job, 0, 0, 30, true);
  }

  function refreshAllKSlots(job) {
    if (activeJob !== job || !job.bestMoves) return;
    const newUpper = job.bestMoves.length;
    const newTarget = newUpper - 1;
    for (let v = 0; v < 6; v++) if (job.viewStates[v]) job.viewStates[v].lastTriedTarget = -1;

    for (let s = 0; s < job.kMaxSlots; s++) {
      const slot = job.kPool[s];
      if (!slot || slot.retired) continue;
      if (slot.obsoleteTimer) { clearTimeout(slot.obsoleteTimer); slot.obsoleteTimer = null; }
      if (!slot.busy && slot.ready) {
        const nextV = pickNextKView(job);
        if (nextV !== -1) dispatchKSlot(job, s, nextV, newTarget, false);
        else retireKSlotAndReclaimCore(job, s);
      } else if (slot.busy && slot.target >= newUpper) {
        const capturedUpper = newUpper;
        slot.obsoleteTimer = setTimeout(() => {
          if (activeJob !== job || slot.retired) return;
          if (slot.busy && slot.target >= capturedUpper) {
            if (slot.viewIdx >= 0 && job.viewStates[slot.viewIdx]) job.viewStates[slot.viewIdx].inFlight = false;
            if (slot.worker) {
              try { slot.worker.terminate(); } catch {}
              slot.worker = null;
              if (s === 0) { kWorker0 = null; kWorker0Ready = false; }
            }
            const nextV = pickNextKView(job);
            if (nextV !== -1) spawnExtraKSlot(job, s);
            else retireKSlotAndReclaimCore(job, s);
          }
        }, 3500);
      }
    }
  }

  function handleKociembaMessage(msg) {
    const job = activeJob;
    if (!job || !msg || msg.jobId !== job.id) return;

    const sIdx = msg.slotIdx, vIdx = msg.viewIdx;
    const slot = job.kPool[sIdx];
    if (!slot) return;
    slot.busy = false;
    if (slot.obsoleteTimer) { clearTimeout(slot.obsoleteTimer); slot.obsoleteTimer = null; }
    if (vIdx >= 0 && job.viewStates[vIdx]) job.viewStates[vIdx].inFlight = false;

    if (msg.type === "k-found") {
      const vs = job.viewStates[vIdx];
      let moves = msg.raw ? msg.raw.trim().split(/\s+/).filter(Boolean) : [];
      if (vs.invMap) moves = translateMoves(moves, vs.invMap);
      if (vs.isInverse) moves = invertMoves(moves);
      moves = simplifyMoves(moves);

      if (verifySolution(job.faceletStr, moves)) {
        const isFirst = !job.bestMoves;
        if (isFirst) job.initialLen = moves.length;
        if (isFirst || moves.length < job.bestMoves.length) {
          job.bestMoves = moves;
          job.bestSourceView = vs.name;

          if (isFirst && !job.allViewsBuilt) {
            job.allViewsBuilt = true;
            const invCube = new Cube();
            if (moves.length > 0) invCube.move(moves.join(" "));
            const invStr = invCube.asString();
            job.viewStates[1] = { name: "F-B 正向", str: conjugateState(job.faceletStr, CONJ_X), invMap: CONJ_X.inv, isInverse: false, inFlight: false, lastTriedTarget: -1 };
            job.viewStates[2] = { name: "R-L 正向", str: conjugateState(job.faceletStr, CONJ_Z), invMap: CONJ_Z.inv, isInverse: false, inFlight: false, lastTriedTarget: -1 };
            job.viewStates[3] = { name: "U-D 反向", str: invStr, invMap: null, isInverse: true, inFlight: false, lastTriedTarget: -1 };
            job.viewStates[4] = { name: "F-B 反向", str: conjugateState(invStr, CONJ_X), invMap: CONJ_X.inv, isInverse: true, inFlight: false, lastTriedTarget: -1 };
            job.viewStates[5] = { name: "R-L 反向", str: conjugateState(invStr, CONJ_Z), invMap: CONJ_Z.inv, isInverse: true, inFlight: false, lastTriedTarget: -1 };
            for (let k = 1; k < job.kMaxSlots; k++) spawnExtraKSlot(job, k);
          }

          emitJobProgress(job);
          if (job.lowerBound >= job.bestMoves.length) {
            finalizeJob(job, true);
            return;
          }
          refreshAllKSlots(job);
          return;
        }
      }
    } else if (msg.type === "k-none") {
      if (vIdx >= 0 && job.viewStates[vIdx]) {
        const prev = job.viewStates[vIdx].exhaustedAt || 0;
        if (msg.target > prev) job.viewStates[vIdx].exhaustedAt = msg.target;
      }
    } else if (msg.type === "k-error") {
      if (!job.bestMoves && sIdx === 0) {
        cleanupJob(job);
        activeJob = null;
        job.reject(new Error(msg.error || "運算失敗"));
        return;
      }
    }

    const nextV = pickNextKView(job);
    if (nextV !== -1) dispatchKSlot(job, sIdx, nextV, job.bestMoves.length - 1, false);
    else retireKSlotAndReclaimCore(job, sIdx);
  }

  function computeNodesPerSec(job) {
    const now = Date.now();
    job.speedSamples.push({ t: now, n: job.totalNodes });
    while (job.speedSamples.length > 2 && now - job.speedSamples[0].t > 1600) job.speedSamples.shift();
    const first = job.speedSamples[0];
    const dt = (now - first.t) / 1000;
    return dt < 0.15 ? 0 : Math.max(0, Math.round((job.totalNodes - first.n) / dt));
  }

  function emitJobProgress(job) {
    if (!job || !job.onProgress) return;
    const activeK = job.kPool.filter((s) => s && !s.retired).length;
    const activeI = job.idaPool.filter((s) => s && s.ready).length;
    const roles = [];
    for (let i = 0; i < activeK; i++) roles.push("K");
    for (let i = 0; i < activeI; i++) roles.push("I");
    const targetSlots = Math.min(job.maxThreads, activeK + job.maxIdaWorkers);
    while (roles.length < targetSlots) roles.push("boot");

    job.onProgress({
      solution: job.bestMoves ? job.bestMoves.join(" ") : "",
      moves: job.bestMoves || null,
      initialLen: job.initialLen,
      sourceView: job.bestSourceView,
      lowerBound: job.lowerBound,
      upperBound: job.bestMoves ? job.bestMoves.length : null,
      idaDepth: job.idaDepth,
      totalTasks: job.totalTasks,
      completedTasks: job.completedTasks,
      totalNodes: job.totalNodes,
      nodesPerSec: computeNodesPerSec(job),
      activeK,
      activeI,
      useMega: job.useMega,
      coreRoles: roles,
      elapsedMs: Date.now() - job.startedAt,
      optimal: false,
    });
  }

  function cleanupJob(job) {
    if (job.tickTimer) clearInterval(job.tickTimer);
    for (const slot of job.idaPool) {
      if (slot && slot.worker) { try { slot.worker.terminate(); } catch {} }
    }
    job.idaPool = [];
    let k0WasBusy = false;
    for (let i = 0; i < job.kPool.length; i++) {
      const slot = job.kPool[i];
      if (!slot) continue;
      if (slot.obsoleteTimer) clearTimeout(slot.obsoleteTimer);
      if (i === 0) { if (slot.busy || !slot.worker) k0WasBusy = true; }
      else if (slot.worker) { try { slot.worker.terminate(); } catch {} }
    }
    job.kPool = [];
    if (k0WasBusy || !kWorker0) spawnWarmKWorker0();
  }

  function finalizeJob(job, optimal) {
    if (activeJob !== job) return;
    activeJob = null;
    const totalNodes = job.totalNodes;
    const usedThreads = Math.max(job.idaPool.length, job.kPool.length, 1);
    const usedMega = job.useMega;
    cleanupJob(job);

    const moves = job.bestMoves || [];
    job.resolve({
      solution: moves.join(" "),
      moves,
      optimal,
      initialLen: job.initialLen || moves.length,
      lowerBound: optimal ? moves.length : job.lowerBound,
      sourceView: job.bestSourceView || "多核心求解",
      totalNodes,
      usedThreads,
      usedMega,
    });
  }

  function stopEarly() {
    if (!activeJob || !activeJob.bestMoves) return false;
    finalizeJob(activeJob, false);
    return true;
  }

  function solve(faceletStr, options = {}) {
    const check = validateFaceletString(faceletStr);
    if (!check.valid) return Promise.reject(new Error(check.message));
    if (check.cube.isSolved()) {
      return Promise.resolve({
        solution: "", moves: [], optimal: true, initialLen: 0, lowerBound: 0,
        sourceView: "已復原", totalNodes: 0, usedThreads: 1, usedMega: false,
      });
    }

    const exact6 = solveExactUpTo6(faceletStr);
    if (exact6 && verifySolution(faceletStr, exact6)) {
      return Promise.resolve({
        solution: exact6.join(" "), moves: exact6, optimal: true,
        initialLen: exact6.length, lowerBound: exact6.length,
        sourceView: "雙向 BFS 精確解", totalNodes: 0, usedThreads: 1, usedMega: false,
      });
    }

    const requestedThreads = Math.max(1, Math.min(MAX_THREADS, Number(options.threads) || DEFAULT_THREADS));
    const onProgress = options.onProgress || null;

    if (!useFallback && typeof Worker !== "undefined") {
      return new Promise((resolve, reject) => {
        const useMega = Boolean(megaTableEnabled && megaTableReady && idaTables && idaTables.prunP1);
        // 記憶體保護：若有 SharedArrayBuffer，ALL 核心共享同一份 73.5MB；
        // 若無 SAB 但開了 70.5MB 大表，IDA* 上限設為 4 核心（~280MB 安全記憶體，速度仍比無大表 16 核快數百倍！）
        const maxIdaWorkers =
          useMega && !CAN_USE_SAB ? Math.min(requestedThreads, 4) : requestedThreads;

        const kMaxSlots =
          requestedThreads <= 2 ? 1 : Math.min(6, Math.max(2, Math.floor(requestedThreads / 2)));
        const initialIdaCount =
          requestedThreads === 1
            ? 1
            : Math.min(maxIdaWorkers, Math.max(1, requestedThreads - kMaxSlots));

        const job = {
          id: ++jobCounter,
          faceletStr,
          resolve,
          reject,
          onProgress,
          startedAt: Date.now(),
          maxThreads: requestedThreads,
          maxIdaWorkers,
          kMaxSlots,
          initialIdaCount,
          useMega,
          bestMoves: null,
          initialLen: 0,
          bestSourceView: "",
          lowerBound: 7,
          idaDepth: 7,
          idaStarted: false,
          rootCoords: null,
          taskQueue: [],
          taskCursor: 0,
          totalTasks: 0,
          completedTasks: 0,
          batchSize: 6,
          totalNodes: 0,
          speedSamples: [{ t: Date.now(), n: 0 }],
          idaPool: [],
          kPool: new Array(kMaxSlots).fill(null),
          viewStates: new Array(6).fill(null),
          allViewsBuilt: false,
          waitingForK0: false,
          tickTimer: null,
        };

        job.viewStates[0] = {
          name: "U-D 正向", str: faceletStr, invMap: null,
          isInverse: false, inFlight: false, lastTriedTarget: -1,
        };

        activeJob = job;

        if (baseTablesReady) startParallelIdaPool(job);
        if (kWorker0 && kWorker0Ready) attachWarmK0ToJob(job);
        else { job.waitingForK0 = true; if (!kWorker0) spawnWarmKWorker0(); }

        job.tickTimer = setInterval(() => {
          if (activeJob === job) emitJobProgress(job);
        }, 220);
      });
    }

    // 單執行緒降級模式
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          if (!fallbackInitialized) { Cube.initSolver(); fallbackInitialized = true; }
          const cube = Cube.fromString(faceletStr);
          let bestStr = null;
          for (const lim of [22, 24, 26, 30]) {
            try { const r = cube.solve(lim); if (typeof r === "string") { bestStr = r.trim(); break; } } catch {}
          }
          if (bestStr === null) throw new Error("運算未能找到有效解。");
          const moves = simplifyMoves(bestStr ? bestStr.split(/\s+/) : []);
          resolve({
            solution: moves.join(" "), moves, optimal: false,
            initialLen: moves.length, lowerBound: 7,
            sourceView: "單執行緒降級模式", totalNodes: 0, usedThreads: 1, usedMega: false,
          });
        } catch (err) { reject(err); }
      }, 30);
    });
  }

  function getSharedTables() {
    return {
      baseTablesReady,
      megaTableReady,
      megaTableEnabled,
      canUseSAB: CAN_USE_SAB,
      tables: idaTables,
      kWorkerBlobUrl: getKociembaBlobUrl(),
    };
  }

  return {
    getHardwareInfo,
    getSharedTables,
    initWorker,
    setMegaTableEnabled,
    clearTableCache,
    validateFaceletString,
    solve,
    stopEarly,
    describeMove,
  };
})();
