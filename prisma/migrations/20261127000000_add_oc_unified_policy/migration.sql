-- 统一策略（2026-11-27：管理端"所有租户"保存的唯一真相源 + 各租户一致性比对）
-- 与本项目惯例一致：db push / 手工 DDL 应用，迁移文件仅作记录。
CREATE TABLE `oc_unified_policy` (
  `id` varchar(64) NOT NULL,
  `payload` json NOT NULL,
  `hash` varchar(64) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `oc_tenant_policy_sync` (
  `tenant_id` varchar(191) NOT NULL,
  `hash` varchar(64) NOT NULL,
  `applied_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`tenant_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
