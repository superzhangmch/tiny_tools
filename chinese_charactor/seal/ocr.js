// Toy OCR in plain JavaScript (browser worker or Node): photo -> grey -> background normalisation -> Otsu -> character size from the line pitch -> U-Net detector (CenterNet style, 4 corners per character)
// -> perspective-rectified 64x64 crops -> ImgNet classifier -> lines.  Weights: checkpoint/seal_ocr_small.{json,bin} (int8, BatchNorm folded; made by export_ocr_web.py).  No dependencies.
(function (root) {
  "use strict";
  function prep(L, buf) { const n = L.cout * L.cin * L.k * L.k, per = L.cin * L.k * L.k, q = new Int8Array(buf, L.q, n), s = new Float32Array(buf.slice(L.scale, L.scale + 4 * L.cout)), w = new Float32Array(n);
    for (let co = 0; co < L.cout; co++) for (let j = 0; j < per; j++) w[co * per + j] = q[co * per + j] * s[co]; L.w = w; L.biasF = new Float32Array(buf.slice(L.bias, L.bias + 4 * L.cout)); return L; }
  function conv(x, H, W, L, relu) {   // x [cin,H,W] -> {y, H, W}; 4 output channels at a time (each input value is read once for four accumulators)
    const { cin, cout, k, stride, pad, w, biasF } = L, Ho = Math.floor((H + 2 * pad - k) / stride) + 1, Wo = Math.floor((W + 2 * pad - k) / stride) + 1, y = new Float32Array(cout * Ho * Wo), HW = H * W, HWo = Ho * Wo, kk = k * k;
    for (let c0 = 0; c0 < cout; c0 += 4) {
      const nb = Math.min(4, cout - c0); for (let j = 0; j < nb; j++) y.fill(biasF[c0 + j], (c0 + j) * HWo, (c0 + j + 1) * HWo);
      const y0o = c0 * HWo, y1o = (c0 + 1) * HWo, y2o = (c0 + 2) * HWo, y3o = (c0 + 3) * HWo;
      for (let ci = 0; ci < cin; ci++) for (let ky = 0; ky < k; ky++) for (let kx = 0; kx < k; kx++) {
        const wi = ci * kk + ky * k + kx, per = cin * kk, w0 = w[c0 * per + wi], w1 = nb > 1 ? w[(c0 + 1) * per + wi] : 0, w2 = nb > 2 ? w[(c0 + 2) * per + wi] : 0, w3 = nb > 3 ? w[(c0 + 3) * per + wi] : 0;
        if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0) continue;
        const oy0 = Math.max(0, Math.ceil((pad - ky) / stride)), oy1 = Math.min(Ho - 1, Math.floor((H - 1 + pad - ky) / stride)), ox0 = Math.max(0, Math.ceil((pad - kx) / stride)), ox1 = Math.min(Wo - 1, Math.floor((W - 1 + pad - kx) / stride));
        for (let oy = oy0; oy <= oy1; oy++) {
          const xr = ci * HW + (oy * stride + ky - pad) * W + (kx - pad), yr = oy * Wo;
          if (nb === 4 && stride === 1) for (let ox = ox0; ox <= ox1; ox++) { const v = x[xr + ox], p = yr + ox; y[y0o + p] += w0 * v; y[y1o + p] += w1 * v; y[y2o + p] += w2 * v; y[y3o + p] += w3 * v; }
          else for (let ox = ox0; ox <= ox1; ox++) { const v = x[xr + ox * stride], p = yr + ox; y[y0o + p] += w0 * v; if (nb > 1) y[y1o + p] += w1 * v; if (nb > 2) y[y2o + p] += w2 * v; if (nb > 3) y[y3o + p] += w3 * v; }
        }
      }
    }
    if (relu) for (let i = 0; i < y.length; i++) if (y[i] < 0) y[i] = 0;
    return { y, H: Ho, W: Wo };
  }
  const maxpool2 = (x, C, H, W) => { const Ho = H >> 1, Wo = W >> 1, y = new Float32Array(C * Ho * Wo); for (let c = 0; c < C; c++) for (let i = 0; i < Ho; i++) for (let j = 0; j < Wo; j++) { const b = c * H * W + 2 * i * W + 2 * j; y[c * Ho * Wo + i * Wo + j] = Math.max(x[b], x[b + 1], x[b + W], x[b + W + 1]); } return { y, H: Ho, W: Wo }; };
  function up(x, C, H, W, Ho, Wo) {   // bilinear, align_corners=False (as torch)
    const y = new Float32Array(C * Ho * Wo), sy = H / Ho, sx = W / Wo;
    for (let i = 0; i < Ho; i++) { const fy = Math.max(0, (i + 0.5) * sy - 0.5), y0 = Math.min(Math.floor(fy), H - 1), y1 = Math.min(y0 + 1, H - 1), wy = fy - y0;
      for (let j = 0; j < Wo; j++) { const fx = Math.max(0, (j + 0.5) * sx - 0.5), x0 = Math.min(Math.floor(fx), W - 1), x1 = Math.min(x0 + 1, W - 1), wx = fx - x0;
        for (let c = 0; c < C; c++) { const b = c * H * W; y[c * Ho * Wo + i * Wo + j] = (x[b + y0 * W + x0] * (1 - wx) + x[b + y0 * W + x1] * wx) * (1 - wy) + (x[b + y1 * W + x0] * (1 - wx) + x[b + y1 * W + x1] * wx) * wy; } } }
    return y;
  }
  const cat = (a, b) => { const r = new Float32Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; };
  function build(man, buf) {
    const d = man.det; if (man.det_v2) { d.e.forEach(b => b.forEach(L => prep(L, buf))); for (const n of ["d6", "d5", "d4", "d3", "head"]) d[n].forEach(L => prep(L, buf)); } else for (const n of ["e1", "e2", "e3", "e4", "e5", "d4", "d3", "head"]) d[n].forEach(L => prep(L, buf));
    const o = man.cls; prep(o.stem, buf); o.blocks.forEach(b => { prep(b.c1, buf); prep(b.c2, buf); if (b.sk) prep(b.sk, buf); });
    const h = o.head, hq = new Int8Array(buf, h.q, h.cout * h.cin), hs = new Float32Array(buf.slice(h.scale, h.scale + 4 * h.cout)); h.w = new Float32Array(h.cout * h.cin);
    for (let c = 0; c < h.cout; c++) for (let j = 0; j < h.cin; j++) h.w[c * h.cin + j] = hq[c * h.cin + j] * hs[c]; h.biasF = new Float32Array(buf.slice(h.bias, h.bias + 4 * h.cout));
    return man;
  }
  async function load(manUrl, binUrl) { const man = await (await fetch(manUrl)).json(), buf = await (await fetch(binUrl)).arrayBuffer(); return build(man, buf); }
  function block2(x, H, W, Ls) { const a = conv(x, H, W, Ls[0], true), b = conv(a.y, a.H, a.W, Ls[1], true); return b; }
  function detect(man, x, H, W) {   // x: Float32Array [H*W] ink = 1, H and W multiples of 16 -> raw output [11, H/4, W/4]
    const d = man.det; const b1 = block2(x, H, W, d.e1), b2 = block2(maxpool2(b1.y, d.e1[1].cout, H, W).y, H >> 1, W >> 1, d.e2), b3 = block2(maxpool2(b2.y, d.e2[1].cout, b2.H, b2.W).y, H >> 2, W >> 2, d.e3);
    const b4 = block2(maxpool2(b3.y, d.e3[1].cout, b3.H, b3.W).y, H >> 3, W >> 3, d.e4), b5 = block2(maxpool2(b4.y, d.e4[1].cout, b4.H, b4.W).y, H >> 4, W >> 4, d.e5);
    let y = block2(cat(up(b5.y, d.e5[1].cout, b5.H, b5.W, b4.H, b4.W), b4.y), b4.H, b4.W, d.d4); y = block2(cat(up(y.y, d.d4[1].cout, y.H, y.W, b3.H, b3.W), b3.y), b3.H, b3.W, d.d3);
    const h1 = conv(y.y, y.H, y.W, d.head[0], true), h2 = conv(h1.y, h1.H, h1.W, d.head[1], false); return { out: h2.y, H: h2.H, W: h2.W };
  }
  function detect2(man, x, H, W) {   // detector v2 (man.det_v2): 7 encoder blocks (strides 1..64), decoders d6 d5 d4 d3, H and W multiples of 64 -> raw output [12, H/4, W/4]
    const d = man.det, e = d.e, f = []; let cur = block2(x, H, W, e[0]); f.push(cur);
    for (let i = 1; i < 7; i++) { const p = maxpool2(cur.y, e[i - 1][1].cout, cur.H, cur.W); cur = block2(p.y, p.H, p.W, e[i]); f.push(cur); }
    let y = f[6], ch = e[6][1].cout; [["d6", 5], ["d5", 4], ["d4", 3], ["d3", 2]].forEach(([n, si]) => { const s = f[si]; y = block2(cat(up(y.y, ch, y.H, y.W, s.H, s.W), s.y), s.H, s.W, d[n]); ch = d[n][1].cout; });
    const h1 = conv(y.y, y.H, y.W, d.head[0], true), h2 = conv(h1.y, h1.H, h1.W, d.head[1], false); return { out: h2.y, H: h2.H, W: h2.W };
  }
  const sig = v => 1 / (1 + Math.exp(-v));
  function decode2(o, thr, K) {   // v2 decode: 3x3 peaks of the sigmoid heat map; corners are in units of the character size, size = 47 * exp(out[11])
    const { out, H, W } = o, HW = H * W, p = new Float32Array(HW); for (let i = 0; i < HW; i++) p[i] = sig(out[i]); const res = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = p[y * W + x]; if (v <= thr) continue; let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= H || xx >= W) continue; if (p[yy * W + xx] > v) { ok = false; break; } }
      if (!ok) continue; const i = y * W + x, cx = (x + sig(out[HW + i])) * 4, cy = (y + sig(out[2 * HW + i])) * 4, size = 47 * Math.exp(out[11 * HW + i]), quad = []; for (let k = 0; k < 4; k++) quad.push([out[(3 + 2 * k) * HW + i] * size + cx, out[(4 + 2 * k) * HW + i] * size + cy]); res.push({ cx, cy, quad, score: v, size }); }
    res.sort((a, b) => b.score - a.score); return res.slice(0, K);
  }
  function decode(o, thr, K) {   // CenterNet decode: 3x3 peaks of the sigmoid heat map
    const { out, H, W } = o, HW = H * W, p = new Float32Array(HW); for (let i = 0; i < HW; i++) p[i] = sig(out[i]); const res = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = p[y * W + x]; if (v <= thr) continue; let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= H || xx >= W) continue; if (p[yy * W + xx] > v) { ok = false; break; } }
      if (!ok) continue; const i = y * W + x, cx = (x + sig(out[HW + i])) * 4, cy = (y + sig(out[2 * HW + i])) * 4, quad = []; for (let k = 0; k < 4; k++) quad.push([out[(3 + 2 * k) * HW + i] * 16 + cx, out[(4 + 2 * k) * HW + i] * 16 + cy]); res.push({ cx, cy, quad, score: v }); }
    res.sort((a, b) => b.score - a.score); return res.slice(0, K);
  }
  function homography(src, dst) {   // 4 point pairs -> 3x3 (h33 = 1) mapping src -> dst
    const A = [], b = []; for (let i = 0; i < 4; i++) { const [x, y] = src[i], [u, v] = dst[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u); A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v); }
    for (let c = 0; c < 8; c++) { let m = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r; [A[c], A[m]] = [A[m], A[c]]; [b[c], b[m]] = [b[m], b[c]];
      if (Math.abs(A[c][c]) < 1e-12) return null; for (let r = c + 1; r < 8; r++) { const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; } }
    const h = new Array(8); for (let r = 7; r >= 0; r--) { let t = b[r]; for (let k = r + 1; k < 8; k++) t -= A[r][k] * h[k]; h[r] = t / A[r][r]; } return h;
  }
  function crop64(small, W, H, quad, n) {   // rectify the quadrilateral to 64x64 (bilinear, white outside), returns ink = 1 floats
    n = n || 64; const h = homography([[0, 0], [n - 1, 0], [n - 1, n - 1], [0, n - 1]], quad), out = new Float32Array(n * n); if (!h) return out;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const w = h[6] * x + h[7] * y + 1, sx = (h[0] * x + h[1] * y + h[2]) / w, sy = (h[3] * x + h[4] * y + h[5]) / w, x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0; let v = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) { const xx = x0 + dx, yy = y0 + dy, wt = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy), pv = (xx < 0 || yy < 0 || xx >= W || yy >= H) ? 255 : small[yy * W + xx]; v += wt * pv; }
      out[y * n + x] = 1 - v / 255; }
    return out;
  }
  function zhangSuen(img, n) {   // classical thinning of a binary n x n image (1 = ink), in place
    for (let i = 0; i < n; i++) img[i] = img[(n - 1) * n + i] = img[i * n] = img[i * n + n - 1] = 0;
    const del = []; let changed = true;
    while (changed) { changed = false;
      for (let pass = 0; pass < 2; pass++) { del.length = 0;
        for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) { const i = y * n + x; if (!img[i]) continue;
          const p2 = img[i - n], p3 = img[i - n + 1], p4 = img[i + 1], p5 = img[i + n + 1], p6 = img[i + n], p7 = img[i + n - 1], p8 = img[i - 1], p9 = img[i - n - 1], B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9; if (B < 2 || B > 6) continue;
          const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2); if (A !== 1) continue;
          if (pass === 0) { if (p2 * p4 * p6 || p4 * p6 * p8) continue; } else if (p2 * p4 * p8 || p2 * p6 * p8) continue; del.push(i); }
        if (del.length) { changed = true; for (const i of del) img[i] = 0; } } }
  }
  const DISK = (() => { const o = []; for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) if (dx * dx + dy * dy <= 16) o.push([dx, dy]); return o; })();
  function thinCrop(bin, W, H, quad) {   // rectify at 256 x 256 from the full-resolution binary picture, thin there, redraw with the training pen (8 px on 256), THEN reduce to 64 x 64 (ink = 1)
    const n = 256, c = crop64(bin, W, H, quad, n), sk = new Uint8Array(n * n); for (let i = 0; i < n * n; i++) sk[i] = c[i] > 0.5 ? 1 : 0; zhangSuen(sk, n);
    const d = new Uint8Array(n * n); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (sk[y * n + x]) for (const [dx, dy] of DISK) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < n && yy < n) d[yy * n + xx] = 1; }
    const out = new Float32Array(4096); for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) { let t = 0; for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) t += d[(y * 4 + j) * n + x * 4 + i]; out[y * 64 + x] = t / 16; } return out;
  }
  function classify(man, img, k) {   // -> {index, p, top: [{index, p}] (k best)}
    const o = man.cls; let r = conv(img, 64, 64, o.stem, true), x = r.y, H = r.H, W = r.W;
    for (const b of o.blocks) { const a = conv(x, H, W, b.c1, true), c = conv(a.y, a.H, a.W, b.c2, false), s = b.sk ? conv(x, H, W, b.sk, false).y : x, y = c.y; for (let i = 0; i < y.length; i++) { y[i] += s[i]; if (y[i] < 0) y[i] = 0; } x = y; H = c.H; W = c.W; }
    const h = o.head, n = H * W, feat = new Float32Array(h.cin); for (let c = 0; c < h.cin; c++) { let t = 0; for (let i = 0; i < n; i++) t += x[c * n + i]; feat[c] = t / n; }
    let best = -1, bv = -Infinity; const lg = new Float32Array(h.cout); for (let c = 0; c < h.cout; c++) { let t = h.biasF[c]; for (let j = 0; j < h.cin; j++) t += h.w[c * h.cin + j] * feat[j]; lg[c] = t; if (t > bv) { bv = t; best = c; } }
    let z = 0; for (let c = 0; c < h.cout; c++) z += Math.exp(lg[c] - bv); const res = { index: best, p: 1 / z };
    if (k > 1) { const top = []; for (let c = 0; c < h.cout; c++) { if (top.length < k || lg[c] > lg[top[top.length - 1]]) { let j = top.length; top.push(c); while (j > 0 && lg[top[j - 1]] < lg[c]) { top[j] = top[j - 1]; j--; } top[j] = c; if (top.length > k) top.pop(); } } res.top = top.map(c => ({ index: c, p: Math.exp(lg[c] - bv) / z })); }
    return res;
  }
  // ---------- image preprocessing ----------
  function maxFilter(src, W, H, k) {   // separable k x k maximum (the dark writing disappears: what is left is the paper brightness)
    const r = k >> 1, t = new Uint8Array(W * H), o = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let m = 0; for (let i = Math.max(0, x - r); i <= Math.min(W - 1, x + r); i++) { const v = src[y * W + i]; if (v > m) m = v; } t[y * W + x] = m; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let m = 0; for (let i = Math.max(0, y - r); i <= Math.min(H - 1, y + r); i++) { const v = t[i * W + x]; if (v > m) m = v; } o[y * W + x] = m; }
    return o;
  }
  function gauss1d(sigma) { const r = Math.ceil(sigma * 3), k = new Float32Array(2 * r + 1); let s = 0; for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-i * i / (2 * sigma * sigma)); s += k[i + r]; } for (let i = 0; i < k.length; i++) k[i] /= s; return k; }
  function blur(src, W, H, sigma) {
    const k = gauss1d(sigma), r = (k.length - 1) >> 1, t = new Float32Array(W * H), o = new Float32Array(W * H), cl = (v, n) => v < 0 ? -v - 1 + 0 : (v >= n ? 2 * n - v - 1 : v);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0; for (let i = -r; i <= r; i++) s += k[i + r] * src[y * W + Math.min(W - 1, Math.max(0, x + i))]; t[y * W + x] = s; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0; for (let i = -r; i <= r; i++) s += k[i + r] * t[Math.min(H - 1, Math.max(0, y + i)) * W + x]; o[y * W + x] = s; }
    return o;
  }
  function areaResize(src, W, H, w, h) {   // fractional box average (like cv2.INTER_AREA), Float32 in/out
    const t = new Float32Array(w * H), o = new Float32Array(w * h), fx = W / w, fy = H / h;
    for (let y = 0; y < H; y++) for (let x = 0; x < w; x++) { const a = x * fx, b = a + fx; let s = 0; for (let i = Math.floor(a); i < Math.min(W, Math.ceil(b)); i++) s += src[y * W + i] * (Math.min(b, i + 1) - Math.max(a, i)); t[y * w + x] = s / fx; }
    for (let y = 0; y < h; y++) { const a = y * fy, b = a + fy; for (let x = 0; x < w; x++) { let s = 0; for (let i = Math.floor(a); i < Math.min(H, Math.ceil(b)); i++) s += t[i * w + x] * (Math.min(b, i + 1) - Math.max(a, i)); o[y * w + x] = s / fy; } }
    return o;
  }
  function otsu(g) { const hist = new Float64Array(256); for (let i = 0; i < g.length; i++) hist[g[i]]++; let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i]; let wb = 0, sb = 0, best = 0, th = 0; const n = g.length;
    for (let t = 0; t < 256; t++) { wb += hist[t]; if (!wb) continue; const wf = n - wb; if (!wf) break; sb += t * hist[t]; const mb = sb / wb, mf = (sum - sb) / wf, v = wb * wf * (mb - mf) * (mb - mf); if (v > best) { best = v; th = t; } } return th; }
  function binarise(gray, W, H) {   // -> Uint8Array 0 (ink) / 255 (paper)
    const k = Math.max(15, (Math.min(W, H) / 40 | 0) | 1), f = 4, w4 = Math.ceil(W / f), h4 = Math.ceil(H / f), g4 = new Float32Array(w4 * h4);
    const gf = new Float32Array(gray); const sm = areaResize(gf, W, H, w4, h4); const m4 = maxFilter(Uint8Array.from(sm, v => Math.round(v)), w4, h4, Math.max(3, (k / f | 0) | 1)); const bg4 = blur(Float32Array.from(m4), w4, h4, k * 1.5 / f);
    const out = new Uint8Array(W * H), norm = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) { const fy = Math.min(h4 - 1, Math.max(0, (y + 0.5) / f - 0.5)), y0 = Math.floor(fy), y1 = Math.min(h4 - 1, y0 + 1), wy = fy - y0;
      for (let x = 0; x < W; x++) { const fx = Math.min(w4 - 1, Math.max(0, (x + 0.5) / f - 0.5)), x0 = Math.floor(fx), x1 = Math.min(w4 - 1, x0 + 1), wx = fx - x0;
        const bg = (bg4[y0 * w4 + x0] * (1 - wx) + bg4[y0 * w4 + x1] * wx) * (1 - wy) + (bg4[y1 * w4 + x0] * (1 - wx) + bg4[y1 * w4 + x1] * wx) * wy; norm[y * W + x] = Math.max(0, Math.min(255, gray[y * W + x] / Math.max(bg, 1) * 255)); } }
    const th = otsu(norm); for (let i = 0; i < out.length; i++) out[i] = norm[i] > th ? 255 : 0; return out;
  }
  function compSize(bin, W, H) {   // character size from the connected ink components (8-connectivity): 90th percentile of their longer side, frame-like giants and specks left out; null if too few
    const lab = new Int32Array(W * H), par = [0], bx0 = [0], by0 = [0], bx1 = [0], by1 = [0], area = [0]; let n = 0; const find = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { if (bin[y * W + x] >= 128) continue; let a = 0; const nb = [x > 0 ? lab[y * W + x - 1] : 0, y > 0 && x > 0 ? lab[(y - 1) * W + x - 1] : 0, y > 0 ? lab[(y - 1) * W + x] : 0, y > 0 && x < W - 1 ? lab[(y - 1) * W + x + 1] : 0];
      for (const v of nb) if (v) { const r = find(v); if (!a) a = r; else if (r !== a) { par[Math.max(a, r)] = Math.min(a, r); a = Math.min(a, r); } }
      if (!a) { a = ++n; par.push(a); bx0.push(x); by0.push(y); bx1.push(x); by1.push(y); area.push(0); } lab[y * W + x] = a; }
    const R = new Map(); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = lab[y * W + x]; if (!v) continue; const r = find(v); let c = R.get(r); if (!c) { c = { x0: x, y0: y, x1: x, y1: y, a: 0 }; R.set(r, c); } if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y; c.a++; }
    const sizes = []; for (const c of R.values()) { const s = Math.max(c.x1 - c.x0 + 1, c.y1 - c.y0 + 1); if (c.a > 0.00004 * W * H && s < 0.5 * Math.max(W, H)) sizes.push(s); }
    if (sizes.length < 3) return null; sizes.sort((a, b) => a - b); return sizes[Math.min(sizes.length - 1, Math.floor(0.9 * sizes.length))] / 0.96;
  }
  function linePitch(bin, W, H, vertical) {   // autocorrelation of the ink projection (onto the y axis, or onto x if vertical) -> line/column period (px) or null
    const n = vertical ? W : H; let prof = new Float32Array(n); if (vertical) { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (bin[y * W + x] < 128) prof[x]++; } else { for (let y = 0; y < H; y++) { let s = 0; for (let x = 0; x < W; x++) if (bin[y * W + x] < 128) s++; prof[y] = s; } }
    const sm = blur1(prof, 2.0); let mean = 0; for (const v of sm) mean += v; mean /= n; for (let i = 0; i < n; i++) sm[i] -= mean;
    const  ac = new Float32Array(n); for (let lag = 0; lag < n; lag++) { let s = 0; for (let i = 0; i + lag < n; i++) s += sm[i] * sm[i + lag]; ac[lag] = s; } const a0 = Math.max(ac[0], 1e-6); for (let i = 0; i < n; i++) ac[i] /= a0;
    let lo = Math.max(6, Math.round(0.017 * Math.max(W, H))); while (lo < n - 2 && ac[lo + 1] < ac[lo]) lo++; const hi = Math.min(n - 1, Math.max(lo + 5, Math.floor(n / 3))); let lag = lo, bv = -Infinity; for (let i = lo; i < hi; i++) if (ac[i] > bv) { bv = ac[i]; lag = i; }
    return ac[lag] > 0.1 ? { lag, strength: ac[lag] } : { lag: null, strength: ac[lag] };
  }
  function blur1(a, sigma) { const k = gauss1d(sigma), r = (k.length - 1) >> 1, o = new Float32Array(a.length); for (let y = 0; y < a.length; y++) { let s = 0; for (let i = -r; i <= r; i++) s += k[i + r] * a[Math.min(a.length - 1, Math.max(0, y + i))]; o[y] = s; } return o; }
  function linesOf(items, vertical) {   // horizontal: rows top->bottom, left->right.  vertical: columns right->left, top->bottom
    if (!items.length) return []; const sizes = items.map(d => d.size).sort((a, b) => a - b), med = sizes[sizes.length >> 1], A = vertical ? "cx" : "cy", B = vertical ? "cy" : "cx";
    items = items.slice().sort((a, b) => vertical ? b[A] - a[A] : a[A] - b[A]); const lines = [[items[0]]];
    for (const it of items.slice(1)) { const cur = lines[lines.length - 1], m = cur.reduce((s, c) => s + c[A], 0) / cur.length; if (Math.abs(it[A] - m) > 0.6 * med) lines.push([it]); else cur.push(it); }
    return lines.map(l => l.sort((a, b) => a[B] - b[B]));
  }
  // ---- stages (so a page can spread them over several workers) ----
  function preprocess(man, rgba, W, H, opt) {   // -> {small, w, h, pw, ph, x (detector input), r, pitch}
    opt = opt || {}; const target = opt.target || man.target || 47, gray = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) gray[i] = Math.round(0.299 * rgba[4 * i] + 0.587 * rgba[4 * i + 1] + 0.114 * rgba[4 * i + 2]);
    let inv = opt.invert === true; if (opt.invert === undefined || opt.invert === "auto") { const th0 = otsu(gray); let hi = 0; for (let i = 0; i < gray.length; i++) if (gray[i] > th0) hi++; inv = hi < 0.5 * gray.length; }   // the ink is the minority: if that is the bright side (rubbing, white on black) flip the picture
    if (inv) for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i];
    const bin = binarise(gray, W, H), v2 = !!man.det_v2; let pt = v2 ? { lag: null, strength: 0 } : linePitch(bin, W, H, false), vertical = false;
    if (v2) { if (opt.layout === "v" || opt.layout === "h") vertical = opt.layout === "v"; else if (man.orient === "auto") { const ph0 = linePitch(bin, W, H, false), pv0 = linePitch(bin, W, H, true); vertical = pv0.strength > ph0.strength; } }   // v2: no scale estimation, the pitch is only needed to tell the reading direction
    else if (man.orient === "auto") { const pv = linePitch(bin, W, H, true); if (pv.strength > pt.strength) { pt = pv; vertical = true; } }
    if (opt.layout === "v" || opt.layout === "h") { const want = opt.layout === "v"; if (want !== vertical) { vertical = want; pt = linePitch(bin, W, H, vertical); } }      // the user fixes the reading direction
    const fac = man.pitch_factor || 1.22; let r = v2 ? Math.min(1, (man.max_side || 640) / Math.max(W, H)) : opt.charSize ? Math.min(1, Math.max(0.12, target / opt.charSize)) : (pt.lag ? Math.min(1, Math.max(0.12, target / (pt.lag / fac))) : Math.min(1, Math.max(0.12, 640 / Math.max(W, H))));
    if (v2 && opt.charSize) r = Math.min(r, Math.max(0.12, target / opt.charSize));   // v2: only the user's manual character size changes the single fixed resize
    if (opt.scale) r = opt.scale;
    const w = Math.max(16, Math.floor(W * r)), h = Math.max(16, Math.floor(H * r)), sf = areaResize(Float32Array.from(bin), W, H, w, h), small = new Uint8Array(w * h); for (let i = 0; i < small.length; i++) small[i] = sf[i] < 160 ? 0 : 255;
    const U = v2 ? 64 : 16, pw = w + (U - w % U) % U, ph = h + (U - h % U) % U, x = new Float32Array(pw * ph); for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) x[y * pw + xx] = 1 - small[y * w + xx] / 255;
    return { small, bin, w, h, pw, ph, x, r, pitch: pt, vertical, inverted: inv, W, H, compSize: opt.wantComp ? compSize(bin, W, H) : null };
  }
  const HALO = 64;   // rows of context given to every strip (the detector's receptive field is about +-60 px)
  const HALO2 = 192;   // v2 detector (stride-64 receptive field)
  function stripPlan(ph, n, unit) {   // n strips of whole unit-row multiples (default 16): [{a, b}] core rows [a,b) in input pixels
    unit = unit || 16; const rows = ph / unit, per = Math.ceil(rows / n), out = []; for (let i = 0; i < n; i++) { const a = i * per * unit, b = Math.min(ph, (i + 1) * per * unit); if (a < b) out.push({ a, b }); } return out;
  }
  function detectStrip(man, x, pw, ph, a, b) {   // runs the detector on rows [a-HALO, b+HALO) and returns the raw output rows of the core [a, b): Float32Array [11, (b-a)/4, pw/4]  (v2 manifests: halo 192, 12 channels)
    const v2 = !!man.det_v2, C = v2 ? 12 : 11, HL = v2 ? HALO2 : HALO, a0 = Math.max(0, a - HL), b0 = Math.min(ph, b + HL), o = (v2 ? detect2 : detect)(man, x.subarray(a0 * pw, b0 * pw), b0 - a0, pw), ro = (a - a0) / 4, rc = (b - a) / 4, Hs = o.H, Ws = o.W, out = new Float32Array(C * rc * Ws);
    for (let c = 0; c < C; c++) out.set(o.out.subarray(c * Hs * Ws + ro * Ws, c * Hs * Ws + (ro + rc) * Ws), c * rc * Ws); return out;
  }
  function assemble(parts, plan, pw, ph, C) {   // parts[i] from detectStrip -> one output map {out, H, W}   (C = channels, default 11)
    C = C || 11; const H = ph / 4, W = pw / 4, out = new Float32Array(C * H * W); plan.forEach((p, i) => { const rc = (p.b - p.a) / 4, r0 = p.a / 4; for (let c = 0; c < C; c++) out.set(parts[i].subarray(c * rc * W, (c + 1) * rc * W), c * H * W + r0 * W); }); return { out, H, W };
  }
  function classifyImgs(man, imgs, k) { return imgs.map(im => classify(man, im, k || 1)); }      // imgs: 64x64 ink = 1 pictures (e.g. thin lines from the flow model)
  function classifyThin(man, bin, W, H, quads, k) { return quads.map(q => classify(man, thinCrop(bin, W, H, q), k || 1)); }
  function classifyQuads(man, small, w, h, quads, k) { return quads.map(q => classify(man, crop64(small, w, h, q), k || 1)); }
  function finish(man, pre, dets, cls) {   // cls[i] = {index, p, top?}
    const items = dets.map((d, i) => { const q = d.quad, size = 0.5 * (Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) + Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1])); return { char: man.classes[cls[i].index], p: cls[i].p, top: cls[i].top ? cls[i].top.map(t => ({ char: man.classes[t.index], index: t.index, p: t.p })) : null, cx: d.cx, cy: d.cy, quad: q, score: d.score, size }; });
    const lines = linesOf(items, pre.vertical); return { text: lines.map(l => l.map(it => it.char).join("")), lines, items, scale: pre.r, pitch: pre.pitch, vertical: pre.vertical, W: pre.W, H: pre.H, w: pre.w, h: pre.h };
  }
  function run(man, rgba, W, H, opt, progress) {   // everything in one thread (Node test / fallback)
    opt = opt || {}; const say = progress || (() => {}), t = {}, T = () => Date.now(); let t0 = T();
    const pre = preprocess(man, rgba, W, H, opt); t.pre = (T() - t0) / 1000; t0 = T(); say(`检测字 (${pre.w}x${pre.h}, 缩放 ${pre.r.toFixed(2)})…`);
    const plan = stripPlan(pre.ph, opt.strips || 1), parts = plan.map(p => detectStrip(man, pre.x, pre.pw, pre.ph, p.a, p.b)), dets = decode(assemble(parts, plan, pre.pw, pre.ph), opt.thr || 0.3, 2000); t.det = (T() - t0) / 1000; t0 = T();
    const cls = classifyQuads(man, pre.small, pre.w, pre.h, dets.map(d => d.quad), man.topk || 1); t.cls = (T() - t0) / 1000; const r = finish(man, pre, dets, cls); r.times = t; r.seconds = t.pre + t.det + t.cls; return r;
  }
  root.OCRJS = { detect2, decode2, classifyImgs, thinCrop, classifyThin, zhangSuen, load, build, run, preprocess, stripPlan, detectStrip, assemble, decode, classifyQuads, finish, detect, classify, binarise, linePitch, crop64 };
  if (typeof module !== "undefined") module.exports = root.OCRJS;
})(typeof window !== "undefined" ? window : globalThis);
