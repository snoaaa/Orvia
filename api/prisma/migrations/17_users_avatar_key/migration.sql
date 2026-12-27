-- Store only the relative storage key for a user's profile picture (the image binary lives in the avatars folder, never in the database).
ALTER TABLE `users` ADD COLUMN `avatar_key` VARCHAR(255) NULL;
