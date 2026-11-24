import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // dev 模式：允许非 localhost 来源（跨域访问页面时加载客户端 JS chunk / HMR）
  // 生产 next build/start 不受此影响
  allowedDevOrigins: [
    "192.168.10.129",
    "127.0.0.1",
    "localhost",
  ],
};

export default nextConfig;
