# AgentVerseOS · AI 管理端

> **命名说明**：产品正式名为 **AgentVerseOS**。部署层面的历史标识符保留 `agentportal` 前缀以兼容存量部署：
> systemd 单元 `agentportal-admin`、nginx 容器 `agentportal-nginx`、环境变量 `AGENTPORTAL_HOME`、运行用户 `agentportal`、配置文件 `nginx/agentportal.conf`。

企业私有化 AI 门户：一套**管理端 + 统一登录入口**，为每个用户开通**独立的 OpenClaw 容器租户**，
平台侧统一管控模型、配置、策略、凭据、插件与技能。

- 管理端：Next.js 16 + React 19 + Prisma 7 + MySQL 8.4，默认端口 `3001`
- 用户入口：nginx 统一入口 `http://<部署机>:8890`（管理员与员工同一入口登录，登录后进入门户）
- 每个租户：`oc-<用户名>` 容器 + 独立网络 `oc-net-<用户名>` + state 卷 `tenants/<用户名>/`

> 本文档是**唯一部署文档**（原 `DEPLOY.md` 已合并进本文）。第 4 章按部署顺序逐步写，
> 每步都列了「这一步最容易卡在哪、怎么出来」，第 12 章是故障速查表。

## 1. 核心能力

| 模块 | 说明 |
|---|---|
| 认证与 RBAC | 会话登录、滑块验证码、部门/角色/菜单/按钮权限、数据范围控制 |
| 租户生命周期 | 开通、启动、休眠、重建、批量升级镜像；空闲容器自动 `docker stop` |
| 统一入口 | nginx 为每个租户挂网段并反代，`auth_request` 校验 ticket 后直达容器网关 |
| 配置下发 | 模型、`openclaw.json` 托管路径、MCP、智能体模板、策略统一同步到租户 |
| 凭据库 | API Key 存 `oc_secret`（AES-256-GCM 加密），容器创建时经 `docker run -e` 注入 |
| 标准清单 | 统一维护插件/技能清单并批量下发；休眠记待办，启动/新建自动补装 |
| 审计与观测 | 登录日志、操作日志、租户容器日志查看 |

## 2. 架构与网络（以下几处勿手改）

```text
浏览器 ──► nginx :8890 ──► oc-<用户名> 容器（网关 18790+）
             │  auth_request 校验 ticket
             └─ 管理端 :3001（Next.js）──► MySQL :3306
                   │ docker exec / sudo 防火墙重放
                   └─► tenants/<用户名>/（state 卷）
```

- **每租户一个容器**：`oc-<用户名>`，独立网络 `oc-net-<用户名>`（`10.44.<idx>.0/24`），state 卷 bind-mount
  到 `tenants/<用户名>/`；空闲容器自动 `docker stop` 休眠。
- **nginx 是唯一跨网段实体**：挂入所有租户网络（每网固定 IP `10.44.<idx>.2`）。`nginx/agentportal.conf`
  由 provisioner 在**每次租户变更时自动重写** —— 手改会被覆盖，改配置一律通过管理端操作触发。
- **宿主防火墙**：`scripts/apply-tenant-net-rules.mjs` 在 `DOCKER-USER` 链 DROP 跨租户流量；
  systemd oneshot `tenant-net-rules` 每次开机重放；租户变更时管理端经 sudoers 即时重放。
- **代理超时**：`agentportal.conf` 的 `location /` 已设 `proxy_read_timeout / proxy_send_timeout 1800s`
  （默认 60s 会让批量下发/长时安装 504）。
- **管理端只通过 Docker API 操作容器**，租户配置文件由模板同步生成，不做直接手写。

## 3. 前置条件

| 项 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04+（或同系），x86_64 |
| 软件 | Docker Engine + Compose v2、Node.js **^20.19 / ^22.12 / >=24**（Prisma 7 硬性要求，推荐 22 LTS；`v20.14` 这类版本会在 `prisma generate` 阶段失败） |
| 镜像 | **必须自备**：租户镜像 `ghcr.io/openclaw/openclaw:2026.11.5` + `mysql:8.4` + `nginx:1.31.10`，见 §4.1（不要指望部署时现场拉取） |
| 容量（按 15-25% 并发活跃估算） | 50 人：32G 内存 / 500G 磁盘；200 人：128G / 2T；500 人：256G 或双节点。POC 验证：8G/100G 起步 |
| 网络 | 部署机能访问 npm 源（`npm ci` 用）；**不要求能访问 `ghcr.io`**（镜像已离线准备） |
| 端口 | `8890`（统一入口）、`3001`（管理端）、MySQL 宿主端口（默认 3306，可改 `DATABASE_PORT`） |
| 模型 | 部署后到管理后台「模型配置」维护平台目录（`oc_model`），添加后「下发到全部租户」；目录为空时租户不显示任何模型 |

## 4. 部署（按顺序执行）

### 4.0 预期耗时与超时阈值

先建立预期：**卡住 ≠ 失败**，但下面这些阈值到了就是真失败，别空等。

| 步骤 | 正常耗时 | 脚本内超时 | 超时后表现 |
|---|---|---|---|
| 导入离线镜像包（`docker load`） | 1-3 分钟（1.8GB） | 无 | 解压/磁盘满会报错 |
| 脚本自己 `docker pull` 租户镜像 | **国内基本拉不动** | 每次 **1800s**，共 3 个候选源 → 最坏 **90 分钟** | 三个源全失败 → `die`，整条安装链终止 |
| `npm ci` | 1-5 分钟 | 无（脚本不限时） | 卡在 npm 源/网络 |
| `next build` | 2-5 分钟（慢盘/低配 10-15 分钟） | 无（脚本不限时） | OOM 被 OOM-killer 杀掉，脚本直接退出 |
| MySQL 首次初始化 | 60-120s | **180s** | `MySQL 180s 内未就绪` 并退出 |
| `prisma migrate deploy` | <30s | 无 | 报错退出 |
| 开通租户（`docker run`） | 5-30s | **180s** | `docker run timeout after 180000ms` |
| 租户网关探活 | 20-110s | **180s** | 探活失败后自动 `recover-lock` + 重启自愈一次 |

### 4.1 第一步：准备镜像（最重要，别跳过）

`deploy/install.sh` 看到本地没有租户镜像时会**尝试自己拉**（依次 `ghcr.io` → `m.daocloud.io` → `ghcr.nju.edu.cn`），
但实测国内环境**基本拉不通**，而且每次 `pull` 的超时是 1800s：三个源轮完最坏 **90 分钟**，
最后 `die` 退出 —— **镜像没准备好，一键部署一定失败**，而且前面耗掉的时间和中间步骤全白跑（脚本在第 4 步就退出，
依赖、数据库、构建、服务都不会执行）。`npm ci` / `next build` 在弱网/低配机上也同样容易超时（见 §4.3）。

**推荐做法：在能拉通 ghcr.io 的机器上导出，拷到部署机导入。**

```bash
# 1) 在有网机器上（版本必须与 .env 的 TENANT_IMAGE 完全一致）
docker pull ghcr.io/openclaw/openclaw:2026.11.5
docker pull mysql:8.4
docker pull nginx:1.31.10

docker save ghcr.io/openclaw/openclaw:2026.11.5 | gzip -1 > openclaw.tar.gz
docker save mysql:8.4                            | gzip -1 > mysql-8.4.tar.gz
docker save nginx:1.31.10                        | gzip -1 > nginx-1.31.10.tar.gz

# 2) 拷到部署机应用目录下的 dist-images/（该目录不入 git，脚本会自动 docker load）
scp *.tar.gz <部署机>:/opt/agentportal/<应用目录>/dist-images/

# 3) 校验（三个都要有输出）
docker images | grep -E 'openclaw|mysql|nginx'
```

**其它两条等价路径**：

- 部署机能拉通：先手工 `docker pull` 完三个镜像，再用 `SKIP_IMAGE_PULL=1 bash deploy/install.sh` 重跑；
- 只拉了加速源的名字（如 `m.daocloud.io/ghcr.io/...`）：必须 `docker tag` 回原名，否则脚本仍认为缺镜像。

**本步常见问题**

| 现象 | 原因 | 处理 |
|---|---|---|
| `install.sh` 卡在「拉取租户镜像 …（约 1.8GB，首次较慢）」几十不分钟不动 | 国内到 `ghcr.io` 不通，脚本在等 1800s 超时 | `Ctrl-C`，按上面导出/导入，或 `SKIP_IMAGE_PULL=1` 重跑 |
| `租户镜像 … 准备失败` 后脚本退出 | 三个源全失败 | 同上；这把不会动数据库和服务，修好重跑即可（幂等） |
| 注册租户报 `docker run timeout after 180000ms`，内存/容器数没变化 | 宿主缺镜像，`docker run` 卡在拉取上直到超时（容器根本没创建） | `docker images \| grep openclaw` 确认；补镜像后重开租户 |
| `docker load` 报 `unexpected EOF` / 空间不足 | 传输截断或磁盘满 | 重新 `docker save`/`scp`；`df -h /var/lib/docker` |
| 镜像 tag 与 `.env` 不一致 | 导出的 tag 和 `TENANT_IMAGE` 写法不同 | 用 `docker tag 源:tag ghcr.io/openclaw/openclaw:2026.11.5` 对齐 |

### 4.2 第二步：放代码 + 一键安装

```bash
# 1. 把仓库放到目标位置，例如 /opt/agentportal/AgentVerseOS
# 2. 一键安装（root 运行；脚本会把应用目录 chown 给运行用户）
cd /opt/agentportal/<应用目录>
sudo bash deploy/install.sh
```

`install.sh` 做的事（**全部幂等，可重复执行**）：

1. 依赖检查：node 版本精确校验（`^20.19` / `^22.12` / `>=24`）、docker、`ss`
2. `.env`：不存在则生成（随机 `TICKET_SECRET` / `PANEL_SECRET_KEY`）；已存在则保留，占位或过短密钥自动修正
3. 端口预检：数据库端口被其他进程占用时**提前报错**
4. **租户镜像准备**：本地已有 → 跳过；`dist-images/*.tar.gz` 有离线包 → 自动 `docker load`；
   否则按候选源拉取（见 §4.1，`SKIP_IMAGE_PULL=1` 可跳过）
5. `npm ci` → 启动 MySQL 容器 → 等待就绪（上限 180s）
6. `prisma migrate deploy`
7. 创建统一入口 nginx 容器（8890，bind-mount `nginx/agentportal.conf`）
8. 创建运行用户（优先 uid/gid 1000，与容器内 node 对齐）并校验 node 对其**可执行**
9. `next build`（**先构建**）
10. `chown` 目录 + 渲染两个 systemd 服务并启用（**后启服务**，避免 `next start` 找不到 `.next`）

**本步常见问题**

| 现象 | 原因 | 处理 |
|---|---|---|
| `Unsupported engine` / `prisma generate` 失败 | Node 低于 Prisma 7 要求（如 `v20.14`） | `nvm install 22`，按 §4.2.1 拷到 `/opt/node` 后重跑 |
| `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL` | 没有 `.env` 就先手工跑了 `npm ci` | 直接跑 `bash deploy/install.sh`（脚本先建 `.env`），或 `cp .env.example .env` 后重试 |
| `node 路径 ... 对运行用户不可执行` | nvm 装在 `/root/.nvm`，运行用户读不到 | 见 §4.2.1 |
| `docker compose up` 报 `address already in use` | 宿主 3306 已被占用 | `.env` 的 `DATABASE_PORT` 与 `DATABASE_URL` 同步改 `3307` 后重跑 |
| `git` 报 `dubious ownership` | 脚本把目录 chown 给了运行用户 | `git config --global --add safe.directory <应用目录>` |

#### 4.2.1 Node 版本不够时的标准动作（nvm）

```bash
nvm install 22
# 关键：systemd 以运行用户启动 next，/root/.nvm 对其不可读 → 必须拷到全局位置
NODE_ROOT="$(dirname "$(dirname "$(nvm which 22)")")"
mkdir -p /opt/node && cp -a "$NODE_ROOT"/. /opt/node/
ln -sfn /opt/node/bin/node /usr/local/bin/node
ln -sfn /opt/node/bin/npm  /usr/local/bin/npm
ln -sfn /opt/node/bin/npx  /usr/local/bin/npx
export PATH=/usr/local/bin:$PATH && hash -r
command -v node && node -v     # 应为 /usr/local/bin/node
# 也可以在安装时显式指定：sudo NODE_BIN=/opt/node/bin/node bash deploy/install.sh
```

### 4.3 第三步：构建（第二个超时高发点）

脚本用 `npm run build`（Next 生产构建）。这一步的坑集中在两个地方：

- **`npm ci` 访问 npm 源**：默认走 `registry.npmjs.org`，国内可用但慢（大依赖树 3-10 分钟）。
  建议装前设镜像源：`npm config set registry https://registry.npmmirror.com`，或 `npm ci --registry=...`；
  完全离线则需把 `node_modules` 一并带入（脚本会跳过安装）。
- **`next build` 内存与时长**：本项目含 `public/ui`（OpenClaw control-ui 静态产物，约 63MB，四千余个文件，
  **必须随仓库分发**，见下），构建产物较大。4G 内存以下机器容易出现 OOM 被系统杀掉，表现为
  `Killed` / 构建中途无提示退出：

```bash
free -h                                   # 至少 4G，建议 8G
NODE_OPTIONS=--max-old-space-size=4096 npm run build    # 显式放宽堆上限
```

- **构建只在启用服务之前跑**：如果 `.next` 不存在就 `systemctl start`，`next start` 会立即退出
  （日志 `Could not find a production build`）。补跑 `npm run build` 后 `systemctl restart agentportal-admin` 即可。

> **历史坑（务必不要回退）**：`public/ui/` 曾被写进 `.gitignore`，导致目标机 `git pull` 后缺
> `public/ui/index.html`，访问 `/ui` 直接 Next 404。该目录现在**必须入库**，`.gitignore` 里已加注释说明。

### 4.4 第四步：.env 与数据库

```bash
vi .env
# 数据库密码改三处且保持一致：MYSQL_ROOT_PASSWORD / DATABASE_PASSWORD / DATABASE_URL
# 改完重建：docker compose down mysql && docker compose up -d mysql && npx prisma migrate deploy
systemctl restart agentportal-admin
```

上线前必改：`DATABASE_PASSWORD` / `MYSQL_ROOT_PASSWORD`、`TENANT_PUBLIC_HOST`、`ALLOW_SELF_REGISTER`；
`PANEL_SECRET_KEY`（≥32 字符）由脚本首次生成，**一旦更换，既有凭据库密文全部无法解密**。

| 现象 | 原因 | 处理 |
|---|---|---|
| `MySQL 180s 内未就绪` | 慢盘首次初始化超时，或 `.env` 密码与容器已初始化密码不一致 | `docker logs admin-system-mysql` 看进度；密码改过就 `docker compose down mysql` 后重建（会丢库，先备份） |
| 迁移报 `P1017: Server has closed the connection` | 首次初始化时 entrypoint 的临时服务器（只开 socket、禁用网络）被误判为就绪，随后关闭 | 已在脚本修复（就绪检查改走 TCP）；旧脚本重跑 `bash deploy/install.sh` 即可 |

### 4.5 第五步：统一入口 nginx

脚本在 8890 起 `agentportal-nginx`，bind-mount `nginx/agentportal.conf`。这份配置由 provisioner
在**租户变更时自动重写并 reload**，手改会被覆盖。

```bash
ss -tlnp | grep :8890
docker exec agentportal-nginx nginx -t && docker exec agentportal-nginx nginx -s reload
```

| 现象 | 原因 | 处理 |
|---|---|---|
| 8890 起不来 / `nginx: [emerg]` | 端口被占，或已存在同名容器 | `ss -tlnp \| grep :8890`、`docker ps -a \| grep agentportal-nginx` |
| 页面能开但 `/ui` 白屏 / 刷新 404 | `public/ui` 未随代码分发，或 nginx 缺 SPA 回退段 | 确认 `public/ui/index.html` 存在；重跑 `install.sh` 后触发一次配置重写 |
| 员工端上传的附件 chip 一直显示「不可用」 | nginx 缺 `/ui/__openclaw__/assistant-media` 精确路由，请求落到 SPA 回退拿到 index.html | 该段由 provisioner 生成；**从旧版本升级时**需触发一次重写（管理端对任一租户「停用→启用」或「重建容器」），然后 `nginx -t && nginx -s reload` |
| 批量下发/安装请求 504 | 代理超时是默认 60s | 已在配置里设 1800s；若被手改覆盖，触发重写恢复 |

### 4.6 第六步：服务与权限

```bash
systemctl status agentportal-admin tenant-net-rules
journalctl -u agentportal-admin -f
```

运行用户 uid 必须与容器内 `node`（uid 1000）对齐：state 目录由宿主写入、容器读取，`openclaw.json`
会被收紧为 600，跨 uid 只能靠 ACL 而 ACL mask 会被 600 清空 → **gateway 永远不 ready**。
`install.sh` 已优先复用/创建 uid 1000 用户；已有机器手工修：

```bash
chown -R <运行用户> tenants
setfacl -R -m u:1000:rwX -m d:u:1000:rwX tenants
```

| 现象 | 原因 | 处理 |
|---|---|---|
| `agentportal-admin` 启动即挂，日志 `node: not found` / `Permission denied` | systemd 里的 node 在 `/root/.nvm` | 见 §4.2.1，重跑 `install.sh` |
| 开通后 `gateway 10.44.x.10:18789 health check timeout (180000ms)` | uid 不一致，容器写不进 state | 上面两条命令；必要时重开租户 |
| 开通/重启偶发探活超时但容器日志正常 | 上一次 `docker stop/restart` 留下 stale 状态锁，doctor 卡在等旧 Gateway | 新版已内置自愈（超时后 `recover-lock` + 重启一次）；仍失败看 `docker logs oc-<用户名>` |

### 4.7 第七步：首次登录

- 统一入口：`http://<部署机IP>:8890`（管理员与员工同一入口；`/oc/<用户名>/` 是内部反代通道，勿直访）
- 空库时登录页点「初始化系统默认数据」创建 `admin / Admin123!`，**登录后立即改密**；
  或设 `ALLOW_SELF_REGISTER=1` 让首个注册者成为管理员（受控分发场景设 0）。

## 5. 部署后必做

1. **模型配置**：管理端「模型配置」添加 provider/模型（`oc_model`）→「下发到全部租户」。
   目录为空时租户端**不显示任何模型**。
2. **凭据库**：录 API Key（AES 加密进 `oc_secret`，容器创建时 `-e` 注入）。部署包/仓库都不含密钥。
3. **智能体模板 + 配置同步**：模板是唯一事实来源；「所有租户」模式保存即覆盖模板，
   到「配置同步」页统一下发，`replace` 语义 = 模板里没有的托管路径会从租户删除。
4. **标准清单**：加入插件/技能 → 下发（运行中立即装，休眠记待办，新建租户自动补装）。
5. **媒体大小上限（可选）**：智能体配置 → 智能体设置 → 运行限制 →「媒体大小上限（MB）」，
   写 `agents.defaults.mediaMaxMb`。**留空 = 不写该字段**，沿用 gateway 默认：
   员工单文件上传上限约 **20MB**、智能体回传/生成文件暂存上限 **5MB**（超过会发送失败）；
   填写后两端同时按该值生效（1-512 整数）。该值属模板托管字段，单租户手改会在下次「配置同步」被模板收回。

## 6. 环境变量（.env）参考

| 分组 | 变量 | 说明 |
|---|---|---|
| 根目录 | `AGENTPORTAL_HOME` | 部署根，默认应用目录自身 |
| 数据库 | `DATABASE_URL` 等 7 项 | MySQL；`MYSQL_ROOT_PASSWORD` 必须与 URL 内密码一致 |
| 安全 | `TICKET_SECRET` | 统一入口 ticket 签名密钥（64 hex） |
| 安全 | `PANEL_SECRET_KEY` | 凭据库主密钥（≥32 字符），AES-256-GCM 加密 `oc_secret`；**更换会使既有密文失效** |
| 租户 | `TENANT_IMAGE` | 租户镜像，**必须写固定 tag**（如 `ghcr.io/openclaw/openclaw:2026.11.5`），勿用 `latest`；管理端「镜像升级」页设置的生效镜像（`oc_setting.active_image`）优先于它 |
| 租户 | `TENANT_STATE_ROOT` | 默认 `<home>/tenants` |
| 租户 | `TENANT_PORT_MIN/MAX` | 端口区间，idx=端口-18789 对应 `10.44.<idx>.0/24` 网段 |
| 租户 | `TENANT_PUBLIC_HOST` | 用户浏览器可达的部署机地址 |
| 租户 | `TENANT_ENTRY_PORT` | 统一入口端口（默认 8890） |
| 模型 | `TENANT_MODEL_*` | 已废弃（仅 `scripts/seed-running-model.mjs` 显式导入目录时使用） |
| nginx | `NGINX_CONTAINER` / `NGINX_CONF_PATH` | 入口容器名 / 配置文件路径 |
| 账号 | `ALLOW_SELF_REGISTER` | 门户自注册开关 |

完整注释见 `.env.example`。部署根可放任意位置，全部路径由 `AGENTPORTAL_HOME` 派生。

## 7. 版本升级

租户镜像**固定 tag 拉取，不是 `latest`**（默认 `ghcr.io/openclaw/openclaw:2026.11.5`）。生效版本优先级：

1. `oc_setting.active_image`（管理端「镜像升级」页点「设为生效镜像」写入）；
2. 未设置时回退 `.env` 的 `TENANT_IMAGE`。

升级步骤：

1. 改 `.env` 的 `TENANT_IMAGE` 到新 tag，并**提前把新镜像导进 `dist-images/` 或手工 pull 完**
   （不要指望升级时才拉，理由同 §4.1）；
2. `cd <应用目录> && sudo bash deploy/install.sh`（幂等：依赖/迁移/构建/重启，不会动数据）；
3. 「镜像升级」页确认生效镜像 = 新 tag（只改 `.env` 而不改这里，已升级过的环境不会变），
   再点「批量升级」重建容器（state 卷与镜像无关，升级不丢数据）；
4. 跨大版本升级后 CLI 安装参数可能变化，到「标准清单」重新下发一轮（已装且 spec 未变的会跳过）；
5. 升级后若页面/附件类功能异常，先触发一次 nginx 配置重写（§4.5），再 `nginx -t` 验证。

## 8. 多模板与部署包

### 8.1 多模板（一模板一配置）

模板按场景建（少而精，不按租户建）：`agent_template` 单表 + `name` 唯一，**一个模板 = 一份配置，
保存即覆盖**（无模板内版本历史）；留旧配置 = 「新建模板（从当前复制）」，回滚靠模板切换。
活跃模板由 `oc_setting["agent_template.active"]` 指针决定（同 `active_image` 模式）。

- **入口**：租户管理 → 智能体配置 → 页头「模板管理」：模板下拉 +「设为当前 / 新建（从选中复制）/
  导入 JSON / 导出 JSON / 删除」。
- **表单始终编辑活跃模板**：五个功能表单（模型/插件技能/MCP/智能体/容器）的「所有租户」模式自动跟随
  活跃指针，保存即覆盖该模板；编辑其它模板 = 先选中再「设为当前」。
- **切换活跃 ≠ 自动同步**：切指针后对账显示 drifted，需到「配置同步」页显式同步（防误覆盖）。
- **配置同步页可选模板**：对账以内容 diff 为唯一真相，每租户最近同步记录含模板名（`oc_tenant_sync.template_name`）。
- **导入/导出**：导出 JSON = `{name, note, files, filesHash, exportedAt}`（hash 按键序无关稳定序列化，
  往返一致）；导入经同一套 path 级校验，**同名覆盖（UI 先确认）、异名新建**。模板不含真实密钥
  （配置仅 `${NAME}` 引用，保存时强制校验）。
- **托管字段**见 `src/lib/tenant/agent-template.ts` 的 `MANAGED_PATHS`（模型、身份、压缩、媒体上限、
  provider、工具/联网、插件、技能、MCP、记忆、UI 偏好、网关代理认证），未包含的路径会在同步时从租户删除。

### 8.2 部署包（新服务器两步部署）

交付包 = `assets/deployment/template.json` + `packages.json`（随仓库进 git）。

```bash
# 源服务器导出（配置变更后重新生成）
node scripts/export-deployment.mjs

# 新服务器
sudo bash deploy/install.sh            # 装系统（依赖/镜像/迁移/构建/服务）
node scripts/seed-deployment.mjs       # 导入部署包（幂等）并设活跃模板
```

然后管理端三步：①「配置同步」同步全部租户；②「标准清单」下发全部；③「凭据库 / 模型配置」录 Key。
seed 幂等：模板不存在则写入；内容一致跳过；**内容不同也跳过并提示**（更新走 UI「导入 JSON」）；
清单按 `kind+spec` 查重跳过。也可纯 UI 完成导入。

## 9. 标准插件/技能包

- **入口**：租户管理 → 扩展 → 租户选择切「所有租户」→「标准清单」。
- **数据模型**：`oc_package`（`kind=plugin|skill` + `spec`，联合唯一，`enabled` 控制是否下发）、
  `oc_package_install`（租户 × 条目状态 `installed|pending|failed` + `error`）。
- **三种操作**：加入清单、批量下发（全部/指定租户）、启动补装（容器启动或新租户就绪后自动补 `pending`）。

| 租户状态 | 行为 | 落库 |
|---|---|---|
| 运行中 | 立即安装；同批插件只重启一次网关，技能无需重启 | `installed` / `failed` |
| 休眠（容器 stopped） | 不拉起容器，只记待办 | `pending` |
| 已装且 spec 未变 | 跳过 | 保持 `installed`（幂等） |
| 条目停用 | 不参与下发；已装的不自动卸载 | — |
| 安装失败 | 记录 `error`（截断 500 字符），可再次下发重试 | `failed` |

`spec` 来源识别：`@scope/name` 或短名 = ClawHub；`npm:包名[@版本]` = npm；`git:https://...` = Git 仓库；
`./路径` `/绝对路径` = 容器内本地目录；`skills-sh:...` = skills.sh。非 ClawHub 来源自动追加 `--force`。

> **国内网络**：容器内实测 `registry.npmjs.org` 可达但慢（约 6s/次），`github.com` 常不可达，
> `gitee.com` 与 `registry.npmmirror.com` 正常。npm 类建议镜像源，Git 类改 gitee 镜像地址。

产物落在 state 卷（`extensions/`、`git/`、`npm/`、`workspace/skills/`），容器重建不丢；新建租户靠清单补装。

## 10. 备份与恢复

- **数据库**：`docker exec admin-system-mysql mysqldump -uroot -p<PASSWORD> --single-transaction admin_system > backup.sql`
  （容器名以 `docker-compose.yml` 为准；沿用旧库容器时替换为实际名称，如 `ai-admin-mysql`）
- **租户数据**：整体打包应用目录下的 `tenants/`（每个用户一个子目录 = 其全部 state，含已装插件/技能）。
- **配置**：`.env` + `nginx/agentportal.conf`（后者可由租户列表重建）。

> 标准清单与凭据库都在数据库里，随 mysqldump 备份。凭据密文依赖 `PANEL_SECRET_KEY`，恢复必须沿用同一主密钥。

> **搬库陷阱**：只搬数据库不搬 `tenants/`，`oc_package_install` 仍记 `installed` 但产物文件不存在 →
> 下发判「已装跳过」，租户缺能力。必须连 `tenants/` 一起搬；做不到则先 `DELETE FROM oc_package_install;` 再重新下发。

## 11. 常用运维命令

```bash
systemctl status agentportal-admin tenant-net-rules
journalctl -u agentportal-admin -f
docker ps | grep oc-                                     # 租户容器
iptables -S DOCKER-USER | grep oc- | head                # 租户隔离防火墙（需 root）
docker exec agentportal-nginx nginx -t && docker exec agentportal-nginx nginx -s reload

# 迁移（部署机无 mysql 客户端时）
npx prisma db execute --file prisma/migrations/<目录>/migration.sql --schema prisma/schema.prisma

# 租户内查看已装插件/技能
docker exec -u node oc-<用户名> openclaw plugins list
docker exec -u node oc-<用户名> openclaw skills list

# 标准清单覆盖率
# SELECT p.kind, p.spec, SUM(i.status='installed') i, SUM(i.status='pending') p, SUM(i.status='failed') f
# FROM oc_package p LEFT JOIN oc_package_install i ON i.package_id=p.id GROUP BY p.id;

# 重新安装（保留数据，幂等）
sudo bash deploy/install.sh

# 彻底重来：会删除数据库（含清单、凭据密文），务必先备份
docker compose down -v && rm -f .env && sudo bash deploy/install.sh
```

## 12. 故障速查表

| 现象 | 原因 | 处理 |
|---|---|---|
| 安装长时间停在「拉取租户镜像」 | 国内到 `ghcr.io` 不通，等 1800s×3 源 | §4.1 离线导入镜像，或 `SKIP_IMAGE_PULL=1` 重跑 |
| `租户镜像准备失败` 后脚本退出 | 三个候选源全失败 | 同上；修好重跑（幂等，未动数据） |
| 构建 `Killed` / 无输出中断 | 内存不足被 OOM-killer 杀 | `NODE_OPTIONS=--max-old-space-size=4096 npm run build`，或加内存 |
| 构建卡住很久 | npm 源慢（大依赖树） | 换 `registry.npmmirror.com`；离线带 `node_modules` |
| `agentportal-admin` 起不来，`Could not find a production build` | 没构建或 `.next` 被清 | `npm run build` 后 `systemctl restart agentportal-admin` |
| `node: not found` / `Permission denied` | systemd 里的 node 在 `/root/.nvm` | §4.2.1 拷到 `/opt/node` 并建软链 |
| `PrismaConfigEnvError: DATABASE_URL` | 没有 `.env` | 跑 `install.sh` 或 `cp .env.example .env` |
| `MySQL 180s 内未就绪` | 慢盘初始化超时 / 密码与已初始化库不一致 | 看 `docker logs`；密码改过就 `compose down mysql` 重建 |
| `P1017: Server has closed the connection` | 初始化临时服务器被误判就绪（旧脚本） | 重跑 `install.sh`（已改走 TCP 检查） |
| `docker run timeout after 180000ms` | 宿主缺租户镜像，卡在拉取 | 补镜像后重开租户 |
| `gateway ... health check timeout (180000ms)` | uid 不一致（容器写不进 state），或 stale 状态锁 | §4.6 的 chown+setfacl；新版自带 recover-lock 自愈 |
| `address already in use`（MySQL/8890） | 端口被占 | 改 `DATABASE_PORT`/`TENANT_ENTRY_PORT`；`ss -tlnp` 定位 |
| `/ui` 404 / 白屏 | `public/ui` 未分发 | 确认目录入库（见 §4.3 历史坑） |
| 附件 chip 显示「不可用」 | 缺 `/ui/__openclaw__/assistant-media` 路由 | 触发 nginx 配置重写并 reload（§4.5） |
| 批量下发 504 | 代理超时被改回默认 | 触发重写恢复 1800s |
| `git` 报 `dubious ownership` | 目录已 chown 给运行用户 | `git config --global --add safe.directory <目录>` |
| `github.com` 拉取/推送超时 | `/etc/hosts` 写了失效 IP | 删除或更新该条目 |

## 13. 目录结构

```text
AgentVerseOS/                  # 部署根 = 管理端应用目录，全部资产统一在此
├── deploy/
│   ├── install.sh             # 一键安装脚本（幂等）
│   └── *.service.tpl          # systemd 服务模板（安装时渲染实际路径）
├── .env.example               # 环境变量模板（安装时生成 .env）
├── scripts/                   # 部署包导出/导入、防火墙规则、迁移、诊断、种子
├── assets/deployment/         # 部署包（template.json + packages.json）
├── dist-images/               # 离线镜像包（不入库，install.sh 自动 docker load）
├── nginx/agentportal.conf     # 统一入口配置（provisioner 自动生成，勿手改）
├── prisma/                    # schema.prisma + migrations/
├── public/ui/                 # OpenClaw control-ui 静态产物（必须入库，约 63MB）
├── tenants/<用户名>/           # 租户 state 卷（运行时生成，备份对象）
├── docker-compose.yml         # MySQL 8.4（admin-system-mysql）
└── src/
    ├── app/
    │   ├── (auth)/login/                # 登录、初始化、自注册
    │   ├── (admin)/admin/
    │   │   ├── page.tsx                 # 工作台
    │   │   ├── profile/ logs/{login,oper}/
    │   │   ├── system/{users,roles,menus,depts}/
    │   │   └── tenants/
    │   │       ├── containers/ image/   # 容器与网络 / 镜像升级
    │   │       ├── config/ models/ mcp/ sync/
    │   │       ├── extensions/          # 广场 / 标准清单 / 凭据库
    │   │       └── agents/ agent-config/ logs/
    │   └── api/{auth,admin/{system,tenants,secrets,packages},chat-handoff,ui}
    ├── components/{admin,auth,tenant,system,logs,profile,ui}/
    ├── lib/{auth,system,validators,tenant}/  logger.ts captcha.ts prisma.ts api.ts data-scope.ts
    └── generated/prisma/                # Prisma Client 输出目录
```

## 14. 技术栈与数据表

| 技术 | 用途 |
|---|---|
| Next.js 16 + React 19 | 全栈框架（App Router、Route Handlers） |
| Prisma 7 + `@prisma/adapter-mariadb` + MySQL 8.4 | ORM 与数据库 |
| Tailwind CSS 4 / Zod 4 / bcryptjs | 样式 / 校验 / 密码哈希 |
| @modelcontextprotocol/sdk | MCP 服务探测与配置 |
| Docker Engine + nginx 1.31 | 租户容器与统一入口 |

| 分组 | 表 |
|---|---|
| 组织与权限 | `sys_dept`、`sys_role`、`sys_menu`、`sys_user`、`sys_user_role`、`sys_role_menu` |
| 会话与审计 | `sys_user_session`、`sys_login_log`、`sys_oper_log` |
| 租户 | `sys_tenant`、`oc_tenant_sync`、`oc_tenant_policy_sync` |
| 平台配置 | `oc_model`、`oc_setting`、`oc_unified_policy`、`agent_template` |
| 凭据 | `oc_secret`（AES-256-GCM 密文） |
| 标准清单 | `oc_package`、`oc_package_install` |

## 15. 开发约定与安全

- 页面放 `src/app`，交互组件放 `src/components`，业务逻辑收敛到 `src/lib`；
- 新增接口同时补齐 Zod 校验、权限点（`requireApiPermission`）与 `logOperation` 日志；
- 租户侧配置一律走模板同步（托管路径见 `MANAGED_PATHS`），不直写 `openclaw.json`；
- 敏感值只进 `oc_secret`，明文仅出现在 `docker run -e`，禁止写日志、写配置或回传前端；
- 表结构变更需补迁移文件；
- 提交前执行 `npm run lint` 与 `npx tsc --noEmit`；
- `.env` 含密钥，严禁提交；生产必须启用 HTTPS，管理端 3001 建议仅内网可达；默认管理员密码首登即改。

```bash
npm run dev            # 本地开发（3000）
npm run build / start  # 生产构建 / 启动
npm run db:migrate     # Prisma 迁移
npm run db:generate    # 生成 Prisma Client（输出 src/generated/prisma）
```

本地开发：`cp .env.example .env` → `docker compose up -d mysql` → `npm install` → `npm run db:migrate` → `npm run dev`。

## License

MIT
