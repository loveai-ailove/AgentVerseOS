#!/usr/bin/env bash
# =============================================================
# AgentPortal 一键安装脚本（幂等，可重复执行）
#
# 用法（在应用目录下，或以应用目录为参数）：
#   bash deploy/install.sh [应用目录]
#   bash deploy/install.sh              # root 运行：创建专用运行用户并装 systemd 服务
#
# 做这些事：
#   1. 依赖检查：node 版本精确校验（Prisma 7 要求 ^20.19 / ^22.12 / >=24）、docker、ss
#   2. .env：不存在则生成并随机密钥；已存在则保留，占位/过短密钥自动修正
#   3. 端口预检：数据库端口被别的进程占用时提前报错（不再等到容器起不来）
#   4. 租户镜像：本地已有→跳过；有离线包（dist-images/）→导入；否则按候选源拉取
#      （镜像缺失时，首次开通租户会卡在 docker run 里满 180s 才超时，容器也不会创建）
#   5. 安装依赖 → 启动 MySQL（等待上限 180s，覆盖首次 InnoDB 初始化）→ Prisma 迁移
#   6. 统一入口 nginx 容器
#   7. 运行用户 + node 可执行性校验（避免 /root/.nvm 下的 node 让 systemd 起不来）
#   8. Next.js 构建（必须在启用管理端服务之前，否则 next start 找不到 .next）
#   9. 目录权限 + systemd 服务
#
# 不做的事：不改动 .env 的有效配置 / 已有容器 / 已有租户数据。
# =============================================================
set -euo pipefail

APP_DIR="$(cd "${1:-.}" && pwd)"
[ -f "$APP_DIR/package.json" ] || { echo "错误：$APP_DIR 不是 AgentPortal 应用目录（缺少 package.json）"; exit 1; }
HOME_DIR="$APP_DIR"                  # 部署根目录（AGENTPORTAL_HOME 默认值）= 应用目录自身
DEPLOY_DIR="$APP_DIR/deploy"
ADMIN_PORT="${ADMIN_PORT:-3001}"
# 运行用户：留空则自动选择（优先复用系统里已存在的 uid=1000 用户，与容器内 node 对齐），
# 也可显式 RUN_USER=<账号> 覆盖。
RUN_USER="${RUN_USER:-}"

log()  { echo "==> $*"; }
warn() { echo "警告：$*" >&2; }
die()  { echo "错误：$*" >&2; exit 1; }

# 从 .env 取一个值（去引号，文件可能不存在）
env_val() {
  grep -E "^$1=" "$APP_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true
}
gen_hex() {
  if command -v openssl >/dev/null; then openssl rand -hex 32
  else head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}
gen_b64() {
  if command -v openssl >/dev/null; then openssl rand -base64 32 | tr -d '\n'
  else head -c 32 /dev/urandom | base64 | tr -d '\n'; fi
}
has_ss()    { command -v ss >/dev/null 2>&1; }
port_busy() { ss -tln 2>/dev/null | grep -q ":$1 "; }

# ---------- 1. 依赖检查 ----------
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] || die "缺少 node：Prisma 7 要求 ^20.19 / ^22.12 / >=24（nvm install 22 后重试）"
NODE_VER_RAW="$("$NODE_BIN" -p 'process.versions.node')"
# 注意：read 默认不按 "." 分割，这里先让 node 输出成空格分隔的 "22 23 5"
read -r N_MAJ N_MIN N_PAT <<<"$("$NODE_BIN" -p 'process.versions.node.split(".").slice(0,3).join(" ")')"
N_MIN="${N_MIN:-0}"; N_PAT="${N_PAT:-0}"
NODE_VER="${NODE_VER_RAW:-$N_MAJ.$N_MIN.$N_PAT}"
NODE_OK=0
if [ "$N_MAJ" -eq 20 ] && [ "$N_MIN" -ge 19 ]; then NODE_OK=1; fi
if [ "$N_MAJ" -eq 22 ] && [ "$N_MIN" -ge 12 ]; then NODE_OK=1; fi
if [ "$N_MAJ" -ge 24 ]; then NODE_OK=1; fi
[ "$NODE_OK" = "1" ] || die "node v$NODE_VER 不受支持：Prisma 7 要求 ^20.19 / ^22.12 / >=24（如 v20.14 会在 prisma generate 阶段失败，nvm install 22 后重试）"

command -v docker >/dev/null || die "缺少 docker"
docker info >/dev/null 2>&1 || die "docker 守护进程未运行（或当前用户无权限）"
if ! has_ss; then warn "缺少 ss（iproute2），将跳过端口占用预检"; fi
log "node v$NODE_VER（$NODE_BIN）/ docker 就绪，部署根目录：$HOME_DIR"

mkdir -p "$HOME_DIR/nginx" "$HOME_DIR/scripts" "$HOME_DIR/tenants"
NET_RULES_SCRIPT="$HOME_DIR/scripts/apply-tenant-net-rules.mjs"
[ -f "$NET_RULES_SCRIPT" ] || die "缺少 $NET_RULES_SCRIPT —— 该文件随仓库交付（应用目录 scripts/ 下）"
[ -f "$HOME_DIR/nginx/agentportal.conf" ] || : > "$HOME_DIR/nginx/agentportal.conf"   # 空配置合法，首个租户开通时 provisioner 自动写入
log "目录结构就绪（nginx/ scripts/ tenants/）"

IS_ROOT=0
if [ "$(id -u)" = "0" ]; then IS_ROOT=1; fi

# ---------- 2. .env ----------
# 注意：prisma.config.ts 在加载时就要求 DATABASE_URL，因此 .env 必须先于 npm ci 存在。
# 占位密钥自动修正，覆盖「先手工 cp .env.example .env 再安装」的路径（否则凭据库不可用）。
fix_secret() { # $1=变量名 $2=最小长度
  local name="$1" min="$2" cur val
  cur="$(env_val "$name")"
  if [ "${#cur}" -lt "$min" ] || [ "$cur" = "CHANGE_ME_64_HEX" ] || [ "$cur" = "CHANGE_ME_32_CHARS_MIN" ]; then
    val="$(gen_b64)"
    sed -i "s|^${name}=.*|${name}=\"${val}\"|" "$APP_DIR/.env"
    log "已修正 $name（原值为占位或过短，已随机生成）"
  fi
}

if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  sed -i -e "s|^TICKET_SECRET=.*|TICKET_SECRET=\"$(gen_hex)\"|" \
         -e "s|^PANEL_SECRET_KEY=.*|PANEL_SECRET_KEY=\"$(gen_b64)\"|" "$APP_DIR/.env"
  log "已生成 .env（TICKET_SECRET / PANEL_SECRET_KEY 已随机）"
else
  log ".env 已存在，保留现有配置"
  fix_secret TICKET_SECRET 32
  fix_secret PANEL_SECRET_KEY 32
fi
echo "    !! 上线前请编辑 $APP_DIR/.env：数据库密码、TENANT_MODEL_*（模型 API）、TENANT_PUBLIC_HOST"

ENTRY_PORT="$(env_val TENANT_ENTRY_PORT)"
ENTRY_PORT="${ENTRY_PORT:-8890}"
DB_PORT="$(env_val DATABASE_PORT)"
DB_PORT="${DB_PORT:-3306}"

# ---------- 3. 端口预检 ----------
if has_ss; then
  if port_busy "$DB_PORT" && ! docker inspect admin-system-mysql >/dev/null 2>&1; then
    die "宿主端口 $DB_PORT 已被其他进程占用（ss -tlnp | grep :$DB_PORT）。
     请把 .env 的 DATABASE_PORT 与 DATABASE_URL 里的端口一起改到空闲端口（如 3307）后重试"
  fi
  if port_busy "$ADMIN_PORT"; then
    warn "端口 $ADMIN_PORT 已被占用，稍后将跳过启用 agentportal-admin 服务"
  fi
  if port_busy "$ENTRY_PORT" && ! docker inspect agentportal-nginx >/dev/null 2>&1; then
    warn "端口 $ENTRY_PORT 已被占用，创建 agentportal-nginx 会失败（ss -tlnp | grep :$ENTRY_PORT）"
  fi
fi

# ---------- 4. 租户镜像 ----------
# 租户容器镜像没准备好时，首次开通会在 docker run 里卡满 180s 才超时（期间容器不创建，
# 表现为"内存没变化"）。这里提前备好：本地已有 → 跳过；有离线包 → 导入；否则按候选源拉取。
TENANT_IMAGE="$(env_val TENANT_IMAGE)"
TENANT_IMAGE="${TENANT_IMAGE:-ghcr.io/openclaw/openclaw:2026.11.5}"
# 版本固定校验：生产环境不要用 latest（不同时间部署会拉到不同版本）
IMG_TAIL="${TENANT_IMAGE##*/}"
case "$IMG_TAIL" in
  *:latest) warn "TENANT_IMAGE 用了 latest：不同时间部署会拉到不同版本，生产请固定 tag（如 ghcr.io/openclaw/openclaw:2026.11.5）" ;;
  *:*) : ;;
  *) warn "TENANT_IMAGE=$TENANT_IMAGE 未写版本 tag（等同 latest），建议固定如 ghcr.io/openclaw/openclaw:2026.11.5" ;;
esac
log "租户镜像版本：$TENANT_IMAGE（来自 .env 的 TENANT_IMAGE）"

image_ready() { docker image inspect "$1" >/dev/null 2>&1; }

pull_with_timeout() {
  if command -v timeout >/dev/null 2>&1; then timeout 1800 docker pull "$1"; else docker pull "$1"; fi
}

import_offline_images() {
  local dir f
  for dir in "$APP_DIR/dist-images" "$APP_DIR/deploy/images"; do
    [ -d "$dir" ] || continue
    for f in "$dir"/*.tar.gz "$dir"/*.tgz "$dir"/*.tar; do
      [ -f "$f" ] || continue
      log "导入离线镜像 $(basename "$f")（大文件，可能需要几分钟）"
      if [ "${f##*.}" = "tar" ]; then
        docker load -i "$f" || warn "导入失败：$f"
      else
        gunzip -c "$f" | docker load || warn "导入失败：$f"
      fi
    done
  done
}

if ! image_ready "$TENANT_IMAGE"; then
  import_offline_images
fi

if image_ready "$TENANT_IMAGE"; then
  log "租户镜像就绪：$TENANT_IMAGE"
elif [ "${SKIP_IMAGE_PULL:-0}" = "1" ]; then
  warn "已跳过租户镜像拉取（SKIP_IMAGE_PULL=1），开通租户前请手动准备 $TENANT_IMAGE"
else
  PULL_OK=0
  for SRC in "$TENANT_IMAGE" "m.daocloud.io/$TENANT_IMAGE" "ghcr.nju.edu.cn/${TENANT_IMAGE#ghcr.io/}"; do
    log "拉取租户镜像 $SRC（约 1.8GB，首次较慢）"
    if pull_with_timeout "$SRC"; then
      PULL_OK=1
      if [ "$SRC" != "$TENANT_IMAGE" ]; then docker tag "$SRC" "$TENANT_IMAGE"; fi
      break
    fi
    warn "拉取失败：$SRC"
  done
  if [ "$PULL_OK" != "1" ]; then
    die "租户镜像 $TENANT_IMAGE 准备失败。任选其一后重跑本脚本：
     1) 配好 registry mirror / 代理后重试；
     2) 在已有该镜像的机器执行 docker save $TENANT_IMAGE | gzip -1 > openclaw.tar.gz，
        拷到 $APP_DIR/dist-images/ 后重跑（脚本会自动 docker load）；
     3) 手动 docker pull 完成后用 SKIP_IMAGE_PULL=1 重跑。"
  fi
  log "租户镜像就绪：$TENANT_IMAGE"
fi

# ---------- 5. 依赖与数据库 ----------
log "安装 npm 依赖（postinstall 自动 prisma generate）"
(cd "$APP_DIR" && npm ci --no-audit --no-fund 2>/dev/null || npm install --no-audit --no-fund)

log "启动 MySQL（docker compose，已有则跳过）"
(cd "$APP_DIR" && docker compose up -d mysql)

MYSQL_ROOT_PWD="$(env_val MYSQL_ROOT_PASSWORD)"
log "等待 MySQL 就绪（首次初始化约 1-2 分钟，上限 180s）"
READY=0
for i in $(seq 1 90); do
  STATUS="$(docker inspect -f '{{.State.Status}}' admin-system-mysql 2>/dev/null || echo missing)"
  if [ "$STATUS" = "exited" ] || [ "$STATUS" = "dead" ]; then
    die "MySQL 容器状态 $STATUS，查看：docker logs admin-system-mysql"
  fi
  # 必须走 TCP：首次初始化时 entrypoint 会先起一个临时服务器建库，它只开 socket、
  # 禁用网络（日志里 port: 0）；docker exec 里 ping 不带 -h 默认走 socket，会提前
  # 判定就绪，随后临时服务器关闭 → prisma 报 P1017: Server has closed the connection。
  if docker exec admin-system-mysql mysqladmin ping --protocol=TCP -h127.0.0.1 -uroot -p"$MYSQL_ROOT_PWD" >/dev/null 2>&1; then
    READY=1
    log "MySQL 就绪（约 $((i * 2))s）"
    break
  fi
  if [ $((i % 10)) -eq 0 ]; then
    log "  仍在初始化… $((i * 2))s（docker logs admin-system-mysql 可看进度）"
  fi
  sleep 2
done
[ "$READY" = "1" ] || die "MySQL 180s 内未就绪，查看：docker logs admin-system-mysql"
log "执行 Prisma 迁移"
(cd "$APP_DIR" && npx prisma migrate deploy)

# ---------- 6. 统一入口 nginx 容器 ----------
if docker inspect agentportal-nginx >/dev/null 2>&1; then
  log "nginx 容器 agentportal-nginx 已存在，跳过"
else
  log "创建 nginx 容器（端口 $ENTRY_PORT）"
  docker run -d --name agentportal-nginx --restart unless-stopped \
    -p "$ENTRY_PORT:80" \
    -v "$HOME_DIR/nginx/agentportal.conf:/etc/nginx/conf.d/default.conf:ro" \
    nginx:1.31.10 >/dev/null
fi

# ---------- 7. 运行用户（root） ----------
if [ "$IS_ROOT" = "1" ]; then
  NODE_UID=1000
  # 目标：运行用户 uid/gid=1000，与 OpenClaw 容器内 node 对齐。state 目录由宿主写入、
  # 容器读取；只有两者 uid 一致，即便 openclaw.json 被收紧为 600 也能互相读写。
  # 跨 uid 只能依赖 ACL，而 600 会把 ACL 的 mask 清成 --- 使其失效 → gateway 永远
  # 不 ready（health check timeout）。选择规则（优先级从高到低）：
  #   1) 显式 RUN_USER=<账号>；
  #   2) 复用系统里已存在的 uid=1000 用户（如目标机运维账号 gzwyy16、开发机 ming）；
  #   3) 都没有 → 创建 agentportal 并强制 uid/gid=1000；
  #   4) 1000 被占用 → 退回系统 uid，由 provision 的 ACL 兜底。
  if [ -z "$RUN_USER" ]; then
    EXIST_1000="$(getent passwd "$NODE_UID" | cut -d: -f1 || true)"
    if [ -n "$EXIST_1000" ]; then
      RUN_USER="$EXIST_1000"
      log "自动复用已存在的 uid $NODE_UID 用户作为运行用户：$RUN_USER（与容器内 node 对齐）"
    else
      RUN_USER="agentportal"
    fi
  fi
  if ! id "$RUN_USER" >/dev/null 2>&1; then
    if ! getent passwd "$NODE_UID" >/dev/null 2>&1 && ! getent group "$NODE_UID" >/dev/null 2>&1; then
      groupadd -g "$NODE_UID" "$RUN_USER" \
        && useradd -u "$NODE_UID" -g "$NODE_UID" -m -s /usr/sbin/nologin "$RUN_USER"
      log "创建运行用户 $RUN_USER（uid/gid $NODE_UID，与容器内 node 对齐）"
    else
      warn "uid/gid $NODE_UID 已被占用，$RUN_USER 退回系统 uid；租户 state 将依赖 ACL 授权给容器内 node"
      useradd -r -m -s /usr/sbin/nologin "$RUN_USER"
      log "创建运行用户 $RUN_USER"
    fi
  fi
  # 校验 uid：不一致时容器读写 state 只能靠 ACL，而 openclaw 会把配置收紧为 600，
  # ACL mask 可能失效 → gateway 起不来。这里明确告警并给出修复指引。
  RUN_UID="$(id -u "$RUN_USER")"
  if [ "$RUN_UID" != "$NODE_UID" ]; then
    warn "运行用户 $RUN_USER 的 uid=$RUN_UID ≠ $NODE_UID：容器读写 state 将依赖 ACL；"
    warn "openclaw 会把配置收紧为 600，ACL mask 可能失效导致 gateway 起不来。"
    warn "建议改用 uid=$NODE_UID 的账号重装（如运维账号）：sudo RUN_USER=<账号> bash deploy/install.sh"
  fi
  usermod -aG docker "$RUN_USER"
  # systemd 以 $RUN_USER 启动 next，node 必须对该用户可执行；
  # nvm 默认装在 /root 下（700），agentportal 读不到 → 服务启动即失败。
  NODE_UNREADABLE=0
  if command -v runuser >/dev/null 2>&1; then
    if ! runuser -u "$RUN_USER" -- test -x "$NODE_BIN" 2>/dev/null; then NODE_UNREADABLE=1; fi
  fi
  if [ "$NODE_UNREADABLE" = "1" ]; then
    die "node 路径 $NODE_BIN 对运行用户 $RUN_USER 不可执行（常见于 /root/.nvm 或他人 home 下的 nvm）。
     修复示例（把该版本拷到全局位置后用 NODE_BIN 指定）：
       mkdir -p /opt/node && cp -a \"$(dirname "$(dirname "$NODE_BIN")")\"/. /opt/node/
       NODE_BIN=/opt/node/bin/node bash deploy/install.sh"
  fi
  # 允许管理端进程以 sudo -n 重放防火墙规则（provision.ts 内调用 sudo -n node <script>）
  echo "$RUN_USER ALL=(root) NOPASSWD: $NODE_BIN $NET_RULES_SCRIPT" > /etc/sudoers.d/agentportal-net-rules
  chmod 440 /etc/sudoers.d/agentportal-net-rules
fi

# ---------- 8. 构建（必须在启用管理端服务之前） ----------
log "构建 Next.js（首次约 2-5 分钟）"
(cd "$APP_DIR" && npm run build)

# ---------- 9. 目录权限与 systemd ----------
if [ "$IS_ROOT" = "1" ]; then
  chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"   # 含 .next，保证运行时 ISR 缓存可写
  chmod 600 "$APP_DIR/.env"
  chown "$RUN_USER:$RUN_USER" "$APP_DIR/.env"

  render() { sed -e "s|{{NODE_BIN}}|$NODE_BIN|g" -e "s|{{NET_RULES_SCRIPT}}|$NET_RULES_SCRIPT|g" \
      -e "s|{{APP_DIR}}|$APP_DIR|g" -e "s|{{ADMIN_PORT}}|$ADMIN_PORT|g" \
      -e "s|{{RUN_USER}}|$RUN_USER|g" "$1"; }
  render "$DEPLOY_DIR/tenant-net-rules.service.tpl" > /etc/systemd/system/tenant-net-rules.service
  render "$DEPLOY_DIR/agentportal-admin.service.tpl" > /etc/systemd/system/agentportal-admin.service
  systemctl daemon-reload
  systemctl enable --now tenant-net-rules
  # 重启前先停掉可能仍在运行的旧服务：旧进程通常正占着 $ADMIN_PORT，会被下面的端口
  # 预检误判成「被其他程序占用」而跳过重启，导致新渲染的 unit（User=$RUN_USER）不生效。
  if systemctl is-active --quiet agentportal-admin; then
    systemctl stop agentportal-admin
    sleep 1
  fi
  if has_ss && port_busy "$ADMIN_PORT"; then
    warn "端口 $ADMIN_PORT 已被其他进程占用，跳过启用 agentportal-admin（释放该端口后执行 systemctl start agentportal-admin）"
  else
    systemctl enable agentportal-admin >/dev/null 2>&1 || true
    systemctl start agentportal-admin
    log "已启动 agentportal-admin（约 5-10s 后可用）"
  fi
  log "systemd 服务已安装并启用"
else
  log "非 root 运行：跳过 systemd 与权限设置。防火墙规则将在下次开机时重放；
     如需即时生效请手工 sudo 执行：$NODE_BIN $NET_RULES_SCRIPT"
fi

# ---------- 完成 ----------
HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
echo
echo "============================================================"
echo " 安装完成。"
echo "  管理端：  http://${HOST_IP:-<部署机IP>}:$ADMIN_PORT"
echo "  用户入口：http://${HOST_IP:-<部署机IP>}:$ENTRY_PORT  （/oc/<用户名> 直达各租户）"
echo ""
echo " 首次登录：空库时访问 /login 点「初始化系统默认数据」（admin / Admin123!），登录后立即改密"
echo " 上线前必改 .env："
echo "   - DATABASE_PASSWORD / MYSQL_ROOT_PASSWORD（保持一致，改后需重建 mysql 容器）"
echo "   - TENANT_MODEL_BASE_URL / TENANT_MODEL_API_KEY / TENANT_MODEL_ID（内部模型 API）"
echo "   - TENANT_PUBLIC_HOST（用户浏览器可访问的部署机地址）"
echo "   - ALLOW_SELF_REGISTER（受控分发场景设 0）"
echo " 改完执行：systemctl restart agentportal-admin"
echo "============================================================"
