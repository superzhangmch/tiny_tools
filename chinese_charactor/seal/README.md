# 小篆 OCR（纯浏览器）

拍照 / 选图 → 框选区域 → 检测每个字 → 识别（每个字给 top-5，旁边画出候选字的小篆字形，top1 用蓝圈圈出）。另有"手写一个字 / 查篆体写法"：手写（可勾选 online 模式，按笔画序列识别）、输入汉字查它的小篆写法（含简繁、异体）。全部在浏览器里跑，没有服务端；**打开页面时什么模型都不下载**，各部分按需加载（状态栏会显示下载进度）：点“拍照 / 选图”（或识别）时才下 OCR 模型（2.5 MB）；第一次要画字形时（出结果、手写、查篆体写法）才下字形文件（2.3 MB）；勾选“online 模式”才下 online 模型（1.4 MB），它不需要 OCR 模型；推荐 HTTPS（或 localhost）下打开，这样 WebGPU 和相机可用，没有 WebGPU 时退回 CPU（慢很多）。

| 文件 | 内容 |
|---|---|
| `index.html`、`ocr.js`、`ocr_worker.js` | 页面、预处理 / 解码 / CPU 退路 |
| `det_gpu.js`、`cls_gpu.js`、`seq_gpu.js` | WebGPU 版检测器、识别器、online（笔画序列）识别器 |
| `checkpoint/seal_ocr_small.{json,bin}`（2.5 MB） | **小检测器**（1.16M 参数的 U-Net，字大小 24–140 像素）+ **小图像识别器**（1.24M 参数，int8，11,465 类） |
| `checkpoint/xiaozhuan_seq_small.{json,bin}`（1.4 MB） | **小 online 识别器**（ConvTfNet d=48，1.26M 参数，int8），勾选"online 模式"才下载 |
| `checkpoint/seal_glyphs.bin`、`seal_aliases.json` | 候选字形（笔画折线）与"查篆体写法"用的简繁 / 异体对照 |

模型的权重是 int8（每个输出通道一个缩放系数，BN 已合并进卷积），加载时还原成 fp32 计算。训练、评测、量化实验和更多说明见 [my-tiny-models/online_handwriting/small_seal](https://github.com/superzhangmch/my-tiny-models/tree/main/online_handwriting/small_seal)。数字（都是合成数据上的上限，真实照片差很多）：图像识别器 val top1 99.47%，online 识别器 98.71%，检测器合成召回率 99.87%。

这个版本去掉了 flow 细线化、大模型和各种调试选项，默认用骨架细化（不需要模型）；排版（竖排 / 横排）、字大小、边距等折叠在"高级选项"里。
