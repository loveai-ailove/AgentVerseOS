#!/usr/bin/env node
/**
 * pptx-fast 批量抓图（spec 驱动，零依赖，一次跑完）。
 *
 * 用法：node fetch_images.mjs img_spec.json
 * spec：{ "outDir": "img", "budgetSec": 150, "images": [
 *   { "id": "cover", "breed": "柴犬", "w": 1280, "h": 720 },   // dog.ceo 品种图（中英文别名均可）
 *   { "id": "p4a",  "url": "https://…/x.jpg" },                // 原图直链（浏览器搜图结果 / 用户给的链接）
 *   { "id": "p9",   "file": "/abs/path/to/local.png" },        // 本地素材（用户提供 / 本地素材库 / 图片生成工具产物）
 *   { "id": "bg",   "generic": true, "w": 1280, "h": 720 },    // 通用装饰图（picsum，无主题语义）
 *   { "id": "logo", "strategy": "skip", "reason": "换了2轮检索词仍无对题图" } // 显式跳过，不联网
 * ]}
 * 输出：outDir/<id>.jpg + outDir/manifest.json（每槽位 ok/file/source；失败或跳过的槽位 ok=false，
 *       构建器会自动改用自绘图形，绝不阻塞出片）。结束时会打印跳过清单，交付时须向用户说明。
 *
 * 内置图源 registry —— 禁止在技能流程里现场猜端点/手写 curl 循环：
 *   dog.ceo  品种全量列表 GET /api/breed/{breed}/images（注意单数 breed；复数 breeds 只用于 random/list）
 *   picsum   通用随机图 https://picsum.photos/seed/{seed}/{w}/{h}
 * 新增图源 = 在本文件 SOURCES 里加一条，并在 SKILL.md 登记。
 */
import fs from "node:fs";
import path from "node:path";

const CONCURRENCY = 6;
const REQ_TIMEOUT = 15_000;
const RETRIES = 1;

// 中文品种名 → dog.ceo slug（子品种用 "主/子"）
const BREED_ALIASES = {
  "柴犬": "shiba", "柴": "shiba", "shiba": "shiba",
  "柯基": "corgi", "corgi": "corgi",
  "金毛": "retriever/golden", "golden": "retriever/golden",
  "拉布拉多": "retriever/labrador", "labrador": "retriever/labrador",
  "哈士奇": "husky", "husky": "husky", "二哈": "husky",
  "萨摩耶": "samoyed", "samoyed": "samoyed",
  "法斗": "bulldog/french", "法国斗牛犬": "bulldog/french", "frenchie": "bulldog/french",
  "英斗": "bulldog/english", "斗牛犬": "bulldog/english",
  "边牧": "collie/border", "边境牧羊犬": "collie/border",
  "苏牧": "collie/rough", "喜乐蒂": "collie/shetland",
  "博美": "pomeranian", "pomeranian": "pomeranian",
  "泰迪": "poodle", "贵宾": "poodle", "poodle": "poodle",
  "比熊": "bichon", "bichon": "bichon",
  "德牧": "germanshepherd", "德国牧羊犬": "germanshepherd",
  "阿拉斯加": "malamute", "malamute": "malamute",
  "萨摩": "samoyed", "秋田": "akita", "akita": "akita",
  "巴哥": "pug", "pug": "pug", "吉娃娃": "chihuahua", "chihuahua": "chihuahua",
  "萨摩耶犬": "samoyed", "雪纳瑞": "schnauzer", "schnauzer": "schnauzer",
  "大丹": "dane/great", "杜宾": "doberman", "doberman": "doberman",
  "罗威纳": "rottweiler", "rottweiler": "rottweiler",
  "松狮": "chow", "chow": "chow", "沙皮": "sharpei", "sharpei": "sharpei",
  "比格": "beagle", "beagle": "beagle", "腊肠": "dachshund", "dachshund": "dachshund",
  "马尔济斯": "maltese", "maltese": "maltese", "约克夏": "yorkshire",
  "蝴蝶犬": "papillon", "papillon": "papillon",
  "小狗": "random", "狗": "random", "puppy": "random", "dog": "random",
};

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(REQ_TIMEOUT) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

const breedListCache = new Map();
async function breedImages(slug) {
  if (slug === "random") {
    // 随机品种：拉全量品种表再随机挑一个品种列表（比 random 单图接口高效得多）
    const all = await fetchJson("https://dog.ceo/api/breeds/list/all");
    const breeds = Object.keys(all.message);
    const pick = breeds[Math.floor(Math.random() * breeds.length)];
    return breedImages(pick);
  }
  if (!breedListCache.has(slug)) {
    const j = await fetchJson(`https://dog.ceo/api/breed/${slug}/images`);
    if (j.status !== "success" || !Array.isArray(j.message) || !j.message.length) {
      throw new Error(`dog.ceo 品种 ${slug} 无图`);
    }
    breedListCache.set(slug, j.message);
  }
  return breedListCache.get(slug);
}

function isImage(buf) {
  if (buf.length < 1000) return false; // 错误页/占位符通常很小
  const jpg = buf[0] === 0xff && buf[1] === 0xd8;
  const png = buf[0] === 0x89 && buf[1] === 0x50;
  const gif = buf[0] === 0x47 && buf[1] === 0x49;
  const webp = buf.slice(8, 12).toString() === "WEBP";
  return jpg || png || gif || webp;
}

async function download(url, dest) {
  let lastErr;
  for (let i = 0; i <= RETRIES; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(REQ_TIMEOUT), redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!isImage(buf)) throw new Error("响应不是图片");
      fs.writeFileSync(dest, buf);
      return buf.length;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function resolveUrl(item) {
  if (item.url) return { url: item.url, source: "url" };
  if (item.file) return { file: path.resolve(item.file), source: "local" };
  if (item.breed) {
    const key = String(item.breed).trim().toLowerCase();
    const slug = BREED_ALIASES[key] ?? BREED_ALIASES[String(item.breed).trim()] ?? key;
    const list = await breedImages(slug);
    // 均匀取样，避免全取开头几张相似图
    const url = list[Math.floor(Math.random() * list.length)];
    return { url, source: `dog.ceo:${slug}` };
  }
  if (item.generic) {
    const w = item.w || 1280, h = item.h || 720;
    const seed = item.id || String(Math.random()).slice(2, 8);
    return { url: `https://picsum.photos/seed/${encodeURIComponent(seed)}/${w}/${h}`, source: "picsum" };
  }
  throw new Error("spec 项缺少 breed/url/generic 之一");
}

function copyFile(src, dest) {
  if (!fs.existsSync(src)) throw new Error(`本地文件不存在: ${src}`);
  fs.copyFileSync(src, dest);
  return fs.statSync(dest).size;
}

async function main() {
  const specPath = process.argv[2];
  if (!specPath) { console.error("用法: node fetch_images.mjs img_spec.json"); process.exit(1); }
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  const outDir = path.resolve(spec.outDir || "img");
  fs.mkdirSync(outDir, { recursive: true });
  const budgetMs = (spec.budgetSec || 150) * 1000;
  const t0 = Date.now();
  const items = spec.images || [];
  const manifest = {};
  let cursor = 0, done = 0;

  async function worker() {
    while (cursor < items.length) {
      const item = items[cursor++];
      const id = String(item.id || `img${cursor}`);
      const dest = path.join(outDir, `${id}.jpg`);
      if (item.strategy === "skip") {
        manifest[id] = { ok: false, skipped: true, reason: item.reason || "按决策链跳过配图" };
        console.log(`  SKIP ${id}: ${manifest[id].reason}（构建时用自绘图形补位）`);
        continue;
      }
      if (Date.now() - t0 > budgetMs) {
        manifest[id] = { ok: false, error: "超出时间预算，改用自绘图形" };
        continue;
      }
      try {
        const { url, file, source } = await resolveUrl(item);
        const bytes = file ? copyFile(file, dest) : await download(url, dest);
        manifest[id] = { ok: true, file: dest, source, url, bytes };
        console.log(`  OK ${id} ← ${source} (${(bytes / 1024).toFixed(0)}KB)`);
      } catch (e) {
        manifest[id] = { ok: false, error: String(e.message || e) };
        console.log(`  FAIL ${id}: ${e.message || e}（构建时自动降级自绘图形）`);
      }
      done++;
    }
  }
  console.log(`[fetch] ${items.length} 张图，并发 ${CONCURRENCY}，预算 ${budgetMs / 1000}s`);
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length || 1) }, worker));
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  const okN = Object.values(manifest).filter((m) => m.ok).length;
  console.log(`[fetch] 完成：${okN}/${items.length} 成功，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s → ${outDir}/manifest.json`);
  const skipped = Object.entries(manifest).filter(([, m]) => m.skipped);
  if (skipped.length) console.log(`[fetch] 跳过 ${skipped.length} 项（交付时说明）：\n` + skipped.map(([k, m]) => `  - ${k}: ${m.reason}`).join("\n"));
}
main().catch((e) => { console.error("[fetch] 致命错误:", e); process.exit(1); });