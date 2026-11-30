-- 平台模型目录 + 键值设置（qchat 管理后台功能搬迁，2026-11-25）
-- 注意：本项目库存在 AgentVerse 遗留漂移（ai_model 等表已应用但迁移文件不在本地目录），
-- prisma migrate dev 会要求 reset，故本项目实际用 db push / 手工 DDL + 手工迁移记录。
CREATE TABLE `oc_model` (
  `id` varchar(191) NOT NULL,
  `provider_id` varchar(64) NOT NULL,
  `model_id` varchar(128) NOT NULL,
  `base_url` varchar(255) NOT NULL,
  `api_key` varchar(255) NOT NULL,
  `api` varchar(32) NOT NULL DEFAULT 'openai-completions',
  `display_name` varchar(128) NOT NULL,
  `ctx` int NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `oc_setting` (
  `key` varchar(64) NOT NULL,
  `value` varchar(512) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
