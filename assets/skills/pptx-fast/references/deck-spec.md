# deck_spec.json / img_spec.json 字段参考（构建器 deckkit.py 的完整契约）

## deck_spec.json 顶层

```json
{
  "out": "输出文件名.pptx",
  "theme": "news",
  "masthead": "今日头版 · 2026.12.04",
  "edition": true,
  "fonts": { "title": "Noto Serif CJK SC", "body": "Noto Sans CJK SC" },
  "slides": [ ... ]
}
```

| 字段 | 说明 |
|---|---|
| `out` | 输出 pptx 文件名（必填） |
| `theme` | `warm`（暖奶油，默认）/ `cool`（企业蓝灰）/ `mono`（黑白灰）/ `news`（报纸：纸白+油墨黑+编辑部红，标题衬线） |
| `masthead` | 可选。设置后所有内容页顶部出现跑题 + 细线（报刊/系列感，内容整体下移） |
| `edition` | 可选，默认 false。true 时页码显示为「第 NN 版」 |
| `fonts` | 可选覆盖。`title` 用于标题/大数字，`body` 用于正文；字体不存在自动回退 Noto Sans CJK SC |

### 所有内容页通用字段

| 字段 | 用途 | 位置 |
|---|---|---|
| `kicker` | 题花/章节名，如「第一章 · 国内要闻」 | 标题下方，主题色小字 |
| `source` | 来源/口径，如「来源：新华财经 · 财联社」 | 页脚左下，10pt |
| `note` | 注脚/澄清/补充说明（**不带 emoji**） | 页底，12pt 灰 |

## 版式（layout）与字段

| layout | 字段 | 约束 / 用法 |
|---|---|---|
| `cover` | `kicker` 刊头小字；`title`；`subtitle`；`lead` 导语段；`briefs:[{title,text}]` ≤4 栏要点栏；`image` 可选（给了则右半幅图、文字左置）；`footer`；`source` | 有对题实图就写 `image`；没有就用纯文字封面（kicker/lead/briefs 本身就是设计元素），**不要用随机图凑**。briefs.text ≤40 字 |
| `toc` | `title`；`kicker`；`items:[{num,title,pages?,desc}]` ≤6，两列 | `pages` 缺省按 section 页位置自动计算（P起始—P结束）；items 顺序 = section 顺序 |
| `section` | `num`；`title`；`subtitle`；`summary:[...]` ≤3 条本章要点 | 章节页（深底反白） |
| `bullets` | `title`；`bullets` ≤8（每条 ≤40 字，超长自动缩字号）；`image`+`image_caption` 可选（右置图） | 最通用；条数 ≤5 用 20pt，6~7 条 17pt，8 条 15pt |
| `columns` | `title`；`columns` ≤2，每栏 `{headline 大数字/短语, sub 说明, image?+image_caption?, bullets ≤6}` | 密集信息页：左大数字 + 右解释，或左右对比。**带图栏 bullets ≤4**，bullet ≤45 字 |
| `brief_grid` | `title`；`items` ≤4 `{num,title,text}` | 编号要点卡 2×2；text ≤90 字 |
| `photo_grid` | `title`；`photos` ≤3 `[{id,caption}]` | 实体图位（必须有实图，否则别用这版式） |
| `numbers` | `title`；`cards` ≤5 `{value,label}`；`note` 补充口径 | 大数字卡（自绘，离线）；value ≤8 字符，label ≤20 字 |
| `bar_chart` | `title`；`data` ≤8 `[{label,value}]`；`unit` | 横向条形图（自绘，离线）；label ≤6 字 |
| `timeline` | `title`；`steps` ≤7 `[{time,label}]`；`note` | 时间轴（自绘，离线）；步数越多每步 label 越短（4 步 ≤32 字，7 步 ≤24 字） |
| `table` | `title`；`headers`；`rows` ≤9 行 | 表头深底白字；单元格 ≤12 字 |
| `quote` | `text`；`author`；`kicker` | 引言页 |
| `closing` | `title`；`subtitle`；`note`（数据截止/来源说明）；`credit` | 封底（深底） |

## img_spec.json

```json
{ "outDir": "img", "budgetSec": 150, "images": [
  { "id": "cover", "file": "/abs/path/user-provided.jpg" },
  { "id": "p8a",  "url": "https://…/logo.png" },                 // 浏览器搜图取到的原图直链
  { "id": "p3",   "breed": "柴犬" },
  { "id": "divider", "generic": true, "w": 1280, "h": 720 },
  { "id": "p15",  "strategy": "skip", "reason": "换了2轮检索词仍无对题图" }
]}
```

| 写法 | 来源 | 适用 |
|---|---|---|
| `file` | 本地文件（用户提供 / 本地素材库 / 图片生成工具产物） | 决策链第 1、3 级 |
| `url` | 直链（浏览器搜图结果 / 用户给的链接） | 决策链第 2 级（主路径） |
| `breed` | dog.ceo 品种图，中文别名直接写 | 狗主题 |
| `generic` | picsum 随机装饰图（**无主题语义**） | 仅纯装饰位 |
| `strategy:"skip"` + `reason` | 不联网，构建时自绘几何面板补位 | 决策链末级（浏览器不可用 / 搜不到对题图） |

- `id` 与 deck_spec 里的 `image` / `photos[].id` / `columns[].image` 对应。
- 失败 / 超预算 / 跳过的槽位 `ok=false`，构建时自动补位，**不阻塞出片**；脚本结束会打印跳过清单，交付时要转述。
- 单个直链下载失败不要现场换源重试：接受补位，或在 QA 轮换一个候选直链重跑 fetch + build。

## 浏览器搜图（阶段 E 主路径）

OpenClaw 自带浏览器，两次调用取回所有图槽的候选：

1. **导航**到 `https://cn.bing.com/images`
2. **evaluate** 下面的脚本，把 `queries` 换成各图槽的检索词（一个图槽一个词：**实体全称 + 用途/场景**，如 `"MiniMax logo"`、`"人形机器人 发布会"`）

```js
async () => {
  const queries = ["MiniMax logo", "人形机器人 发布会"];
  const out = {};
  for (const q of queries) {
    const r = await fetch(`/images/async?q=${encodeURIComponent(q)}&first=0&count=10&mmasync=1`);
    const doc = new DOMParser().parseFromString(await r.text(), "text/html");
    out[q] = [...doc.querySelectorAll("a.iusc")].map((a) => {
      try { const m = JSON.parse(a.getAttribute("m")); return `${m.t} | ${m.purl} | ${m.murl}`; } catch { return ""; }
    }).filter(Boolean).slice(0, 8);
  }
  return out; // 每条 = 标题 | 来源页 | 原图直链
}
```

3. **挑候选**（主模型看不了图，只能靠标题和来源页判断）：
   - 标题、来源页要对得上实体；明显无关的域名直接排除
   - `murl` 以 `.jpg` / `.png` / `.webp` 结尾的优先；官方域名、权威媒体 CDN 优先
   - **排除图库站**（nipic / 699pic / 昵图 / 摄图 / 千库 / 觅知等素材站）：带水印，正式场合不能用
   - 每个图槽选 1 条写进 img_spec 的 `url`；没有对题候选就换一次检索词，仍没有才 skip

**注意**：脚本必须在浏览器页面里执行。用 exec + curl 直接请求同一接口会被必应投毒——返回的候选和检索词毫无关系（搜「央行大楼」给你一堆鸡的图）。

实测（真浏览器）：8 个检索词 → 8/8 对题、8/8 下载成功，约 6 秒。

## 写 spec 的顺序建议（阶段 D → F）

1. 先写 `slides` 骨架：每页只填 `layout` + `title`（标题就是这页的核心信息）
2. 检查：数据型页面（numbers/bar_chart/timeline/table/columns/brief_grid）是否 ≥ 一半；章节是否均衡
3. 再逐页填内容；最后统一填 `source` / `note`
4. 对照上方约束表截断超长字段（构建器会截断，但主动控制效果更好）
