# 部署包（deployment package）

新服务器「两步部署」的交付载体：**智能体配置模板 + 标准插件/技能清单**。

| 文件 | 内容 | 来源 |
|---|---|---|
| `template.json` | 活跃模板最新版（管控字段集 + 人设 3 文件），`{name, version, note, files, filesHash, exportedAt}` | 管理端「智能体配置 → 导出 JSON」，或 `node scripts/export-deployment.mjs` |
| `packages.json` | 标准清单条目 `{items:[{kind, spec, sourceType, displayName, version, note, enabled}]}` | 管理端「标准清单 → 导出清单」，或同上脚本 |

**不含**：真实 API Key（配置仅 `${NAME}` 引用，新服务器在凭据库/模型配置另录）、
安装状态（`oc_package_install` 由新服务器下发时重建）、租户数据面（记忆/会话）、离线资产包。

## 新服务器使用流程

```bash
# 1. 装系统（含数据库迁移、镜像、服务）
bash deploy/install.sh
# 2. 导入部署包（幂等：模板内容一致跳过、清单 kind+spec 查重跳过；并设活跃模板）
node scripts/seed-deployment.mjs
```

然后到管理端完成两步下发（容器需通网）：

1. 「配置同步」→ 同步全部租户（模板管控字段 + 人设下发）；
2. 「标准清单」→ 勾选条目 → 下发全部（运行中立即装，休眠记待办、下次启动补装）。

最后在「凭据库」/「模型配置」录入 API Key。详见 `DEPLOY.md` §12。

## 更新部署包

源服务器配置变更后重新导出即可（UI 导出按钮或 CLI 脚本），随仓库提交：

```bash
node scripts/export-deployment.mjs            # 缺省导出活跃模板 + 全部清单到本目录
node scripts/export-deployment.mjs . 办公场景  # 也可指定其它模板名
```

> 权威存储仍是数据库；本目录 JSON 仅作交付/备份载体，不做文件双写。