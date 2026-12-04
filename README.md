# 多个小工具
- 《说文解字》检索: chinese_charactor/shuowenjiezi_search.html
- 查异体字：回字的多种写法 chinese_charactor/fanyiti.htm
- 汉字笔画检索 chinese_charactor/bihua.html
- 找字：根据拼音与笔顺找字 chinese_charactor/py_bh_find.html
- 成语检索、成语接龙 chengyu_search.html
- 五子棋（CNN 模仿 Rapfi + MCTS，纯浏览器推理，手机可玩）: demo/games/gomoku/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/gomoku/index.html)
- 俄罗斯方块（AI 自动玩 / 自己玩，盘面上方是 AI 对每个旋转角度、每个平移位置的评分曲线）: demo/games/tetris/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/tetris/index.html)
- 1024 / 2048（V 网络 + expectimax 搜索，纯浏览器 float16 推理，CNN 和 MLP 各一个（各约 270 KB），手机可玩；AI 自动玩 / 单步 / 自己玩，右侧面板显示网络对四个方向的预期得分，自动玩时先亮箭头标出 AI 接下来要走的方向，可选搜索深度 1–3）: demo/games/1024/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/1024/index.html)
- 象棋（CNN 模仿 Pikafish + MCTS，纯浏览器 int8 推理，四种策略头可选（每种 4–7 MB，选到才下载），手机可玩；热力图/调试模式可看模型认为哪些着法、每颗子的落点分布）: demo/games/xiangqi/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/xiangqi/index.html)
- 黑白棋（Edax 标注的小 CNN + 剪枝搜索，纯浏览器 int8 推理，每个模型不到 1 MB，手机可玩；可选两种模型、纯 CNN / 加规则 / 搜索三档，可看网络认为的好走法，可让子）: demo/games/othello/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/othello/index.html)
- 魔方 3x3（小模型 + beam search，纯浏览器推理，手机可玩）: demo/games/rubiks_cube/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/rubiks_cube/index.html)
- 魔方还原（手机拍 6 张实物魔方 → 浏览器里读色、还原出整个魔方 → 用上面的小模型求解，3D 魔方 + 箭头一步步指导你还原；纯网页，无服务端）: demo/games/rubiks_cube/scan/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/games/rubiks_cube/scan/index.html)
- 写诗 / 写词（7M 字符级 GPT 从零训练，诗经 GRPO 调过；纯浏览器 int8 推理，诗、词各约 7 MB，用到才下载；生成后按平水韵 / 词林正韵逐字校验平仄、押韵、字数，词还和标杆词逐句对照；主题可下拉选组合）: demo/poem_gen/index.html [online](https://superzhangmch.github.io/tiny_tools/demo/poem_gen/index.html)
- 物理模拟（只给最底层定律，让公式自己涌现）: demo/physics/windtunnel.html / demo/physics/idealgas.html / demo/physics/idealgas_kelvin.html / demo/physics/blackbody.html / demo/physics/catenary.html / demo/physics/catenary_compare.html / demo/physics/cloth3d.html / demo/physics/solarsystem.html / demo/physics/fermat_light.html
  

### 物理模拟：从最基本的物理定律出发，让宏观公式自己涌现
思路都一样——代码里只写最底层的微观规则，宏观定律（气体状态方程、麦克斯韦分布、普朗克谱、悬链线 cosh 等）不是硬编码的，而是模拟跑出来后**测量/涌现**出来的。均为单文件、浏览器直接打开。

- **手绘风洞 demo/physics/windtunnel.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/windtunnel.html)
  - 格子玻尔兹曼（LBM, D2Q9）流体求解器。鼠标拖动画出任意障碍，绕流、卡门涡街、翼型升力都从"障碍边界反弹"这一条规则里涌现。
- **理想气体 demo/physics/idealgas.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/idealgas.html)
  - 分子动力学：只有弹性碰撞。温度、压强、`PV=NkT`、麦克斯韦速率分布全是测出来的；含 P–V 图（绝热 vs 等温）与冷热壁热传导。
- **理想气体·真实单位 demo/physics/idealgas_kelvin.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/idealgas_kelvin.html)
  - 同上但整个模拟跑在 SI 单位下：温度是真开尔文、动能是真焦耳、速度是真 m/s。可换气体（He/N₂/Ar/Xe 看质量对速度的影响）、设目标温度、压缩生热。
- **黑体辐射 demo/physics/blackbody.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/blackbody.html)
  - 空腔驻波模式 + 热库，Metropolis 蒙特卡洛。切"经典"看**紫外灾难**，切"量子（能量成块 hν）"看**普朗克谱**涌现；含维恩位移、斯特藩-玻尔兹曼。物理自检见 bb_check.js。
- **悬链线 demo/physics/catenary.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/catenary.html)
  - 纯牛顿绳子（Verlet + 张力约束）。绳子晃动静止后自动落在解析 cosh 曲线（ground truth）上，误差 <1px。可拖端点、扰动。
- **悬链线·两种做法对比 demo/physics/catenary_compare.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/catenary_compare.html)
  - 同一条绳并排跑：几何约束（PBD，不算力）vs 真·受力分析（每段弹簧张力 ΣF=ma）。两者都落到同一条 cosh 上，验证刚性极限下等价；真受力版实时画出张力分布。可鼠标提任意点扰动。
- **布料垂坠 demo/physics/cloth3d.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/cloth3d.html)
  - 绳子升到二维的 3D 质点弹簧网格（PBD，结构/抗剪/抗弯三种边）。场景：两角/四角悬挂、搭在横杆、落在球上、提起一点。可旋转视角、开风。
- **太阳系 demo/physics/solarsystem.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/solarsystem.html)
  - N 体引力（纯牛顿 F=Gm₁m₂/r²，辛积分能量守恒）。点选行星拖箭头改速度、滑块改质量，看系统从规则轨道演化到混沌/甩飞。
- **费马最短时间 / 最小作用量 demo/physics/fermat_light.html** [online](https://superzhangmch.github.io/tiny_tools/demo/physics/fermat_light.html)
  - 光尝试所有路径，用时最短那条自动满足斯涅尔定律；相位箭头（费曼路径积分）揭示为何只有最短路径邻域相长叠加。波长旋钮展示经典↔波动（ℏ→0 极限）。
- **学习笔记：理想气体 & 统计力学** [理想气体_统计力学_学习笔记.md](理想气体_统计力学_学习笔记.md)
  - 从 idealgas 模拟追问出来的一篇笔记：温度=平均动能、k_B、能量均分、PV=NkT、玻尔兹曼/麦克斯韦分布怎么来的、平衡态怎么衡量、统计力学 vs 热力学。

### 《说文解字》检索: chinese_charactor/shuowenjiezi_search.html
- [online](https://superzhangmch.github.io/tiny_tools/chinese_charactor/shuowenjiezi_search.html)
- 或下载后浏览器直接使用。不过需要把北师大篆体字体弄好。
![image](https://github.com/user-attachments/assets/92c5f195-e6a1-4e7a-bab1-ae5abce5af14)

### 查异体、繁体：回字的多种写法 chinese_charactor/fanyiti.htm
- [online](https://superzhangmch.github.io/tiny_tools/chinese_charactor/fanyiti.htm) 或下载后浏览器直接打开使用。
![image](https://github.com/user-attachments/assets/933fcf78-fe07-4fda-a43f-729fb142845a)

### 汉字笔画检索 chinese_charactor/bihua.html
- [online](https://superzhangmch.github.io/tiny_tools/chinese_charactor/bihua.html) 或下载后浏览器直接打开使用。
- 笔画"横竖撇捺折"对应 12345
- 支持通配符：`?`代表任意一个笔画，`*`代表0到任意多个笔画。把一部分括号括起来后，其后的 `\1` 可以表示匹配括号内的。
  - 举例：品字形：`(*)\1\1\1`。叕字形：`(*)\1\1\1`。左边是“亻”，右边是品字形：`32(*)\1\1`
  ![image](https://github.com/user-attachments/assets/eacff951-f20f-4ac5-9e7e-2f4f8b51ebaf)

### 成语检索、成语接龙 chengyu_search.html
- [online](https://superzhangmch.github.io/tiny_tools/chengyu_search.html) 或下载后浏览器直接打开使用。

### 找字：知道大概发音与大概字形找字 chinese_charactor/py_bh_find.html
- 一个字，想不起来怎么写了，读音拿不准，字形拿不准。那么就用拼音的一部分与字形笔顺的一部分，来找字。 [online](https://superzhangmch.github.io/tiny_tools/chinese_charactor/py_bh_find.html)
- 比如图中找一个字：字形里有个者字，读音拼音以o或e结尾
  
  ![image](https://github.com/user-attachments/assets/2a77a3bb-86eb-4078-801f-b1a54dcd1485)

