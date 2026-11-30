# AgentPortal 部署文档

企业私有化部署：AI-Admin-System（管理端 + 统一登录）+ 每用户独立 OpenClaw 容器（租户）。

## 1. 目录结构（部署根 = 应用目录 AI-Admin-System/）

```
AI-Admin-System/                 # 部署根 = 管理端应用目录，全部资产统一在此
├── deploy/install.sh            # 一键安装脚本（幂等）
├── deploy/*.service.tpl         # systemd 服务模板（安装时渲染实际路径）
├── .env.example                 # 环境变量模板（安装时生成 .env）
├── scripts/
│   ├── apply-tenant-net-rules.mjs   # 宿主防火墙规则（随仓库交付，必需）
│   └── ...                       # 迁移/诊断/种子脚本（运维辅助）
├── nginx/                       # 统一入口配置（provisioner 自动生成，勿手改）
│   └── agentportal.conf
└── tenants/<用户名>/             # 租户 state 卷（运行时生成，默认在应用目录内）
```

> 部署根可以放任意位置（如 `/opt/agentportal/AI-Admin-System`）。代码内无写死路径：
> 全部由 `AGENTPORTAL_HOME`（默认 = 应用目录自身）派生，可用环境变量覆盖
> （`TENANT_STATE_ROOT` / `NGINX_CONF_PATH` / `NGINX_CONTAINER` 等，见 `.env.example`）。

## 2. 前置条件

| 项 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04+（或同系），x86_64 |
| 软件 | Docker Engine + Compose v2、Node.js >= 20（npm 自带） |
| 容量（按 15-25% 并发活跃估算） | 50 人：32G 内存 / 500G 磁盘；200 人：128G / 2T；500 人：256G 或双节点。POC 验证：8G/100G 起步 |
| 网络 | 部署机可拉取 `ghcr.io`（离线环境预先 `docker pull` 租户镜像 + mysql + nginx 镜像） |
| 模型 | 内部 OpenAI 兼容模型 API（新建租户自动注入，见 `.env` 的 `TENANT_MODEL_*`） |

## 3. 快速开始

```bash
# 1. 部署仓库（AI-Admin-System/ 完整目录，含 scripts/，nginx/ 可为空）
#    到目标位置，例如 /opt/agentportal/AI-Admin-System

# 2. 一键安装（root 运行，创建专用运行用户 agentportal）
cd /opt/agentportal/AI-Admin-System
sudo bash deploy/install.sh

# 3. 编辑 .env（数据库密码、TENANT_MODEL_*、TENANT_PUBLIC_HOST、ALLOW_SELF_REGISTER）
sudo -u agentportal vi .env
#    若数据库密码改了：先 docker compose down mysql 改 MYSQL_ROOT_PASSWORD 与
#    .env 两处一致后 docker compose up -d mysql 再 npx prisma migrate deploy

# 4. 重启管理端
sudo systemctl restart agentportal-admin
```

访问：

- 管理端：`http://<部署机IP>:3001`
- 用户入口（统一 nginx）：`http://<部署机IP>:8890/oc/<用户名>`（登录后自动直达）
- 首个管理员：`ALLOW_SELF_REGISTER=1` 时首个注册者即管理员；受控分发设 0 后由种子账号创建。

安装脚本做的事（全部幂等）：依赖检查 → 生成 `.env`（随机 `TICKET_SECRET`）→
`npm ci` + `prisma migrate deploy` → 启动 MySQL 容器 → 创建 nginx 容器
（端口 8890，bind-mount `nginx/agentportal.conf`）→ 渲染并安装两个 systemd 服务
→ `next build`。

## 4. 环境变量（.env）参考

| 分组 | 变量 | 说明 |
|---|---|---|
| 根目录 | `AGENTPORTAL_HOME` | 部署根，默认应用目录自身 |
| 数据库 | `DATABASE_URL` 等 7 项 | MySQL；`MYSQL_ROOT_PASSWORD` 必须与 URL 内密码一致 |
| 安全 | `TICKET_SECRET` | 统一入口 ticket 签名密钥（64 hex） |
| 租户 | `TENANT_IMAGE` | 租户镜像 tag，升级即改这里 |
| 租户 | `TENANT_STATE_ROOT` | 默认 `<home>/tenants` |
| 租户 | `TENANT_PORT_MIN/MAX` | 端口区间，idx=端口-18789 对应 10.44.<idx>.0/24 网段 |
| 租户 | `TENANT_PUBLIC_HOST` | 用户浏览器可达的部署机地址 |
| 租户 | `TENANT_ENTRY_PORT` | 统一入口端口（默认 8890） |
| 模型 | `TENANT_MODEL_*` | 新建租户自动写入 openclaw.json 的默认模型 |
| nginx | `NGINX_CONTAINER` / `NGINX_CONF_PATH` | 入口容器名 / 配置文件路径 |
| 账号 | `ALLOW_SELF_REGISTER` | 门户自注册开关 |

完整注释见 `AI-Admin-System/.env.example`。

## 5. 架构与网络（勿手改的部分）

- **每租户一个 Docker 容器**：`oc-<用户名>`，独立网络 `oc-net-<用户名>`（10.44.<idx>.0/24），
  state 卷 bind-mount 到 `tenants/<用户名>/`。空闲容器自动 `docker stop` 休眠。
- **nginx 是唯一跨网段实体**：挂入所有租户网络（每网固定 IP 10.44.<idx>.2），
  `auth_request` 校验 ticket 后反代到租户网关。`nginx/agentportal.conf` 由
  provisioner 在每次租户变更时自动重写 —— **手改会被覆盖**。
- **宿主防火墙**：`scripts/apply-tenant-net-rules.mjs` 在 DOCKER-USER 链上 DROP
  跨租户流量，systemd oneshot `tenant-net-rules` 每次开机重放；
  租户变更时管理端进程经 sudoers 即时重放。

## 6. 版本升级

1. 改 `.env` 的 `TENANT_IMAGE` 到新 tag，`docker pull` 该镜像（离线环境提前导入）；
2. 管理端：更新仓库代码后 `cd AI-Admin-System && bash deploy/install.sh`
   （会重跑依赖/迁移/构建并重启服务）；
3. 租户镜像升级走管理端「批量升级」或逐租户「重启」拉新镜像（容器 `restart` 策略
   `unless-stopped` 不变；state 卷在 `tenants/` 与镜像无关，升级不丢数据）。

## 7. 备份与恢复

- **数据库**：`docker exec admin-system-mysql mysqldump -uroot -p<PASSWORD> --single-transaction admin_system > backup.sql`
- **租户数据**：整体打包 `tenants/` 目录（每个用户一个子目录，即其全部 state）。
- **配置**：`AI-Admin-System/.env` + `nginx/agentportal.conf`（后者可由租户列表重建）。

## 8. 常用运维命令

```bash
systemctl status agentportal-admin tenant-net-rules
journalctl -u agentportal-admin -f
docker ps | grep oc-                  # 租户容器
# 查看租户隔离防火墙规则（需 root/sudo）：
iptables -S DOCKER-USER | grep oc- | head
docker exec agentportal-nginx nginx -t && docker exec agentportal-nginx nginx -s reload
```

## 9. 交付物清单（给客户的最小集）

```
AI-Admin-System/     （完整目录；nginx/ 可为空，install.sh 会建；node_modules 可不带，
                      install.sh 会 npm ci，需能访问 npm 源）
```

> 一切运行资产（脚本/nginx 配置/租户卷）都在 AI-Admin-System/ 内统一管理，
> 单目录即完整交付。
