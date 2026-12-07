#!/usr/bin/env bash
# pptx-fast 一键视觉 QA：pptx → PDF → 缩略图拼版 + 逐页文本。
# 用法：bash qa_deck.sh <deck.pptx> [outdir]
# 产出：outdir/contact_sheet.png（读它一眼看全 deck）+ outdir/text.txt（逐页文字，查溢出/缺字）
set -eu
DECK="${1:?用法: bash qa_deck.sh <deck.pptx> [outdir]}"
OUT="${2:-qa}"
mkdir -p "$OUT"
DECK_ABS="$(cd "$(dirname "$DECK")" && pwd)/$(basename "$DECK")"

command -v soffice >/dev/null || { echo "[qa] 缺 soffice，无法视觉 QA"; exit 1; }
echo "[qa] 转 PDF ..."
timeout 180 soffice --headless --convert-to pdf "$DECK_ABS" --outdir "$OUT" >/dev/null 2>&1
PDF="$OUT/$(basename "${DECK%.pptx}").pdf"
[ -f "$PDF" ] || { echo "[qa] FAIL: PDF 未生成"; exit 1; }

if command -v pdftoppm >/dev/null; then
  echo "[qa] 渲染缩略图 ..."
  (cd "$OUT" && pdftoppm -png -r 50 "$(basename "$PDF")" pg >/dev/null 2>&1)
  # 拼版：每行 5 张
  PY="$(command -v python3 || echo /usr/bin/python3)"
  "$PY" - "$OUT" <<'PYEOF'
import sys, glob, os
from PIL import Image
out = sys.argv[1]
files = sorted(glob.glob(os.path.join(out, "pg-*.png")))
if not files:
    print("[qa] 无缩略图"); sys.exit(0)
thumbs = [Image.open(f) for f in files]
w, h = thumbs[0].size
cols = 5
rows = (len(thumbs) + cols - 1) // cols
sheet = Image.new("RGB", (cols * w + (cols + 1) * 8, rows * h + (rows + 1) * 8), "#DDDDDD")
for i, t in enumerate(thumbs):
    r, c = divmod(i, cols)
    sheet.paste(t, (8 + c * (w + 8), 8 + r * (h + 8)))
sheet.save(os.path.join(out, "contact_sheet.png"))
print(f"[qa] contact_sheet.png（{len(thumbs)} 页）")
PYEOF
fi

if command -v pdftotext >/dev/null; then
  echo "[qa] 提取逐页文本 ..."
  PAGES=$(pdfinfo "$PDF" 2>/dev/null | awk '/^Pages/{print $2}')
  : > "$OUT/text.txt"
  for i in $(seq 1 "${PAGES:-1}"); do
    echo "=== P$i ===" >> "$OUT/text.txt"
    pdftotext -f "$i" -l "$i" "$PDF" - >> "$OUT/text.txt" 2>/dev/null
  done
  echo "[qa] text.txt（$(wc -l < "$OUT/text.txt") 行）"
fi
echo "[qa] DONE → $OUT/contact_sheet.png + $OUT/text.txt"