SET NAMES utf8mb4;
-- 统一凭据库（2026-12-01：技能/插件/MCP 的 API Key 等环境变量）
-- 与本项目惯例一致：手工 DDL 应用，迁移文件仅作记录。
CREATE TABLE `oc_secret` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL,
  `value_enc` text NOT NULL,
  `category` varchar(32) NOT NULL DEFAULT 'custom',
  `note` varchar(500) NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `oc_secret_name_key` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
