/**
 * camera.js
 * 魔術方塊拍照與即時鏡頭掃描模組（流暢翻轉動線＋免硬轉回綠面＋自動連拍）
 * - 拍完任一側面（綠/紅/藍/橘）切到白面 (U) 或黃面 (D) 時，自動將取景框對齊「直接上下傾倒」的自然角度，
 *   拍完內部自動逆旋回標準 54 格座標，完全免先橫轉回綠面！
 * - 隨時可點「↻ 轉90°」依自己最順手的拿法調整取景框方向，四邊鄰色與下方預覽格同步對應。
 * - 支援「🤖 自動連拍（穩定 1.1 秒自動擷取）」與電腦「空白鍵快門」，單手翻白面免騰手按按鈕。
 * - 使用 CIE Lab 感知色彩空間 + 截尾平均抗反光 + 6 中心塊 SPFA 全域最小色差平衡校準。
 */
const RubiksCamera = (() => {
  const COLOR_KEYS = ["U", "R", "F", "D", "L", "B"];
  const COLOR_SHORT = { U: "白", R: "紅", F: "綠", D: "黃", L: "橘", B: "藍" };

  // 標準 2D 展開圖下各面的鄰面順序：[top, right, bottom, left]
  const CANON_NEIGHBORS = {
    U: ["B", "R", "F", "L"],
    D: ["F", "R", "B", "L"],
    F: ["U", "R", "D", "L"],
    R: ["U", "B", "D", "F"],
    B: ["U", "L", "D", "R"],
    L: ["U", "F", "D", "B"],
  };

  // 經 3D 模擬驗證：當實體面在鏡頭前順時針旋轉 rot * 90° 時，鏡頭格 camIdx -> 標準格 canonIdx 的精確對映
  const CAM_TO_CANON = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8], // rot 0 (0°)
    [6, 3, 0, 7, 4, 1, 8, 5, 2], // rot 1 (90° CW)
    [8, 7, 6, 5, 4, 3, 2, 1, 0], // rot 2 (180°)
    [2, 5, 8, 1, 4, 7, 0, 3, 6], // rot 3 (270° CW)
  ];

  // 從任一側面直接「往下傾倒 90° 拍白面 U」或「往上翻起 90° 拍黃面 D」的對應旋轉角
  const SIDE_TO_U_ROT = { F: 0, R: 1, B: 2, L: 3 };
  const SIDE_TO_D_ROT = { F: 0, R: 3, B: 2, L: 1 };

  const DEFAULT_RGB = {
    U: [238, 238, 238],
    R: [196, 30, 36],
    F: [18, 162, 68],
    D: [238, 214, 24],
    L: [242, 112, 22],
    B: [22, 82, 205],
  };

  function getVisualNeighbors(faceKey, rot) {
    const nb = CANON_NEIGHBORS[faceKey];
    const r = ((rot % 4) + 4) % 4;
    return {
      top: nb[(0 - r + 4) % 4],
      right: nb[(1 - r + 4) % 4],
      bottom: nb[(2 - r + 4) % 4],
      left: nb[(3 - r + 4) % 4],
    };
  }

  function rgbToLab(r, g, b) {
    let sr = r / 255;
    let sg = g / 255;
    let sb = b / 255;

    sr = sr > 0.04045 ? Math.pow((sr + 0.055) / 1.055, 2.4) : sr / 12.92;
    sg = sg > 0.04045 ? Math.pow((sg + 0.055) / 1.055, 2.4) : sg / 12.92;
    sb = sb > 0.04045 ? Math.pow((sb + 0.055) / 1.055, 2.4) : sb / 12.92;

    const x = (sr * 0.4124564 + sg * 0.3575761 + sb * 0.1804375) / 0.95047;
    const y = (sr * 0.2126729 + sg * 0.7151522 + sb * 0.0721750) / 1.00000;
    const z = (sr * 0.0193339 + sg * 0.1191920 + sb * 0.9503041) / 1.08883;

    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(x);
    const fy = f(y);
    const fz = f(z);

    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  const DEFAULT_LAB = Object.fromEntries(
    COLOR_KEYS.map((k) => [k, rgbToLab(...DEFAULT_RGB[k])])
  );

  function deltaE(lab1, lab2) {
    const dL = (lab1[0] - lab2[0]) * 0.85;
    const da = lab1[1] - lab2[1];
    const db = lab1[2] - lab2[2];
    return Math.hypot(dL, da, db);
  }

  function sampleGridFromCanvas(canvas, boxRatio, mirrored) {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const size = canvas.width;
    const boxSize = size * boxRatio;
    const start = (size - boxSize) / 2;
    const cellSize = boxSize / 3;
    const patchSize = Math.max(8, Math.floor(cellSize * 0.42));
    const samples = [];

    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        const srcCol = mirrored ? 2 - col : col;
        const cx = start + (srcCol + 0.5) * cellSize;
        const cy = start + (row + 0.5) * cellSize;
        const px = Math.max(0, Math.min(size - patchSize, Math.floor(cx - patchSize / 2)));
        const py = Math.max(0, Math.min(size - patchSize, Math.floor(cy - patchSize / 2)));

        const imgData = ctx.getImageData(px, py, patchSize, patchSize).data;
        const pixels = [];
        const step = Math.max(1, Math.floor(patchSize / 8));

        for (let y = 0; y < patchSize; y += step) {
          for (let x = 0; x < patchSize; x += step) {
            const idx = (y * patchSize + x) * 4;
            const r = imgData[idx];
            const g = imgData[idx + 1];
            const b = imgData[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            pixels.push({ r, g, b, lum });
          }
        }

        // 中間 50% 亮度截尾平均，抗黑色接縫與白色鏡面反光
        pixels.sort((a, b) => a.lum - b.lum);
        const lo = Math.floor(pixels.length * 0.25);
        const hi = Math.max(lo + 1, Math.ceil(pixels.length * 0.75));
        let sumR = 0, sumG = 0, sumB = 0;
        for (let i = lo; i < hi; i++) {
          sumR += pixels[i].r;
          sumG += pixels[i].g;
          sumB += pixels[i].b;
        }
        const count = hi - lo;
        const avgRgb = [
          Math.round(sumR / count),
          Math.round(sumG / count),
          Math.round(sumB / count),
        ];
        samples.push({ rgb: avgRgb, lab: rgbToLab(...avgRgb) });
      }
    }
    return samples;
  }

  function classifyLab(lab, calibratedLabs) {
    let bestKey = "U";
    let bestDist = Infinity;
    for (const key of COLOR_KEYS) {
      const ref = (calibratedLabs && calibratedLabs[key]) || DEFAULT_LAB[key];
      const d = deltaE(lab, ref);
      if (d < bestDist) {
        bestDist = d;
        bestKey = key;
      }
    }
    return bestKey;
  }

  /** SPFA 最小費用最大流：6 中心塊原型全域平衡配對（保證每色精準 9 格） */
  function solveBalancedAssignment(capturedFaces) {
    const prototypes = {};
    for (const key of COLOR_KEYS) {
      if (!capturedFaces[key] || !capturedFaces[key][4]) return null;
      prototypes[key] = capturedFaces[key][4].lab;
    }

    const items = [];
    for (const faceKey of COLOR_KEYS) {
      for (let i = 0; i < 9; i++) {
        if (i === 4) continue;
        items.push({ faceKey, localIdx: i, lab: capturedFaces[faceKey][i].lab });
      }
    }

    const N = 56, S = 0, T = 55;
    const graph = Array.from({ length: N }, () => []);
    function addEdge(u, v, cap, cost) {
      graph[u].push({ to: v, rev: graph[v].length, cap, cost });
      graph[v].push({ to: u, rev: graph[u].length - 1, cap: 0, cost: -cost });
    }

    for (let i = 0; i < 48; i++) {
      addEdge(S, 1 + i, 1, 0);
      for (let c = 0; c < 6; c++) {
        addEdge(1 + i, 49 + c, 1, deltaE(items[i].lab, prototypes[COLOR_KEYS[c]]));
      }
    }
    for (let c = 0; c < 6; c++) addEdge(49 + c, T, 8, 0);

    const INF = 1e15;
    for (let flow = 0; flow < 48; flow++) {
      const dist = new Array(N).fill(INF);
      const inQueue = new Array(N).fill(false);
      const prevNode = new Array(N).fill(-1);
      const prevEdge = new Array(N).fill(-1);
      const queue = [S];
      dist[S] = 0;
      inQueue[S] = true;

      let head = 0;
      while (head < queue.length) {
        const u = queue[head++];
        inQueue[u] = false;
        const edges = graph[u];
        for (let ei = 0; ei < edges.length; ei++) {
          const e = edges[ei];
          if (e.cap > 0 && dist[u] + e.cost < dist[e.to] - 1e-9) {
            dist[e.to] = dist[u] + e.cost;
            prevNode[e.to] = u;
            prevEdge[e.to] = ei;
            if (!inQueue[e.to]) { queue.push(e.to); inQueue[e.to] = true; }
          }
        }
      }
      if (prevNode[T] === -1) break;

      let v = T;
      while (v !== S) {
        const u = prevNode[v], ei = prevEdge[v], e = graph[u][ei];
        e.cap -= 1;
        graph[v][e.rev].cap += 1;
        v = u;
      }
    }

    const result = {};
    for (const faceKey of COLOR_KEYS) {
      result[faceKey] = new Array(9);
      result[faceKey][4] = faceKey;
    }
    for (let i = 0; i < 48; i++) {
      const item = items[i];
      let assigned = COLOR_KEYS[0];
      for (const e of graph[1 + i]) {
        if (e.to >= 49 && e.to <= 54 && e.cap === 0) {
          assigned = COLOR_KEYS[e.to - 49];
          break;
        }
      }
      result[item.faceKey][item.localIdx] = assigned;
    }
    return result;
  }

  function createController(options) {
    const {
      faceMap,
      faceOrder,
      getCubeFace,
      onApplyFace,
      onApplyAllFaces,
      onPaintCell,
      showToast,
    } = options;

    // 狀態
    let activeFace = "F";
    let prevFace = null;
    let lastSideFace = "F"; // 記錄最近面對的側面 (F/R/B/L)，讓切往白面 U / 黃面 D 直接傾倒就對！
    const faceRot = { U: 0, R: 0, F: 0, D: 0, L: 0, B: 0 };

    let mode = "idle"; // 'idle' | 'live' | 'photo'
    let stream = null;
    let facingMode = "environment";
    let rafId = null;
    let lastLiveSampleTime = 0;
    let boxRatio = 0.66;
    let mirrored = false;

    // 自動連拍穩定鎖定狀態
    let autoCapture = false;
    let stableAnchorLabs = null;
    let stableAnchorKey = "";
    let stableStartTs = 0;
    let autoCooldownUntil = 0;
    const AUTO_HOLD_MS = 1100;
    const AUTO_COOLDOWN_MS = 1800;

    // 相片對齊狀態
    let loadedImg = null;
    let photoZoom = 1.0;
    let photoOffX = 0;
    let photoOffY = 0;

    // 已掃描的標準順序 (0..8) 原始樣本
    const capturedFaces = {};
    const calibratedLabs = {};

    const workCanvas = document.createElement("canvas");
    workCanvas.width = 360;
    workCanvas.height = 360;

    // DOM 元素
    const elFaceSwitcher = document.getElementById("cam-face-switcher");
    const elMotionIcon = document.getElementById("cam-motion-icon");
    const elMotionTitle = document.getElementById("cam-motion-title");
    const elFaceTip = document.getElementById("cam-face-tip");
    const elBtnRotateGuide = document.getElementById("btn-cam-rotate-guide");
    const elVideo = document.getElementById("cam-video");
    const elPhotoCanvas = document.getElementById("cam-photo-canvas");
    const elFlash = document.getElementById("cam-flash");
    const elPlaceholder = document.getElementById("cam-placeholder");
    const elEnvNote = document.getElementById("cam-env-note");
    const elGridOverlay = document.getElementById("cam-grid-overlay");
    const elAutoStatus = document.getElementById("cam-auto-status");
    const elAutoLabel = document.getElementById("cam-auto-label");
    const elAutoFill = document.getElementById("cam-auto-fill");
    const elControls = document.getElementById("cam-controls");
    const elBtnStart = document.getElementById("btn-cam-start");
    const elBtnCapture = document.getElementById("btn-cam-capture");
    const elBtnAutoToggle = document.getElementById("btn-cam-auto-toggle");
    const elBtnFlip = document.getElementById("btn-cam-flip");
    const elBtnStop = document.getElementById("btn-cam-stop");
    const elBoxSize = document.getElementById("cam-box-size");
    const elZoomRow = document.getElementById("cam-zoom-row");
    const elPhotoZoom = document.getElementById("cam-photo-zoom");
    const elMirrorRow = document.getElementById("cam-mirror-row");
    const elMirror = document.getElementById("cam-mirror");
    const elPhotoHint = document.getElementById("cam-photo-hint");
    const elInputNative = document.getElementById("input-cam-native");
    const elInputGallery = document.getElementById("input-cam-gallery");
    const elPreviewTitle = document.getElementById("cam-preview-title");
    const elPreviewSub = document.getElementById("cam-preview-sub");
    const elScannedCount = document.getElementById("cam-scanned-count");
    const elPreviewGrid = document.getElementById("cam-preview-grid");
    const elBtnCalibrate = document.getElementById("btn-cam-calibrate");

    function initUI() {
      elFaceSwitcher.innerHTML = "";
      faceOrder.forEach((fk) => {
        const f = faceMap[fk];
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "face-pill";
        pill.dataset.face = fk;
        pill.innerHTML = `
          <span class="mini-dot" style="background:${f.color}"></span>
          <span>${f.key} ${f.short}</span>
        `;
        pill.addEventListener("click", () => setActiveFace(fk, true));
        elFaceSwitcher.appendChild(pill);
      });

      elGridOverlay.innerHTML = "";
      for (let i = 0; i < 9; i++) {
        const cell = document.createElement("div");
        cell.className = "cam-grid-cell";
        const badge = document.createElement("span");
        badge.className = "cam-cell-badge";
        badge.dataset.color = "X";
        badge.textContent = i === 4 ? "●" : "";
        cell.appendChild(badge);
        elGridOverlay.appendChild(cell);
      }

      elPreviewGrid.innerHTML = "";
      for (let camIdx = 0; camIdx < 9; camIdx++) {
        const sticker = document.createElement("div");
        sticker.className = `sticker ${camIdx === 4 ? "center" : ""}`;
        sticker.dataset.camIdx = camIdx;
        if (camIdx === 4) {
          sticker.addEventListener("click", () => showToast("中心塊已鎖定為基準面顏色"));
        } else {
          sticker.addEventListener("click", () => {
            // 預覽格方向與鏡頭畫面完全一致，點擊後自動換算回標準局部索引！
            const canonLocal = CAM_TO_CANON[faceRot[activeFace]][camIdx];
            onPaintCell(faceMap[activeFace].offset + canonLocal);
          });
        }
        elPreviewGrid.appendChild(sticker);
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        elBtnStart.classList.add("hidden");
        elEnvNote.textContent =
          "目前環境（如本機檔案或非 HTTPS）不支援即時鏡頭，請直接點擊「📱 手機拍照」或「🖼 選取相片」進行辨識！";
      }

      bindCameraEvents();
      setActiveFace("F", false);
    }

    /** 依目前面、前一面與取景旋轉角，產生最直覺的單步翻轉動作指引 */
    function updateMotionGuidance() {
      const rot = faceRot[activeFace];
      const vis = getVisualNeighbors(activeFace, rot);
      const topCn = COLOR_SHORT[vis.top];
      const botCn = COLOR_SHORT[vis.bottom];
      const leftCn = COLOR_SHORT[vis.left];
      const rightCn = COLOR_SHORT[vis.right];
      const faceCn = COLOR_SHORT[activeFace];

      let icon = "🎯";
      let title = `對準「${faceMap[activeFace].name}」`;
      let tip = `上緣 ${topCn}・下緣 ${botCn}・左 ${leftCn}・右 ${rightCn}`;

      if (activeFace === "F" && !prevFace) {
        icon = "🎯";
        title = "第 1 面：白朝上、綠朝鏡頭";
        tip = "拿穩魔方正對九宮格（拍完 4 個側面後，白面直接往下翻即可，免轉回綠面）";
      } else if (
        (prevFace === "F" && activeFace === "R") ||
        (prevFace === "R" && activeFace === "B") ||
        (prevFace === "B" && activeFace === "L")
      ) {
        icon = "←";
        title = `往左水平轉 90° → 拍「${faceCn}面」`;
        tip = `保持白色在上方，讓${faceCn}色中心正對鏡頭（左鄰 ${leftCn}・右鄰 ${rightCn}）`;
      } else if (activeFace === "U") {
        icon = "↓";
        if (vis.bottom === lastSideFace) {
          title = `直接往下傾倒 90° → 拍「白面」！`;
          tip = `免轉回綠面！直接把頂部白色向鏡頭翻下來（剛剛的「${botCn}面」自然在下緣，拍完自動轉正）`;
        } else {
          title = `拍「白面 (U)」：下緣對齊「${botCn}面」`;
          tip = `上緣 ${topCn}・下緣 ${botCn}・左 ${leftCn}・右 ${rightCn}（不順手可點右側「↻ 轉90°」）`;
        }
      } else if (activeFace === "D") {
        icon = prevFace === "U" ? "⇅" : "↑";
        if (prevFace === "U" && vis.top === lastSideFace) {
          title = `沿同軸往上翻 180° → 拍「黃面」！`;
          tip = `左右別轉，直接把底部黃面翻上來（「${topCn}面」自然在上緣，拍完自動轉正）`;
        } else if (vis.top === lastSideFace) {
          title = `直接往上翻起 90° → 拍「黃面」！`;
          tip = `把底部黃色向鏡頭翻上來（剛剛的「${topCn}面」自然在上緣，拍完自動轉正）`;
        } else {
          title = `拍「黃面 (D)」：上緣對齊「${topCn}面」`;
          tip = `上緣 ${topCn}・下緣 ${botCn}・左 ${leftCn}・右 ${rightCn}（不順手可點右側「↻ 轉90°」）`;
        }
      } else {
        icon = "🧭";
        title = `對準「${faceMap[activeFace].name}」`;
        tip = `上緣 ${topCn}・下緣 ${botCn}・左 ${leftCn}・右 ${rightCn}`;
      }

      elMotionIcon.textContent = icon;
      elMotionTitle.textContent = title;
      elFaceTip.textContent = tip;

      // 更新取景框四邊鄰色條
      const edges = [
        ["cam-edge-top", vis.top, "上 "],
        ["cam-edge-bottom", vis.bottom, "下 "],
        ["cam-edge-left", vis.left, ""],
        ["cam-edge-right", vis.right, ""],
      ];
      for (const [id, nKey, prefix] of edges) {
        const nMeta = faceMap[nKey];
        const el = document.getElementById(id);
        el.style.background = nMeta.color;
        el.style.color = nMeta.textColor;
        el.textContent = prefix ? `${prefix}${nMeta.short}` : nMeta.short;
      }
    }

    function setActiveFace(faceKey, autoOrientFromPrev = true) {
      const oldFace = activeFace;
      if (oldFace !== faceKey) {
        prevFace = oldFace;
      }

      if (faceKey === "F" || faceKey === "R" || faceKey === "B" || faceKey === "L") {
        lastSideFace = faceKey;
        if (autoOrientFromPrev) faceRot[faceKey] = 0;
      } else if (faceKey === "U" && autoOrientFromPrev) {
        // 核心體驗優化：不管剛剛在拍綠/紅/藍/橘哪一面，切到白面就自動配合「直接往下傾倒 90°」！
        faceRot.U = SIDE_TO_U_ROT[lastSideFace] ?? 0;
      } else if (faceKey === "D" && autoOrientFromPrev) {
        // 同理：切到黃面自動配合「直接往上翻起（或由白面沿同軸翻 180°）」！
        faceRot.D = SIDE_TO_D_ROT[lastSideFace] ?? 0;
      }

      activeFace = faceKey;
      resetAutoLock();
      updateMotionGuidance();
      syncPreview();

      if (mode === "photo" && loadedImg) {
        renderPhotoCanvas();
      }
    }

    function resetAutoLock() {
      stableAnchorLabs = null;
      stableAnchorKey = "";
      stableStartTs = 0;
      if (elAutoFill) elAutoFill.style.width = "0%";
    }

    function triggerFlashFeedback() {
      if (elFlash) {
        elFlash.classList.add("active");
        requestAnimationFrame(() => {
          requestAnimationFrame(() => elFlash.classList.remove("active"));
        });
      }
      if (navigator.vibrate) {
        try { navigator.vibrate(40); } catch {}
      }
    }

    function syncPreview() {
      const scannedNum = Object.keys(capturedFaces).length;
      elScannedCount.textContent = `已掃 ${scannedNum} / 6 面`;
      elScannedCount.className = `progress-pill ${scannedNum === 6 ? "ok" : ""}`;
      elBtnCalibrate.disabled = scannedNum < 6;

      elFaceSwitcher.querySelectorAll(".face-pill").forEach((pill) => {
        const fk = pill.dataset.face;
        pill.classList.toggle("active", fk === activeFace);
        pill.classList.toggle("scanned", Boolean(capturedFaces[fk]));
      });

      const rot = faceRot[activeFace];
      const map = CAM_TO_CANON[rot];
      const vis = getVisualNeighbors(activeFace, rot);
      const faceColors = getCubeFace(activeFace);
      const rawSamples = capturedFaces[activeFace];

      const rotTag = rot === 0 ? "" : `（下緣 ${COLOR_SHORT[vis.bottom]}・已自動轉正）`;
      elPreviewTitle.textContent = `${faceMap[activeFace].name} 辨識結果${rotTag}`;
      elPreviewSub.textContent =
        rot === 0
          ? "若反光導致單格判錯，可直接點格子用下方調色盤修正"
          : "預覽格與取景框方向一致，直接點錯格修正即可（內部自動對應標準方位）";

      elPreviewGrid.querySelectorAll(".sticker").forEach((el) => {
        const camIdx = Number(el.dataset.camIdx);
        const canonIdx = map[camIdx];
        el.dataset.color = faceColors[canonIdx];

        let dot = el.querySelector(".raw-dot");
        if (rawSamples && rawSamples[canonIdx]) {
          if (!dot) {
            dot = document.createElement("span");
            dot.className = "raw-dot";
            el.appendChild(dot);
          }
          const [r, g, b] = rawSamples[canonIdx].rgb;
          dot.style.background = `rgb(${r},${g},${b})`;
        } else if (dot) {
          dot.remove();
        }
      });
    }

    function updateOverlaySize() {
      const pct = `${Math.round(boxRatio * 100)}%`;
      elGridOverlay.style.width = pct;
      elGridOverlay.style.height = pct;
    }

    function updateOverlayBadges(colors) {
      const badges = elGridOverlay.querySelectorAll(".cam-cell-badge");
      badges.forEach((b, i) => {
        const c = i === 4 ? activeFace : colors[i];
        b.dataset.color = c;
        b.textContent = i === 4 ? "●" : COLOR_SHORT[c] || "";
      });
    }

    function drawVideoToWorkCanvas() {
      if (!elVideo.videoWidth || !elVideo.videoHeight) return false;
      const vw = elVideo.videoWidth;
      const vh = elVideo.videoHeight;
      const side = Math.min(vw, vh);
      const sx = (vw - side) / 2;
      const sy = (vh - side) / 2;
      const ctx = workCanvas.getContext("2d");
      ctx.drawImage(elVideo, sx, sy, side, side, 0, 0, workCanvas.width, workCanvas.height);
      return true;
    }

    function renderPhotoCanvas() {
      if (!loadedImg) return;
      const size = 480;
      if (elPhotoCanvas.width !== size) {
        elPhotoCanvas.width = size;
        elPhotoCanvas.height = size;
      }

      const drawTo = (canvas) => {
        const ctx = canvas.getContext("2d");
        const cw = canvas.width, ch = canvas.height;
        ctx.fillStyle = "#020617";
        ctx.fillRect(0, 0, cw, ch);

        const baseScale = Math.max(cw / loadedImg.width, ch / loadedImg.height);
        const scale = baseScale * photoZoom;
        const dw = loadedImg.width * scale;
        const dh = loadedImg.height * scale;
        const ratio = cw / size;
        const dx = (cw - dw) / 2 + photoOffX * ratio;
        const dy = (ch - dh) / 2 + photoOffY * ratio;
        ctx.drawImage(loadedImg, dx, dy, dw, dh);
      };

      drawTo(elPhotoCanvas);
      drawTo(workCanvas);

      const samples = sampleGridFromCanvas(workCanvas, boxRatio, false);
      const predicted = samples.map((s) => classifyLab(s.lab, calibratedLabs));
      updateOverlayBadges(predicted);
    }

    function updateAutoCaptureUi() {
      elBtnAutoToggle.classList.toggle("active-auto", autoCapture);
      elBtnAutoToggle.setAttribute("aria-pressed", String(autoCapture));
      elBtnAutoToggle.textContent = autoCapture ? "🤖 自動連拍：開" : "🤖 自動連拍：關";
      elAutoStatus.classList.toggle("hidden", !(autoCapture && mode === "live"));
      if (!autoCapture) resetAutoLock();
    }

    function checkAutoCapture(samples, predicted, now) {
      if (!autoCapture || mode !== "live") return;
      if (Object.keys(capturedFaces).length >= 6) {
        elAutoLabel.textContent = "6 面皆已掃描完成！";
        elAutoFill.style.width = "100%";
        return;
      }

      if (now < autoCooldownUntil) {
        const leftSec = ((autoCooldownUntil - now) / 1000).toFixed(1);
        elAutoLabel.textContent = `請翻轉至「${faceMap[activeFace].name}」(${leftSec}s)...`;
        elAutoFill.style.width = "0%";
        resetAutoLock();
        return;
      }

      const key = predicted.map((c, i) => (i === 4 ? activeFace : c)).join("");
      let driftOk = false;
      if (stableAnchorLabs && key === stableAnchorKey) {
        let maxDrift = 0;
        for (let i = 0; i < 9; i++) {
          const d = deltaE(samples[i].lab, stableAnchorLabs[i]);
          if (d > maxDrift) maxDrift = d;
        }
        driftOk = maxDrift < 15;
      }

      if (!driftOk) {
        stableAnchorLabs = samples.map((s) => s.lab);
        stableAnchorKey = key;
        stableStartTs = now;
        elAutoLabel.textContent = `對準「${faceMap[activeFace].name}」保持穩定...`;
        elAutoFill.style.width = "8%";
        return;
      }

      const held = now - stableStartTs;
      const pct = Math.min(100, Math.round((held / AUTO_HOLD_MS) * 100));
      elAutoLabel.textContent = `鎖定穩定中 ${pct}%...`;
      elAutoFill.style.width = `${pct}%`;

      if (held >= AUTO_HOLD_MS) {
        autoCooldownUntil = now + AUTO_COOLDOWN_MS;
        resetAutoLock();
        captureCurrentFace();
      }
    }

    function liveLoop(ts) {
      if (mode !== "live") return;
      if (ts - lastLiveSampleTime > 150) {
        lastLiveSampleTime = ts;
        if (drawVideoToWorkCanvas()) {
          const samples = sampleGridFromCanvas(workCanvas, boxRatio, mirrored);
          const predicted = samples.map((s) => classifyLab(s.lab, calibratedLabs));
          updateOverlayBadges(predicted);
          checkAutoCapture(samples, predicted, Date.now());
        }
      }
      rafId = requestAnimationFrame(liveLoop);
    }

    async function startCamera() {
      stopCameraStream();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast("此環境不支援即時鏡頭，請改用「📱 手機拍照」");
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode }, width: { ideal: 720 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } catch {
          showToast("無法存取鏡頭（可能未授權或非 HTTPS），請改用「📱 手機拍照」");
          return;
        }
      }

      mode = "live";
      elVideo.srcObject = stream;
      elVideo.setAttribute("playsinline", "");
      try { await elVideo.play(); } catch {}

      elVideo.classList.remove("hidden");
      elPhotoCanvas.classList.add("hidden");
      elPlaceholder.classList.add("hidden");
      elGridOverlay.classList.remove("hidden");
      elControls.classList.remove("hidden");
      elBtnFlip.classList.remove("hidden");
      elBtnAutoToggle.classList.remove("hidden");
      elMirrorRow.classList.remove("hidden");
      elZoomRow.classList.add("hidden");
      elPhotoHint.classList.add("hidden");
      elBtnCapture.textContent = "📸 擷取並套用此面";

      autoCooldownUntil = Date.now() + 900;
      resetAutoLock();
      updateOverlaySize();
      updateAutoCaptureUi();
      rafId = requestAnimationFrame(liveLoop);
    }

    function stopCameraStream() {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
      if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
      elVideo.srcObject = null;
    }

    function closeMode() {
      stopCameraStream();
      mode = "idle";
      loadedImg = null;
      resetAutoLock();
      elVideo.classList.add("hidden");
      elPhotoCanvas.classList.add("hidden");
      elGridOverlay.classList.add("hidden");
      elAutoStatus.classList.add("hidden");
      elControls.classList.add("hidden");
      elPlaceholder.classList.remove("hidden");
    }

    function handlePhotoFile(file) {
      if (!file) return;
      stopCameraStream();

      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        loadedImg = img;
        mode = "photo";
        photoZoom = 1.0;
        photoOffX = 0;
        photoOffY = 0;
        elPhotoZoom.value = "100";

        elVideo.classList.add("hidden");
        elPlaceholder.classList.add("hidden");
        elPhotoCanvas.classList.remove("hidden");
        elGridOverlay.classList.remove("hidden");
        elAutoStatus.classList.add("hidden");
        elControls.classList.remove("hidden");
        elBtnFlip.classList.add("hidden");
        elBtnAutoToggle.classList.add("hidden");
        elMirrorRow.classList.add("hidden");
        elZoomRow.classList.remove("hidden");
        elPhotoHint.classList.remove("hidden");
        elBtnCapture.textContent = "✅ 辨識並套用此面";

        updateOverlaySize();
        renderPhotoCanvas();
        showToast("已載入相片，請對齊九宮格後點「辨識並套用此面」");
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        showToast("無法讀取這張圖片，請換一張再試");
      };
      img.src = url;
    }

    /** 擷取目前畫面，並依取景旋轉角自動逆旋回標準 54 格方位！ */
    function captureCurrentFace() {
      let rawCamSamples = null;
      if (mode === "live") {
        if (!drawVideoToWorkCanvas()) {
          showToast("鏡頭畫面尚未就緒，請稍候一秒再擷取");
          return;
        }
        rawCamSamples = sampleGridFromCanvas(workCanvas, boxRatio, mirrored);
      } else if (mode === "photo" && loadedImg) {
        renderPhotoCanvas();
        rawCamSamples = sampleGridFromCanvas(workCanvas, boxRatio, false);
      } else {
        showToast("請先開啟鏡頭或選擇相片");
        return;
      }

      triggerFlashFeedback();

      // 依目前 faceRot[activeFace] 自動將鏡頭 9 格轉正回標準 URFDLB 順序！
      const map = CAM_TO_CANON[faceRot[activeFace]];
      const canonicalSamples = new Array(9);
      for (let camIdx = 0; camIdx < 9; camIdx++) {
        canonicalSamples[map[camIdx]] = rawCamSamples[camIdx];
      }

      capturedFaces[activeFace] = canonicalSamples;
      calibratedLabs[activeFace] = canonicalSamples[4].lab;

      const recognized = canonicalSamples.map((s, idx) =>
        idx === 4 ? activeFace : classifyLab(s.lab, calibratedLabs)
      );

      onApplyFace(activeFace, recognized);
      syncPreview();

      if (Object.keys(capturedFaces).length === 6) {
        if (autoCapture) {
          autoCapture = false;
          updateAutoCaptureUi();
        }
        runGlobalCalibration(true);
        return;
      }

      // 自動跳往下一未掃描面，並智慧銜接白面／黃面自然翻轉角度
      const curIdx = faceOrder.indexOf(activeFace);
      let nextUnscanned = null;
      for (let step = 1; step <= 6; step++) {
        const cand = faceOrder[(curIdx + step) % 6];
        if (!capturedFaces[cand]) { nextUnscanned = cand; break; }
      }

      if (nextUnscanned) {
        const finishedName = faceMap[activeFace].short;
        setActiveFace(nextUnscanned, true);
        const vis = getVisualNeighbors(nextUnscanned, faceRot[nextUnscanned]);
        if (nextUnscanned === "U") {
          showToast(`已擷取${finishedName}面 → 直接往下傾倒拍白面（${COLOR_SHORT[vis.bottom]}色自然在下緣）`);
        } else if (nextUnscanned === "D") {
          showToast(`已擷取${finishedName}面 → 直接往上翻拍黃面（${COLOR_SHORT[vis.top]}色自然在上緣）`);
        } else {
          showToast(`已擷取${finishedName}面 → 往左轉 90° 拍${faceMap[nextUnscanned].short}面`);
        }
        if (mode === "photo") closeMode();
      }
    }

    function runGlobalCalibration(isAuto = false) {
      const balanced = solveBalancedAssignment(capturedFaces);
      if (!balanced) {
        showToast("需先拍滿全部 6 個面才能執行智慧校準");
        return;
      }
      onApplyAllFaces(balanced);
      syncPreview();
      showToast(
        isAuto
          ? "6 面皆已掃描完成！已自動完成光線智慧校準，請確認後按下「運算」"
          : "已重新完成 6 面光線智慧校準！"
      );
    }

    function bindCameraEvents() {
      elBtnStart.addEventListener("click", startCamera);
      elBtnCapture.addEventListener("click", captureCurrentFace);
      elBtnStop.addEventListener("click", closeMode);

      // 依順手方向旋轉取景框 90°
      elBtnRotateGuide.addEventListener("click", () => {
        faceRot[activeFace] = (faceRot[activeFace] + 1) % 4;
        resetAutoLock();
        updateMotionGuidance();
        syncPreview();
        const vis = getVisualNeighbors(activeFace, faceRot[activeFace]);
        showToast(`已旋轉取景方向：上緣 ${COLOR_SHORT[vis.top]}、下緣 ${COLOR_SHORT[vis.bottom]}（拍完自動轉正）`);
      });

      // 自動連拍開關
      elBtnAutoToggle.addEventListener("click", () => {
        autoCapture = !autoCapture;
        autoCooldownUntil = Date.now() + 700;
        updateAutoCaptureUi();
        showToast(autoCapture ? "已開啟自動連拍：對準穩定 1 秒即自動擷取！" : "已關閉自動連拍");
      });

      elBtnFlip.addEventListener("click", () => {
        facingMode = facingMode === "environment" ? "user" : "environment";
        startCamera();
      });

      const triggerNative = () => elInputNative.click();
      const triggerGallery = () => elInputGallery.click();
      document.getElementById("btn-cam-native").addEventListener("click", triggerNative);
      document.getElementById("btn-cam-native-alt").addEventListener("click", triggerNative);
      document.getElementById("btn-cam-gallery").addEventListener("click", triggerGallery);
      document.getElementById("btn-cam-gallery-alt").addEventListener("click", triggerGallery);

      elInputNative.addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        e.target.value = "";
        handlePhotoFile(file);
      });
      elInputGallery.addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        e.target.value = "";
        handlePhotoFile(file);
      });

      elBoxSize.addEventListener("input", () => {
        boxRatio = Number(elBoxSize.value) / 100;
        updateOverlaySize();
        if (mode === "photo") renderPhotoCanvas();
      });

      elPhotoZoom.addEventListener("input", () => {
        photoZoom = Number(elPhotoZoom.value) / 100;
        if (mode === "photo") renderPhotoCanvas();
      });

      elMirror.addEventListener("change", () => {
        mirrored = elMirror.checked;
        elVideo.classList.toggle("mirrored", mirrored);
      });

      let draggingPhoto = false, lastX = 0, lastY = 0;
      elPhotoCanvas.addEventListener("pointerdown", (e) => {
        if (mode !== "photo") return;
        draggingPhoto = true; lastX = e.clientX; lastY = e.clientY;
        try { elPhotoCanvas.setPointerCapture(e.pointerId); } catch {}
      });
      elPhotoCanvas.addEventListener("pointermove", (e) => {
        if (!draggingPhoto) return;
        const rect = elPhotoCanvas.getBoundingClientRect();
        const scale = 480 / Math.max(1, rect.width);
        photoOffX += (e.clientX - lastX) * scale;
        photoOffY += (e.clientY - lastY) * scale;
        lastX = e.clientX; lastY = e.clientY;
        renderPhotoCanvas();
      });
      const stopPhotoDrag = () => { draggingPhoto = false; };
      elPhotoCanvas.addEventListener("pointerup", stopPhotoDrag);
      elPhotoCanvas.addEventListener("pointercancel", stopPhotoDrag);

      document.getElementById("btn-cam-prev-face").addEventListener("click", () => {
        const idx = faceOrder.indexOf(activeFace);
        setActiveFace(faceOrder[(idx - 1 + 6) % 6], true);
      });
      document.getElementById("btn-cam-next-face").addEventListener("click", () => {
        const idx = faceOrder.indexOf(activeFace);
        setActiveFace(faceOrder[(idx + 1) % 6], true);
      });
      elBtnCalibrate.addEventListener("click", () => runGlobalCalibration(false));

      document.getElementById("btn-cam-clear-scans").addEventListener("click", () => {
        for (const k of COLOR_KEYS) {
          delete capturedFaces[k];
          delete calibratedLabs[k];
          faceRot[k] = 0;
        }
        prevFace = null;
        lastSideFace = "F";
        setActiveFace("F", false);
        showToast("已重設掃描紀錄，從 F 綠面重新開始");
      });

      // 電腦空白鍵直接當快門（雙手拿方塊拍白面超方便！）
      window.addEventListener("keydown", (e) => {
        if (e.code !== "Space") return;
        const tag = document.activeElement && document.activeElement.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return;
        const viewEl = document.getElementById("view-camera");
        if (viewEl && viewEl.classList.contains("active") && (mode === "live" || mode === "photo")) {
          e.preventDefault();
          captureCurrentFace();
        }
      });

      document.addEventListener("visibilitychange", () => {
        if (document.hidden && mode === "live") closeMode();
      });
    }

    initUI();

    return {
      syncPreview,
      stopIfRunning() {
        if (mode === "live") closeMode();
      },
    };
  }

  return {
    createController,
    rgbToLab,
    solveBalancedAssignment,
  };
})();
