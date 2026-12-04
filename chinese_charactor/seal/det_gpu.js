// The character detector (small U-Net, CenterNet style) on WebGPU.  v1: man.det.e1..e5, d4, d3, head (11 channels, H and W multiples of 16); v2 (man.det_v2): man.det.e[7], d6 d5 d4 d3, head (12 channels, multiples of 64).
// Same manifest/weights as ocr.js (int8 per output channel, BatchNorm folded).  Baseline WebGPU only (f32, no subgroups, no shared memory, workgroups <= 64 invocations, storage bindings <= 128 MB).
// conv3x3: every thread computes PX adjacent pixels x 8 output channels (weights re-packed [group][cin][tap][8] and read as vec4, each input value is reused for 8 channels and 3 taps).  Big images are cut into horizontal strips with a halo.
//   const det = await DetGPU.create(man, binArrayBuffer);  const o = await det.detect(x, H, W);   // x: Float32Array [H*W] (ink = 1) -> {out: Float32Array [C, H/4, W/4], H: H/4, W: W/4}
(function (root) {
  "use strict";
  const MAXB = 134217728;
  const convWGSL = (PX, WX, WY) => `
struct P { cin:u32, cout:u32, H:u32, W:u32, relu:u32, z0:u32, z1:u32, z2:u32 }
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> outb: array<f32>;
@group(0) @binding(4) var<uniform> p: P;
@compute @workgroup_size(${WX}, ${WY})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) li: vec3<u32>) {
  let W = p.W; let H = p.H; let ox0 = (wg.x * ${WX}u + li.x) * ${PX}u; let oy = wg.y * ${WY}u + li.y;
  if (oy >= H || ox0 >= W) { return; }
  let cog = wg.z; let co0 = cog * 8u; let HW = H * W;
  let b0 = vec4<f32>(bias[co0], bias[co0 + 1u], bias[co0 + 2u], bias[co0 + 3u]); let b1 = vec4<f32>(bias[co0 + 4u], bias[co0 + 5u], bias[co0 + 6u], bias[co0 + 7u]);
  var acc: array<vec4<f32>, ${2 * PX}>;
  for (var q = 0u; q < ${PX}u; q++) { acc[2u * q] = b0; acc[2u * q + 1u] = b1; }
  for (var ci = 0u; ci < p.cin; ci++) {
    let ib = ci * HW; let wb = (cog * p.cin + ci) * 18u;
    for (var ky = 0u; ky < 3u; ky++) {
      let iy = i32(oy) + i32(ky) - 1; if (iy < 0 || iy >= i32(H)) { continue; }
      let rb = ib + u32(iy) * W;
      var r: array<f32, ${PX + 2}>;
      for (var j = 0u; j < ${PX + 2}u; j++) { let ix = i32(ox0) + i32(j) - 1; if (ix >= 0 && ix < i32(W)) { r[j] = xin[rb + u32(ix)]; } else { r[j] = 0.0; } }
      for (var kx = 0u; kx < 3u; kx++) {
        let wi = wb + (ky * 3u + kx) * 2u; let w0 = wt[wi]; let w1 = wt[wi + 1u];
        for (var q = 0u; q < ${PX}u; q++) { let v = r[q + kx]; acc[2u * q] += v * w0; acc[2u * q + 1u] += v * w1; }
      }
    }
  }
  for (var q = 0u; q < ${PX}u; q++) {
    let ox = ox0 + q; if (ox >= W) { break; }
    let o = oy * W + ox; let a0 = acc[2u * q]; let a1 = acc[2u * q + 1u]; var v8 = array<f32, 8>(a0.x, a0.y, a0.z, a0.w, a1.x, a1.y, a1.z, a1.w);
    for (var j = 0u; j < 8u; j++) { var v = v8[j]; if (p.relu != 0u) { v = max(v, 0.0); } outb[(co0 + j) * HW + o] = v; }
  }
}`;
  const CONV1 = `
struct P { cin:u32, cout:u32, H:u32, W:u32, z0:u32, z1:u32, z2:u32, z3:u32 }
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read> wt: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> outb: array<f32>;
@group(0) @binding(4) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let HW = p.H * p.W; let pix = g.x; if (pix >= HW) { return; }
  var acc: array<f32, 16>; for (var j = 0u; j < p.cout; j++) { acc[j] = bias[j]; }
  for (var ci = 0u; ci < p.cin; ci++) { let v = xin[ci * HW + pix]; for (var j = 0u; j < p.cout; j++) { acc[j] += v * wt[j * p.cin + ci]; } }
  for (var j = 0u; j < p.cout; j++) { outb[j * HW + pix] = acc[j]; }
}`;
  const POOL = `
struct P { C:u32, H:u32, W:u32, gstride:u32 }
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read_write> outb: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let Ho = p.H / 2u; let Wo = p.W / 2u; let i = g.y * p.gstride + g.x; if (i >= p.C * Ho * Wo) { return; }
  let c = i / (Ho * Wo); let r = i % (Ho * Wo); let y = r / Wo; let x = r % Wo; let b = c * p.H * p.W + 2u * y * p.W + 2u * x;
  outb[i] = max(max(xin[b], xin[b + 1u]), max(xin[b + p.W], xin[b + p.W + 1u]));
}`;
  const UP = `
struct P { C:u32, H:u32, W:u32, Ho:u32, Wo:u32, gstride:u32, z0:u32, z1:u32 }
@group(0) @binding(0) var<storage, read> xin: array<f32>;
@group(0) @binding(1) var<storage, read_write> outb: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.y * p.gstride + g.x; if (i >= p.C * p.Ho * p.Wo) { return; }
  let c = i / (p.Ho * p.Wo); let r = i % (p.Ho * p.Wo); let yo = r / p.Wo; let xo = r % p.Wo;
  let sy = f32(p.H) / f32(p.Ho); let sx = f32(p.W) / f32(p.Wo);
  let fy = max(0.0, (f32(yo) + 0.5) * sy - 0.5); let fx = max(0.0, (f32(xo) + 0.5) * sx - 0.5);
  let y0 = min(u32(floor(fy)), p.H - 1u); let x0 = min(u32(floor(fx)), p.W - 1u); let y1 = min(y0 + 1u, p.H - 1u); let x1 = min(x0 + 1u, p.W - 1u);
  let wy = fy - f32(y0); let wx = fx - f32(x0); let b = c * p.H * p.W;
  outb[i] = (xin[b + y0 * p.W + x0] * (1.0 - wx) + xin[b + y0 * p.W + x1] * wx) * (1.0 - wy) + (xin[b + y1 * p.W + x0] * (1.0 - wx) + xin[b + y1 * p.W + x1] * wx) * wy;
}`;
  function deq(buf, L) {   // int8 per output channel -> float32 [cout, per]
    const per = L.cin * (L.k || 1) * (L.k || 1), n = L.cout * per, q = new Int8Array(buf, L.q, n), s = new Float32Array(buf.slice(L.scale, L.scale + 4 * L.cout)), w = new Float32Array(n);
    for (let c = 0; c < L.cout; c++) for (let j = 0; j < per; j++) w[c * per + j] = q[c * per + j] * s[c];
    return w;
  }
  class DetGPU {
    static async create(man, buf) {
      if (typeof navigator === "undefined" || !navigator.gpu) throw new Error("no WebGPU"); const ad = await navigator.gpu.requestAdapter(); if (!ad) throw new Error("no GPU adapter");
      const dev = await ad.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: Math.min(ad.limits.maxStorageBufferBindingSize, MAXB) } });
      return new DetGPU(dev, man, buf);
    }
    constructor(dev, man, buf) {
      this.dev = dev; this.errors = []; this.pool = new Map(); this.v2 = !!man.det_v2; this.maxPx = 1000000;   // pixels (incl. halo) per pass: first-layer activations are 24 ch x 4 B = 96 B / px
      dev.addEventListener("uncapturederror", e => { this.errors.push(e.error.message); console.error("WebGPU:", e.error.message); }); dev.lost.then(i => { this.lost = true; this.errors.push("device lost: " + i.message); });
      const mk = code => dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } });
      this.pl = { c4: mk(convWGSL(4, 16, 4)), c1: mk(convWGSL(1, 8, 8)), conv1: mk(CONV1), pool: mk(POOL), up: mk(UP) }; this.tile = { c4: [64, 4], c1: [8, 8] };
      const st = a => { const b = dev.createBuffer({ size: Math.max(16, (a.byteLength + 15) & ~15), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(b, 0, a); return b; };
      const bi = L => new Float32Array(buf.slice(L.bias, L.bias + 4 * L.cout));
      const lay3 = L => { if (L.k !== 3 || L.cout % 8) throw new Error("unsupported layer"); const w = deq(buf, L), G = L.cout / 8, w2 = new Float32Array(L.cout * L.cin * 9);   // [cout, cin, 9] -> [group][cin][tap][8]
        for (let g = 0; g < G; g++) for (let ci = 0; ci < L.cin; ci++) for (let t = 0; t < 9; t++) for (let j = 0; j < 8; j++) w2[((g * L.cin + ci) * 9 + t) * 8 + j] = w[((g * 8 + j) * L.cin + ci) * 9 + t]; return { L, w: st(w2), b: st(bi(L)) }; };
      const blk = Ls => Ls.map(lay3), d = man.det;
      if (this.v2) { this.enc = d.e.map(blk); this.dec = ["d6", "d5", "d4", "d3"].map(n => blk(d[n])); this.C = man.det_channels || 12; } else { this.enc = ["e1", "e2", "e3", "e4", "e5"].map(n => blk(d[n])); this.dec = ["d4", "d3"].map(n => blk(d[n])); this.C = 11; }
      this.head1 = lay3(d.head[0]); const h = d.head[1]; if (h.k !== 1 || h.cout > 16) throw new Error("unsupported head"); this.head2 = { L: h, w: st(deq(buf, h)), b: st(bi(h)) }; this.C = h.cout; this.unit = this.v2 ? 64 : 16; this.halo = this.v2 ? 192 : 64;
    }
    _acq(floats) { const bytes = Math.max(16, (floats * 4 + 255) & ~255), n = bytes < 65536 ? bytes : (() => { const s = 1 << (Math.floor(Math.log2(bytes)) - 2); return Math.ceil(bytes / s) * s; })(), l = this.pool.get(n); if (l && l.length) return l.pop();
      const b = this.dev.createBuffer({ size: n, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }); b._key = n; return b; }
    _rel(b) { if (!b._key) return; const l = this.pool.get(b._key) || []; l.push(b); this.pool.set(b._key, l); }
    plan(H, W) {   // strips [{a, b}] core rows [a, b); one strip when the whole picture fits the per-pass pixel budget
      const U = this.unit, HL = this.halo; if (H * W <= this.maxPx) return [{ a: 0, b: H }];
      const rowsMax = Math.floor(this.maxPx / W / U) * U, core = rowsMax - 2 * HL; if (core < U) throw new Error("picture too wide for strips"); const out = [], n = Math.ceil(H / core), per = Math.ceil(H / U / n) * U;
      for (let a = 0; a < H; a += per) out.push({ a, b: Math.min(H, a + per) }); return out;
    }
    async detect(x, H, W) {   // -> {out: Float32Array [C, H/4, W/4], H: H/4, W: W/4} like OCRJS.detect / detect2
      const U = this.unit; if (H % U || W % U) throw new Error(`H and W must be multiples of ${U}`); if (this.lost) throw new Error("WebGPU device lost");
      const dev = this.dev, C = this.C, H4 = H / 4, W4 = W / 4, plan = this.plan(H, W), arenaN = 400 * plan.length + 64, arena = dev.createBuffer({ size: 256 * arenaN, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), udata = new Uint32Array(64 * arenaN); let uN = 0;
      const enc = dev.createCommandEncoder(), ST = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const xin = dev.createBuffer({ size: Math.max(16, (H * W * 4 + 255) & ~255), usage: ST }); dev.queue.writeBuffer(xin, 0, x.buffer, x.byteOffset, H * W * 4);
      const disp = (pipe, ents, uni, gx, gy, gz) => { if (uN >= arenaN) throw new Error("uniform arena full"); const off = uN * 256; udata.set(uni, uN * 64); uN++;
        const entries = ents.map((b, i) => { const buf = Array.isArray(b) ? b[0] : b, o = Array.isArray(b) ? b[1] : 0, sz = Array.isArray(b) ? b[2] : Math.min(buf.size, MAXB); return { binding: i, resource: { buffer: buf, offset: o, size: sz } }; }); entries.push({ binding: ents.length, resource: { buffer: arena, offset: off, size: 32 } });
        const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }); const pass = enc.beginComputePass(); pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(gx, gy, gz); pass.end(); };
      const d1 = (n) => { const wg = Math.ceil(n / 64), gx = Math.min(wg, 32768), gy = Math.ceil(wg / gx); return [gx, gy, gx * 64]; };
      const conv3 = (xb, ly, H, W, relu) => { const L = ly.L, y = this._acq(L.cout * H * W), big = W >= 96, pipe = big ? this.pl.c4 : this.pl.c1, [tx, ty] = big ? this.tile.c4 : this.tile.c1;
        disp(pipe, [xb, ly.w, ly.b, y], [L.cin, L.cout, H, W, relu ? 1 : 0, 0, 0, 0], Math.ceil(W / tx), Math.ceil(H / ty), L.cout / 8); return y; };
      const block = (xb, Ls, H, W) => { const a = conv3(xb, Ls[0], H, W, true), b = conv3(a, Ls[1], H, W, true); this._rel(a); return b; };
      const pool = (xb, C, H, W) => { const y = this._acq(C * (H / 2) * (W / 2)), [gx, gy, gs] = d1(C * (H / 2) * (W / 2)); disp(this.pl.pool, [xb, y], [C, H, W, gs, 0, 0, 0, 0], gx, gy, 1); return y; };
      const hold = [];
      const strip = (a, b, final) => {   // detector on core rows [a, b) with halo; writes the core output rows into `final` ([C, H4, W4])
        const a0 = Math.max(0, a - this.halo), b0 = Math.min(H, b + this.halo), h = b0 - a0, full = a === 0 && b === H, nE = this.enc.length, nD = this.dec.length, keepFrom = nE - 1 - nD;
        const f = []; let cur = block([xin, a0 * W * 4, h * W * 4], this.enc[0], h, W); const chans = i => this.enc[i][1].L.cout; f.push(cur);
        for (let i = 1; i < nE; i++) { const hh = h >> i, ww = W >> i, p = pool(f[i - 1], chans(i - 1), h >> (i - 1), W >> (i - 1)); if (i - 1 < keepFrom) { this._rel(f[i - 1]); f[i - 1] = null; } cur = block(p, this.enc[i], hh, ww); this._rel(p); f.push(cur); }
        let y = f[nE - 1], ch = chans(nE - 1); f[nE - 1] = null;
        for (let k = 0; k < nD; k++) { const si = nE - 2 - k, s = f[si], hs = h >> si, ws = W >> si, hy = h >> (si + 1), wy = W >> (si + 1), cs = chans(si), cat = this._acq((ch + cs) * hs * ws), [gx, gy, gs] = d1(ch * hs * ws);
          disp(this.pl.up, [y, cat], [ch, hy, wy, hs, ws, gs, 0, 0], gx, gy, 1); enc.copyBufferToBuffer(s, 0, cat, ch * hs * ws * 4, cs * hs * ws * 4); this._rel(y); this._rel(s); f[si] = null;
          y = block(cat, this.dec[k], hs, ws); this._rel(cat); ch = this.dec[k][1].L.cout; }
        const h4 = h / 4, w4 = W / 4, t = conv3(y, this.head1, h4, w4, true); this._rel(y); const hb = this.head2, o = this._acq(C * h4 * w4);
        disp(this.pl.conv1, [t, hb.w, hb.b, o], [hb.L.cin, C, h4, w4, 0, 0, 0, 0], Math.ceil(h4 * w4 / 64), 1, 1); this._rel(t);
        if (full) { enc.copyBufferToBuffer(o, 0, final, 0, C * H4 * W4 * 4); } else { const ro = (a - a0) / 4, rc = (b - a) / 4, r0 = a / 4; for (let c = 0; c < C; c++) enc.copyBufferToBuffer(o, (c * h4 * w4 + ro * w4) * 4, final, (c * H4 * W4 + r0 * W4) * 4, rc * w4 * 4); }
        this._rel(o);
      };
      const finalB = dev.createBuffer({ size: C * H4 * W4 * 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }), rd = dev.createBuffer({ size: C * H4 * W4 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      try {
        for (const s of plan) strip(s.a, s.b, finalB);
        enc.copyBufferToBuffer(finalB, 0, rd, 0, C * H4 * W4 * 4); dev.queue.writeBuffer(arena, 0, udata.buffer, 0, uN * 256); dev.queue.submit([enc.finish()]);
        await rd.mapAsync(GPUMapMode.READ); const out = new Float32Array(rd.getMappedRange().slice(0)); rd.unmap();
        if (this.errors.length) throw new Error("WebGPU: " + this.errors[0]); this.lastStrips = plan.length; return { out, H: H4, W: W4 };
      } finally { rd.destroy(); finalB.destroy(); arena.destroy(); xin.destroy(); }
    }
  }
  root.DetGPU = DetGPU;
})(typeof window !== "undefined" ? window : self);
