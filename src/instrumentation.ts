/**
 * Next.js instrumentation：server 启动时执行的幂等维护。
 * 目前职责：补齐 P1 新增的租户管理菜单（存量库自动升级，无需手工加菜单）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { ensureTenantFeatureMenus } = await import("@/lib/system/menu-sync");
      void ensureTenantFeatureMenus();
    } catch (e) {
      console.warn("[instrumentation] 菜单同步未执行:", e);
    }
  }
}
