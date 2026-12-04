// The character recognizer (stem conv + 8 residual blocks + global average pool + linear head) on WebGPU.  Same manifest/weights as ocr.js (man.cls, int8 per channel, BatchNorm folded).
// A whole page of 64x64 crops is one batch: every layer is one dispatch over [batch, pixel] x [groups of 8 output channels]; one submit, one read-back of the logits; softmax / top-k on the CPU.
(function (root) {
  "use strict";
  const CONV = `
struct P { cin:u32, cout:u32, H:u32, W:u32, Ho:u32, Wo:u32, k:u32, stride:u32, pad:u32, flags:u32, B:u32, z:u32 }
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> resb: array<f32>;
@group(0) @binding(4) var<storage, read_write> outb: array<f32>;
@group(0) @binding(5) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let HWo = p.Ho * p.Wo; let pix = g.x; if (pix >= p.B * HWo) { return; }
  let b = pix / HWo; let r = pix % HWo; let oy = r / p.Wo; let ox = r % p.Wo; let co0 = g.y * 8u;
  let k = p.k; let kk = k * k; let H = i32(p.H); let W = i32(p.W); let pd = i32(p.pad);
  var acc: array<f32, 8>;
  for (var j = 0u; j < 8u; j++) { if (co0 + j < p.cout) { acc[j] = bias[co0 + j]; } }      // cout need not be a multiple of 8 (the small model has 12)
  let wstride = p.cin * kk;
  for (var ci = 0u; ci < p.cin; ci++) {
    let ib = (b * p.cin + ci) * p.H * p.W; let wb = co0 * wstride + ci * kk;
    for (var ky = 0u; ky < k; ky++) {
      let iy = i32(oy * p.stride + ky) - pd; if (iy < 0 || iy >= H) { continue; }
      for (var kx = 0u; kx < k; kx++) {
        let ix = i32(ox * p.stride + kx) - pd; if (ix < 0 || ix >= W) { continue; }
        let v = xin[ib + u32(iy) * p.W + u32(ix)]; let wi = wb + ky * k + kx;
        for (var j = 0u; j < 8u; j++) { if (co0 + j < p.cout) { acc[j] += v * wt[wi + j * wstride]; } }
      }
    }
  }
  for (var j = 0u; j < 8u; j++) {
    if (co0 + j >= p.cout) { break; }
    let o = ((b * p.cout + co0 + j) * p.Ho + oy) * p.Wo + ox; var v = acc[j];
    if ((p.flags & 2u) != 0u) { v += resb[o]; }
    if ((p.flags & 1u) != 0u) { v = max(v, 0.0); }
    outb[o] = v;
  }
}`;
  const GAP = `
struct P { n:u32, HW:u32, z0:u32, z1:u32 }
@group(0) @binding(0) var<storage, read> x: array<f32>;
@group(0) @binding(1) var<storage, read_write> y: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= p.n) { return; }
  var s = 0.0; for (var j = 0u; j < p.HW; j++) { s += x[i * p.HW + j]; } y[i] = s / f32(p.HW);
}`;
  const LIN = `
struct P { cin:u32, cout:u32, B:u32, z:u32 }
@group(0) @binding(0) var<storage, read> feat: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> outb: array<f32>;
@group(0) @binding(4) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let c = g.x; if (c >= p.cout) { return; }
  let b = g.y; var s = bias[c]; let fb = b * p.cin; let wb = c * p.cin;
  for (var j = 0u; j < p.cin; j++) { s += wt[wb + j] * feat[fb + j]; }
  outb[b * p.cout + c] = s;
}`;
  function deq(buf, L) {   // int8 per output channel -> float32 [cout, per]
    const per = L.cin * (L.k || 1) * (L.k || 1), n = L.cout * per, q = new Int8Array(buf, L.q, n), s = new Float32Array(buf.slice(L.scale, L.scale + 4 * L.cout)), w = new Float32Array(n);
    for (let c = 0; c < L.cout; c++) for (let j = 0; j < per; j++) w[c * per + j] = q[c * per + j] * s[c];
    return w;
  }
  class ClsGPU {
    static async create(man, buf) {
      if (!navigator.gpu) throw new Error("no WebGPU"); const ad = await navigator.gpu.requestAdapter(); if (!ad) throw new Error("no GPU adapter");
      const dev = await ad.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: Math.min(ad.limits.maxStorageBufferBindingSize, 134217728) } });
      return new ClsGPU(dev, man, buf);
    }
    constructor(dev, man, buf) {
      this.dev = dev; this.errors = []; dev.addEventListener("uncapturederror", e => { this.errors.push(e.error.message); console.error("WebGPU:", e.error.message); });
      const mk = code => dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } });
      this.pl = { conv: mk(CONV), gap: mk(GAP), lin: mk(LIN) }; this.cls = man.cls; this.pool = new Map();
      const st = a => { const b = dev.createBuffer({ size: Math.max(16, (a.byteLength + 3) & ~3), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(b, 0, a); return b; };
      const lay = L => { const bi = new Float32Array(buf.slice(L.bias, L.bias + 4 * L.cout)); return { L, w: st(deq(buf, L)), b: st(bi) }; };
      const o = man.cls; this.stem = lay(o.stem); this.blocks = o.blocks.map(b => ({ c1: lay(b.c1), c2: lay(b.c2), sk: b.sk ? lay(b.sk) : null }));
      const h = o.head; this.head = lay({ cin: h.cin, cout: h.cout, k: 1, q: h.q, scale: h.scale, bias: h.bias }); this.dummy = st(new Float32Array(4));
    }
    _acq(floats, usage) { const size = Math.max(16, floats * 4), key = size + ":" + usage, l = this.pool.get(key); if (l && l.length) return l.pop(); const b = this.dev.createBuffer({ size, usage }); b._key = key; return b; }
    _rel(b) { const l = this.pool.get(b._key) || []; l.push(b); this.pool.set(b._key, l); }
    // imgs: array of Float32Array(4096) (ink = 1) -> [{index, p, top?}] as OCRJS.classify.  opt.logits = true also returns the raw logits in .logits (Float32Array [n, classes]).
    async classify(imgs, k) {
      const n = imgs.length; if (!n) return []; const out = [], parts = [], CH = 128; for (let s = 0; s < n; s += CH) { out.push(...await this._run(imgs.slice(s, s + CH), k)); parts.push(this.lastLogits); }
      if (parts.length > 1) { const all = new Float32Array(parts.reduce((a, b) => a + b.length, 0)); let o = 0; for (const q of parts) { all.set(q, o); o += q.length; } this.lastLogits = all; }
      return out;
    }
    async _run(imgs, k) {
      const dev = this.dev, B = imgs.length, ST = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, temps = [], enc = dev.createCommandEncoder();
      const arena = dev.createBuffer({ size: 256 * 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); let uOff = 0;
      const T = f => { const b = this._acq(f, ST); temps.push(b); return b; };
      const disp = (pipe, ents, uni, gx, gy) => { const off = uOff; uOff += 256; const u = new Uint32Array(16); uni.forEach((v, i) => u[i] = v); dev.queue.writeBuffer(arena, off, u);
        const entries = ents.map((b, i) => ({ binding: i, resource: { buffer: b } })); entries.push({ binding: ents.length, resource: { buffer: arena, offset: off, size: 64 } });
        const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }); const pass = enc.beginComputePass(); pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(gx, gy, 1); pass.end(); };
      const conv = (x, H, W, ly, relu, res) => { const L = ly.L, Ho = Math.floor((H + 2 * L.pad - L.k) / L.stride) + 1, Wo = Math.floor((W + 2 * L.pad - L.k) / L.stride) + 1, y = T(B * L.cout * Ho * Wo);
        disp(this.pl.conv, [x, ly.w, ly.b, res || this.dummy, y], [L.cin, L.cout, H, W, Ho, Wo, L.k, L.stride, L.pad, (relu ? 1 : 0) | (res ? 2 : 0), B, 0], Math.ceil(B * Ho * Wo / 64), Math.ceil(L.cout / 8)); return { y, H: Ho, W: Wo }; };
      const inp = this._acq(B * 4096, ST); temps.push(inp); const flat = new Float32Array(B * 4096); imgs.forEach((im, i) => flat.set(im, i * 4096)); dev.queue.writeBuffer(inp, 0, flat);
      let r = conv(inp, 64, 64, this.stem, true), x = r.y, H = r.H, W = r.W;
      for (const b of this.blocks) { const a = conv(x, H, W, b.c1, true), s = b.sk ? conv(x, H, W, b.sk, false).y : x; const c = conv(a.y, a.H, a.W, b.c2, true, s); x = c.y; H = c.H; W = c.W; }
      const h = this.head.L, feat = T(B * h.cin); disp(this.pl.gap, [x, feat], [B * h.cin, H * W, 0, 0], Math.ceil(B * h.cin / 64), 1);
      const lg = T(B * h.cout); disp(this.pl.lin, [feat, this.head.w, this.head.b, lg], [h.cin, h.cout, B, 0], Math.ceil(h.cout / 64), B);
      const rd = dev.createBuffer({ size: B * h.cout * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }); enc.copyBufferToBuffer(lg, 0, rd, 0, B * h.cout * 4); dev.queue.submit([enc.finish()]);
      await rd.mapAsync(GPUMapMode.READ); const L = new Float32Array(rd.getMappedRange().slice(0)); rd.unmap(); rd.destroy(); arena.destroy(); temps.forEach(t => this._rel(t));
      if (this.errors.length) throw new Error("WebGPU: " + this.errors[0]);
      this.lastLogits = L; const C = h.cout;
      return imgs.map((_, bi) => ClsGPU.post(L.subarray(bi * C, (bi + 1) * C), k));
    }
    static post(lg, k) {   // same semantics as OCRJS.classify
      const C = lg.length; let best = -1, bv = -Infinity; for (let c = 0; c < C; c++) if (lg[c] > bv) { bv = lg[c]; best = c; }
      let z = 0; for (let c = 0; c < C; c++) z += Math.exp(lg[c] - bv); const res = { index: best, p: 1 / z };
      if (k > 1) { const top = []; for (let c = 0; c < C; c++) { if (top.length < k || lg[c] > lg[top[top.length - 1]]) { let j = top.length; top.push(c); while (j > 0 && lg[top[j - 1]] < lg[c]) { top[j] = top[j - 1]; j--; } top[j] = c; if (top.length > k) top.pop(); } } res.top = top.map(c => ({ index: c, p: Math.exp(lg[c] - bv) / z })); }
      return res;
    }
  }
  root.ClsGPU = ClsGPU;
})(typeof window !== "undefined" ? window : self);
