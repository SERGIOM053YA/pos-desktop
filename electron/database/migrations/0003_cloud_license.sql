-- Bloque 4C: respaldo cifrado en la nube (WebDAV) y licenciamiento Ed25519. No modifica migraciones anteriores.
-- 1) Estado de la licencia: una sola fila (id = 1). El token firmado se verifica con Ed25519 en cada lectura.
CREATE TABLE `license_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`license_token` text,
	`trial_started_at` text NOT NULL,
	`trial_machine_id` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`last_observed_at` text,
	`rollback_ms` integer DEFAULT 0 NOT NULL,
	`activity_floor_audit_id` integer DEFAULT 0 NOT NULL,
	`activity_floor_sale_id` integer DEFAULT 0 NOT NULL,
	`last_reset_issued_at` text,
	`updated_at` text NOT NULL,
	CONSTRAINT "license_state_singleton_check" CHECK(id = 1)
);
--> statement-breakpoint
-- 2) Historial de respaldos: estado en la nube y nuevo origen `cash_close` (respaldo al cerrar caja).
-- SQLite no permite cambiar un CHECK con ALTER TABLE: se reconstruye la tabla conservando ids y datos.
-- Ninguna tabla tiene llaves foráneas hacia `backups` ni triggers sobre ella, así que el cambio es seguro
-- dentro de la transacción de la migración.
CREATE TABLE `__new_backups` (
	`id` integer PRIMARY KEY NOT NULL,
	`file_path` text NOT NULL,
	`trigger` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`schema_version` text NOT NULL,
	`integrity_ok` integer NOT NULL,
	`user_id` integer,
	`created_at` text NOT NULL,
	`cloud_status` text,
	`cloud_uploaded_at` text,
	`cloud_remote_path` text,
	`cloud_error` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "backups_trigger_check" CHECK("trigger" IN ('manual','on_exit','pre_restore','cash_close')),
	CONSTRAINT "backups_integrity_check" CHECK(integrity_ok IN (0,1)),
	CONSTRAINT "backups_cloud_status_check" CHECK(cloud_status IS NULL OR cloud_status IN ('pending','uploaded','error'))
);
--> statement-breakpoint
INSERT INTO `__new_backups`("id", "file_path", "trigger", "size_bytes", "sha256", "schema_version", "integrity_ok", "user_id", "created_at")
SELECT "id", "file_path", "trigger", "size_bytes", "sha256", "schema_version", "integrity_ok", "user_id", "created_at" FROM `backups`;
--> statement-breakpoint
DROP TABLE `backups`;
--> statement-breakpoint
ALTER TABLE `__new_backups` RENAME TO `backups`;
