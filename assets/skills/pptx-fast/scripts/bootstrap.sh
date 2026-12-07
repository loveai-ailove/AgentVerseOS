#!/usr/bin/env bash
# pptx-fast 环境自检（幂等，一条命令跑完）。输出 PYTHON=... 供后续脚本使用。
# 检测顺序：pyenv/PATH python3 → /usr/bin/python3；要求 pptx + PIL 同时可用。
set -u
SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$SKILL_DIR/.pptx-env"

find_python() {
  for py in python3 /usr/bin/python3; do
    command -v "$py" >/dev/null 2>&1 || continue
    if "$py" -c "import pptx, PIL" >/dev/null 2>&1; then
      command -v "$py"; return 0
    fi
  done
  return 1
}

PY="$(find_python || true)"
if [ -z "$PY" ]; then
  # 缺依赖：装到当前用户（国内镜像优先，失败回退官方源）
  BASE_PY="$(command -v python3 || echo /usr/bin/python3)"
  echo "[bootstrap] 安装 python-pptx pillow ..."
  "$BASE_PY" -m pip install --user -q python-pptx pillow \
    -i https://pypi.tuna.tsinghua.edu.cn/simple 2>/dev/null \
  || "$BASE_PY" -m pip install --user -q python-pptx pillow \
  || { echo "[bootstrap] FAIL: pip 安装失败"; exit 1; }
  PY="$(find_python || true)"
  [ -n "$PY" ] || { echo "[bootstrap] FAIL: 安装后仍无法 import pptx/PIL"; exit 1; }
fi

echo "PYTHON=$PY" > "$ENV_FILE"
echo "[bootstrap] PYTHON=$PY ($("$PY" -c 'import pptx,PIL;print("pptx",pptx.__version__,"PIL",PIL.__version__)'))"

# QA 工具链（可选：缺了只影响视觉 QA，不阻断构建）
for t in soffice pdftoppm pdftotext; do
  command -v "$t" >/dev/null 2>&1 && echo "[bootstrap] $t OK" || echo "[bootstrap] WARN: 缺 $t（视觉 QA 不可用）"
done
# CJK 字体
if command -v fc-list >/dev/null 2>&1 && fc-list | grep -qiE "noto sans cjk|wqy"; then
  echo "[bootstrap] CJK 字体 OK"
else
  echo "[bootstrap] WARN: 无 CJK 字体，中文可能渲染为方框"
fi
# 衬线 CJK（news 主题标题用；没有则自动回退无衬线，不阻断）
if command -v fc-list >/dev/null 2>&1 && fc-list | grep -qi "Noto Serif CJK"; then
  echo "[bootstrap] 衬线 CJK OK"
else
  echo "[bootstrap] INFO: 无衬线 CJK，news 主题标题回退无衬线"
fi
echo "[bootstrap] DONE"