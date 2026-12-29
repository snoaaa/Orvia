-- Idempotency key of a question and of a conversation created from the client (#289): a request repeated with
-- the same key (e.g. after the app was killed while sending a question asked offline) returns the existing row
-- instead of creating a second one. Additive and nullable: existing rows and the previous app version keep
-- working, and MySQL allows several NULLs in a unique index.
ALTER TABLE `conversations` ADD COLUMN `client_request_id` VARCHAR(36) NULL;
ALTER TABLE `messages` ADD COLUMN `client_request_id` VARCHAR(36) NULL;

CREATE UNIQUE INDEX `conversations_user_id_client_request_id_key` ON `conversations`(`user_id`, `client_request_id`);
CREATE UNIQUE INDEX `messages_conversation_id_client_request_id_key` ON `messages`(`conversation_id`, `client_request_id`);
