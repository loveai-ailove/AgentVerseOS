#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
pptx-fast 构建器：deck_spec.json → 成品 PPTX（一条命令，无需现场写构建代码）。

用法：python3 deckkit.py deck_spec.json [--imgdir img]
spec 结构（字段全部可选，按需组合）：
{
  "out": "deck.pptx",
  "theme": "news",                      # warm | cool | mono | news（缺省 warm）
  "masthead": "今日头版 · 2026.12.04",   # 可选：内容页顶部跑题（报刊/系列感）
  "edition": true,                      # 可选：页码改为「第 NN 版」（报刊）
  "fonts": {"title": "Noto Serif CJK SC", "body": "Noto Sans CJK SC"},  # 可选覆盖
  "slides": [
    {"layout":"cover","kicker":"…","title":"…","subtitle":"…","lead":"…",
     "briefs":[{"title":"…","text":"…"}],"image":"cover","footer":"…","source":"…"},
    {"layout":"toc","title":"目录","items":[{"num":"01","title":"…","pages":"P03—06","desc":"…"}]},
    {"layout":"section","num":"01","title":"…","subtitle":"…","summary":["…","…"]},
    {"layout":"bullets","kicker":"第一章","title":"…","bullets":["…"],"image":"p2","note":"…","source":"…"},
    {"layout":"columns","title":"…","columns":[{"headline":"8000亿","sub":"…","image":"id","bullets":["…"]}]},
    {"layout":"brief_grid","title":"…","items":[{"num":"01","title":"…","text":"…"}]},
    {"layout":"photo_grid","title":"…","photos":[{"id":"a","caption":"…"}]},
    {"layout":"numbers","title":"…","cards":[{"value":"30%","label":"…"}],"note":"…","source":"…"},
    {"layout":"bar_chart","title":"…","data":[{"label":"…","value":12}],"unit":"…","source":"…"},
    {"layout":"timeline","title":"…","steps":[{"time":"第1周","label":"…"}],"note":"…","source":"…"},
    {"layout":"table","title":"…","headers":["…"],"rows":[["…"]],"source":"…"},
    {"layout":"quote","text":"…","author":"…"},
    {"layout":"closing","title":"…","subtitle":"…","note":"数据截止…","credit":"…"}
  ]
}
- 任何内容页都支持 kicker（题花）/ source（页脚来源）/ note（注脚，无 emoji）。
- toc 的 pages 缺省时按 section 页位置自动计算（P起始—P结束）。
- 图片槽位引用 imgdir/manifest.json；缺失/失败/跳过的槽位自动用自绘几何面板补位，绝不阻塞。
"""
import json
import os
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont
from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR

EMU_IN = 914400
SLIDE_W, SLIDE_H = 13.333, 7.5
SANS = "Noto Sans CJK SC"
SERIF = "Noto Serif CJK SC"

THEMES = {
    "warm": dict(bg="FDF6EC", ink="3D405B", accent="E07A5F", accent2="81B29A", soft="F2CC8F", card="FFFFFF", font=SANS),
    "cool": dict(bg="F4F7FB", ink="22334D", accent="3D7DD8", accent2="5FB49C", soft="C9DCF2", card="FFFFFF", font=SANS),
    "mono": dict(bg="FAFAF8", ink="2B2B2B", accent="555555", accent2="9A9A9A", soft="E4E4E0", card="FFFFFF", font=SANS),
    # 报刊：新闻纸白 + 油墨黑 + 编辑部红 + 铅字灰，标题衬线
    "news": dict(bg="FBFAF6", ink="111111", accent="C8102E", accent2="6B6B6B", soft="E4E1D8", card="FFFFFF",
                  font=SERIF, section_num="C8102E"),
}

_FONT_CACHE = {}


def fc_match(pattern, want="Regular"):
    """fc-list → (file, index)；优先路径含 Regular 的条目（ttc 需要正确的 face index）。"""
    key = pattern
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    try:
        out = subprocess.run(["fc-list", "--format=%{file}:%{index}\n", pattern],
                             capture_output=True, text=True, timeout=10).stdout
        lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
        pick = next((ln for ln in lines if want.lower() in ln.lower()), lines[0] if lines else None)
        if pick:
            p, idx = pick.rsplit(":", 1)
            if os.path.exists(p):
                _FONT_CACHE[key] = (p, int(idx))
                return _FONT_CACHE[key]
    except Exception:
        pass
    _FONT_CACHE[key] = None
    return None


def font_available(name):
    key = "avail:" + name
    if key not in _FONT_CACHE:
        try:
            out = subprocess.run(["fc-list", ":family", "--format=%{family}\n"], capture_output=True, text=True, timeout=10).stdout
            _FONT_CACHE[key] = any(name == fam.strip() or name in fam.split(",") for fam in out.splitlines())
        except Exception:
            _FONT_CACHE[key] = True  # 探测失败不阻断
    return _FONT_CACHE[key]


def cjk_font_path(kind="body"):
    """主题字体 → PIL 字体文件。衬线不可用时回退无衬线。"""
    key = "pil:" + kind
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    cands = [f"{SERIF if kind == 'title' else SANS}:lang=zh-cn", f"{SANS}:lang=zh-cn"]
    for pat in cands:
        m = fc_match(pat)
        if m:
            _FONT_CACHE[key] = m
            return m
    try:
        out = subprocess.run(["fc-list", ":lang=zh", "file"], capture_output=True, text=True, timeout=10).stdout
        p = out.splitlines()[0].split(":")[0].strip()
        if p and os.path.exists(p):
            _FONT_CACHE[key] = (p, 0)
            return _FONT_CACHE[key]
    except Exception:
        pass
    _FONT_CACHE[key] = None
    return None


def pil_font(size, kind="body"):
    m = cjk_font_path(kind)
    if m:
        try:
            return ImageFont.truetype(m[0], size, index=m[1])
        except Exception:
            pass
    return ImageFont.load_default()


def rgb(h):
    return RGBColor.from_string(h)


def crop_fill(src_path, w, h, dest):
    """裁切填充到目标宽高比（不变形），输出 jpg。"""
    im = Image.open(src_path).convert("RGB")
    sw, sh = im.size
    scale = max(w / sw, h / sh)
    nw, nh = int(sw * scale + 0.5), int(sh * scale + 0.5)
    im = im.resize((nw, nh), Image.LANCZOS)
    left, top = (nw - w) // 2, (nh - h) // 2
    im = im.crop((left, top, left + w, top + h))
    im.save(dest, "JPEG", quality=88)
    return dest


def fallback_panel(w, h, theme, label=""):
    """无图时的自绘补位：柔和底色 + 几何同心圆环（场景无关、离线零网络）。"""
    t = THEMES[theme]
    base = Image.new("RGBA", (w, h), "#" + t["soft"])
    d = ImageDraw.Draw(base, "RGBA")
    r = int(min(w, h) * 0.9)
    cx, cy = int(w * 0.5), int(h * 0.5)
    for i in range(5):
        rr = r - i * r // 6
        col = "#" + (t["accent"] if i % 2 == 0 else t["accent2"])
        d.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], outline=col, width=max(2, r // 60))
    base = base.convert("RGB")
    if label:
        d = ImageDraw.Draw(base)
        f = pil_font(max(18, h // 18))
        tw = d.textlength(label, font=f)
        d.rectangle([cx - tw / 2 - 16, h - max(52, h // 7), cx + tw / 2 + 16, h - max(10, h // 40)], fill="#" + t["card"])
        d.text((cx, h - max(32, h // 12)), label, font=f, fill="#" + t["ink"], anchor="mm")
    return base


def bar_chart_img(data, unit, theme, w=1200, h=640):
    t = THEMES[theme]
    im = Image.new("RGB", (w, h), "#" + t["card"])
    d = ImageDraw.Draw(im)
    f_lab, f_val = pil_font(26), pil_font(24)
    pad_l, pad_b, pad_t = 220, 70, 40
    cw, ch = w - pad_l - 60, h - pad_b - pad_t
    vmax = max([x.get("value", 0) for x in data] + [1])
    n = len(data)
    gap = 18
    bh = max(12, (ch - gap * (n - 1)) // max(n, 1))
    for i, item in enumerate(data):
        y = pad_t + i * (bh + gap)
        v = item.get("value", 0)
        bw = int(cw * v / vmax)
        d.text((pad_l - 16, y + bh // 2), str(item.get("label", "")), font=f_lab, fill="#" + t["ink"], anchor="rm")
        d.rounded_rectangle([pad_l, y, pad_l + max(bw, 4), y + bh], radius=6, fill="#" + (t["accent"] if i % 2 == 0 else t["accent2"]))
        d.text((pad_l + max(bw, 4) + 12, y + bh // 2), f"{v}{unit}", font=f_val, fill="#" + t["ink"], anchor="lm")
    return im


def timeline_img(steps, theme, w=1600, h=460):
    t = THEMES[theme]
    im = Image.new("RGB", (w, h), "#" + t["card"])
    d = ImageDraw.Draw(im)
    f_t, f_l = pil_font(26), pil_font(24)
    n = max(len(steps), 1)
    y = h // 2
    x0, x1 = 90, w - 90
    # 每步可用宽度决定每行字数（步数多则行窄），最多 3 行，超出加省略号
    spacing = (x1 - x0) / max(n - 1, 1) if n > 1 else (x1 - x0)
    per = max(6, min(18, int(spacing / 26 * 0.92)))
    d.line([x0, y, x1, y], fill="#" + t["soft"], width=8)
    for i, s in enumerate(steps):
        x = x0 + (x1 - x0) * i // max(n - 1, 1) if n > 1 else (x0 + x1) // 2
        col = "#" + (t["accent"] if i % 2 == 0 else t["accent2"])
        d.ellipse([x - 16, y - 16, x + 16, y + 16], fill=col)
        up = i % 2 == 0
        ty = y - 60 if up else y + 46
        d.text((x, ty), str(s.get("time", "")), font=f_t, fill=col, anchor="mm")
        # 文本块整体内移，避免首末步被画布边缘截断
        halfw = per * 24 / 2 + 12
        tx = min(max(x, halfw), w - halfw)
        lab = str(s.get("label", ""))
        lines = [lab[j:j + per] for j in range(0, len(lab), per)]
        if len(lines) > 3:
            lines = lines[:3]
            lines[2] = lines[2][:-1] + "…"
        ly = y - 110 if up else y + 86
        for k, ln in enumerate(lines):
            d.text((tx, ly + k * 30 * (-1 if up else 1)), ln, font=f_l, fill="#" + t["ink"], anchor="mm")
    return im


def number_cards_img(cards, theme, w=1600, h=520):
    t = THEMES[theme]
    im = Image.new("RGB", (w, h), "#" + t["bg"])
    d = ImageDraw.Draw(im)
    n = max(len(cards), 1)
    gap = 30
    cw = (w - gap * (n + 1)) // n
    f_v, f_l = pil_font(72, "title"), pil_font(28)
    for i, c in enumerate(cards[:5]):
        x = gap + i * (cw + gap)
        d.rounded_rectangle([x, 30, x + cw, h - 30], radius=22, fill="#" + t["card"], outline="#" + t["soft"], width=3)
        col = "#" + (t["accent"] if i % 2 == 0 else t["accent2"])
        d.text((x + cw // 2, h // 2 - 40), str(c.get("value", "")), font=f_v, fill=col, anchor="mm")
        lab = str(c.get("label", ""))
        lines = [lab[j:j + 10] for j in range(0, len(lab), 10)][:2]
        for k, ln in enumerate(lines):
            d.text((x + cw // 2, h // 2 + 50 + k * 36), ln, font=f_l, fill="#" + t["ink"], anchor="mm")
    return im


def section_ranges(slides):
    """各 section 页覆盖的 1-based 页码区间（到下一个 section 前一页；末章到 closing 前）。"""
    secs = [i for i, sp in enumerate(slides, 1) if sp.get("layout") == "section"]
    closing = next((i for i, sp in enumerate(slides, 1) if sp.get("layout") == "closing"), len(slides) + 1)
    out = []
    for k, start in enumerate(secs):
        end = (secs[k + 1] - 1) if k + 1 < len(secs) else closing - 1
        out.append((start, end))
    return out


class Deck:
    def __init__(self, theme="warm", imgdir="img", fonts=None):
        self.theme = theme if theme in THEMES else "warm"
        self.t = THEMES[self.theme]
        self.imgdir = imgdir
        self.manifest = {}
        mf = os.path.join(imgdir, "manifest.json")
        if os.path.exists(mf):
            self.manifest = json.load(open(mf, encoding="utf-8"))
        fonts = fonts or {}
        self.font_title = fonts.get("title") or self.t["font"]
        self.font_body = fonts.get("body") or SANS
        for f in (self.font_title, self.font_body):
            if not font_available(f):
                print(f"[build] 字体 {f} 不可用，回退 {SANS}")
                if f == self.font_title:
                    self.font_title = SANS
                else:
                    self.font_body = SANS
        self.prs = Presentation()
        self.prs.slide_width = Emu(int(SLIDE_W * EMU_IN))
        self.prs.slide_height = Emu(int(SLIDE_H * EMU_IN))
        self.blank = self.prs.slide_layouts[6]
        self.tmpdir = os.path.join(imgdir, "_gen")
        os.makedirs(self.tmpdir, exist_ok=True)
        self.masthead = None
        self.edition = False
        self.pic_sources = []

    # ---- 基础元素 ----
    def slide(self):
        s = self.prs.slides.add_slide(self.blank)
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(self.t["bg"])
        return s

    def box(self, s, x, y, w, h, text, size=20, color=None, bold=False, align=PP_ALIGN.LEFT,
            anchor=MSO_ANCHOR.TOP, font=None, line_spacing=None):
        tb = s.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
        tf = tb.text_frame
        tf.word_wrap = True
        tf.vertical_anchor = anchor
        lines = text.split("\n") if isinstance(text, str) else [str(x) for x in text]
        for i, ln in enumerate(lines):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.text = ln
            p.alignment = align
            p.space_after = Pt(4)
            if line_spacing:
                p.line_spacing = line_spacing
            for r in p.runs:
                r.font.size = Pt(size)
                r.font.bold = bold
                r.font.name = font or self.font_body
                r.font.color.rgb = rgb(color or self.t["ink"])
        return tb

    def rect(self, s, x, y, w, h, color, rounded=False):
        from pptx.enum.shapes import MSO_SHAPE
        shp = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE if rounded else MSO_SHAPE.RECTANGLE, Inches(x), Inches(y), Inches(w), Inches(h))
        shp.fill.solid()
        shp.fill.fore_color.rgb = rgb(color)
        shp.line.fill.background()
        shp.shadow.inherit = False
        return shp

    def pic(self, s, img_id, x, y, w, h, label=""):
        """放图：manifest 有则裁切填充；无/失败/跳过则自绘补位。记录实际来源。"""
        px_w, px_h = int(w * 150), int(h * 150)
        entry = self.manifest.get(img_id) if img_id else None
        dest = os.path.join(self.tmpdir, f"{img_id or 'fb'}_{int(w*100)}x{int(h*100)}.jpg")
        if entry and entry.get("ok") and os.path.exists(entry.get("file", "")):
            crop_fill(entry["file"], px_w, px_h, dest)
            src = entry.get("source", "file")
        else:
            fallback_panel(px_w, px_h, self.theme, label=label).save(dest, "JPEG", quality=88)
            src = "generated"
        self.pic_sources.append((img_id or "?", src))
        s.shapes.add_picture(dest, Inches(x), Inches(y), Inches(w), Inches(h))
        return src

    # ---- 页面框架：跑题/标题/页脚 ----
    def header(self, s, title, kicker=None):
        top = 0.5
        if self.masthead:
            self.box(s, 0.62, 0.26, 12.1, 0.3, self.masthead, size=10, color=self.t["accent2"], font=self.font_body)
            self.rect(s, 0.62, 0.6, 12.1, 0.02, self.t["ink"])
            top = 0.78
        self.rect(s, 0.55, top + 0.12, 0.14, 0.62, self.t["accent"])
        self.box(s, 0.85, top, 11.9, 0.9, title, size=28, bold=True, font=self.font_title)
        if kicker:
            self.box(s, 0.87, top + 0.72, 11.9, 0.4, kicker, size=13, color=self.t["accent"], font=self.font_body)

    def footer(self, s, idx, total, source=""):
        if source:
            self.box(s, 0.62, 7.05, 10.5, 0.35, source, size=10, color=self.t["accent2"], font=self.font_body)
        label = f"第 {idx:02d} 版" if self.edition else f"{idx:02d} / {total:02d}"
        self.box(s, 11.0, 7.05, 1.73, 0.35, label, size=10, color=self.t["accent2"], align=PP_ALIGN.RIGHT, font=self.font_body)

    def note(self, s, text, y=6.3):
        self.box(s, 0.62, y, 12.1, 0.6, str(text), size=12, color=self.t["accent2"], font=self.font_body)

    def content_top(self, kicker=None):
        return 1.85 if (kicker or self.masthead) else 1.6

    # ---- 版式 ----
    def cover(self, sp, idx, total):
        s = self.slide()
        has_img = bool(sp.get("image"))
        tw = 6.0 if has_img else 11.6
        x0 = 0.9
        if has_img:
            self.pic(s, sp["image"], 7.2, 0, 6.133, 7.5)
            self.rect(s, 7.2, 0, 0.08, 7.5, self.t["accent"])
        if sp.get("kicker"):
            self.box(s, x0, 0.55, tw, 0.4, sp["kicker"], size=12, color=self.t["accent"], bold=True, font=self.font_body)
            self.rect(s, x0, 1.0, tw, 0.02, self.t["ink"] if self.theme == "news" else self.t["soft"])
        self.rect(s, x0, 1.45, 0.9, 0.12, self.t["accent"])
        self.box(s, x0, 1.8, tw, 2.0, sp.get("title", ""), size=52 if not has_img else 44, bold=True, font=self.font_title)
        if sp.get("subtitle"):
            self.box(s, x0, 3.55 if not has_img else 4.0, tw, 0.9, sp["subtitle"], size=20, color=self.t["accent2"], font=self.font_body)
        y = 4.45
        if sp.get("lead"):
            self.box(s, x0, y, tw, 1.4, sp["lead"], size=14, color=self.t["ink"], font=self.font_body, line_spacing=1.25)
            y += 1.15
        briefs = sp.get("briefs", [])[:4]
        if briefs:
            gap = 0.4
            bw = (tw - gap * (len(briefs) - 1)) / len(briefs)
            for i, b in enumerate(briefs):
                bx = x0 + i * (bw + gap)
                self.rect(s, bx, y, bw, 0.03, self.t["accent"])
                self.box(s, bx, y + 0.12, bw, 0.4, b.get("title", ""), size=13, bold=True, color=self.t["accent"], font=self.font_body)
                if b.get("text"):
                    self.box(s, bx, y + 0.55, bw, 1.2, b["text"], size=11, color=self.t["ink"], font=self.font_body, line_spacing=1.15)
        if sp.get("footer"):
            self.box(s, x0, 6.55, 8, 0.4, sp["footer"], size=13, color=self.t["accent2"], font=self.font_body)
        if sp.get("source"):
            self.box(s, 0.9, 7.05, 11.5, 0.35, sp["source"], size=10, color=self.t["accent2"], font=self.font_body)

    def toc(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", "目录"), sp.get("kicker"))
        items = sp.get("items", [])[:6]
        ranges = section_ranges(self.spec_slides)
        cols, gap = 2, 0.6
        rows = (len(items) + cols - 1) // cols
        cw = (12.1 - gap) / cols
        top = self.content_top()
        rh = min(2.2, (6.6 - top) / max(rows, 1))
        for i, it in enumerate(items):
            r, c = divmod(i, cols)
            x = 0.62 + c * (cw + gap)
            y = top + r * rh
            self.rect(s, x, y, cw, 0.03, self.t["ink"])
            pages = it.get("pages") or (f"P{ranges[i][0]:02d}—P{ranges[i][1]:02d}" if i < len(ranges) else "")
            self.box(s, x, y + 0.15, 0.9, 0.7, str(it.get("num", f"{i+1:02d}")), size=28, bold=True, color=self.t["accent"], font=self.font_title)
            self.box(s, x + 0.9, y + 0.18, cw - 2.2, 0.6, it.get("title", ""), size=19, bold=True, font=self.font_title)
            if pages:
                self.box(s, x + cw - 1.3, y + 0.25, 1.3, 0.4, pages, size=11, color=self.t["accent2"], align=PP_ALIGN.RIGHT, font=self.font_body)
            if it.get("desc"):
                self.box(s, x, y + 0.95, cw, rh - 1.1, it["desc"], size=12, color=self.t["accent2"], font=self.font_body, line_spacing=1.2)
        self.footer(s, idx, total, sp.get("source", ""))

    def section(self, sp, idx, total):
        s = self.slide()
        self.rect(s, 0, 0, 13.333, 7.5, self.t["ink"])
        num = sp.get("num", f"{idx:02d}")
        self.box(s, 0.9, 1.3, 4, 2.2, str(num), size=110, bold=True, color=self.t.get("section_num", self.t["soft"]), font=self.font_title)
        self.rect(s, 1.0, 3.9, 1.2, 0.1, self.t["accent"])
        self.box(s, 1.0, 4.15, 11, 1.1, sp.get("title", ""), size=36, bold=True, color="FFFFFF", font=self.font_title)
        if sp.get("subtitle"):
            self.box(s, 1.0, 5.25, 11, 0.6, sp["subtitle"], size=16, color=self.t["soft"], font=self.font_body)
        summary = sp.get("summary") or []
        if summary:
            lines = [summary] if isinstance(summary, str) else list(summary)[:3]
            self.box(s, 1.0, 5.85, 11.3, 1.0, ["• " + str(x) for x in lines], size=13, color="DDDDDD", font=self.font_body)

    def bullets(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        items = sp.get("bullets", [])[:8]
        has_img = bool(sp.get("image"))
        tw = 7.4 if has_img else 12.0
        size = 20 if len(items) <= 5 else (17 if len(items) <= 7 else 15)
        y = self.content_top(sp.get("kicker"))
        bottom = 6.2 if sp.get("note") else 6.9
        step = min(0.95, (bottom - y) / max(len(items), 1)) if items else 0.62
        step = max(step, 0.5 if size >= 17 else 0.45)
        for b in items:
            self.rect(s, 0.62, y + 0.16, 0.12, 0.12, self.t["accent2"])
            self.box(s, 0.92, y, tw - 0.4, step + 0.3, str(b), size=size, font=self.font_body, line_spacing=1.15)
            y += step
        if has_img:
            self.pic(s, sp["image"], 8.6, self.content_top(sp.get("kicker")), 4.2, 4.6)
            if sp.get("image_caption"):
                self.box(s, 8.6, 5.95, 4.2, 0.4, sp["image_caption"], size=10, color=self.t["accent2"], align=PP_ALIGN.RIGHT, font=self.font_body)
        if sp.get("note"):
            self.note(s, sp["note"])
        self.footer(s, idx, total, sp.get("source", ""))

    def columns(self, sp, idx, total):
        """≤2 栏：每栏 headline + sub + 可选图 + bullets（密集信息页）。"""
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        cols = sp.get("columns", [])[:2]
        if not cols:
            return
        top = self.content_top(sp.get("kicker"))
        gap = 0.7
        cw = (12.1 - gap * (len(cols) - 1)) / len(cols)
        for i, col in enumerate(cols):
            x = 0.62 + i * (cw + gap)
            if i > 0:
                self.rect(s, x - gap / 2, top, 0.015, 4.5, self.t["soft"])
            y = top
            if col.get("headline"):
                self.box(s, x, y, cw, 0.8, str(col["headline"]), size=40, bold=True, color=self.t["accent"] if i == 0 else self.t["ink"], font=self.font_title)
                y += 0.85
            if col.get("sub"):
                self.box(s, x, y, cw, 0.4, col["sub"], size=12, color=self.t["accent2"], font=self.font_body)
                y += 0.45
            if col.get("image"):
                self.pic(s, col["image"], x, y, cw, 1.7, label=col.get("image_caption", ""))
                y += 1.85
            bl = col.get("bullets", [])[:6]
            fs = 14 if len(bl) <= 4 else 13
            for b in bl:
                self.rect(s, x, y + 0.1, 0.1, 0.1, self.t["accent2"])
                self.box(s, x + 0.25, y - 0.05, cw - 0.25, 0.75, str(b), size=fs, font=self.font_body, line_spacing=1.15)
                # 估算行数：CJK 约 fs/72 英寸每字
                per_line = max(int((cw - 0.25) / (fs / 72 * 1.05)), 10)
                lines = max(1, -(-len(str(b)) // per_line))
                y += 0.22 + lines * fs / 72 * 1.35
        if sp.get("note"):
            self.note(s, sp["note"])
        self.footer(s, idx, total, sp.get("source", ""))

    def brief_grid(self, sp, idx, total):
        """≤4 条要点卡（编号 + 标题 + 说明），2 列网格。"""
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        items = sp.get("items", [])[:4]
        cols = 2
        gap = 0.5
        cw = (12.1 - gap) / cols
        top = self.content_top(sp.get("kicker"))
        rows = (len(items) + cols - 1) // cols
        rh = (6.4 - top) / max(rows, 1)
        for i, it in enumerate(items):
            r, c = divmod(i, cols)
            x = 0.62 + c * (cw + gap)
            y = top + r * rh
            self.rect(s, x, y + 0.05, 0.04, rh - 0.3, self.t["accent"])
            self.box(s, x + 0.2, y, 0.6, 0.5, str(it.get("num", f"{i+1:02d}")), size=18, bold=True, color=self.t["accent"], font=self.font_title)
            self.box(s, x + 0.8, y, cw - 0.8, 0.5, it.get("title", ""), size=17, bold=True, font=self.font_title)
            if it.get("text"):
                self.box(s, x + 0.2, y + 0.55, cw - 0.3, rh - 0.7, it["text"], size=12, font=self.font_body, line_spacing=1.2)
        self.footer(s, idx, total, sp.get("source", ""))

    def photo_grid(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        photos = sp.get("photos", [])[:3]
        n = max(len(photos), 1)
        gap = 0.35
        w = (12.1 - gap * (n - 1)) / n
        for i, ph in enumerate(photos):
            x = 0.62 + i * (w + gap)
            pid = ph.get("id") if isinstance(ph, dict) else str(ph)
            cap = ph.get("caption", "") if isinstance(ph, dict) else ""
            self.pic(s, pid, x, 1.8, w, 4.3, label=cap)
            if cap:
                self.box(s, x, 6.2, w, 0.6, cap, size=14, align=PP_ALIGN.CENTER, font=self.font_body)
        self.footer(s, idx, total, sp.get("source", ""))

    def numbers(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        im = number_cards_img(sp.get("cards", []), self.theme)
        p = os.path.join(self.tmpdir, f"cards_{idx}.png")
        im.save(p)
        s.shapes.add_picture(p, Inches(0.62), Inches(self.content_top(sp.get("kicker")) + 0.1), Inches(12.1), Inches(3.94))
        if sp.get("note"):
            self.note(s, sp["note"], 6.25)
        self.footer(s, idx, total, sp.get("source", ""))

    def bar_chart(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        im = bar_chart_img(sp.get("data", [])[:8], sp.get("unit", ""), self.theme)
        p = os.path.join(self.tmpdir, f"bar_{idx}.png")
        im.save(p)
        s.shapes.add_picture(p, Inches(0.8), Inches(self.content_top(sp.get("kicker"))), Inches(11.7), Inches(4.9))
        self.footer(s, idx, total, sp.get("source", ""))

    def timeline(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        im = timeline_img(sp.get("steps", [])[:7], self.theme)
        p = os.path.join(self.tmpdir, f"tl_{idx}.png")
        im.save(p)
        s.shapes.add_picture(p, Inches(0.5), Inches(self.content_top(sp.get("kicker")) + 0.3), Inches(12.3), Inches(3.54))
        if sp.get("note"):
            self.note(s, sp["note"], 6.25)
        self.footer(s, idx, total, sp.get("source", ""))

    def table(self, sp, idx, total):
        s = self.slide()
        self.header(s, sp.get("title", ""), sp.get("kicker"))
        headers, rows = sp.get("headers", []), sp.get("rows", [])[:9]
        if not headers:
            return
        nr, nc = len(rows) + 1, len(headers)
        gt = s.shapes.add_table(nr, nc, Inches(0.62), Inches(self.content_top(sp.get("kicker"))), Inches(12.1), Inches(0.5 * nr)).table
        for j, htxt in enumerate(headers):
            cell = gt.cell(0, j)
            cell.text = str(htxt)
            cell.fill.solid()
            cell.fill.fore_color.rgb = rgb(self.t["ink"])
            for p in cell.text_frame.paragraphs:
                for r in p.runs:
                    r.font.size = Pt(14); r.font.bold = True; r.font.name = self.font_body
                    r.font.color.rgb = rgb("FFFFFF")
        for i, row in enumerate(rows):
            for j in range(nc):
                cell = gt.cell(i + 1, j)
                cell.text = str(row[j]) if j < len(row) else ""
                cell.fill.solid()
                cell.fill.fore_color.rgb = rgb(self.t["card"] if i % 2 == 0 else self.t["bg"])
                for p in cell.text_frame.paragraphs:
                    for r in p.runs:
                        r.font.size = Pt(13); r.font.name = self.font_body
                        r.font.color.rgb = rgb(self.t["ink"])
        self.footer(s, idx, total, sp.get("source", ""))

    def quote(self, sp, idx, total):
        s = self.slide()
        if sp.get("kicker"):
            self.header(s, "", None)
            self.box(s, 0.87, 0.82, 11.9, 0.4, sp["kicker"], size=13, color=self.t["accent"], font=self.font_body)
        self.box(s, 1.2, 1.4, 2, 1.6, "“", size=120, color=self.t["soft"], bold=True, font=self.font_title)
        self.box(s, 1.6, 2.6, 10.2, 2.6, sp.get("text", ""), size=28, bold=True, align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, font=self.font_title)
        if sp.get("author"):
            self.box(s, 1.6, 5.5, 10.2, 0.6, "—— " + str(sp["author"]), size=16, color=self.t["accent2"], align=PP_ALIGN.CENTER, font=self.font_body)
        self.footer(s, idx, total, sp.get("source", ""))

    def closing(self, sp, idx, total):
        s = self.slide()
        self.rect(s, 0, 0, 13.333, 7.5, self.t["ink"])
        self.rect(s, 6.07, 2.3, 1.2, 0.1, self.t["accent"])
        self.box(s, 1.2, 2.7, 10.9, 1.4, sp.get("title", "谢谢"), size=44, bold=True, color="FFFFFF", align=PP_ALIGN.CENTER, font=self.font_title)
        if sp.get("subtitle"):
            self.box(s, 1.2, 4.3, 10.9, 1.0, sp["subtitle"], size=18, color=self.t["soft"], align=PP_ALIGN.CENTER, font=self.font_body)
        if sp.get("note"):
            self.box(s, 1.5, 5.5, 10.3, 0.9, sp["note"], size=11, color="AAAAAA", align=PP_ALIGN.CENTER, font=self.font_body, line_spacing=1.2)
        if sp.get("credit"):
            self.box(s, 1.2, 6.7, 10.9, 0.4, sp["credit"], size=11, color="888888", align=PP_ALIGN.RIGHT, font=self.font_body)

    LAYOUTS = dict(cover=cover, toc=toc, section=section, bullets=bullets, columns=columns, brief_grid=brief_grid,
                   photo_grid=photo_grid, numbers=numbers, bar_chart=bar_chart, timeline=timeline,
                   table=table, quote=quote, closing=closing)

    def build(self, spec):
        self.spec_slides = slides = spec.get("slides", [])
        self.masthead = spec.get("masthead")
        self.edition = bool(spec.get("edition", False))
        total = len(slides)
        used = []
        for i, sp in enumerate(slides, 1):
            lay = sp.get("layout", "bullets")
            fn = self.LAYOUTS.get(lay)
            if not fn:
                print(f"[build] WARN: 未知版式 {lay}，按 bullets 处理")
                fn = self.bullets
            fn(self, sp, i, total)
            used.append(lay)
        out = spec.get("out", "deck.pptx")
        self.prs.save(out)
        real = [(k, v) for k, v in self.pic_sources if v != "generated"]
        gen = [k for k, v in self.pic_sources if v == "generated"]
        print(f"[build] 完成：{out}（{total} 页，版式 {dict((l, used.count(l)) for l in dict.fromkeys(used))}）")
        print(f"[build] 配图：实图 {len(real)} 张{('（' + ', '.join(f'{k}←{v}' for k, v in real) + '）') if real else ''}；"
              f"自绘补位 {len(gen)} 个{('（' + ', '.join(gen) + '）') if gen else ''}")
        return out


def main():
    if len(sys.argv) < 2:
        print("用法: python3 deckkit.py deck_spec.json [--imgdir img]")
        sys.exit(1)
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    imgdir = "img"
    if "--imgdir" in sys.argv:
        imgdir = sys.argv[sys.argv.index("--imgdir") + 1]
    deck = Deck(theme=spec.get("theme", "warm"), imgdir=imgdir, fonts=spec.get("fonts"))
    deck.build(spec)


if __name__ == "__main__":
    main()
