CREATE TABLE `permissions` (
	`id` integer PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`module` text NOT NULL,
	`description` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `permissions_key_unique` ON `permissions` (`key`);--> statement-breakpoint
CREATE TABLE `role_permissions` (
	`role_id` integer NOT NULL,
	`permission_id` integer NOT NULL,
	PRIMARY KEY(`role_id`, `permission_id`),
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `roles` (
	`id` integer PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	CONSTRAINT "roles_key_check" CHECK("key" IN ('superadmin','admin','seller'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `roles_key_unique` ON `roles` (`key`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text NOT NULL COLLATE NOCASE,
	`full_name` text NOT NULL,
	`password_hash` text NOT NULL,
	`recovery_code_hash` text,
	`role_id` integer NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`must_change_password` integer DEFAULT false NOT NULL,
	`failed_attempts` integer DEFAULT 0 NOT NULL,
	`locked_until` text,
	`last_login_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "users_is_active_check" CHECK(is_active IN (0,1)),
	CONSTRAINT "users_must_change_check" CHECK(must_change_password IN (0,1)),
	CONSTRAINT "users_failed_attempts_check" CHECK(failed_attempts >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
CREATE TABLE `categories` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL COLLATE NOCASE,
	`is_active` integer DEFAULT true NOT NULL,
	CONSTRAINT "categories_is_active_check" CHECK(is_active IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `categories_name_unique` ON `categories` (`name`);--> statement-breakpoint
CREATE TABLE `product_barcodes` (
	`id` integer PRIMARY KEY NOT NULL,
	`product_id` integer NOT NULL,
	`code` text NOT NULL,
	`type` text NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "product_barcodes_type_check" CHECK(type IN ('EAN13','UPCA','CODE128','INTERNAL')),
	CONSTRAINT "product_barcodes_is_primary_check" CHECK(is_primary IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `product_barcodes_code_unique` ON `product_barcodes` (`code`);--> statement-breakpoint
CREATE INDEX `idx_barcodes_product` ON `product_barcodes` (`product_id`);--> statement-breakpoint
CREATE TABLE `products` (
	`id` integer PRIMARY KEY NOT NULL,
	`internal_code` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`category_id` integer,
	`unit_id` integer NOT NULL,
	`purchase_price_ref` integer DEFAULT 0 NOT NULL,
	`wholesale_price` integer,
	`sale_price` integer NOT NULL,
	`min_stock` integer DEFAULT 0 NOT NULL,
	`is_perishable` integer DEFAULT false NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "products_name_check" CHECK(length(name) BETWEEN 2 AND 120),
	CONSTRAINT "products_purchase_price_check" CHECK(purchase_price_ref >= 0),
	CONSTRAINT "products_wholesale_price_check" CHECK(wholesale_price >= 0),
	CONSTRAINT "products_sale_price_check" CHECK(sale_price >= 0),
	CONSTRAINT "products_min_stock_check" CHECK(min_stock >= 0),
	CONSTRAINT "products_is_perishable_check" CHECK(is_perishable IN (0,1)),
	CONSTRAINT "products_is_active_check" CHECK(is_active IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `products_internal_code_unique` ON `products` (`internal_code`);--> statement-breakpoint
CREATE TABLE `units` (
	`id` integer PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`base_unit` text NOT NULL,
	`factor` integer NOT NULL,
	CONSTRAINT "units_base_unit_check" CHECK(base_unit IN ('piece','g','ml')),
	CONSTRAINT "units_factor_check" CHECK(factor > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `units_code_unique` ON `units` (`code`);--> statement-breakpoint
CREATE TABLE `inventory_batches` (
	`id` integer PRIMARY KEY NOT NULL,
	`product_id` integer NOT NULL,
	`lot_number` text,
	`qty_received` integer NOT NULL,
	`qty_available` integer NOT NULL,
	`unit_cost` integer NOT NULL,
	`received_at` text NOT NULL,
	`expires_at` text,
	`status` text DEFAULT 'active' NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "inventory_batches_qty_received_check" CHECK(qty_received > 0),
	CONSTRAINT "inventory_batches_qty_available_check" CHECK(qty_available >= 0 AND qty_available <= qty_received),
	CONSTRAINT "inventory_batches_unit_cost_check" CHECK(unit_cost >= 0),
	CONSTRAINT "inventory_batches_status_check" CHECK(status IN ('active','depleted','written_off'))
);
--> statement-breakpoint
CREATE INDEX `idx_batches_alloc` ON `inventory_batches` (`product_id`,`status`,`expires_at`,`received_at`);--> statement-breakpoint
CREATE TABLE `inventory_movements` (
	`id` integer PRIMARY KEY NOT NULL,
	`product_id` integer NOT NULL,
	`batch_id` integer,
	`type` text NOT NULL,
	`qty_delta` integer NOT NULL,
	`reason` text,
	`ref_table` text,
	`ref_id` integer,
	`user_id` integer NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `inventory_batches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "inventory_movements_type_check" CHECK(type IN ('receipt','sale','cancel','refund','adjust_in','adjust_out','waste')),
	CONSTRAINT "inventory_movements_qty_delta_check" CHECK(qty_delta <> 0),
	CONSTRAINT "inventory_movements_reason_check" CHECK(type NOT IN ('adjust_in','adjust_out','waste') OR coalesce(length(trim(reason)), 0) > 0)
);
--> statement-breakpoint
CREATE INDEX `idx_movements_product_date` ON `inventory_movements` (`product_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `stock_receipt_items` (
	`id` integer PRIMARY KEY NOT NULL,
	`receipt_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`batch_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`unit_cost` integer NOT NULL,
	FOREIGN KEY (`receipt_id`) REFERENCES `stock_receipts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `inventory_batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_receipt_items_qty_check" CHECK(qty > 0),
	CONSTRAINT "stock_receipt_items_unit_cost_check" CHECK(unit_cost >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_receipt_items_batch_id_unique` ON `stock_receipt_items` (`batch_id`);--> statement-breakpoint
CREATE TABLE `stock_receipts` (
	`id` integer PRIMARY KEY NOT NULL,
	`folio` text NOT NULL,
	`supplier_name` text,
	`notes` text,
	`user_id` integer NOT NULL,
	`received_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_receipts_folio_unique` ON `stock_receipts` (`folio`);--> statement-breakpoint
CREATE TABLE `cash_movements` (
	`id` integer PRIMARY KEY NOT NULL,
	`cash_register_id` integer NOT NULL,
	`type` text NOT NULL,
	`amount` integer NOT NULL,
	`reason` text NOT NULL,
	`user_id` integer NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`cash_register_id`) REFERENCES `cash_registers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cash_movements_type_check" CHECK(type IN ('in','out')),
	CONSTRAINT "cash_movements_amount_check" CHECK(amount > 0)
);
--> statement-breakpoint
CREATE TABLE `cash_registers` (
	`id` integer PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`opened_by` integer NOT NULL,
	`opened_at` text NOT NULL,
	`opening_amount` integer NOT NULL,
	`opening_notes` text,
	`closed_by` integer,
	`closed_at` text,
	`expected_cash` integer,
	`counted_cash` integer,
	`difference` integer,
	`confirmed_transfers` integer,
	`total_sales` integer,
	`closing_notes` text,
	FOREIGN KEY (`opened_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`closed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cash_registers_status_check" CHECK(status IN ('open','closed')),
	CONSTRAINT "cash_registers_opening_amount_check" CHECK(opening_amount >= 0),
	CONSTRAINT "cash_registers_counted_cash_check" CHECK(counted_cash >= 0),
	CONSTRAINT "cash_registers_difference_notes_check" CHECK(difference IS NULL OR difference = 0 OR coalesce(length(trim(closing_notes)), 0) > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_one_open_register` ON `cash_registers` (`status`) WHERE status = 'open';--> statement-breakpoint
CREATE TABLE `payments` (
	`id` integer PRIMARY KEY NOT NULL,
	`sale_id` integer NOT NULL,
	`method` text NOT NULL,
	`amount` integer NOT NULL,
	`received_amount` integer,
	`change_amount` integer,
	`bank_reference` text,
	`transfer_at` text,
	`status` text NOT NULL,
	`registered_by` integer NOT NULL,
	`verified_by` integer,
	`verified_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`registered_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`verified_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "payments_method_check" CHECK(method IN ('cash','transfer')),
	CONSTRAINT "payments_amount_check" CHECK(amount > 0),
	CONSTRAINT "payments_status_check" CHECK(status IN ('confirmed','pending','rejected')),
	CONSTRAINT "payments_cash_check" CHECK(method <> 'cash' OR (status = 'confirmed' AND received_amount IS NOT NULL AND change_amount IS NOT NULL AND received_amount - change_amount = amount)),
	CONSTRAINT "payments_transfer_check" CHECK(method <> 'transfer' OR coalesce(length(trim(bank_reference)), 0) > 0)
);
--> statement-breakpoint
CREATE INDEX `idx_payments_pending` ON `payments` (`status`) WHERE status = 'pending';--> statement-breakpoint
CREATE TABLE `refund_items` (
	`id` integer PRIMARY KEY NOT NULL,
	`refund_id` integer NOT NULL,
	`sale_detail_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`amount` integer NOT NULL,
	`restock` integer NOT NULL,
	FOREIGN KEY (`refund_id`) REFERENCES `refunds`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sale_detail_id`) REFERENCES `sale_details`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "refund_items_qty_check" CHECK(qty > 0),
	CONSTRAINT "refund_items_amount_check" CHECK(amount >= 0),
	CONSTRAINT "refund_items_restock_check" CHECK(restock IN (0,1))
);
--> statement-breakpoint
CREATE TABLE `refunds` (
	`id` integer PRIMARY KEY NOT NULL,
	`sale_id` integer NOT NULL,
	`cash_register_id` integer NOT NULL,
	`method` text NOT NULL,
	`total` integer NOT NULL,
	`reason` text NOT NULL,
	`user_id` integer NOT NULL,
	`authorized_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cash_register_id`) REFERENCES `cash_registers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`authorized_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "refunds_method_check" CHECK(method IN ('cash','transfer')),
	CONSTRAINT "refunds_total_check" CHECK(total > 0)
);
--> statement-breakpoint
CREATE TABLE `sale_detail_batches` (
	`id` integer PRIMARY KEY NOT NULL,
	`sale_detail_id` integer NOT NULL,
	`batch_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`unit_cost` integer NOT NULL,
	`cost_amount` integer NOT NULL,
	FOREIGN KEY (`sale_detail_id`) REFERENCES `sale_details`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `inventory_batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sale_detail_batches_qty_check" CHECK(qty > 0)
);
--> statement-breakpoint
CREATE TABLE `sale_details` (
	`id` integer PRIMARY KEY NOT NULL,
	`sale_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`product_name` text NOT NULL,
	`unit_factor` integer NOT NULL,
	`qty` integer NOT NULL,
	`unit_price` integer NOT NULL,
	`price_type` text NOT NULL,
	`discount_amount` integer DEFAULT 0 NOT NULL,
	`line_total` integer NOT NULL,
	`qty_refunded` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sale_details_qty_check" CHECK(qty > 0),
	CONSTRAINT "sale_details_unit_price_check" CHECK(unit_price >= 0),
	CONSTRAINT "sale_details_price_type_check" CHECK(price_type IN ('retail','wholesale')),
	CONSTRAINT "sale_details_discount_check" CHECK(discount_amount >= 0),
	CONSTRAINT "sale_details_line_total_check" CHECK(line_total >= 0),
	CONSTRAINT "sale_details_qty_refunded_check" CHECK(qty_refunded BETWEEN 0 AND qty)
);
--> statement-breakpoint
CREATE TABLE `sales` (
	`id` integer PRIMARY KEY NOT NULL,
	`folio` text,
	`cash_register_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`status` text NOT NULL,
	`subtotal` integer NOT NULL,
	`discount_total` integer DEFAULT 0 NOT NULL,
	`total` integer NOT NULL,
	`authorized_by` integer,
	`created_at` text NOT NULL,
	`completed_at` text,
	`cancelled_at` text,
	`cancelled_by` integer,
	`cancel_reason` text,
	FOREIGN KEY (`cash_register_id`) REFERENCES `cash_registers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`authorized_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cancelled_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_status_check" CHECK(status IN ('held','completed','cancelled','partially_refunded','refunded')),
	CONSTRAINT "sales_subtotal_check" CHECK(subtotal >= 0),
	CONSTRAINT "sales_discount_total_check" CHECK(discount_total >= 0),
	CONSTRAINT "sales_total_nonneg_check" CHECK(total >= 0),
	CONSTRAINT "sales_total_check" CHECK(total = subtotal - discount_total)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sales_folio_unique` ON `sales` (`folio`);--> statement-breakpoint
CREATE INDEX `idx_sales_completed` ON `sales` (`completed_at`);--> statement-breakpoint
CREATE INDEX `idx_sales_register` ON `sales` (`cash_register_id`);--> statement-breakpoint
CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_by` integer,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "app_settings_value_check" CHECK(json_valid(value))
);
--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` integer PRIMARY KEY NOT NULL,
	`user_id` integer,
	`authorized_by` integer,
	`action` text NOT NULL,
	`module` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` integer,
	`old_data` text,
	`new_data` text,
	`reason` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`authorized_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "audit_logs_old_data_check" CHECK(old_data IS NULL OR json_valid(old_data)),
	CONSTRAINT "audit_logs_new_data_check" CHECK(new_data IS NULL OR json_valid(new_data))
);
--> statement-breakpoint
CREATE INDEX `idx_audit_entity` ON `audit_logs` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `idx_audit_date` ON `audit_logs` (`created_at`);--> statement-breakpoint
CREATE TABLE `backups` (
	`id` integer PRIMARY KEY NOT NULL,
	`file_path` text NOT NULL,
	`trigger` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`schema_version` text NOT NULL,
	`integrity_ok` integer NOT NULL,
	`user_id` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "backups_trigger_check" CHECK("trigger" IN ('manual','on_exit','pre_restore')),
	CONSTRAINT "backups_integrity_check" CHECK(integrity_ok IN (0,1))
);
--> statement-breakpoint
CREATE TABLE `sequences` (
	`name` text PRIMARY KEY NOT NULL,
	`last_value` integer DEFAULT 0 NOT NULL
);
