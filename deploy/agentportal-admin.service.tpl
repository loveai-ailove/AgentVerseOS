[Unit]
Description=AgentVerseOS admin panel (Next.js)
After=network.target docker.service
Wants=docker.service

[Service]
Type=simple
# 必须由 install.sh 渲染：{{APP_DIR}} {{NODE_BIN}} {{ADMIN_PORT}}
WorkingDirectory={{APP_DIR}}
EnvironmentFile={{APP_DIR}}/.env
ExecStart={{NODE_BIN}} {{APP_DIR}}/node_modules/.bin/next start -p {{ADMIN_PORT}}
Restart=on-failure
RestartSec=5
# 非特权运行（install.sh 创建 agentportal 用户并授权 docker/sudoers）
User={{RUN_USER}}
Group={{RUN_USER}}

[Install]
WantedBy=multi-user.target
