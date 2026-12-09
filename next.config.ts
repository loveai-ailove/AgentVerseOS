import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // dev 模式：允许非 localhost 来源（跨域访问页面时加载客户端 JS chunk / HMR）
  // 生产 next build/start 不受此影响
  allowedDevOrigins: [
    "192.168.10.129",
    "127.0.0.1",
    "localhost",
  ],

  // control-ui 入站/工作区附件：官方 UI 按 data-openclaw-control-ui-base-path=/ui
  // 拼出 /ui/__openclaw__/assistant-media 同源路径。但 Next App Router 约定以 _
  // 开头的目录为私有、不纳入路由，所以真实 handler 放在可路由的 /ui/api/assistant-media，
  // 这里把官方路径改写过去（query 原样保留）。与 nginx 的 location ^~ /ui/__openclaw__/
  // assistant-media 配套：nginx 负责精确转 Next 而非落 SPA 的 index.html 回退。
  async rewrites() {
    return [
      {
        source: "/ui/__openclaw__/assistant-media",
        destination: "/ui/api/assistant-media",
      },
    ];
  },
};

export default nextConfig;
