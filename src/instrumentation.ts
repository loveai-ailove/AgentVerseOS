/**
 * Next.js instrumentation：server 启动时执行的幂等维护。
 * 目前职责：
 *  1. 补齐 P1 新增的租户管理菜单（存量库自动升级，无需手工加菜单）；
 *  2. 一次性迁移：模型目录为空时清理租户配置里遗留的 env 兜底模型段（2026-12-02）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    try {
      const { ensureTenantFeatureMenus } = await import("@/lib/system/menu-sync");
      void ensureTenantFeatureMenus();
    } catch (e) {
      console.warn("[instrumentation] 菜单同步未执行:", e);
    }
    try {
      const { pruneLegacyModelsOnBoot } = await import("@/lib/tenant/provision");
      void pruneLegacyModelsOnBoot();
    } catch (e) {
      console.warn("[instrumentation] 遗留模型清理未执行:", e);
    }
  }
}
