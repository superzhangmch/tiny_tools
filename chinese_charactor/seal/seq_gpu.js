// The ONLINE (stroke-sequence) recognizer on WebGPU: strokes -> 6 features per point (x, y, dx, dy, pen-down, pen-up) -> 2 conv1d -> position table -> 4 transformer blocks -> masked mean/max pooling -> linear head.
// Same maths as recognition/models.py ConvTfNet (d=192, 4 heads, GELU, LayerNorm eps 1e-5); weights are the int8 file written by tools/export_seq_web.py (dequantised to fp32 on load).
// One submit per recognition: ~40 dispatches over a 64-token sequence, one read-back of the logits; softmax / top-k on the CPU.
(function (root) {
  "use strict";
  const HDR = `
struct P { a:u32, b:u32, c:u32, d:u32, e:u32, f:u32, g:u32, h:u32 }
fn gelu(x: f32) -> f32 {          // 0.5 x (1 + erf(x / sqrt 2)); erf by Abramowitz-Stegun 7.1.26 (abs err 1.5e-7)
  let z = x * 0.70710678; let s = sign(z); let t = 1.0 / (1.0 + 0.3275911 * abs(z));
  let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-z * z);
  return 0.5 * x * (1.0 + s * y);
}`;
  // conv1d over [L, C] (time-major).  a=cin b=cout c=Lin d=Lout e=k f=stride g=pad h=flags (1 gelu, 2 add res[t*cout+co])
  const CONV = HDR + `
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> res: array<f32>;
@group(0) @binding(4) var<storage, read_write> outb: array<f32>;
@group(0) @binding(5) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= p.d * p.b) { return; }
  let t = i / p.b; let co = i % p.b; var acc = bias[co];
  for (var ci = 0u; ci < p.a; ci++) {
    for (var k = 0u; k < p.e; k++) {
      let ti = i32(t * p.f + k) - i32(p.g); if (ti < 0 || ti >= i32(p.c)) { continue; }
      acc += xin[u32(ti) * p.a + ci] * wt[(co * p.a + ci) * p.e + k];
    }
  }
  if ((p.h & 1u) != 0u) { acc = gelu(acc); }
  if ((p.h & 2u) != 0u) { acc += res[i]; }      // activation first, then the residual / position table
  outb[i] = acc;
}`;
  // linear: y[t,o] = sum_i x[t,i] W[o,i] + b[o].  a=in b=out c=T h=flags (1 gelu, 2 add res)
  const LIN = HDR + `
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> res: array<f32>;
@group(0) @binding(4) var<storage, read_write> outb: array<f32>;
@group(0) @binding(5) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= p.c * p.b) { return; }
  let t = i / p.b; let o = i % p.b; var acc = bias[o];
  for (var k = 0u; k < p.a; k++) { acc += xin[t * p.a + k] * wt[o * p.a + k]; }
  if ((p.h & 1u) != 0u) { acc = gelu(acc); }
  if ((p.h & 2u) != 0u) { acc += res[i]; }      // activation first, then the residual / position table
  outb[i] = acc;
}`;
  // layer norm over the last dim, one thread per row.  a=D c=T
  const LN = HDR + `
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> res: array<f32>;
@group(0) @binding(4) var<storage, read_write> outb: array<f32>;
@group(0) @binding(5) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let t = g.x; if (t >= p.c) { return; }
  var m = 0.0; for (var k = 0u; k < p.a; k++) { m += xin[t * p.a + k]; } m = m / f32(p.a);
  var v = 0.0; for (var k = 0u; k < p.a; k++) { let d = xin[t * p.a + k] - m; v += d * d; } v = v / f32(p.a);
  let r = 1.0 / sqrt(v + 1e-5);
  for (var k = 0u; k < p.a; k++) { outb[t * p.a + k] = (xin[t * p.a + k] - m) * r * wt[k] + bias[k] + 0.0 * res[0]; }
}`;
  // attention: qkv [T, 3D] (q | k | v, head-major inside each); one thread per (head, query).  a=D b=heads c=T d=valid keys
  const ATT = HDR + `
@group(0) @binding(0) var<storage, read> qkv: array<f32>;
@group(0) @binding(1) var<storage, read_write> outb: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= p.b * p.c) { return; }
  let h = i / p.c; let t = i % p.c; let dh = p.a / p.b; let D3 = 3u * p.a; let sc = 1.0 / sqrt(f32(dh));
  var mx = -1e30; var s: array<f32, 128>;
  for (var j = 0u; j < p.d; j++) { var a = 0.0; for (var k = 0u; k < dh; k++) { a += qkv[t * D3 + h * dh + k] * qkv[j * D3 + p.a + h * dh + k]; } a = a * sc; s[j] = a; mx = max(mx, a); }
  var z = 0.0; for (var j = 0u; j < p.d; j++) { let e = exp(s[j] - mx); s[j] = e; z += e; }
  for (var k = 0u; k < dh; k++) { var a = 0.0; for (var j = 0u; j < p.d; j++) { a += s[j] * qkv[j * D3 + 2u * p.a + h * dh + k]; } outb[t * p.a + h * dh + k] = a / z; }
}`;
  // masked mean / max pooling over the valid tokens -> [2D].  a=D d=valid tokens
  const POOL = HDR + `
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read_write> outb: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let k = g.x; if (k >= p.a) { return; }
  var s = 0.0; var m = -1e30; for (var t = 0u; t < p.d; t++) { let v = xin[t * p.a + k]; s += v; m = max(m, v); }
  outb[k] = s / f32(p.d); outb[p.a + k] = m;
}`;

  // ---- strokes -> features (same as xiaozhuan_loader.normalise / to_features with eps 0.03, L 128) ----
  function rdp(P, eps) {   // Douglas-Peucker, open polyline, as cv2.approxPolyDP (identical on ~85% of random strokes, the rest differ by a point: cv2 resolves some splits differently)
    const n = P.length; if (n <= 2) return P; const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1; const st = [[0, n - 1]];
    while (st.length) {
      const [a, b] = st.pop(); if (b <= a + 1) continue; const dx = P[b][0] - P[a][0], dy = P[b][1] - P[a][1]; let md = -1, mi = -1;
      const deg = dx === 0 && dy === 0;      // first point == last point (a closed stroke): cv2 uses the plain distance to that point
      for (let i = a + 1; i < b; i++) { const ex = P[i][0] - P[a][0], ey = P[i][1] - P[a][1], d = deg ? ex * ex + ey * ey : Math.abs(ex * dy - ey * dx); if (d > md) { md = d; mi = i; } }
      if (deg ? md > eps * eps : md * md > eps * eps * (dx * dx + dy * dy)) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    const out = []; for (let i = 0; i < n; i++) if (keep[i]) out.push(P[i]);
    if (P[0][0] === P[n - 1][0] && P[0][1] === P[n - 1][1]) out.pop();      // cv2 leaves the closing duplicate out when the stroke ends where it started
    return out.length >= 2 ? out : [P[0], P[n - 1]];
  }
  function features(strokes, L = 128, eps = 0.03) {   // strokes: [[ [x,y], ... ], ...] in any scale -> {feat Float32Array(L*6), n}
    let ss = strokes.filter(s => s.length >= 1).map(s => s.map(p => [p[0], p[1]])); ss = ss.map(s => s.length >= 2 ? s : [s[0], [s[0][0] + 0.5, s[0][1] + 0.5]]); if (!ss.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const s of ss) for (const p of s) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    const sc = Math.max(Math.max(x1 - x0, y1 - y0), 1e-9) / 2, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, nz = ss.map(s => s.map(p => [Math.fround((p[0] - cx) / sc), Math.fround((p[1] - cy) / sc)]));
    let simp = nz; for (let it = 0; it < 12; it++) { simp = nz.map(s => rdp(s, eps)); if (simp.reduce((a, s) => a + s.length, 0) <= L) break; eps *= 1.3; }
    const pts = [], st = [], en = []; for (const s of simp) s.forEach((p, k) => { pts.push(p); st.push(k === 0 ? 1 : 0); en.push(k === s.length - 1 ? 1 : 0); });
    const n = Math.min(pts.length, L), feat = new Float32Array(L * 6);
    for (let i = 0; i < n; i++) { const dx = i ? pts[i][0] - pts[i - 1][0] : 0, dy = i ? pts[i][1] - pts[i - 1][1] : 0; feat.set([pts[i][0], pts[i][1], dx * 8, dy * 8, st[i], en[i]], i * 6); }
    return { feat, n };
  }

  class SeqGPU {
    static async create(man, buf) {
      if (!navigator.gpu) throw new Error("no WebGPU"); const ad = await navigator.gpu.requestAdapter(); if (!ad) throw new Error("no WebGPU adapter");
      const lim = ad.limits, dev = await ad.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: Math.min(lim.maxStorageBufferBindingSize, 1 << 28), maxBufferSize: Math.min(lim.maxBufferSize, 1 << 28) } }); const s = new SeqGPU(); s.dev = dev; s.man = man; s.errors = []; dev.onuncapturederror = e => s.errors.push(e.error.message);
      const pl = (code) => dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } }); s.pl = { conv: pl(CONV), lin: pl(LIN), ln: pl(LN), att: pl(ATT), pool: pl(POOL) };
      const ST = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, up = a => { const b = dev.createBuffer({ size: Math.max(16, a.byteLength), usage: ST }); dev.queue.writeBuffer(b, 0, a); return b; };
      s.W = {}; const i8 = new Int8Array(buf), f32 = (o, n) => new Float32Array(buf.slice(o, o + 4 * n));
      for (const [k, t] of Object.entries(man.tensors)) {
        const n = t.shape.reduce((a, b) => a * b, 1);
        if (t.q !== undefined) { const sc = f32(t.scale, t.shape[0]), per = n / t.shape[0], w = new Float32Array(n); for (let o = 0; o < t.shape[0]; o++) for (let j = 0; j < per; j++) w[o * per + j] = i8[t.q + o * per + j] * sc[o]; s.W[k] = up(w); } else s.W[k] = up(f32(t.f, n));
      }
      s.dummy = up(new Float32Array(4)); s.classes = man.classes; return s;
    }
    async run(strokes, k = 10) {
      const f = features(strokes, this.man.L); if (!f) return null; return this.runFeat(f.feat, f.n, k);
    }
    async runFeat(feat, n, k = 10) {
      const { dev, pl, W, man } = this, D = man.d, T = man.L / 2, ST = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, enc = dev.createCommandEncoder(), bufs = [];
      const mk = nf => { const b = dev.createBuffer({ size: Math.max(16, 4 * nf), usage: ST }); bufs.push(b); return b; };
      const disp = (p, binds, par, total) => {
        const u = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); bufs.push(u); dev.queue.writeBuffer(u, 0, new Uint32Array(par));
        const bg = dev.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [...binds, u].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const c = enc.beginComputePass(); c.setPipeline(p); c.setBindGroup(0, bg); c.dispatchWorkgroups(Math.ceil(total / 64)); c.end();
      };
      const conv = (x, wn, bn, cin, cout, Lin, Lout, kk, stride, pad, flags, res) => { const y = mk(Lout * cout); disp(pl.conv, [x, W[wn], W[bn], res || this.dummy, y], [cin, cout, Lin, Lout, kk, stride, pad, flags], Lout * cout); return y; };
      const lin = (x, wn, bn, cin, cout, Tn, flags, res) => { const y = mk(Tn * cout); disp(pl.lin, [x, W[wn], W[bn], res || this.dummy, y], [cin, cout, Tn, 0, 0, 0, 0, flags], Tn * cout); return y; };
      const ln = (x, wn, bn, Tn) => { const y = mk(Tn * D); disp(pl.ln, [x, W[wn], W[bn], this.dummy, y], [D, 0, Tn, 0, 0, 0, 0, 0], Tn); return y; };
      const inp = mk(man.L * 6); dev.queue.writeBuffer(inp, 0, feat);
      const h1 = conv(inp, "stem.0.weight", "stem.0.bias", 6, man.stem, man.L, man.L, 5, 1, 2, 1);
      let x = conv(h1, "stem.2.weight", "stem.2.bias", man.stem, D, man.L, T, 5, 2, 2, 1 | 2, W.pos), valid = Math.ceil(n / 2);   // + position table (flag 2 reads W.pos as res)
      for (let b = 0; b < man.layers; b++) {
        const q = `blocks.${b}.`, a = ln(x, q + "n1.weight", q + "n1.bias", T), qkv = lin(a, q + "qkv.weight", q + "qkv.bias", D, 3 * D, T, 0), at = mk(T * D);
        disp(pl.att, [qkv, at], [D, man.heads, T, valid, 0, 0, 0, 0], man.heads * T); x = lin(at, q + "o.weight", q + "o.bias", D, D, T, 2, x);
        const c = ln(x, q + "n2.weight", q + "n2.bias", T), f1 = lin(c, q + "ff.0.weight", q + "ff.0.bias", D, 4 * D, T, 1); x = lin(f1, q + "ff.3.weight", q + "ff.3.bias", 4 * D, D, T, 2, x);
      }
      const xn = ln(x, "norm.weight", "norm.bias", T), feat2 = mk(2 * D); disp(pl.pool, [xn, feat2], [D, 0, 0, valid, 0, 0, 0, 0], D);
      const lg = lin(feat2, "head.weight", "head.bias", 2 * D, man.ncls, 1, 0), rd = dev.createBuffer({ size: 4 * man.ncls, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      enc.copyBufferToBuffer(lg, 0, rd, 0, 4 * man.ncls); dev.queue.submit([enc.finish()]); await rd.mapAsync(GPUMapMode.READ); const L = new Float32Array(rd.getMappedRange().slice(0)); rd.unmap(); rd.destroy(); bufs.forEach(b => b.destroy());
      if (this.errors.length) throw new Error("WebGPU: " + this.errors[0]); this.lastLogits = L; return SeqGPU.post(L, k);
    }
    static post(lg, k) {   // softmax + top-k -> [{index, p}]
      const C = lg.length; let mx = -Infinity; for (let c = 0; c < C; c++) if (lg[c] > mx) mx = lg[c]; let z = 0; for (let c = 0; c < C; c++) z += Math.exp(lg[c] - mx);
      const top = []; for (let c = 0; c < C; c++) { if (top.length < k || lg[c] > lg[top[top.length - 1]]) { let j = top.length; top.push(c); while (j > 0 && lg[top[j - 1]] < lg[c]) { top[j] = top[j - 1]; j--; } top[j] = c; if (top.length > k) top.pop(); } }
      return top.map(c => ({ index: c, p: Math.exp(lg[c] - mx) / z }));
    }
  }
  SeqGPU.features = features; root.SeqGPU = SeqGPU;
})(typeof window !== "undefined" ? window : self);
