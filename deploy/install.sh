#!/usr/bin/env bash
# =============================================================
# AgentPortal 一键安装脚本（幂等，可重复执行）
#
# 用法（在 AI-Admin-System 目录下，或以应用目录为参数）：
#   bash deploy/install.sh [应用目录]
#   sudo bash deploy/install.sh            # root 运行：创建专用运行用户
#
# 做这些事：
#   1. 检查依赖（node>=20 / docker / 目录结构 / 防火墙脚本）
#   2. 生成 .env（已有则不覆盖，自动生成 TICKET_SECRET）
#   3. 安装依赖 + Prisma 迁移
#   4. 启动 MySQL（docker compose）并等待就绪
#   5. 创建统一入口 nginx 容器（已存在则跳过）
#   6. 渲染并安装 systemd 服务（租户防火墙规则 + 管理端）
#   7. 构建 Next.js
#
# 不做的事：不启动管理端服务（第 7 步构建完成后按提示启动），
# 不改动已有 .env / 已有容器 / 已有租户数据。
# =============================================================
set -euo pipefail

APP_DIR="$(cd "${1:-.}" && pwd)"
[ -f "$APP_DIR/package.json" ] || { echo "错误：$APP_DIR 不是 AI-Admin-System 应用目录（缺少 package.json）"; exit 1; }
HOME_DIR="$APP_DIR"                  # 部署根目录（AGENTPORTAL_HOME 默认值）= 应用目录自身，nginx/scripts/tenants 统一在其内
DEPLOY_DIR="$APP_DIR/deploy"
ADMIN_PORT="${ADMIN_PORT:-3001}"
ENTRY_PORT="$(grep -E '^TENANT_ENTRY_PORT=' "$APP_DIR/.env" 2>/dev/null | cut -d'"' -f2 || true)"
ENTRY_PORT="${ENTRY_PORT:-8890}"
RUN_USER="${RUN_USER:-agentportal}"

log() { echo "==> $*"; }
die() { echo "错误：$*" >&2; exit 1; }

# ---------- 1. 依赖检查 ----------
command -v node >/dev/null || die "缺少 node（需要 >= 20）"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "node 版本过低：$(node -v)，需要 >= 20"
command -v docker >/dev/null || die "缺少 docker"
docker info >/dev/null 2>&1 || die "docker 守护进程未运行（或当前用户无权限）"
log "node $(node -v) / docker 就绪，部署根目录：$HOME_DIR"

mkdir -p "$HOME_DIR/nginx" "$HOME_DIR/scripts" "$HOME_DIR/tenants"
NET_RULES_SCRIPT="$HOME_DIR/scripts/apply-tenant-net-rules.mjs"
[ -f "$NET_RULES_SCRIPT" ] || die "缺少 $NET_RULES_SCRIPT —— 该文件随仓库交付（应用目录 scripts/ 下）"
[ -f "$HOME_DIR/nginx/agentportal.conf" ] || : > "$HOME_DIR/nginx/agentportal.conf"   # 空配置合法，首个租户开通时 provisioner 自动写入
log "目录结构就绪（nginx/ scripts/ tenants/）"

IS_ROOT=0
[ "$(id -u)" = "0" ] && IS_ROOT=1

# ---------- 2. .env ----------
if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  if command -v openssl >/dev/null; then
    TICKET="$(openssl rand -hex 32)"
    PANEL_KEY="$(openssl rand -base64 32 | tr -d '\n')"
  else
    TICKET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    PANEL_KEY="$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
  fi
  sed -i -e "s|^TICKET_SECRET=.*|TICKET_SECRET=$TICKET|" \
         -e "s|^PANEL_SECRET_KEY=.*|PANEL_SECRET_KEY=$PANEL_KEY|" "$APP_DIR/.env"
  log "已生成 .env（TICKET_SECRET / PANEL_SECRET_KEY 已随机）"
  echo "    !! 部署前必须编辑 $APP_DIR/.env：数据库密码、TENANT_MODEL_*（模型 API）、TENANT_PUBLIC_HOST"
else
  log ".env 已存在，跳过（如需改配置请手工编辑）"
fi

# ---------- 3. 依赖与数据库 ----------
log "安装 npm 依赖（postinstall 自动 prisma generate）"
(cd "$APP_DIR" && npm ci --no-audit --no-fund 2>/dev/null || npm install --no-audit --no-fund)

log "启动 MySQL（docker compose，已有则跳过）"
(cd "$APP_DIR" && docker compose up -d mysql)
for i in $(seq 1 30); do
  if docker exec admin-system-mysql mysqladmin ping -uroot -p"$(grep -E '^MYSQL_ROOT_PASSWORD=' "$APP_DIR/.env" | cut -d'"' -f2)" >/dev/null 2>&1; then
    break
  fi
  [ "$i" = 30 ] && die "MySQL 30 秒内未就绪，查看：docker logs admin-system-mysql"
  sleep 1
done
log "MySQL 就绪，执行 Prisma 迁移"
(cd "$APP_DIR" && npx prisma migrate deploy)

# ---------- 4. 统一入口 nginx 容器 ----------
if docker inspect agentportal-nginx >/dev/null 2>&1; then
  log "nginx 容器 agentportal-nginx 已存在，跳过"
else
  log "创建 nginx 容器（端口 $ENTRY_PORT）"
  docker run -d --name agentportal-nginx --restart unless-stopped \
    -p "$ENTRY_PORT:80" \
    -v "$HOME_DIR/nginx/agentportal.conf:/etc/nginx/conf.d/default.conf:ro" \
    nginx:1.31.10 >/dev/null
fi

# ---------- 5. systemd 服务 ----------
if [ "$IS_ROOT" = "1" ]; then
  NODE_BIN="$(command -v node)"
  if ! id "$RUN_USER" >/dev/null 2>&1; then
    useradd -r -m -s /usr/sbin/nologin "$RUN_USER"
    log "创建运行用户 $RUN_USER"
  fi
  usermod -aG docker "$RUN_USER"
  # 允许管理端进程以 sudo -n 重放防火墙规则（provision 非 root 时的即时生效路径）
  echo "$RUN_USER ALL=(root) NOPASSWD: $NODE_BIN $NET_RULES_SCRIPT" > /etc/sudoers.d/agentportal-net-rules
  chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"   # nginx/ scripts/ tenants/ 均在应用目录内
  chmod 600 "$APP_DIR/.env"; chown "$RUN_USER:$RUN_USER" "$APP_DIR/.env"

  render() { sed -e "s|{{NODE_BIN}}|$NODE_BIN|g" -e "s|{{NET_RULES_SCRIPT}}|$NET_RULES_SCRIPT|g" \
      -e "s|{{APP_DIR}}|$APP_DIR|g" -e "s|{{ADMIN_PORT}}|$ADMIN_PORT|g" \
      -e "s|{{RUN_USER}}|$RUN_USER|g" "$1"; }
  render "$DEPLOY_DIR/tenant-net-rules.service.tpl" > /etc/systemd/system/tenant-net-rules.service
  render "$DEPLOY_DIR/agentportal-admin.service.tpl" > /etc/systemd/system/agentportal-admin.service
  systemctl daemon-reload
  systemctl enable --now tenant-net-rules
  # 端口已被占用（如手动 nohup 起过）则不启用管理端服务，避免端口冲突
  if ss -tln 2>/dev/null | grep -q ":$ADMIN_PORT "; then
    log "端口 $ADMIN_PORT 已被占用，跳过启用 agentportal-admin 服务（如需切换请手动停旧进程后 systemctl start agentportal-admin）"
  else
    systemctl enable --now agentportal-admin
  fi
  log "systemd 服务已安装并启用"
else
  log "非 root 运行：跳过 systemd 安装。防火墙规则将在下次开机时重放；如需即时生效请手工 sudo 执行：node $NET_RULES_SCRIPT"
fi

# ---------- 6. 构建 ----------
log "构建 Next.js（首次约 2-5 分钟）"
(cd "$APP_DIR" && npm run build)

# ---------- 完成 ----------
HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "============================================================"
echo " 安装完成。"
echo "  管理端：  http://${HOST_IP:-<部署机IP>}:$ADMIN_PORT  （管理员账号见 .env 或自行注册首个账号）"
echo "  用户入口：http://${HOST_IP:-<部署机IP>}:$ENTRY_PORT  （/oc/<用户名> 直达各租户）"
echo ""
echo " 上线前必改 .env："
echo "   - DATABASE_PASSWORD / MYSQL_ROOT_PASSWORD（保持一致）"
echo "   - TENANT_MODEL_BASE_URL / TENANT_MODEL_API_KEY / TENANT_MODEL_ID（内部模型 API）"
echo "   - TENANT_PUBLIC_HOST（用户浏览器可访问的部署机地址）"
echo "   - ALLOW_SELF_REGISTER（受控分发场景设 0）"
echo "============================================================"
