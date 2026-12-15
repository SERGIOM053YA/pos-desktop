-- Bloque 4A: imagen del producto. Solo se guarda el nombre relativo `<uuid>.<ext>` del archivo que vive en
-- <userData>/product-images/; nunca rutas absolutas ni base64. El CHECK impide guardar separadores o `..`.
ALTER TABLE `products` ADD COLUMN `image_path` text CHECK (
  `image_path` IS NULL OR (
    length(`image_path`) BETWEEN 40 AND 41
    AND `image_path` NOT LIKE '%/%'
    AND `image_path` NOT LIKE '%\%'
    AND `image_path` NOT LIKE '%..%'
    AND (`image_path` LIKE '%.png' OR `image_path` LIKE '%.jpg' OR `image_path` LIKE '%.webp')
  )
);
