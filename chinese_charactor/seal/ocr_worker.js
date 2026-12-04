importScripts("ocr.js");
let man = null, initArgs = null;   // the CPU copy of the model is only unpacked (int8 -> float32, ~40 MB) when something really needs it
const need = () => { if (!man && initArgs && initArgs.manText) man = OCRJS.build(JSON.parse(initArgs.manText), initArgs.buf); return man; };
onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "peek") { postMessage({ type: "peek", id: m.id, built: !!man }); return; }      // test hook: has this worker unpacked the model?
    if (m.type !== "init" && m.type !== "thinimgs") need();      // thinning needs no model at all
    if (m.type === "init") { initArgs = m; if (!m.manText) man = await OCRJS.load(m.man, m.bin); postMessage({ type: "ready" }); }
    else if (m.type === "det") { const part = OCRJS.detectStrip(man, m.x, m.pw, m.ph, m.a, m.b); postMessage({ type: "det", id: m.id, part }, [part.buffer]); }
    else if (m.type === "cls64") { postMessage({ type: "cls64", id: m.id, res: OCRJS.classify(man, m.img, m.k || 5) }); }
    else if (m.type === "thinimgs") { postMessage({ type: "thinimgs", id: m.id, res: m.quads.map(q => OCRJS.thinCrop(m.bin, m.W, m.H, q)) }); }
    else if (m.type === "clsimgs") { postMessage({ type: "clsimgs", id: m.id, res: OCRJS.classifyImgs(man, m.imgs, m.k) }); }
    else if (m.type === "clsthin") { postMessage({ type: "clsthin", id: m.id, res: OCRJS.classifyThin(man, m.bin, m.W, m.H, m.quads, m.k) }); }
    else if (m.type === "cls") { const res = OCRJS.classifyQuads(man, m.small, m.w, m.h, m.quads, m.k); postMessage({ type: "cls", id: m.id, res }); }
  } catch (err) { postMessage({ type: "error", msg: String(err && err.stack || err) }); }
};
