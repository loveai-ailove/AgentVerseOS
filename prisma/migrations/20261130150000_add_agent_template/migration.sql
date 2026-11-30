SET NAMES utf8mb4;
-- 智能体配置模板（2026-11-30：厂家统一管控的唯一事实来源，版本化保存，同步下发到全部租户）
-- 与本项目惯例一致：手工 DDL 应用，迁移文件仅作记录。
CREATE TABLE `agent_template` (
  `id` int NOT NULL AUTO_INCREMENT,
  `version` int NOT NULL,
  `files` json NOT NULL,
  `files_hash` varchar(64) NOT NULL,
  `note` text NULL,
  `created_by` varchar(191) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `agent_template_version_key` (`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 租户同步状态：对账结果 + 最后成功同步的模板版本
CREATE TABLE `oc_tenant_sync` (
  `id` int NOT NULL AUTO_INCREMENT,
  `tenant_id` varchar(191) NOT NULL,
  `template_version` int NOT NULL,
  `status` varchar(32) NOT NULL,
  `detail` json NULL,
  `synced_at` datetime(3) NULL,
  `checked_at` datetime(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `oc_tenant_sync_tenant_id_key` (`tenant_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
