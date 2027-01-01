/*
 * Animated ASCII Portrait
 * ---------------------
 * Turns a photo into ASCII characters on a <canvas> and brings it to life in a
 * cinematic full-window scene: a camera pull-back reveal, breathing, swaying hair,
 * blinking eyes that follow your cursor, a drifting ASCII backdrop with a beam
 * of light, film grain, a soft spotlight under the cursor, and click ripples.
 *
 * Plain JavaScript, no libraries, no build step. MIT licensed.
 */
(() => {
  "use strict";

  // ---------- Settings you can tweak ----------
  // Binary digits (0 -> 1) and scramble characters.
  const RAMP = "01";
  const BG_RAMP = "01";                 // binary digits for the drifting backdrop
  const SCRAMBLE = "01";
  const FONT = "'Courier New', ui-monospace, Menlo, monospace";
  const CHAR_ASPECT = 0.6;             // monospace glyph width ÷ height
  const CHAR_SIZE = 3.2;               // character height in px: smaller = more detail
  const REVEAL_SECONDS = 3.4;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const canvas = document.getElementById("portrait");
  const ctx = canvas.getContext("2d");

  let settings = window.PORTRAIT_SETTINGS || {};
  let theme = localStorage.getItem("ascii-theme") || "dark"; // "dark" | "paper"
  let image = null;
  let cells = [];        // every visible character of the portrait
  let grid = [];         // grid[row][col] -> cell or null
  let eyes = [];
  let cols = 0, rows = 0, cellW = 0, cellH = 0, offsetX = 0, offsetY = 0;
  let stage = { x: 0, y: 0, w: 0, h: 0 };   // the scene area (the whole window)
  let bg = { cols: 0, rows: 0, w: 0, h: 0, skip: null };
  let mouseRadius = 180;
  let grain = null;
  let startTime = performance.now();
  let lastFrameTime = startTime;
  let debug = false;

  // Mouse: raw position, a smoothed position that glides after it, and a 0..1
  // "presence" that fades in and out so the effect never pops.
  const mouse = { x: 0, y: 0, sx: 0, sy: 0, active: false, presence: 0 };
  const gaze = { x: 0, y: 0 };
  const ripples = [];
  const stars = Array.from({ length: 240 }, () => ({
    x: Math.random(),
    y: Math.random(),
    r: 0.4 + Math.pow(Math.random(), 2.2) * 2.0,
    phase: Math.random() * 6.283,
    speed: 0.8 + Math.random() * 2.2,
    tint: Math.random() < 0.22 ? "#cfe4ff" : Math.random() < 0.15 ? "#ffe9b8" : "#ffffff",
  }));
  const shootingStars = { list: [], nextAt: 0.4 };

  // ---------- Helpers ----------
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const easeOut = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
  const hash = (a, b, c = 0) => {
    const s = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
    return s - Math.floor(s);
  };

  // Is point (x, y) inside the polygon [[x, y], ...]?
  const pointInPoly = (x, y, poly) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };

  // ---------- Layout: the portrait framed inside the window ----------
  function build() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = window.innerWidth, H = window.innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + "px"; canvas.style.height = H + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stage = { x: 0, y: 0, w: W, h: H };
    if (!image) return;

    // The scene fills the whole window: no bars or frame, the backdrop runs edge to edge.
    stage = { x: 0, y: 0, w: W, h: H };

    // Fit the portrait cleanly centered in the viewport above the bottom Open Letter button.
    const imgAspect = image.width / image.height;
    const bottomGap = clamp(stage.h * 0.09, 64, 84);
    const availW = stage.w * 0.94;
    const availH = Math.max(120, stage.h - Math.max(12, stage.h * 0.03) - bottomGap);
    const portraitH = Math.min(availH, availW / imgAspect);
    rows = clamp(Math.round(portraitH / CHAR_SIZE), 30, 450);   // high-detail binary digits
    cols = Math.max(20, Math.round((rows * imgAspect) / CHAR_ASPECT));
    cellH = portraitH / rows; cellW = cellH * CHAR_ASPECT;
    offsetX = stage.x + (stage.w - cols * cellW) / 2;
    offsetY = stage.y + Math.max(12, stage.h * 0.03) + (availH - rows * cellH) / 2;
    mouseRadius = Math.max(100, stage.h * 0.16);

    // Shrink the photo to one pixel per character and read the pixels.
    const off = document.createElement("canvas");
    off.width = cols; off.height = rows;
    const octx = off.getContext("2d", { willReadFrequently: true });
    octx.imageSmoothingQuality = "high";
    octx.drawImage(image, 0, 0, cols, rows);
    const px = octx.getImageData(0, 0, cols, rows).data;
    const lumAt = (c, r) => {
      const j = (clamp(r, 0, rows - 1) * cols + clamp(c, 0, cols - 1)) * 4;
      return (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255;
    };
    const localMean = (c, r) => {
      let sum = 0, n = 0;
      for (let y = r - 2; y <= r + 2; y++) for (let x = c - 4; x <= c + 4; x++) { sum += lumAt(x, y); n++; }
      return sum / n;
    };

    // Background = transparent pixels, plus near-white pixels connected to the
    // photo's border (flood fill), so plain white backdrops disappear too.
    const isBackdrop = (c, r) => {
      const j = (r * cols + c) * 4;
      if (px[j + 3] < 200) return true;
      const sat = Math.max(px[j], px[j + 1], px[j + 2]) - Math.min(px[j], px[j + 1], px[j + 2]);
      return lumAt(c, r) > 0.8 && sat < 30;
    };
    const bgMask = new Uint8Array(cols * rows);
    const stack = [];
    for (let c = 0; c < cols; c++) stack.push(c, 0, c, rows - 1);
    for (let r = 0; r < rows; r++) stack.push(0, r, cols - 1, r);
    while (stack.length) {
      const r = stack.pop(), c = stack.pop();
      if (c < 0 || r < 0 || c >= cols || r >= rows || bgMask[r * cols + c] || !isBackdrop(c, r)) continue;
      bgMask[r * cols + c] = 1;
      stack.push(c + 1, r, c - 1, r, c, r + 1, c, r - 1);
    }
    const bgAt = (c, r) => c < 0 || r < 0 || c >= cols || r >= rows ? r < rows : bgMask[r * cols + c];

    const hand = settings.hand && settings.hand.length > 2 ? settings.hand : null;
    const fingers = (settings.fingers || []).map((line) => line.map(([x, y]) => [x * cols, y * rows]));
    // Distance from cell (c, r) to a finger line, plus position along it (0..1).
    const distToLine = (c, r, pts) => {
      let best = 1e9, bestU = 0, total = 0, run = 0;
      for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
        const k = clamp(((c - ax) * dx + (r - ay) * dy) / len2, 0, 1);
        const d = Math.hypot((ax + dx * k - c) * CHAR_ASPECT, ay + dy * k - r);
        if (d < best) { best = d; bestU = (run + k * len) / total; }
        run += len;
      }
      return [best, bestU];
    };

    const face = settings.face || { x: 0.5, y: 0.35, w: 0.22, h: 0.28 };
    const fcx = face.x * cols, fcy = face.y * rows;
    cells = []; grid = Array.from({ length: rows }, () => new Array(cols).fill(null));

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = (r * cols + c) * 4;
        // Skip the background, and trim one cell off its edge to remove halos.
        if (bgAt(c, r) || bgAt(c - 1, r) || bgAt(c + 1, r) || bgAt(c, r - 1) || bgAt(c, r + 1)) continue;
        const R = px[i], G = px[i + 1], B = px[i + 2];
        // Brightness, with local contrast boosted so hair strands and features pop.
        const base = lumAt(c, r);
        const detail = base - localMean(c, r);
        const inHand = hand && pointInPoly(c / cols, r / rows, hand);
        const lum = clamp(base + detail * 1.6, 0, 1);

        const cell = { c, r, R, G, B, lum };
        // Face oval distance (1 = on the edge). Hair = darker cells outside the face.
        const fd = Math.hypot((c - fcx) / (face.w * cols), (r - fcy) / (face.h * rows));
        const onBody = (settings.body || []).some((poly) => pointInPoly(c / cols, r / rows, poly));
        cell.hair = fd > 1 && lum < 0.33 && !onBody ? clamp((fd - 1) * 1.4, 0, 1) * smooth(fcy - face.h * rows, rows * 0.7, r) : 0;
        cell.body = r / rows;   // 0 at the top → 1 at the bottom (used for breathing)
        // Reveal from the face outwards, with a little randomness.
        cell.delay = 0.4 + clamp(fd / 3.2, 0, 1) * (REVEAL_SECONDS - 1.2) + hash(c, r) * 0.6;
        cell.seed = hash(r, c, 7);
        if (inHand && fingers.length) {
          // Find the nearest finger line (distance in character heights) and how far along it we are.
          let d1 = 1e9, d2 = 1e9, best = -1, along = 0;
          fingers.forEach((line, fi) => {
            const [d, u] = distToLine(c, r, line);
            if (d < d1) { d2 = d1; d1 = d; best = fi; along = u; } else if (d < d2) d2 = d;
          });
          if (d1 < 2.2) {
            cell.finger = best;                 // which finger (0 = index)
            cell.along = along;                 // 0 at the knuckle → 1 at the tip
            cell.crease = d2 - d1 < 0.6;        // halfway between two fingers = the gap
            cell.core = d1 < 0.7;               // the middle of the finger
          }
        }
        if (cell.hair) {
          // Split hair into thin strands that follow the hair's gentle curve.
          // Every strand gets its own speed, swing and timing so they move independently.
          const strand = Math.floor((c + Math.sin(r * 0.08) * 2.5) / 1.5);
          cell.sPhase = hash(strand, 1) * 6.283;
          cell.sSpeed = 0.6 + hash(strand, 2) * 0.8;
          // Only some strands catch the wind: about 1 in 4, plus loose strands at the outer
          // edge on the windward side. The rest stay almost still, like real hair.
          // (worked out below, once we know which cells are at the edge)
          cell.strand = strand;
          cell.windSide = smooth(face.x - 0.05, face.x + 0.3, c / cols);   // 0 = sheltered side
        }
        cells.push(cell);
        grid[r][c] = cell;
      }
    }

    // Backdrop grid: bigger, faint characters. Skip spots hidden behind the portrait.
    bg.h = cellH * 2; bg.w = bg.h * CHAR_ASPECT;
    bg.cols = Math.ceil(stage.w / bg.w); bg.rows = Math.ceil(stage.h / bg.h);
    bg.skip = new Uint8Array(bg.cols * bg.rows);
    for (let r = 0; r < bg.rows; r++) for (let c = 0; c < bg.cols; c++) {
      const gc = Math.floor((stage.x + (c + 0.5) * bg.w - offsetX) / cellW);
      const gr = Math.floor((stage.y + (r + 0.5) * bg.h - offsetY) / cellH);
      if (grid[gr] && grid[gr][gc]) bg.skip[r * bg.cols + c] = 1;
    }

    // Stretch the tones so the darkest 3% and brightest 3% use the full ramp.
    const sorted = cells.map((k) => k.lum).sort((a, b) => a - b);
    const lo = sorted[Math.floor(sorted.length * 0.03)] || 0, hi = sorted[Math.floor(sorted.length * 0.97)] || 1;
    for (const k of cells) if (!k.hand) k.lum = clamp((k.lum - lo) / (hi - lo || 1), 0, 1);

    // Feather: how many cells each character is from the background (or the photo's edge).
    // Characters near the edge fade out, so the portrait melts into the backdrop.
    const FEATHER = Math.round(60 / cellH);   // ~60px soft edge, whatever the character size
    const dist = new Float32Array(cols * rows).fill(FEATHER);
    const queue = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (bgMask[i]) { dist[i] = 0; queue.push(i); }
      else {
        const edge = Math.min(c + 1, cols - c, r + 1, rows - r);   // distance to the photo's border
        if (edge < FEATHER) { dist[i] = edge; queue.push(i); }
      }
    }
    for (let q = 0; q < queue.length; q++) {
      const i = queue[q], c = i % cols, r = (i / cols) | 0, d = dist[i] + 1;
      if (d >= FEATHER) continue;
      for (const j of [c > 0 ? i - 1 : -1, c < cols - 1 ? i + 1 : -1, r > 0 ? i - cols : -1, r < rows - 1 ? i + cols : -1]) {
        if (j >= 0 && dist[j] > d) { dist[j] = d; queue.push(j); }
      }
    }
    const kept = [];
    for (const k of cells) {
      const f = smooth(0, FEATHER, dist[k.r * cols + k.c]);
      const nx = k.c / cols, ny = k.r / rows;
      // Tapered oval centered on the subject so corners/room background dissolve into the sky.
      const rx = 0.29 + 0.22 * smooth(0.12, 0.78, ny);
      const ry = 0.50;
      const wobble = (hash(Math.floor(k.c / 3), Math.floor(k.r / 3), 11) - 0.5) * 0.06;
      const ovalDist = Math.hypot((nx - face.x) / rx, (ny - 0.50) / ry) + wobble;
      const skyMask = 1 - smooth(0.58, 1.02, ovalDist);
      k.fade = f * skyMask;

      if (k.fade < 0.04 || (k.fade < 0.42 && hash(k.c, k.r, 13) > k.fade * 2.3)) {
        grid[k.r][k.c] = null;
        continue;
      }
      if (k.hair) {
        const loose = k.fade < 0.9;
        const active = hash(k.strand, 4) > 0.75 || (loose && hash(k.strand, 5) > 0.4);
        k.sAmp = active ? (0.6 + hash(k.strand, 3) * 0.9) * (0.3 + 0.7 * k.windSide) : 0.08;
      }
      kept.push(k);
    }
    cells = kept;

    addFlyaways();
    applyTheme();
    buildEyes();
  }

  // Flyaway hairs: thin strands that reach out over the photo's white background.
  // They are only a pixel or two wide, so we look at the photo in finer detail (4×4 samples
  // per character) and measure how much of each background spot is covered by dark hair.
  function addFlyaways() {
    const SUB = 4, w = cols * SUB, h = rows * SUB;
    const hi = document.createElement("canvas");
    hi.width = w; hi.height = h;
    const hctx = hi.getContext("2d", { willReadFrequently: true });
    hctx.drawImage(image, 0, 0, w, h);
    const d = hctx.getImageData(0, 0, w, h).data;
    const dark = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const j = i * 4;
      if (d[j + 3] < 128) continue;
      if ((0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 255 < 0.8) dark[i] = 1;
    }
    const face = settings.face || { x: 0.5 };
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (grid[r][c]) continue;   // already a normal character
        // Skip spots touching the hair's solid edge, otherwise the edge itself would be traced
        // as an outline. Real flyaways reach further out than that.
        let touching = false;
        for (let y = r - 1; y <= r + 1 && !touching; y++) for (let x = c - 1; x <= c + 1; x++) if (grid[y]?.[x]) { touching = true; break; }
        if (touching) continue;
        // How much of this spot is hair, and the average hair colour.
        let n = 0, R = 0, G = 0, B = 0;
        for (let y = r * SUB; y < (r + 1) * SUB; y++) for (let x = c * SUB; x < (c + 1) * SUB; x++) {
          const i = y * w + x;
          if (dark[i]) { n++; R += d[i * 4]; G += d[i * 4 + 1]; B += d[i * 4 + 2]; }
        }
        const cover = n / (SUB * SUB);
        if (cover < 0.06 || cover > 0.55) continue;   // thin strands only, not solid hair
        const ch = cover > 0.3 ? "1" : "0";
        const strand = Math.floor((c + Math.sin(r * 0.08) * 2.5) / 1.5);
        cells.push({
          c, r, R: R / n, G: G / n, B: B / n, lum: 0.3, wisp: ch,
          fade: clamp(cover * 2.2, 0.25, 0.85),          // thin strands are faint
          hair: 1, strand, body: r / rows,
          sPhase: hash(strand, 1) * 6.283, sSpeed: 0.6 + hash(strand, 2) * 0.8,
          // Flyaways always catch the wind, more on the windward side.
          sAmp: (0.7 + hash(strand, 3) * 0.8) * (0.4 + 0.6 * smooth(face.x - 0.05, face.x + 0.3, c / cols)),
          delay: 0.4 + (REVEAL_SECONDS - 1.2) + hash(c, r) * 0.6, seed: hash(r, c, 7),
        });
      }
    }
  }

  // Character + colour for every cell depend on the theme.
  function applyTheme() {
    document.body.dataset.theme = theme;
    for (const cell of cells) {
      const { lum, R, G, B } = cell;
      // High contrast: shadows thin out, skin and highlights become bright solid glyphs.
      const n = clamp(((theme === "dark" ? lum : 1 - lum) - 0.04) / 0.92, 0, 1);
      // Dark hair still gets light strokes; edge characters get lighter so the outline dissolves.
      const ink = (0.2 + 0.8 * Math.pow(n, 0.85)) * (0.45 + 0.55 * cell.fade);
      cell.ink = ink;
      cell.ch = cell.wisp || RAMP[clamp(Math.round(ink * (RAMP.length - 1)), 0, RAMP.length - 1)];

      // Exact pixel colour from the sampled photo with uniform brightness boost
      // to compensate for the dark gaps between binary digits.
      const BRIGHTNESS = 2.35;
      const BRIGHTNESS = 2.35;
      const r = clamp(Math.round(R * BRIGHTNESS), 0, 255);
      const g = clamp(Math.round(G * BRIGHTNESS), 0, 255);
      const b = clamp(Math.round(B * BRIGHTNESS), 0, 255);
      cell.color = `rgb(${r},${g},${b})`;
    }
    // Film grain texture, made once.
    grain = document.createElement("canvas");
    grain.width = grain.height = 160;
    const g = grain.getContext("2d");
    const img = g.createImageData(160, 160);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    grain = ctx.createPattern(grain, "repeat");
  }

  // Collect the cells inside each eye so we can blink and move the pupils.
  function buildEyes() {
    eyes = (settings.eyes || []).map((e) => {
      const cx = e.x * cols, cy = e.y * rows, rx = (e.w * cols) / 2, ry = Math.max((e.h * rows) / 2, 1.5);
      const list = [];
      for (let r = Math.floor(cy - ry); r <= Math.ceil(cy + ry); r++) {
        for (let c = Math.floor(cx - rx); c <= Math.ceil(cx + rx); c++) {
          const cell = grid[r] && grid[r][c];
          if (!cell) continue;
          const u = (c - cx) / rx, v = (r - cy) / ry;
          if (u * u + v * v <= 1) { cell.eye = { u, v }; list.push(cell); }
        }
      }
      // Eyelid colour = skin just above the eye.
      const lid = grid[Math.round(cy - ry - 1.5)]?.[Math.round(cx)] || list[0];
      for (const cell of list) cell.eye.lid = lid;
      return { cells: list, cx, cy, rx, ry };
    });
  }

  // 0 = open, 1 = closed. Blinks every few seconds, sometimes twice.
  function blinkAmount(t) {
    const period = 4.2;
    const n = Math.floor(t / period);
    const local = t - n * period - hash(n, 3) * 1.5;
    const one = (x) => (x > 0 && x < 0.22 ? Math.sin((x / 0.22) * Math.PI) : 0);
    return Math.max(one(local), hash(n, 9) > 0.7 ? one(local - 0.3) : 0);
  }

  // ---------- Draw one frame ----------
  function frame(now) {
    requestAnimationFrame(frame);
    const W = window.innerWidth, H = window.innerHeight;
    const t = (now - startTime) / 1000;
    const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
    lastFrameTime = now;
    const motion = calib && !calib.done ? 0 : reduceMotion ? 0.2 : 1;   // hold still during set-up
    const dark = theme === "dark";
    const S = stage;

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.beginPath(); ctx.rect(S.x, S.y, S.w, S.h); ctx.clip();
    ctx.fillStyle = dark ? "#050505" : "#f2f2f2";
    ctx.fillRect(S.x, S.y, S.w, S.h);
    if (!cells.length) { ctx.restore(); return; }

    // Smooth mouse: glide toward the pointer, fade in/out.
    mouse.sx += (mouse.x - mouse.sx) * 0.14;
    mouse.sy += (mouse.y - mouse.sy) * 0.14;
    mouse.presence += ((mouse.active ? 1 : 0) - mouse.presence) * 0.06;

    drawNightSky(t, dt, motion, dark);

    if (window.SHOW_PORTRAIT === false) {
      drawLens(t, dark);
      ctx.restore();
      return;
    }

    // Keep the portrait fixed in place (no camera zoom or drift).
    const [mx, my] = [mouse.sx, mouse.sy];
    const R = mouseRadius, pres = mouse.presence;

    // Soft spotlight under the cursor.
    if (pres > 0.01) {
      const spot = ctx.createRadialGradient(mx, my, 0, mx, my, R * 1.3);
      spot.addColorStop(0, dark ? `rgba(255,255,255,${0.12 * pres})` : `rgba(255,255,255,${0.5 * pres})`);
      spot.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = spot;
      ctx.fillRect(mx - R * 1.3, my - R * 1.3, R * 2.6, R * 2.6);
    }

    ctx.font = `bold ${cellH * 1.25}px ${FONT}`;
    ctx.textBaseline = "top";
    let lastStyle = "";

    for (const cell of cells) {
      // Reveal: characters scramble, then settle into place.
      const p = (t - cell.delay) / 0.7;
      if (p <= 0) continue;
      let ch = cell.ch, color = cell.color, alpha = cell.fade;
      if (p < 1) {
        alpha *= p;
        ch = SCRAMBLE[(Math.floor(t * 30 + cell.seed * 100)) % SCRAMBLE.length];
      }

      const x = offsetX + cell.c * cellW;
      const y = offsetY + cell.r * cellH;

      if (ch === " ") continue;
      if (color + alpha !== lastStyle) {
        ctx.fillStyle = color; ctx.globalAlpha = alpha; lastStyle = color + alpha;
      }
      ctx.fillText(ch, x, y);
    }
    ctx.globalAlpha = 1;

    if (debug) {   // press D to check eye/face positions against the photo
      ctx.globalAlpha = 0.4;
      ctx.drawImage(image, offsetX, offsetY, cols * cellW, rows * cellH);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "lime"; ctx.lineWidth = 1;
      const f = settings.face || {};
      ctx.beginPath();
      ctx.ellipse(offsetX + f.x * cols * cellW, offsetY + f.y * rows * cellH, f.w * cols * cellW, f.h * rows * cellH, 0, 0, 6.29);
      for (const e of eyes) { ctx.moveTo(offsetX + (e.cx + e.rx) * cellW, offsetY + e.cy * cellH); ctx.ellipse(offsetX + e.cx * cellW, offsetY + e.cy * cellH, e.rx * cellW, e.ry * cellH, 0, 0, 6.29); }
      for (const poly of settings.body || []) {
        poly.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
        ctx.closePath();
      }
      for (const line of settings.fingers || []) {
        line.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
      }
      if (settings.hand) {
        settings.hand.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
        ctx.closePath();
      }
      ctx.stroke();
    }

    drawLens(t, dark);
    ctx.restore();
  }

  // Beautiful night sky view behind the portrait: deep twilight gradient, soft Milky Way glow,
  // glowing moon, twinkling starfield, and occasional shooting stars.
  function drawNightSky(t, dt, motion, dark) {
    const S = stage;
    if (!S.w || !S.h) return;
    const fade = smooth(0, 1.5, t);
    const dtm = dt * motion;

    const skyGrad = ctx.createLinearGradient(S.x, S.y, S.x, S.y + S.h);
    if (dark) {
      skyGrad.addColorStop(0, "#010207");
      skyGrad.addColorStop(0.5, "#040814");
      skyGrad.addColorStop(1, "#081022");
    } else {
      skyGrad.addColorStop(0, "#dce6f5");
      skyGrad.addColorStop(0.6, "#eaeff8");
      skyGrad.addColorStop(1, "#f4f5f7");
    }
    ctx.fillStyle = skyGrad;
    ctx.fillRect(S.x, S.y, S.w, S.h);

    if (dark) {
      // Subtle Milky Way / nebula glow across the sky.
      const neb1 = ctx.createRadialGradient(S.x + S.w * 0.22, S.y + S.h * 0.35, 0, S.x + S.w * 0.22, S.y + S.h * 0.35, S.w * 0.48);
      neb1.addColorStop(0, "rgba(70, 108, 200, 0.08)");
      neb1.addColorStop(0.5, "rgba(110, 75, 185, 0.035)");
      neb1.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = neb1;
      ctx.fillRect(S.x, S.y, S.w, S.h);

      const neb2 = ctx.createRadialGradient(S.x + S.w * 0.82, S.y + S.h * 0.42, 0, S.x + S.w * 0.82, S.y + S.h * 0.42, S.w * 0.42);
      neb2.addColorStop(0, "rgba(55, 135, 195, 0.065)");
      neb2.addColorStop(0.55, "rgba(95, 65, 170, 0.03)");
      neb2.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = neb2;
      ctx.fillRect(S.x, S.y, S.w, S.h);
    }

    const inPortrait = (px, py) => {
      if (window.SHOW_PORTRAIT === false) return false;
      const gc = Math.floor((px - offsetX) / cellW);
      const gr = Math.floor((py - offsetY) / cellH);
      return !!(grid[gr] && grid[gr][gc]);
    };

    // Twinkling stars.
    for (const st of stars) {
      const sx = S.x + st.x * S.w;
      const sy = S.y + st.y * S.h;
      if (inPortrait(sx, sy)) continue;
      const twinkle = 0.45 + 0.55 * Math.sin(t * st.speed * motion + st.phase);
      const alpha = fade * (dark ? 0.25 + 0.75 * twinkle : 0.12 + 0.22 * twinkle);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = dark ? st.tint : "#4b648a";
      ctx.beginPath();
      ctx.arc(sx, sy, st.r, 0, Math.PI * 2);
      ctx.fill();

      if (dark && st.r > 1.75 && twinkle > 0.72) {
        const arm = st.r * 3.2 * twinkle;
        ctx.strokeStyle = st.tint;
        ctx.lineWidth = 0.8;
        ctx.globalAlpha = alpha * 0.55;
        ctx.beginPath();
        ctx.moveTo(sx - arm, sy); ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm); ctx.lineTo(sx, sy + arm);
        ctx.stroke();
      }
    }

    // Shooting stars gliding from the left side of the screen across the night sky.
    if (shootingStars.nextAt - t > 4) shootingStars.nextAt = t + 0.4;
    if (dark && motion > 0 && t >= shootingStars.nextAt && shootingStars.list.length < 4) {
      const life = 1.0 + Math.random() * 0.6;
      shootingStars.list.push({
        x: S.x - 10 + Math.random() * S.w * 0.12,
        y: S.y + S.h * (0.04 + Math.random() * 0.55),
        vx: 420 + Math.random() * 260,
        vy: 120 + Math.random() * 140,
        life,
        maxLife: life,
      });
      shootingStars.nextAt = t + 1.0 + Math.random() * 1.2;
    }

    for (let i = shootingStars.list.length - 1; i >= 0; i--) {
      const sh = shootingStars.list[i];
      if (dtm > 0) {
        sh.x += sh.vx * dtm;
        sh.y += sh.vy * dtm;
        sh.life -= dtm;
      }
      if (sh.life <= 0 || sh.x > S.x + S.w + 150) {
        shootingStars.list.splice(i, 1);
        continue;
      }
      if (inPortrait(sh.x, sh.y)) continue;
      const a = clamp(sh.life / sh.maxLife, 0, 1) * fade;
      const tailX = sh.x - sh.vx * 0.22;
      const tailY = sh.y - sh.vy * 0.22;
      const grad = ctx.createLinearGradient(sh.x, sh.y, tailX, tailY);
      grad.addColorStop(0, `rgba(255, 255, 255, ${0.98 * a})`);
      grad.addColorStop(0.4, `rgba(180, 215, 255, ${0.45 * a})`);
      grad.addColorStop(1, "rgba(140, 190, 255, 0)");
      ctx.strokeStyle = grad;
      ctx.lineWidth = 2.2;
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(sh.x, sh.y);
      ctx.lineTo(tailX, tailY);
      ctx.stroke();

      ctx.fillStyle = `rgba(255, 255, 255, ${a})`;
      ctx.beginPath();
      ctx.arc(sh.x, sh.y, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // Finishing touches over the whole frame: vignette, film grain, fade from black.
  function drawLens(t, dark) {
    const S = stage, cx = S.x + S.w / 2, cy = S.y + S.h / 2;
    const vig = ctx.createRadialGradient(cx, cy, S.h * 0.45, cx, cy, S.w * 0.66);
    vig.addColorStop(0, "rgba(0,0,0,0)");
    vig.addColorStop(1, dark ? "rgba(0,0,0,0.6)" : "rgba(0,0,0,0.25)");
    ctx.fillStyle = vig;
    ctx.fillRect(S.x, S.y, S.w, S.h);

    if (grain) {
      ctx.save();
      ctx.globalAlpha = dark ? 0.05 : 0.06;
      ctx.globalCompositeOperation = "overlay";
      ctx.translate(Math.random() * 160, Math.random() * 160);
      ctx.fillStyle = grain;
      ctx.fillRect(S.x - 160, S.y - 160, S.w + 160, S.h + 160);
      ctx.restore();
    }

    const fadeIn = 1 - smooth(0, 1.2, t);
    if (fadeIn > 0) { ctx.fillStyle = `rgba(0,0,0,${fadeIn})`; ctx.fillRect(S.x, S.y, S.w, S.h); }
  }

  // ---------- Loading photos ----------
  function load(src, newSettings) {
    const img = new Image();
    img.onload = () => {
      image = img;
      if (newSettings) settings = newSettings;
      startTime = performance.now();
      build();
    };
    img.src = src;
  }

  // ---------- Choosing a photo in the browser ----------
  // Nothing is uploaded anywhere: the photo is read and drawn right here on your computer.
  const welcome = document.getElementById("welcome");
  const toast = document.getElementById("toast");
  const showToast = (html) => { toast.innerHTML = html; toast.hidden = !html; };

  function loadFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      // A new photo: keep the wind/clothing defaults, but eyes and hand are unknown until set up.
      const base = window.PORTRAIT_SETTINGS || {};
      load(reader.result, { face: base.face || { x: 0.5, y: 0.42, w: 0.18, h: 0.28 }, wind: base.wind });
      if (welcome) welcome.hidden = true;
      showToast("Photo loaded. Press <b>C</b> and click your eyes and chin to switch on blinking and eye-tracking.");
      setTimeout(() => { if (!calib) showToast(""); }, 8000);
    };
    reader.readAsDataURL(file);
  }
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });
  const picker = document.getElementById("picker");
  if (picker) picker.addEventListener("change", () => loadFile(picker.files[0]));

  // ---------- Set-up mode (press C): click left eye, right eye, chin ----------
  let calib = null;
  const CALIB_STEPS = ["the centre of the eye on the <b>left</b> of the screen",
                       "the centre of the eye on the <b>right</b> of the screen",
                       "the <b>bottom of the chin</b>"];
  function startCalib() {
    if (!image) return;
    calib = { pts: [] };
    startTime = performance.now() - 60000;   // skip the intro so the camera stands still
    showToast(`Set-up 1/3: click ${CALIB_STEPS[0]}. <i>(Esc to cancel)</i>`);
  }
  function calibClick(x, y) {
    // The camera is still during set-up, so screen → photo is a simple mapping.
    calib.pts.push([(x - offsetX) / (cols * cellW), (y - offsetY) / (rows * cellH)]);
    const n = calib.pts.length;
    if (n < 3) { showToast(`Set-up ${n + 1}/3: click ${CALIB_STEPS[n]}.`); return; }
    const [[lx, ly], [rx, ry], [, chinY]] = calib.pts;
    const dx = Math.abs(rx - lx), eyeY = (ly + ry) / 2, aspect = image.width / image.height;
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const ew = r3(dx * 0.45), eh = r3(dx * 0.45 * aspect * 0.42);
    const eyesSet = [{ x: r3(lx), y: r3(ly), w: ew, h: eh }, { x: r3(rx), y: r3(ry), w: ew, h: eh }];
    const faceSet = { x: r3((lx + rx) / 2), y: r3(eyeY + (chinY - eyeY) * 0.25), w: r3(dx), h: r3((chinY - eyeY) * 0.83) };
    settings = Object.assign({}, settings, { eyes: eyesSet, face: faceSet });
    calib = null;
    build();
    const code = `eyes: [\n    ${JSON.stringify(eyesSet[0])},\n    ${JSON.stringify(eyesSet[1])}\n  ],\n  face: ${JSON.stringify(faceSet)},`
      .replace(/"(\w+)":/g, "$1: ").replace(/,(?=\w)/g, ", ");
    if (navigator.clipboard) navigator.clipboard.writeText(code).catch(() => {});
    showToast(`Done! Blinking and eye-tracking are on. To keep these, paste into the settings in
      <b>my-portrait.js</b> (or portrait.js), replacing the eyes/face lines:<pre>${code}</pre>
      <i>Press D to check the green shapes. Click anywhere to close.</i>`);
    calib = { done: true };
  }

  // ---------- Interaction ----------
  const setMouse = (x, y) => {
    if (!mouse.active && mouse.presence < 0.05) { mouse.sx = x; mouse.sy = y; }  // no swoop in from far away
    mouse.x = x; mouse.y = y; mouse.active = true;
  };
  window.addEventListener("pointermove", (e) => setMouse(e.clientX, e.clientY));
  document.addEventListener("pointerleave", () => { mouse.active = false; });
  window.addEventListener("blur", () => { mouse.active = false; });
  window.addEventListener("pointerdown", (e) => {
    if (e.target.closest && e.target.closest("#welcome, #toast pre, #letter-bar, #letter-overlay")) return;
    if (calib && calib.done) { calib = null; showToast(""); return; }
    if (calib) { calibClick(e.clientX, e.clientY); return; }
    setMouse(e.clientX, e.clientY);
    ripples.push({ x: e.clientX, y: e.clientY, t: (performance.now() - startTime) / 1000 });
  });
  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === "t") { theme = theme === "dark" ? "paper" : "dark"; localStorage.setItem("ascii-theme", theme); applyTheme(); }
    if (k === "s") {   // save the current frame
      const dpr = canvas.width / window.innerWidth;
      const out = document.createElement("canvas");
      out.width = Math.round(stage.w * dpr); out.height = Math.round(stage.h * dpr);
      out.getContext("2d").drawImage(canvas, stage.x * dpr, stage.y * dpr, out.width, out.height, 0, 0, out.width, out.height);
      const a = document.createElement("a");
      a.download = "animated-ascii-portrait.png"; a.href = out.toDataURL("image/png"); a.click();
    }
    if (k === "r") startTime = performance.now();
    if (k === "d") debug = !debug;
    if (k === "c") startCalib();
    if (k === "escape" && calib) { calib = null; showToast(""); }
  });
  let resizeTimer;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(build, 150); });

  build();   // size the canvas right away, even before a photo is chosen
  if (window.PORTRAIT_SRC) load(window.PORTRAIT_SRC);
  else if (welcome) welcome.hidden = false;   // no photo yet: show the "choose a photo" screen
  requestAnimationFrame(frame);
})();
