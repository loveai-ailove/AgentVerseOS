SET NAMES utf8mb4;
-- 标准插件/技能包清单 + 租户安装状态（2026-12-01）
-- 清单统一维护「该装哪些」，下发时运行中租户立即装、休眠租户记 pending 待启动补装。
-- 与本项目惯例一致：手工 DDL 应用，迁移文件仅作记录。
CREATE TABLE `oc_package` (
  `id` int NOT NULL AUTO_INCREMENT,
  `kind` varchar(16) NOT NULL,
  `spec` varchar(255) NOT NULL,
  `source_type` varchar(16) NOT NULL DEFAULT 'clawhub',
  `display_name` varchar(191) NULL,
  `version` varchar(64) NULL,
  `note` varchar(500) NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_by` varchar(191) NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `oc_package_kind_spec_key` (`kind`, `spec`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `oc_package_install` (
  `id` int NOT NULL AUTO_INCREMENT,
  `tenant_id` varchar(191) NOT NULL,
  `package_id` int NOT NULL,
  `kind` varchar(16) NOT NULL,
  `spec` varchar(255) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `error` varchar(500) NULL,
  `installed_at` datetime(3) NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `oc_package_install_tenant_id_package_id_key` (`tenant_id`, `package_id`),
  KEY `oc_package_install_status_idx` (`status`),
  CONSTRAINT `oc_package_install_package_id_fkey` FOREIGN KEY (`package_id`) REFERENCES `oc_package` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
