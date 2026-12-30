-- AR assistance (spec §8): fiches with versioned steps, markers and intervention history; new permissions.

-- CreateTable
CREATE TABLE `ar_fiches` (
    `id` VARCHAR(191) NOT NULL,
    `space_id` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `description` TEXT NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'draft',
    `marker_code` VARCHAR(191) NOT NULL,
    `reference_image_key` VARCHAR(255) NULL,
    `reference_image_mime_type` VARCHAR(64) NULL,
    `created_by_id` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    `deleted_at` DATETIME(3) NULL,

    UNIQUE INDEX `ar_fiches_marker_code_key`(`marker_code`),
    INDEX `ar_fiches_space_id_status_deleted_at_idx`(`space_id`, `status`, `deleted_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ar_steps` (
    `id` VARCHAR(191) NOT NULL,
    `fiche_id` VARCHAR(191) NOT NULL,
    `position` INTEGER NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `instruction` TEXT NOT NULL,
    `warning` TEXT NULL,
    `marker_json` JSON NULL,
    `evidence_query` VARCHAR(191) NULL,
    `evidence_document_id` VARCHAR(191) NULL,
    `evidence_version_id` VARCHAR(191) NULL,
    `evidence_page_or_image_id` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ar_steps_fiche_id_position_idx`(`fiche_id`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ar_interventions` (
    `id` VARCHAR(191) NOT NULL,
    `fiche_id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `device_id` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'in_progress',
    `confirmed_steps` JSON NULL,
    `note` TEXT NULL,
    `photo_key` VARCHAR(255) NULL,
    `photo_mime_type` VARCHAR(64) NULL,
    `photo_annotations` JSON NULL,
    `started_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `completed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ar_interventions_user_id_started_at_idx`(`user_id`, `started_at`),
    INDEX `ar_interventions_fiche_id_started_at_idx`(`fiche_id`, `started_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ar_fiches` ADD CONSTRAINT `ar_fiches_space_id_fkey` FOREIGN KEY (`space_id`) REFERENCES `spaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ar_fiches` ADD CONSTRAINT `ar_fiches_created_by_id_fkey` FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ar_steps` ADD CONSTRAINT `ar_steps_fiche_id_fkey` FOREIGN KEY (`fiche_id`) REFERENCES `ar_fiches`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ar_interventions` ADD CONSTRAINT `ar_interventions_fiche_id_fkey` FOREIGN KEY (`fiche_id`) REFERENCES `ar_fiches`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ar_interventions` ADD CONSTRAINT `ar_interventions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Permissions for the AR feature (ar:manage for platforms/schools/content, ar:use for all mobile roles)
INSERT IGNORE INTO `permissions` (`id`, `code`, `description`, `created_at`, `updated_at`) VALUES
  (UUID(), 'ar:use', 'Use AR assistance on the mobile app (fiches, evidence, interventions)', NOW(3), NOW(3)),
  (UUID(), 'ar:manage', 'Manage AR fiches, steps, markers and view field interventions', NOW(3), NOW(3));

INSERT IGNORE INTO `role_permissions` (`id`, `role_id`, `permission_id`, `created_at`, `updated_at`)
SELECT UUID(), r.`id`, p.`id`, NOW(3), NOW(3)
FROM `roles` r
JOIN `permissions` p ON p.`code` IN ('ar:use', 'ar:manage')
WHERE (p.`code` = 'ar:use' AND r.`name` IN ('PLATFORM_ADMIN', 'SCHOOL_ADMIN', 'CONTENT_MANAGER', 'STAFF', 'STUDENT', 'PARENT_GUEST'))
   OR (p.`code` = 'ar:manage' AND r.`name` IN ('PLATFORM_ADMIN', 'SCHOOL_ADMIN', 'CONTENT_MANAGER'));
