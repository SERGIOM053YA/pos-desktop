-- Migración propia: lo que Drizzle no expresa en el esquema.
-- 1) Índice por nombre sin distinguir mayúsculas.
CREATE INDEX `idx_products_name` ON `products` (`name` COLLATE NOCASE);
--> statement-breakpoint
-- 2) Búsqueda de texto completo (riesgo 24): FTS5 de contenido externo sobre products.
CREATE VIRTUAL TABLE `products_fts` USING fts5(
  name, description, content='products', content_rowid='id',
  tokenize = 'unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER `trg_products_fts_insert` AFTER INSERT ON `products` BEGIN
  INSERT INTO products_fts(rowid, name, description) VALUES (new.id, new.name, coalesce(new.description, ''));
END;
--> statement-breakpoint
CREATE TRIGGER `trg_products_fts_delete` AFTER DELETE ON `products` BEGIN
  INSERT INTO products_fts(products_fts, rowid, name, description) VALUES ('delete', old.id, old.name, coalesce(old.description, ''));
END;
--> statement-breakpoint
CREATE TRIGGER `trg_products_fts_update` AFTER UPDATE OF name, description ON `products` BEGIN
  INSERT INTO products_fts(products_fts, rowid, name, description) VALUES ('delete', old.id, old.name, coalesce(old.description, ''));
  INSERT INTO products_fts(rowid, name, description) VALUES (new.id, new.name, coalesce(new.description, ''));
END;
--> statement-breakpoint
-- 3) Auditoría de solo inserción para todos los roles (RN-024).
CREATE TRIGGER `trg_audit_no_update` BEFORE UPDATE ON `audit_logs`
BEGIN SELECT RAISE(ABORT, 'audit_logs es de solo insercion'); END;
--> statement-breakpoint
CREATE TRIGGER `trg_audit_no_delete` BEFORE DELETE ON `audit_logs`
BEGIN SELECT RAISE(ABORT, 'audit_logs es de solo insercion'); END;
