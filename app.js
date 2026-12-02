/*
 * NOVA20 LiDAR Dashboard — frontend
 * ไฟล์นี้อยู่บน GitHub แล้ว ESP32 สั่งให้เบราว์เซอร์มาโหลดผ่าน jsDelivr
 * ข้อมูลดึงจาก /api/scan ของ ESP32 (หน้าเว็บยังเป็น http://<IP ESP32> จึงไม่ติด CORS)
 *
 * รูปแบบ JSON: {"t":ms,"f":frame,"n":zones,"fov":deg,"d":[mm...],"v":[1|0...]}
 */
(() => {
  'use strict';

  const POLL_MS = 150;
  const HIST_LEN = 240;

  // ---------- สร้างหน้าเว็บ ----------
  const app = document.getElementById('app');
  app.innerHTML = `
    <header>
      <h1>NOVA20 <span>LiDAR</span></h1>
      <div class="pills">
        <span id="status" class="pill">กำลังเชื่อมต่อ…</span>
        <span id="src" class="pill"></span>
        <span id="rate" class="pill"></span>
      </div>
    </header>

    <section class="controls">
      <button id="btnPause" type="button">⏸ หยุด</button>
      <label class="slider">
        <span>ระยะสูงสุด <b id="rangeVal"></b> mm</span>
        <input type="range" id="maxRange" min="500" max="8000" step="100">
      </label>
      <div class="scale"><span>ใกล้</span><i></i><span>ไกล</span></div>
    </section>

    <section class="grid">
      <div class="card"><h2>Radar</h2><canvas id="radar"></canvas></div>
      <div class="card"><h2>ระยะแต่ละโซน</h2><canvas id="bars"></canvas></div>
      <div class="card wide"><h2>ระยะใกล้สุดย้อนหลัง</h2><canvas id="trend"></canvas></div>
    </section>

    <footer>UI <span id="ver"></span> · ข้อมูลจาก ESP32 <span id="host"></span></footer>
  `;

  const $ = (id) => document.getElementById(id);
  const cvRadar = $('radar'), cvBars = $('bars'), cvTrend = $('trend');

  // ---------- สถานะ ----------
  let paused = false;
  let maxRange = +localStorage.getItem('nova20:maxRange') || 4000;
  let last = null;                // ข้อมูลล่าสุด
  const hist = [];                // ระยะใกล้สุดย้อนหลัง
  let busy = false;
  let okCount = 0, lastRateT = performance.now();

  $('maxRange').value = maxRange;
  $('rangeVal').textContent = maxRange;
  $('ver').textContent = window.NOVA_VERSION || 'dev';
  $('host').textContent = location.host;

  const src = window.NOVA_SOURCE || 'online';
  $('src').textContent = src === 'online' ? 'โหลดจาก GitHub' : 'ใช้สำเนาในเครื่อง';
  $('src').className = 'pill ' + (src === 'online' ? 'ok' : 'warn');

  // ---------- ปุ่ม / สไลเดอร์ ----------
  $('btnPause').onclick = () => {
    paused = !paused;
    $('btnPause').textContent = paused ? '▶ เล่นต่อ' : '⏸ หยุด';
    $('btnPause').classList.toggle('active', paused);
  };

  $('maxRange').oninput = (e) => {
    maxRange = +e.target.value;
    $('rangeVal').textContent = maxRange;
    localStorage.setItem('nova20:maxRange', maxRange);
    drawAll();
  };

  window.addEventListener('resize', drawAll);

  // ---------- สีตามระยะ: ใกล้ = แดง → ไกล = เขียว ----------
  const norm = (mm) => Math.max(0, Math.min(mm / maxRange, 1));
  const colorFor = (mm, a = 1) => `hsla(${norm(mm) * 120}, 85%, 52%, ${a})`;

  // ---------- ปรับขนาด canvas ให้คมบนจอความละเอียดสูง ----------
  function fit(cv) {
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, r.width, r.height);
    return { ctx, W: r.width, H: r.height };
  }

  // ---------- Radar ----------
  function drawRadar() {
    const { ctx, W, H } = fit(cvRadar);
    const cx = W / 2, cy = H - 14;
    const R = Math.min(W / 2 - 10, H - 28);
    const n = last ? last.n : 8;
    const fov = ((last ? last.fov : 60) * Math.PI) / 180;
    const a0 = -Math.PI / 2 - fov / 2;     // มุมเริ่ม (ชี้ขึ้นด้านบน)
    const step = fov / n;

    // พื้นหลังไล่สีแบบวงกลม
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    bg.addColorStop(0, 'rgba(90,200,250,0.18)');
    bg.addColorStop(1, 'rgba(90,200,250,0.02)');
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R, a0, a0 + fov);
    ctx.closePath();
    ctx.fill();

    // วงระยะ
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.font = '11px system-ui';
    for (let k = 1; k <= 4; k++) {
      const r = (R * k) / 4;
      ctx.beginPath();
      ctx.arc(cx, cy, r, a0, a0 + fov);
      ctx.stroke();
      ctx.fillText(Math.round((maxRange * k) / 4) + '', cx + 4, cy - r + 12);
    }

    if (!last) return;

    // แต่ละโซน
    for (let i = 0; i < n; i++) {
      const s = a0 + i * step, e = s + step;
      if (!last.v[i]) {
        ctx.fillStyle = 'rgba(255,255,255,0.04)';
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, R, s, e); ctx.closePath(); ctx.fill();
        continue;
      }
      const mm = last.d[i];
      const r = norm(mm) * R;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(r, 1));
      g.addColorStop(0, colorFor(mm, 0.05));
      g.addColorStop(1, colorFor(mm, 0.55));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, r, s + 0.01, e - 0.01); ctx.closePath(); ctx.fill();

      // ขอบนอก = ตำแหน่งวัตถุ
      ctx.strokeStyle = colorFor(mm);
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(cx, cy, r, s + 0.02, e - 0.02); ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  // ---------- Bars ----------
  function drawBars() {
    const { ctx, W, H } = fit(cvBars);
    if (!last) return;
    const n = last.n, pad = 8, top = 18, bottom = 20;
    const bw = (W - pad * (n + 1)) / n;
    ctx.font = '11px system-ui';
    ctx.textAlign = 'center';

    for (let i = 0; i < n; i++) {
      const x = pad + i * (bw + pad);
      const hMax = H - top - bottom;

      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.fillRect(x, top, bw, hMax);

      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.fillText('Z' + (i + 1), x + bw / 2, H - 5);

      if (!last.v[i]) { ctx.fillText('—', x + bw / 2, top + hMax / 2); continue; }

      const mm = last.d[i];
      const h = norm(mm) * hMax;
      const y = top + hMax - h;
      const g = ctx.createLinearGradient(0, y, 0, top + hMax);
      g.addColorStop(0, colorFor(mm, 1));
      g.addColorStop(1, colorFor(mm, 0.15));
      ctx.fillStyle = g;
      ctx.fillRect(x, y, bw, h);

      ctx.fillStyle = '#e6edf3';
      ctx.fillText(mm, x + bw / 2, Math.max(y - 4, 12));
    }
  }

  // ---------- Trend ----------
  function drawTrend() {
    const { ctx, W, H } = fit(cvTrend);
    const top = 8, bottom = 8, hMax = H - top - bottom;

    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    for (let k = 0; k <= 4; k++) {
      const y = top + (hMax * k) / 4;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    if (hist.length < 2) return;

    const dx = W / (HIST_LEN - 1);
    const x0 = W - (hist.length - 1) * dx;
    const yOf = (mm) => (mm == null ? null : top + hMax - norm(mm) * hMax);

    // พื้นที่ใต้กราฟไล่สีแนวตั้ง (บน = ไกล/เขียว, ล่าง = ใกล้/แดง)
    const area = ctx.createLinearGradient(0, top, 0, top + hMax);
    area.addColorStop(0, 'hsla(120,85%,52%,0.25)');
    area.addColorStop(1, 'hsla(0,85%,52%,0.05)');
    const line = ctx.createLinearGradient(0, top, 0, top + hMax);
    line.addColorStop(0, 'hsl(120,85%,52%)');
    line.addColorStop(0.5, 'hsl(60,85%,52%)');
    line.addColorStop(1, 'hsl(0,85%,52%)');

    ctx.beginPath();
    let started = false, firstX = 0, lastX = 0;
    hist.forEach((mm, i) => {
      const y = yOf(mm);
      if (y == null) return;
      const x = x0 + i * dx;
      if (!started) { ctx.moveTo(x, y); firstX = x; started = true; } else ctx.lineTo(x, y);
      lastX = x;
    });
    if (!started) return;
    ctx.strokeStyle = line;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineTo(lastX, top + hMax);
    ctx.lineTo(firstX, top + hMax);
    ctx.closePath();
    ctx.fillStyle = area;
    ctx.fill();
    ctx.lineWidth = 1;

    const cur = hist[hist.length - 1];
    if (cur != null) {
      ctx.fillStyle = '#e6edf3';
      ctx.font = 'bold 13px system-ui';
      ctx.textAlign = 'right';
      ctx.fillText(cur + ' mm', W - 6, 20);
    }
  }

  function drawAll() { drawRadar(); drawBars(); drawTrend(); }

  // ---------- ดึงข้อมูลจาก ESP32 ----------
  function setStatus(ok, text) {
    $('status').textContent = text;
    $('status').className = 'pill ' + (ok ? 'ok' : 'err');
  }

  async function poll() {
    if (paused || busy) return;
    busy = true;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 1800);
    try {
      const r = await fetch('/api/scan', { cache: 'no-store', signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      last = await r.json();

      const valid = last.d.filter((_, i) => last.v[i]);
      hist.push(valid.length ? Math.min(...valid) : null);
      if (hist.length > HIST_LEN) hist.shift();

      okCount++;
      setStatus(true, 'เชื่อมต่อแล้ว');
      drawAll();
    } catch (e) {
      setStatus(false, 'ขาดการเชื่อมต่อ');
    } finally {
      clearTimeout(t);
      busy = false;
    }
  }

  setInterval(() => {
    const now = performance.now();
    const hz = (okCount * 1000) / (now - lastRateT);
    $('rate').textContent = hz.toFixed(1) + ' Hz';
    okCount = 0; lastRateT = now;
  }, 1000);

  drawAll();
  setInterval(poll, POLL_MS);
  poll();
})();
