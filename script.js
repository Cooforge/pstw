'use strict';

(() => {
  // ===== Cấu hình =====
  const DURATION = 60000;      // tổng thời gian đo (ms)
  const WARMUP = 10000;        // thời gian tăng tải, không tính vào FPS và điểm
  const READY_FPS = 58;        // coi là đạt 60 FPS (chừa sai số nhỏ của vsync, ví dụ 59,94 Hz)
  const READY_WINDOW = 500;    // đo FPS theo từng đoạn 0,5 giây
  const READY_HOLD = 2;        // cần 2 đoạn liên tiếp đạt 60 FPS (ổn định khoảng 1 giây)
  const READY_MAX = 10000;     // chờ tối đa 10 giây, quá hạn thì dùng mức FPS cao nhất máy đạt được
  const STEP = 300;            // chu kỳ điều chỉnh số pixel (ms)
  const BUCKET = 500;          // chu kỳ lấy mẫu FPS (ms)
  const CELL = 6;              // cạnh mỗi "Pixel" = 6 điểm ảnh vật lý của màn hình (ô vuông 6×6), cùng cỡ trên mọi máy
  const SCORE_UNIT = 1e5;      // 1 điểm = 100.000 Pixel mỗi giây (ghi đúng như vậy trong phần hướng dẫn ở index.html)
  const CHUNK = 1 << 20;       // số điểm tối đa trong một lệnh vẽ
  const MAX_PIXELS = 2e9;      // trần kỹ thuật: chỉ số đỉnh WebGL là số nguyên 32 bit có dấu (tối đa 2.147.483.647), cao hơn mọi GPU hiện có
  const COLORS = ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff', '#c0c0c0'];

  // Thang xếp hạng 5 sao (điểm tối thiểu của mỗi mức). Mốc tính cho CELL = 6 và SCORE_UNIT = 1e5:
  // đổi CELL thì phải đổi mốc theo (CELL / 6)² để cùng một máy vẫn ra cùng mức sao.
  const RANKS = [
    { min: 0, stars: 1 },
    { min: 100, stars: 2 },
    { min: 400, stars: 3 },
    { min: 1200, stars: 4 },
    { min: 3000, stars: 5 }
  ];

  const $ = (id) => document.getElementById(id);
  const arena = document.querySelector('.arena');
  const stage = $('stage');
  const intFmt = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
  const decFmt = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  // ===== Bộ vẽ =====
  let canvas = $('screen');
  let renderer = createRenderer();

  function createRenderer() {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
    if (gl) {
      try {
        return glRenderer(gl);
      } catch (err) {
        console.warn('WebGL2 không dùng được, chuyển sang Canvas 2D:', err);
        const fresh = canvas.cloneNode();
        canvas.replaceWith(fresh);
        canvas = fresh;
      }
    }
    return canvas2dRenderer(canvas.getContext('2d', { alpha: false }));
  }

  function glRenderer(gl) {
    const vec = (hex) => 'vec3(' + [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(4)).join(',') + ')';
    const vs = `#version 300 es
      precision highp float;
      precision highp int;
      uniform vec2 uRes;
      uniform uint uCols, uTotal, uStep, uSeed;
      uniform float uCell;
      flat out vec3 vColor;
      const vec3 PAL[${COLORS.length}] = vec3[${COLORS.length}](${COLORS.map(vec).join(',')});
      uint hash(uint x) {
        x ^= x >> 16; x *= 0x7feb352du;
        x ^= x >> 15; x *= 0x846ca68bu;
        return x ^ (x >> 16);
      }
      void main() {
        uint id = uint(gl_VertexID);
        uint c = ((id % uTotal) * uStep) % uTotal;
        vec2 p = (vec2(float(c % uCols), float(c / uCols)) + 0.5) * uCell;
        gl_Position = vec4(min(p, uRes - 0.5) / uRes * 2.0 - 1.0, 0.0, 1.0);
        gl_PointSize = uCell;
        vColor = PAL[hash(id ^ uSeed) % ${COLORS.length}u];
      }`;
    const fs = `#version 300 es
      precision mediump float;
      flat in vec3 vColor;
      out vec4 color;
      void main() { color = vec4(vColor, 1.0); }`;

    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);

    const u = {};
    for (const name of ['uRes', 'uCols', 'uTotal', 'uStep', 'uSeed', 'uCell']) u[name] = gl.getUniformLocation(program, name);
    let seed = 1;

    // Nhiều GPU chỉ cho điểm vẽ rất nhỏ: nếu không vẽ nổi ô CELL×CELL thì chuyển sang Canvas 2D (số vẫn đúng)
    if (gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] < CELL) throw new Error('Cỡ điểm tối đa của GPU nhỏ hơn ' + CELL);

    return {
      name: 'WebGL2',
      base: 3000,    // bước tăng tải đầu tiên (số Pixel)
      resize(grid) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform2f(u.uRes, canvas.width, canvas.height);
        gl.uniform1ui(u.uCols, grid.cols);
        gl.uniform1ui(u.uTotal, grid.total);
        gl.uniform1ui(u.uStep, grid.step);
        gl.uniform1f(u.uCell, CELL);
      },
      draw(count) {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        gl.uniform1ui(u.uSeed, seed);
        for (let first = 0; first < count; first += CHUNK) {
          gl.drawArrays(gl.POINTS, first, Math.min(CHUNK, count - first));
        }
        gl.flush();
      }
    };
  }

  function canvas2dRenderer(ctx) {
    let grid = { cols: 1, total: 1, step: 1 };
    let seed = 2463534242;
    return {
      name: 'Canvas 2D',
      base: 1500,    // vẽ bằng CPU nên bắt đầu nhẹ hơn
      resize(g) { grid = g; },
      draw(count) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const n = COLORS.length;
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const frameSeed = seed;
        for (let k = 0; k < n; k++) {
          ctx.fillStyle = COLORS[k];
          for (let j = 0; j * n < count; j++) {
            // Xoay màu ngẫu nhiên theo từng nhóm để không bị sọc
            const rot = (Math.imul(j ^ frameSeed, 0x9e3779b1) >>> 24) % n;
            const i = j * n + ((k + rot) % n);
            if (i >= count) continue;
            seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
            // Phủ dần các ô theo thứ tự xáo trộn, sau đó vẽ chồng ngẫu nhiên
            const cell = i < grid.total ? (i * grid.step) % grid.total : (seed >>> 0) % grid.total;
            ctx.fillRect((cell % grid.cols) * CELL, Math.floor(cell / grid.cols) * CELL, CELL, CELL);
          }
        }
      }
    };
  }

  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    // Vùng vẽ là bội số nguyên của CELL: mọi Pixel đều đủ CELL×CELL điểm ảnh, không ô nào bị cắt dở ở mép.
    // Kích thước hiển thị đặt đúng w/dpr để 1 điểm của canvas ứng với đúng 1 điểm ảnh vật lý, không bị co giãn.
    const w = Math.max(CELL, Math.floor(Math.round(stage.clientWidth * dpr) / CELL) * CELL);
    const h = Math.max(CELL, Math.floor(Math.round(stage.clientHeight * dpr) / CELL) * CELL);
    canvas.style.width = w / dpr + 'px';
    canvas.style.height = h / dpr + 'px';
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    applyGrid();
    renderer.draw(Math.round(S.drawn));
  }

  function applyGrid() {
    const cols = canvas.width / CELL;              // chia hết, không làm tròn
    const total = cols * (canvas.height / CELL);
    // Bước nhảy nguyên tố cùng nhau với tổng số ô để phủ đều, không tràn số 32 bit
    let step = Math.max(1, Math.min(7919, Math.floor(4294967295 / total)));
    while (gcd(step, total) !== 1) step--;
    renderer.resize({ cols, total, step });
  }

  // ===== Thang xếp hạng =====
  const starsHtml = (n) => Array.from({ length: 5 }, (_, i) =>
    `<svg class="ico${i < n ? ' on' : ''}"><use href="#i-star"/></svg>`).join('');

  function rangeText(i) {
    const f = (n) => intFmt.format(n);
    if (i === 0) return `Dưới ${f(RANKS[1].min)} điểm`;
    if (i === RANKS.length - 1) return `Từ ${f(RANKS[i].min)} điểm trở lên`;
    return `${f(RANKS[i].min)} – ${f(RANKS[i + 1].min - 1)} điểm`;
  }

  function renderLadder(id, active) {
    $(id).innerHTML = RANKS.map((r, i) =>
      `<li${i === active ? ' class="on" aria-current="true"' : ''}>` +
      `<span class="lvStars" aria-label="${r.stars} sao">${starsHtml(r.stars)}</span>` +
      `${i === active ? '<em class="lvTag">Của bạn</em>' : ''}` +
      `<small>${rangeText(i)}</small></li>`).join('');
  }

  // ===== Trạng thái =====
  let S = freshState();
  let rafId = 0;
  let result = null;
  let resultImage = null;
  let wakeLock = null;

  function freshState() {
    return {
      mode: 'idle',          // idle | preparing | running | paused | done | error
      last: null,
      elapsed: 0,
      prepTime: 0,
      prepFrames: [],
      readyTime: 0, readyFrames: 0, readyOk: 0, bestFps: 0, reached: true,
      targetMs: 1000 / 60,
      goal: 0,               // số pixel bộ điều khiển muốn đạt
      drawn: 0,              // số pixel thực sự vẽ (đổi mượt theo goal)
      max: 0,
      area: 0,               // tích phân pixel × thời gian để tính trung bình
      ceiling: Infinity,     // mức pixel gần nhất làm máy tụt FPS
      good: 0, bad: 0,
      winTime: 0, winFrames: 0,
      bucketTime: 0, bucketFrames: 0, buckets: [],
      mTime: 0, mFrames: 0, mPixels: 0,
      rateDts: [], rateSum: 0, shownFps: 0, textClock: 0
    };
  }

  // ===== Hiển thị =====
  const cache = {};
  function setText(id, value) {
    if (cache[id] !== value) {
      cache[id] = value;
      $(id).textContent = value;
    }
  }

  function renderHud() {
    setText('vCur', intFmt.format(Math.round(S.drawn)));
    setText('vMax', intFmt.format(S.max));
    setText('vAvg', intFmt.format(S.elapsed ? Math.round(S.area / S.elapsed) : 0));
    setText('vTime', Math.ceil(Math.max(0, DURATION - S.elapsed) / 1000) + 's');
    $('bar').style.transform = `scaleX(${Math.min(1, S.elapsed / DURATION)})`;
  }

  function updateRateText(dt) {
    // Cửa sổ trượt 1 giây, không làm mượt: ms/khung = tổng thời gian ÷ số khung, FPS = 1000 ÷ ms/khung
    S.rateDts.push(dt);
    S.rateSum += dt;
    while (S.rateDts.length > 1 && S.rateSum - S.rateDts[0] >= 1000) S.rateSum -= S.rateDts.shift();
    S.textClock += dt;
    if (S.textClock < 200) return;
    S.textClock = 0;
    const ms = S.rateSum / S.rateDts.length;
    S.shownFps = Math.round(1000 / ms);
    setText('vFps', intFmt.format(S.shownFps));
    setText('vMs', decFmt.format(ms));
    if (S.mode === 'preparing') setText('overlayText', waitText());
  }

  function showOverlay(icon, title, text, { warn = false, showButton = false } = {}) {
    $('overlay').hidden = false;
    $('overlayIcon').firstElementChild.setAttribute('href', '#' + icon);
    $('overlayTitle').textContent = title;
    $('overlayText').textContent = text;
    $('overlayWarn').style.display = warn ? '' : 'none';
    $('btnShow').hidden = !showButton;
  }

  function waitText() {
    if (!S.shownFps) return 'Đang đo FPS…';
    const left = Math.ceil((READY_MAX - S.prepTime) / 1000);
    return `Hiện tại ${S.shownFps} FPS • Đạt 60 FPS ổn định là bắt đầu đo` + (S.prepTime > 5000 ? ` • chờ tối đa ${Math.max(0, left)} giây` : '');
  }

  function showWaiting() {
    showOverlay('i-gauge', 'Đang chờ đạt 60 FPS…', waitText());
  }

  function updateButtons() {
    const busy = S.mode === 'preparing' || S.mode === 'running' || S.mode === 'paused';
    const full = arena.classList.contains('fs');
    $('btnStart').disabled = S.mode === 'error' || (busy && full);
    $('btnStart').querySelector('span').textContent = busy && !full ? 'Mở lại toàn màn hình' : 'Bắt đầu';
    $('btnPause').disabled = !busy;
    $('btnExit').disabled = !full;
    const paused = S.mode === 'paused';
    $('pauseText').textContent = paused ? 'Tiếp tục' : 'Tạm dừng';
    $('pauseIcon').setAttribute('href', paused ? '#i-play' : '#i-pause');
  }

  // ===== Điều khiển bài test =====
  function start() {
    cancelAnimationFrame(rafId);
    closeModal();
    result = null;
    resultImage = null;
    S = freshState();
    S.mode = 'preparing';
    resetReadouts();
    renderer.draw(0);
    showWaiting();
    updateButtons();
    keepAwake(true);
    rafId = requestAnimationFrame(frame);
  }

  function reset() {
    cancelAnimationFrame(rafId);
    closeModal();
    result = null;
    resultImage = null;
    const broken = S.mode === 'error';
    S = freshState();
    if (broken) S.mode = 'error';
    resetReadouts();
    renderer.draw(0);
    if (broken) showOverlay('i-warn', 'Mất kết nối GPU', 'Hãy tải lại trang để kiểm tra tiếp');
    else showOverlay('i-bolt', 'Sẵn sàng kiểm tra', 'Nhấn “Bắt đầu” để vào toàn màn hình. Trang chờ máy đạt 60 FPS ổn định rồi mới đo 60 giây', { warn: true });
    updateButtons();
    keepAwake(false);
  }

  function resetReadouts() {
    renderHud();
    setText('vFps', '0');
    setText('vMs', decFmt.format(0));
  }

  function pause() {
    if (S.mode !== 'running' && S.mode !== 'preparing') return;
    S.resumeTo = S.mode;
    S.mode = 'paused';
    cancelAnimationFrame(rafId);
    showOverlay('i-pause', 'Đã tạm dừng', 'Nhấn “Tiếp tục” để đo tiếp');
    updateButtons();
    keepAwake(false);
  }

  function resume() {
    if (S.mode !== 'paused') return;
    S.mode = S.resumeTo;
    S.last = null;
    S.winTime = S.winFrames = 0;
    if (S.mode === 'running') $('overlay').hidden = true;
    else {
      S.readyTime = S.readyFrames = S.readyOk = 0;
      showWaiting();
    }
    updateButtons();
    keepAwake(true);
    rafId = requestAnimationFrame(frame);
  }

  // Vẽ khung mới và ghi nhận đúng số pixel vừa vẽ (số hiển thị = số đã vẽ)
  function drawNow() {
    const n = Math.round(S.drawn);
    renderer.draw(n);
    if (n > S.max) S.max = n;
  }

  function frame(now) {
    if (S.mode !== 'preparing' && S.mode !== 'running') return;
    rafId = requestAnimationFrame(frame);
    if (S.last === null) {
      S.last = now;
      drawNow();
      return;
    }
    const dt = now - S.last;
    S.last = now;
    if (dt <= 0) return;
    updateRateText(dt);

    if (S.mode === 'preparing') {
      prepare(dt);
      return;
    }

    measure(dt);
    if (S.elapsed >= DURATION) {
      finish();
      return;
    }
    control(dt);
    drawNow();
    renderHud();
  }

  // Chờ máy đạt 60 FPS ổn định (chưa vẽ pixel nào) rồi mới bắt đầu bài test
  function prepare(dt) {
    S.prepTime += dt;
    S.prepFrames.push(dt);
    if (S.prepFrames.length > 240) S.prepFrames.shift();
    S.readyTime += dt;
    S.readyFrames++;
    renderer.draw(0);

    if (S.readyTime >= READY_WINDOW) {
      const fps = S.readyFrames * 1000 / S.readyTime;
      S.readyTime = S.readyFrames = 0;
      S.bestFps = Math.max(S.bestFps, fps);
      S.readyOk = fps >= READY_FPS ? S.readyOk + 1 : 0;
    }
    if (S.readyOk >= READY_HOLD) beginTest(true);
    else if (S.prepTime >= READY_MAX) beginTest(false);
  }

  function beginTest(reached) {
    S.reached = reached;
    if (reached) {
      S.targetMs = 1000 / 60;
    } else {
      // Không lên được 60 FPS (tiết kiệm pin, màn hình 30 Hz…): lấy mức hiện có làm chuẩn
      const recent = S.prepFrames.slice(-60).sort((a, b) => a - b);
      const typical = recent[Math.floor(recent.length / 2)];
      S.targetMs = Math.min(1000 / 20, Math.max(1000 / 60, typical));
    }
    S.mode = 'running';
    $('overlay').hidden = true;
    updateButtons();
  }

  // Số liệu của khung hình vừa hiển thị (ứng với S.drawn đã vẽ ở khung trước)
  function measure(dt) {
    const from = S.elapsed;
    S.elapsed += dt;
    const count = Math.round(S.drawn);
    S.area += count * dt;

    if (from < WARMUP) return;
    S.mTime += dt;
    S.mFrames++;
    S.mPixels += count;
    S.bucketTime += dt;
    S.bucketFrames++;
    if (S.bucketTime >= BUCKET) {
      S.buckets.push(S.bucketFrames * 1000 / S.bucketTime);
      S.bucketTime = S.bucketFrames = 0;
    }
  }

  // Tự động tăng / giảm số pixel theo sức máy
  function control(dt) {
    if (dt > 150) {                 // khựng mạnh: hạ tải ngay
      S.goal *= 0.7;
      S.winTime = S.winFrames = 0;
    } else {
      S.winTime += dt;
      S.winFrames++;
    }

    if (S.winTime >= STEP) {
      const avg = S.winTime / S.winFrames;
      S.winTime = S.winFrames = 0;
      if (avg < S.targetMs * 0.9) S.targetMs = Math.max(1000 / 60, avg);
      adjust(avg);
    }

    S.goal = Math.min(S.goal, MAX_PIXELS);
    S.drawn += (S.goal - S.drawn) * (1 - Math.exp(-Math.min(dt, 100) / 140));
  }

  function adjust(avg) {
    if (avg > S.targetMs * 1.18) {
      S.good = 0;
      // Chỉ giảm khi chậm 2 chu kỳ liền (bỏ qua khựng nhất thời), trừ khi quá chậm
      if (++S.bad < 2 && avg <= S.targetMs * 2.5) return;
      S.bad = 0;
      const drop = Math.min(0.25, Math.max(0.08, (avg / S.targetMs - 1) * 0.15));
      S.ceiling = S.drawn;
      S.goal = Math.min(S.goal, S.drawn * (1 - drop));
      return;
    }
    S.bad = 0;
    if (avg > S.targetMs * 1.07) return;   // vùng cân bằng: giữ nguyên

    S.good++;
    if (S.goal > S.ceiling * 1.1) S.ceiling = Infinity;
    const near = S.ceiling * 0.92;
    if (S.ceiling === Infinity) {
      S.goal = S.goal * 1.3 + (S.goal < renderer.base * 4 ? renderer.base : 0);   // còn dư sức: tăng nhanh
    } else if (S.goal < near) {
      S.goal = Math.min(near, S.goal * 1.12 + 100);
    } else {
      // Gần giới hạn: nhích từ từ, nếu ổn định lâu thì tăng tốc dần
      S.goal = S.goal * (1 + Math.min(0.2, 0.004 * 1.15 ** Math.max(0, S.good - 12))) + 20;
    }
  }

  // ===== Kết quả =====
  function finish() {
    cancelAnimationFrame(rafId);
    S.mode = 'done';
    if (S.bucketTime >= BUCKET / 2) S.buckets.push(S.bucketFrames * 1000 / S.bucketTime);
    renderHud();

    const fpsAvg = S.mFrames * 1000 / S.mTime;
    const samples = S.buckets.length ? S.buckets : [fpsAvg];
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const sd = Math.sqrt(samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length);
    const stability = Math.max(0, Math.min(100, 100 * (1 - sd / mean)));
    const perSecond = S.mPixels * 1000 / S.mTime;
    // Điểm = số Pixel vẽ được mỗi giây ÷ SCORE_UNIT × độ ổn định
    const score = Math.round(perSecond / SCORE_UNIT * stability / 100);

    let level = 0;
    RANKS.forEach((r, i) => { if (score >= r.min) level = i; });
    const { stars } = RANKS[level];

    result = {
      score, stars, level,
      note: `${renderer.name} • 1 Pixel = ${CELL}×${CELL} điểm ảnh vật lý • Điểm tính từ giây 10 đến 60`,
      warn: S.reached ? '' : `Máy chưa đạt 60 FPS ổn định khi chờ (cao nhất ${decFmt.format(S.bestFps)} FPS) nên dùng mức này làm chuẩn.`,
      rows: [
        ['rTime', 'Tổng thời gian', decFmt.format(S.elapsed / 1000) + ' giây'],
        ['rFpsAvg', 'FPS trung bình', decFmt.format(fpsAvg)],
        ['rFpsMin', 'FPS thấp nhất', decFmt.format(Math.min(...samples))],
        ['rFpsMax', 'FPS cao nhất', decFmt.format(Math.max(...samples))],
        ['rMs', 'Thời gian khung hình TB', decFmt.format(S.mTime / S.mFrames) + ' ms'],
        ['rStable', 'Độ ổn định FPS', decFmt.format(stability) + ' %'],
        ['rPxMax', 'Tối đa Pixel', intFmt.format(S.max)],
        ['rPxAvg', 'Trung bình Pixel', intFmt.format(Math.round(S.area / S.elapsed))]
      ]
    };

    $('rScore').textContent = intFmt.format(score);
    $('rStars').innerHTML = starsHtml(stars);
    renderLadder('rLadder', level);
    for (const [id, , value] of result.rows) $(id).textContent = value;
    $('rNote').textContent = result.note + (result.warn ? '\n' + result.warn : '');
    buildImage(result);

    showOverlay('i-trophy', 'Hoàn thành!', `Tổng điểm: ${intFmt.format(score)}`, { showButton: true });
    exitFullscreen();
    updateButtons();
    keepAwake(false);
    openModal();
  }

  function openModal() {
    if (!result) return;
    $('toast').textContent = '';
    $('modal').hidden = false;
    document.body.classList.add('noscroll');
    $('btnClose').focus({ preventScroll: true });
    $('modal').scrollTop = 0;
  }

  function closeModal() {
    $('modal').hidden = true;
    if (!arena.classList.contains('fs')) document.body.classList.remove('noscroll');
  }

  // Vẽ hàng 5 sao: sao đạt được tô đặc, còn lại chỉ viền
  function drawStars(x, cx, cy, r, gap, filled, color, leftAligned = false) {
    const left = leftAligned ? cx - r : cx - gap * 2;
    for (let i = 0; i < 5; i++) {
      const px = left + (leftAligned ? r + i * gap : i * gap);
      x.beginPath();
      for (let k = 0; k < 10; k++) {
        const rad = k % 2 ? r * 0.45 : r;
        const ang = -Math.PI / 2 + k * Math.PI / 5;
        x[k ? 'lineTo' : 'moveTo'](px + rad * Math.cos(ang), cy + rad * Math.sin(ang));
      }
      x.closePath();
      x.lineJoin = 'round';
      x.lineWidth = 3;
      x.strokeStyle = color;
      x.stroke();
      if (i < filled) { x.fillStyle = color; x.fill(); }
    }
  }

  function buildImage(data) {
    const c = document.createElement('canvas');
    c.width = 1080;
    c.height = 1850;
    const x = c.getContext('2d');
    const font = (weight, size) => `${weight} ${size}px system-ui, Arial, sans-serif`;
    x.fillStyle = '#000';
    x.fillRect(0, 0, c.width, c.height);
    x.strokeStyle = '#fff';
    x.lineWidth = 6;
    x.strokeRect(30, 30, 1020, 1790);
    x.textAlign = 'center';
    x.fillStyle = '#fff';
    x.font = font(700, 44);
    x.fillText('HTML2 Pixel Screen (HTML2PS)', 540, 120, 960);
    x.font = font(400, 34);
    x.fillText('Test máy mạnh yếu × 60 giây', 540, 180);
    x.fillRect(90, 230, 900, 330);
    x.fillStyle = '#000';
    x.font = font(600, 36);
    x.fillText('Tổng điểm', 540, 285);
    x.font = font(800, 130);
    x.fillText(intFmt.format(data.score), 540, 400, 860);
    drawStars(x, 540, 484, 24, 62, data.stars, '#000');
    x.fillStyle = '#fff';
    data.rows.forEach(([, label, value], i) => {
      const y = 625 + i * 78;
      x.textAlign = 'left';
      x.font = font(400, 34);
      x.fillText(label, 100, y);
      x.textAlign = 'right';
      x.font = font(700, 36);
      x.fillText(value, 980, y);
      x.fillRect(90, y + 26, 900, 1);
    });
    // Thang xếp hạng 5 sao
    x.textAlign = 'center';
    x.fillStyle = '#fff';
    x.font = font(700, 38);
    x.fillText('Thang xếp hạng 5 sao', 540, 1280);
    RANKS.forEach((r, i) => {
      const top = 1315 + i * 84;
      const on = i === data.level;
      x.fillStyle = on ? '#fff' : '#000';
      x.fillRect(90, top, 900, 76);
      if (!on) {
        x.strokeStyle = '#444';
        x.lineWidth = 2;
        x.strokeRect(91, top + 1, 898, 74);
      }
      const ink = on ? '#000' : '#fff';
      drawStars(x, 140, top + 38, 16, 42, r.stars, ink, true);
      x.fillStyle = ink;
      x.textAlign = 'left';
      if (on) {
        x.font = font(700, 30);
        x.fillText('◄ Của bạn', 350, top + 49, 220);
      }
      x.textAlign = 'right';
      x.font = font(400, 30);
      x.fillStyle = on ? '#000' : '#aaa';
      x.fillText(rangeText(i), 965, top + 50, 460);
    });
    x.textAlign = 'center';
    x.fillStyle = '#fff';
    x.font = font(400, 26);
    x.fillText(data.note, 540, data.warn ? 1762 : 1775, 960);
    if (data.warn) x.fillText(data.warn, 540, 1796, 960);
    c.toBlob((blob) => { resultImage = blob; }, 'image/png');
  }

  function download() {
    if (!resultImage) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(resultImage);
    a.download = 'ket-qua-html2ps.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    $('toast').textContent = 'Đã tạo ảnh kết quả.';
  }

  async function share() {
    if (!result) return;
    const text = `HTML2 Pixel Screen (HTML2PS): ${intFmt.format(result.score)} điểm\n` +
      result.rows.map(([, label, value]) => `${label}: ${value}`).join('\n');
    try {
      if (navigator.share) {
        const file = resultImage && new File([resultImage], 'ket-qua-html2ps.png', { type: 'image/png' });
        if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], text });
        } else {
          await navigator.share({ text });
        }
      } else {
        await navigator.clipboard.writeText(text);
        $('toast').textContent = 'Đã sao chép kết quả.';
      }
    } catch (err) {
      if (err.name !== 'AbortError') $('toast').textContent = 'Không chia sẻ được, hãy dùng nút “Tải ảnh”.';
    }
  }

  // ===== Toàn màn hình =====
  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;

  function setFullClass(on) {
    arena.classList.toggle('fs', on);
    document.body.classList.toggle('noscroll', on || !$('modal').hidden);
    updateButtons();
  }

  function enterFullscreen() {
    setFullClass(true);   // phủ kín trang ngay, kể cả khi trình duyệt không có API (iPhone)
    const request = arena.requestFullscreen || arena.webkitRequestFullscreen;
    if (!request || fullscreenElement()) return;
    try {
      const p = request.call(arena);
      // Nếu người dùng đã thoát trong lúc trình duyệt còn đang xin toàn màn hình thì thoát lại
      if (p && p.then) p.then(() => { if (!arena.classList.contains('fs') && fullscreenElement()) exitFullscreen(); }, () => {});
    } catch (err) { /* giữ chế độ phủ kín trang */ }
  }

  function exitFullscreen() {
    if (fullscreenElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      const p = exit.call(document);
      if (p && p.catch) p.catch(() => {});
    }
    setFullClass(false);
  }

  const onFullscreenChange = () => setFullClass(fullscreenElement() === arena);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  // ===== Giữ màn hình sáng =====
  async function keepAwake(on) {
    try {
      if (on && !wakeLock && navigator.wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
        if (S.mode !== 'running' && S.mode !== 'preparing') await wakeLock.release();
      } else if (!on && wakeLock) {
        await wakeLock.release();
      }
    } catch (err) { /* không bắt buộc */ }
  }

  // ===== Sự kiện =====
  $('btnStart').addEventListener('click', () => {
    const busy = S.mode === 'preparing' || S.mode === 'running' || S.mode === 'paused';
    enterFullscreen();
    if (!busy) start();
  });
  $('btnPause').addEventListener('click', () => (S.mode === 'paused' ? resume() : pause()));
  $('btnReset').addEventListener('click', reset);
  $('btnExit').addEventListener('click', exitFullscreen);
  $('btnShow').addEventListener('click', openModal);
  $('btnClose').addEventListener('click', closeModal);
  $('btnAgain').addEventListener('click', () => { enterFullscreen(); start(); });
  $('btnDownload').addEventListener('click', download);
  $('btnShare').addEventListener('click', share);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('modal').hidden) closeModal();
    else if (arena.classList.contains('fs') && !fullscreenElement()) exitFullscreen();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });

  document.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    cancelAnimationFrame(rafId);
    S.mode = 'error';
    showOverlay('i-warn', 'Mất kết nối GPU', 'Hãy tải lại trang để kiểm tra tiếp');
    updateButtons();
  }, true);

  if (window.ResizeObserver) new ResizeObserver(resizeCanvas).observe(stage);
  window.addEventListener('resize', resizeCanvas);

  $('cellSize').textContent = CELL + '×' + CELL;
  $('cellArea').textContent = CELL * CELL;
  renderLadder('guideLadder', -1);
  canvas.width = canvas.height = 0;
  resizeCanvas();
  reset();
})();
