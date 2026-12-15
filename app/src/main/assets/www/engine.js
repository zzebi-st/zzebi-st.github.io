/* 헤어핏 합성 엔진 — 서버 없이 휴대폰 안에서만 동작
 * 1) 얼굴 점 468개(MediaPipe Face Mesh)
 * 2) 내 얼굴 → 틀 얼굴 위치로 닮음변환(크기·회전·이동만, 얼굴 비율은 그대로)
 * 3) 틀(머리·목·어깨)을 내 얼굴 윤곽에 맞게 메시 워프 (WebGL)
 * 4) 틀의 피부(목·귀)를 내 피부색으로 보정
 * 5) 내 얼굴을 부드러운 테두리로 얹고, 틀의 머리카락(앞머리 포함)을 맨 위에 다시 그림
 */
(function () {
  const OVAL = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109];
  const ALIGN = [33,133,362,263,1,168,6,61,291,152,10,234,454,4,199];
  const CHEEK = [50,280,205,425,101,330,36,266];
  const W = 600, H = 800;

  // ── 얼굴 인식 ──
  // 앱(APK) 안에서는 안드로이드 얼굴 인식(ML Kit, CPU)을 쓰고, 브라우저에서는 MediaPipe를 써요
  const NATIVE = !!(window.HairNative && window.HairNative.available && window.HairNative.available());
  const validPts = (p) => Array.isArray(p) && p.length >= 468 && p.every((q) => q && isFinite(q[0]) && isFinite(q[1]));
  let nid = 0; const waiters = {};
  window.__nativeFace = (id, pts) => { const w = waiters[id]; delete waiters[id]; if (w) w(pts); };
  let fm = null, fmBusy = Promise.resolve(), lastRes = null;
  async function initMesh(base) {
    if (NATIVE) return true;
    if (fm) return fm;
    const blobs = {};
    if (window.MP_B64) for (const k in MP_B64) {
      const bin = atob(MP_B64[k]), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      blobs[k] = URL.createObjectURL(new Blob([u], { type: 'application/octet-stream' }));
    }
    fm = new FaceMesh({ locateFile: (f) => blobs[f] || (base || 'mp/') + f });
    fm.setOptions({ maxNumFaces: 1, refineLandmarks: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
    fm.onResults((r) => (lastRes = r));
    await fm.initialize();
    return fm;
  }
  /** 이미지/비디오/캔버스에서 얼굴 점(px). 없으면 null */
  function detect(src, w, h) {
    if (NATIVE) {
      const c = document.createElement('canvas'); c.width = Math.round(w); c.height = Math.round(h);
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
      const url = c.toDataURL('image/jpeg', 0.88);
      return new Promise((resolve) => {
        const id = ++nid; waiters[id] = (p) => resolve(validPts(p) ? p : null);
        try { window.HairNative.detect(id, url); } catch (e) { delete waiters[id]; resolve(null); }
      });
    }
    const job = fmBusy.then(async () => {
      lastRes = null;
      await fm.send({ image: src });
      const lm = lastRes && lastRes.multiFaceLandmarks && lastRes.multiFaceLandmarks[0];
      const pts = lm ? lm.map((p) => [p.x * w, p.y * h, p.z * w]) : null;
      return validPts(pts) ? pts : null;
    });
    fmBusy = job.catch(() => {});
    return job;
  }

  /** 영상 추적 상태 초기화(사진 한 장을 새로 인식하기 전에) */
  function reset() { if (NATIVE) return Promise.resolve(); const job = fmBusy.then(() => fm && fm.reset()); fmBusy = job.catch(() => {}); return job; }

  // ── 자세 검사 (정면 가이드) ──
  function pose(P, w, h) {
    const fw = Math.hypot(P[454][0] - P[234][0], P[454][1] - P[234][1]);
    const eyeL = mid(P[33], P[133]), eyeR = mid(P[362], P[263]);
    const roll = Math.atan2(eyeR[1] - eyeL[1], eyeR[0] - eyeL[0]) * 180 / Math.PI;
    const cx = (P[234][0] + P[454][0]) / 2;
    const yaw = (P[1][0] - cx) / fw;                       // 코가 얼굴 가운데에서 벗어난 정도
    const eyeY = (eyeL[1] + eyeR[1]) / 2;
    const pitch = (P[1][1] - eyeY) / (P[152][1] - eyeY);   // 눈~코 / 눈~턱 (정면 ≈ 0.38)
    const zl = P[234][2], zr = P[454][2];
    const fcx = (P[234][0] + P[454][0]) / 2 / w, fcy = (P[10][1] + P[152][1]) / 2 / h;
    return { size: fw / w, roll, yaw, pitch, fcx, fcy, zdiff: (zl - zr) / fw };
  }
  const POSE_REF = { pitch: 0.37 };
  function poseCheck(q, mode) {
    // mode 'cam' : 가이드 원 안에 맞추기 / 'photo': 사진은 위치 검사 생략
    const msgs = [];
    if (mode === 'cam') {
      if (q.size < 0.34) msgs.push('조금 더 가까이 와 주세요');
      else if (q.size > 0.62) msgs.push('조금 멀리 떨어져 주세요');
      if (Math.abs(q.fcx - 0.5) > 0.09) msgs.push('얼굴을 가운데로 맞춰 주세요');
      if (Math.abs(q.fcy - 0.47) > 0.1) msgs.push(q.fcy < 0.47 ? '얼굴을 조금 아래로' : '얼굴을 조금 위로');
    }
    if (Math.abs(q.roll) > 6) msgs.push('고개가 기울어졌어요');
    if (Math.abs(q.yaw) > 0.07) msgs.push('정면을 봐 주세요');
    if (q.pitch < POSE_REF.pitch - 0.08) msgs.push('턱을 조금 내려 주세요');
    else if (q.pitch > POSE_REF.pitch + 0.09) msgs.push('턱을 조금 들어 주세요');
    return msgs;
  }

  // ── 수학 ──
  function mid(a, b) { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }
  /** 최소제곱 닮음변환 src→dst : [a,b,tx,ty]  x' = a x - b y + tx, y' = b x + a y + ty */
  function similarity(S, D) {
    let n = S.length, sx = 0, sy = 0, dx = 0, dy = 0;
    for (let i = 0; i < n; i++) { sx += S[i][0]; sy += S[i][1]; dx += D[i][0]; dy += D[i][1]; }
    sx /= n; sy /= n; dx /= n; dy /= n;
    let num1 = 0, num2 = 0, den = 0;
    for (let i = 0; i < n; i++) {
      const x = S[i][0] - sx, y = S[i][1] - sy, u = D[i][0] - dx, v = D[i][1] - dy;
      num1 += x * u + y * v; num2 += x * v - y * u; den += x * x + y * y;
    }
    const a = num1 / den, b = num2 / den;
    return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)];
  }
  const apply = (T, p) => [T[0] * p[0] - T[1] * p[1] + T[2], T[1] * p[0] + T[0] * p[1] + T[3]];

  function meanColor(ctx, P, idx, r) {
    let s = [0, 0, 0], n = 0;
    for (const i of idx) {
      if (!P[i] || !isFinite(P[i][0]) || !isFinite(P[i][1])) continue;
      const x = Math.round(P[i][0]) - r, y = Math.round(P[i][1]) - r;
      const d = ctx.getImageData(x | 0, y | 0, (2 * r + 1) | 0, (2 * r + 1) | 0).data;
      for (let k = 0; k < d.length; k += 4) { s[0] += d[k]; s[1] += d[k + 1]; s[2] += d[k + 2]; n++; }
    }
    if (!n) return [0.8, 0.65, 0.55];
    return s.map((v) => v / n / 255);
  }

  // ── 틀 불러오기 ──
  async function loadImg(src) { const i = new Image(); i.src = src; await i.decode(); return i; }
  async function loadTemplate(t) {
    if (t._ready) return t;
    t.img = await loadImg(t.src); t.mask = await loadImg(t.maskSrc);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(t.img, 0, 0, W, H);
    t.skin = meanColor(x, t.pts, CHEEK, 6);
    // 메시 기준점: 얼굴 윤곽 + 바깥 고리 2개 + 테두리
    const ov = OVAL.map((i) => t.pts[i]);
    const c0 = ov.reduce((a, p) => [a[0] + p[0] / ov.length, a[1] + p[1] / ov.length], [0, 0]);
    const ring = (k) => ov.map((p) => [c0[0] + (p[0] - c0[0]) * k, c0[1] + (p[1] - c0[1]) * k]);
    const border = [];
    for (let x2 = 0; x2 <= W; x2 += 100) { border.push([x2, 0], [x2, H]); }
    for (let y2 = 100; y2 < H; y2 += 100) { border.push([0, y2], [W, y2]); }
    t.mesh = { ov, r1: ring(1.3), r2: ring(1.75), border, c0 };
    const all = [...ov, ...t.mesh.r1, ...t.mesh.r2, ...border];
    t.mesh.src = all;
    t.mesh.tri = Delaunator.from(all).triangles;
    t._ready = true;
    return t;
  }

  // ── WebGL 워프 ──
  let gl, prog, glc, texCache = new Map();
  function initGL() {
    glc = document.createElement('canvas'); glc.width = W; glc.height = H;
    gl = glc.getContext('webgl', { premultipliedAlpha: true, preserveDrawingBuffer: true, alpha: true });
    const vs = `attribute vec2 aPos; attribute vec2 aUV; varying vec2 vUV;
      void main(){ vUV=aUV; gl_Position=vec4(aPos.x/${W}.0*2.0-1.0, 1.0-aPos.y/${H}.0*2.0, 0.0, 1.0); }`;
    const fs = `precision mediump float; varying vec2 vUV; uniform sampler2D uTex; uniform sampler2D uMask;
      uniform vec3 uRatio; uniform int uMode;
      void main(){
        vec4 c=texture2D(uTex,vUV); vec4 m=texture2D(uMask,vUV);
        vec3 rec=clamp(c.rgb*uRatio,0.0,1.0);
        vec3 col=mix(c.rgb,rec,m.r);
        if(uMode==0){ gl_FragColor=vec4(col,1.0); }
        else { float a=m.g; gl_FragColor=vec4(c.rgb*a,a); }
      }`;
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw gl.getShaderInfoLog(o); return o; };
    prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog);
    gl.useProgram(prog);
  }
  function tex(img) {
    if (texCache.has(img)) return texCache.get(img);
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    texCache.set(img, t); return t;
  }
  function drawWarp(t, dst, ratio, mode) {
    const pos = [], uv = [];
    const tri = t.mesh.tri, src = t.mesh.src;
    for (let i = 0; i < tri.length; i++) {
      const k = tri[i];
      pos.push(dst[k][0], dst[k][1]); uv.push(src[k][0] / W, src[k][1] / H);
    }
    const bind = (name, data) => {
      const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, name); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0); return b;
    };
    const b1 = bind('aPos', pos), b2 = bind('aUV', uv);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex(t.img)); gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex(t.mask)); gl.uniform1i(gl.getUniformLocation(prog, 'uMask'), 1);
    gl.uniform3fv(gl.getUniformLocation(prog, 'uRatio'), ratio);
    gl.uniform1i(gl.getUniformLocation(prog, 'uMode'), mode);
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, tri.length);
    gl.deleteBuffer(b1); gl.deleteBuffer(b2);
  }

  // ── 사용자 얼굴 준비 ──
  /** user: {img(canvas), pts, w, h} → 피부색 */
  function prepUser(user) {
    const x = user.img.getContext('2d', { willReadFrequently: true });
    user.skin = meanColor(x, user.pts, CHEEK, Math.max(3, Math.round(user.w / 150)));
    return user;
  }

  /** 핵심: 합성 결과 캔버스(600×800) */
  function compose(user, t, opt = {}) {
    if (!gl) initGL();
    const o = Object.assign({ feather: 0.06, forehead: 0.9, skinFix: 1, warp: 1, debug: false, shrink: 0.97, dehair: true }, opt);
    const S = ALIGN.map((i) => user.pts[i]), D = ALIGN.map((i) => t.pts[i]);
    const T = similarity(S, D);
    if (!T.every(isFinite)) throw new Error('얼굴 위치 계산 실패');
    const uOv = OVAL.map((i) => apply(T, user.pts[i]));
    // 틀 메시 목적지: 윤곽은 내 얼굴 윤곽으로, 1고리는 절반만, 2고리·테두리는 고정
    const m = t.mesh;
    const dOv = m.ov.map((p, i) => [p[0] + (uOv[i][0] - p[0]) * o.warp, p[1] + (uOv[i][1] - p[1]) * o.warp]);
    const dR1 = m.r1.map((p, i) => [p[0] + (dOv[i][0] - m.ov[i][0]) * 0.5, p[1] + (dOv[i][1] - m.ov[i][1]) * 0.5]);
    const dst = [...dOv, ...dR1, ...m.r2, ...m.border];
    const ratio = t.skin.map((v, i) => 1 + (Math.min(1.7, Math.max(0.55, user.skin[i] / v)) - 1) * o.skinFix);

    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const ctx = out.getContext('2d');
    // 1) 틀(피부색 보정)
    drawWarp(t, dst, ratio, 0); ctx.drawImage(glc, 0, 0);

    // 2) 내 얼굴: 위치 맞추고 부드러운 테두리 마스크
    const face = document.createElement('canvas'); face.width = W; face.height = H;
    const fx = face.getContext('2d');
    fx.setTransform(T[0], T[1], -T[1], T[0], T[2], T[3]); fx.drawImage(user.img, 0, 0); fx.setTransform(1, 0, 0, 1, 0, 0);
    // 마스크 다각형: 윤곽을 살짝 안으로, 이마 윗부분은 눈썹 쪽으로 내려서 내 앞머리·헤어라인이 덜 보이게
    const browY = Math.min(apply(T, user.pts[105])[1], apply(T, user.pts[334])[1]);
    const cc = uOv.reduce((a, p) => [a[0] + p[0] / uOv.length, a[1] + p[1] / uOv.length], [0, 0]);
    const poly = uOv.map((p) => {
      let q = [cc[0] + (p[0] - cc[0]) * o.shrink, cc[1] + (p[1] - cc[1]) * o.shrink];
      if (q[1] < browY) q[1] = browY - (browY - q[1]) * o.forehead;
      return q;
    });
    const fwPx = Math.hypot(uOv[8][0] - uOv[28][0], uOv[8][1] - uOv[28][1]);
    const mk = softMask(poly, fwPx * o.feather);
    fx.globalCompositeOperation = 'destination-in'; fx.drawImage(mk, 0, 0); fx.globalCompositeOperation = 'source-over';
    // 이마 위 내 머리카락(앞머리·헤어라인) 지우기: 피부색과 다른 픽셀은 투명하게 → 아래 틀 이마가 보임
    if (o.dehair) dehairForehead(fx, user, T, uOv, fwPx);
    ctx.drawImage(face, 0, 0);

    // 3) 틀 머리카락을 맨 위에 (앞머리가 이마를 덮도록)
    drawWarp(t, dst, ratio, 1); ctx.drawImage(glc, 0, 0);

    face.width = face.height = 0; mk.width = mk.height = 0;
    if (o.debug) {
      ctx.strokeStyle = 'rgba(0,255,180,.7)'; ctx.lineWidth = 1;
      const tri = m.tri;
      ctx.beginPath();
      for (let i = 0; i < tri.length; i += 3) { const a = dst[tri[i]], b = dst[tri[i + 1]], c = dst[tri[i + 2]]; ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.closePath(); }
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,60,120,.9)'; ctx.lineWidth = 2; ctx.beginPath();
      poly.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.stroke();
    }
    return out;
  }

  function toYCC(r, g, b) { return [0.299 * r + 0.587 * g + 0.114 * b, 0.5 * r - 0.4187 * g - 0.0813 * b, -0.1687 * r - 0.3313 * g + 0.5 * b]; }
  function dehairForehead(fx, user, T, uOv, fw) {
    const s = user.skin.map((v) => v * 255), m = toYCC(s[0], s[1], s[2]);
    const P = (i) => apply(T, user.pts[i]);
    const browTop = Math.min(...[70, 63, 105, 66, 107, 300, 293, 334, 296, 336].map((i) => P(i)[1]));
    const eyeTop = Math.min(P(159)[1], P(386)[1]);
    const top = Math.max(0, Math.floor(Math.min(...uOv.map((p) => p[1])) - 4));
    const x0 = Math.max(0, Math.floor(Math.min(...uOv.map((p) => p[0])))), x1 = Math.min(W, Math.ceil(Math.max(...uOv.map((p) => p[0]))));
    // 1차: 눈썹 위 이마가 얼마나 머리카락인지
    const yA = Math.floor(browTop - fw * 0.015);
    if (yA <= top || !isFinite(eyeTop) || !isFinite(browTop) || !(x1 > x0)) return;
    const gh = Math.ceil(eyeTop) - top; if (!(gh > 0)) return;
    const img = fx.getImageData(x0 | 0, top | 0, (x1 - x0) | 0, gh | 0);
    const d = img.data, w = x1 - x0;
    const score = (k) => {
      const c = toYCC(d[k], d[k + 1], d[k + 2]);
      const dy = m[0] - c[0], dc = Math.hypot(c[1] - m[1], c[2] - m[2]);
      return Math.min(1, Math.max(0, (dy - 22) / 34) + Math.max(0, (dc - 12) / 22));
    };
    let hairN = 0, allN = 0;
    const yB = Math.min(Math.ceil(eyeTop) - top, Math.floor(browTop + fw * 0.03) - top);
    for (let y = 0; y < yB; y++) for (let x = 0; x < w; x++) { const k = (y * w + x) * 4; if (d[k + 3] > 128) { allN++; if (score(k) > 0.5) hairN++; } }
    const heavy = allN > 0 && hairN / allN > 0.28;          // 앞머리가 이마를 많이 덮음 → 눈썹까지 지움
    const yEnd = heavy ? Math.floor(eyeTop - fw * 0.02) : yA;
    const hh = yEnd - top; if (hh <= 0) { user._heavyBangs = heavy; return; }
    // 머리카락 점수 지도 → 2px 팽창(가는 머리 가닥까지) → 알파에 반영
    const sm = new Float32Array(w * hh);
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) { const k = (y * w + x) * 4; if (d[k + 3]) sm[y * w + x] = score(k); }
    const dl = new Float32Array(w * hh), R = 2;
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      let mx = 0;
      for (let dy = -R; dy <= R; dy++) { const yy = y + dy; if (yy < 0 || yy >= hh) continue;
        for (let dx = -R; dx <= R; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; const v = sm[yy * w + xx]; if (v > mx) mx = v; } }
      dl[y * w + x] = mx;
    }
    for (let y = 0; y < hh; y++) {
      const fade = Math.min(1, (hh - y) / (fw * 0.03));
      for (let x = 0; x < w; x++) { const k = (y * w + x) * 4; if (!d[k + 3]) continue;
        const sc = Math.min(1, dl[y * w + x] * 1.15); d[k + 3] = Math.round(d[k + 3] * (1 - sc * fade)); }
    }
    fx.putImageData(img, x0, top);
    user._heavyBangs = heavy;
  }

  /** 테두리가 부드러운 마스크(다각형을 안쪽으로 줄이고 블러) — ctx.filter 없이도 동작 */
  function softMask(poly, blurPx) {
    const sc = Math.max(1, Math.round(blurPx / 2.2));
    const sw = Math.ceil(W / sc), shh = Math.ceil(H / sc);
    const a = document.createElement('canvas'); a.width = sw; a.height = shh;
    const ax = a.getContext('2d');
    // 안쪽으로 줄인 다각형(블러 반경만큼) → 블러 뒤 경계가 원래 선 안쪽에 오도록
    const cc = poly.reduce((s, p) => [s[0] + p[0] / poly.length, s[1] + p[1] / poly.length], [0, 0]);
    ax.fillStyle = '#fff'; ax.beginPath();
    poly.forEach((p, i) => {
      const dx = p[0] - cc[0], dy = p[1] - cc[1], d = Math.hypot(dx, dy) || 1, k = Math.max(0, (d - blurPx * 0.5) / d);
      const x = (cc[0] + dx * k) / sc, y = (cc[1] + dy * k) / sc;
      i ? ax.lineTo(x, y) : ax.moveTo(x, y);
    });
    ax.closePath(); ax.fill();
    // 박스 블러 3회 ≈ 가우시안
    let src = a;
    for (let r = 0; r < 3; r++) {
      const b = document.createElement('canvas'); b.width = sw; b.height = shh; const bx = b.getContext('2d');
      bx.globalAlpha = 1 / 5; bx.globalCompositeOperation = 'lighter';
      for (const [ox, oy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) bx.drawImage(src, ox, oy);
      src = b;
    }
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const ox = out.getContext('2d'); ox.imageSmoothingEnabled = true; ox.imageSmoothingQuality = 'high';
    ox.drawImage(src, 0, 0, W, H);
    return out;
  }

  window.HairEngine = { NATIVE, initMesh, detect, reset, pose, poseCheck, loadTemplate, prepUser, compose, W, H };
})();
