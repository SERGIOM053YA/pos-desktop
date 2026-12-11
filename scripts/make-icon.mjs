/**
 * Genera build/icon.ico (PKG-001) sin dependencias: dibuja el logotipo de POS Desktop
 * (ticket térmico sobre un cuadro azul primario, igual que src/components/AppLogo.tsx)
 * con supermuestreo y lo empaqueta en un ICO multi-resolución estándar de Windows.
 *
 *   16, 32, 48, 64, 128 px → mapa de bits BGRA de 32 bits con máscara AND
 *   256 px                → PNG (formato que Windows espera para 256×256)
 *
 * Uso: npm run icon
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const SIZES = [16, 32, 48, 64, 128, 256]
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'icon.ico')

const PRIMARY = [0x1d, 0x4e, 0xd8]
const WHITE = [0xff, 0xff, 0xff]
const LINE = [0x93, 0xc5, 0xfd]

/* ---- Geometría en un lienzo de 64 × 64 unidades (la misma del SVG) ---- */

function inRoundedRect(x, y, rx, ry, w, h, r) {
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false
  const cx = Math.min(Math.max(x, rx + r), rx + w - r)
  const cy = Math.min(Math.max(y, ry + r), ry + h - r)
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

// Ticket con borde inferior dentado.
const RECEIPT = [
  [18, 10], [46, 10], [47.4, 10.6], [48, 12], [48, 52], [43, 48], [38, 52], [32, 48],
  [26, 52], [21, 48], [16, 52], [16, 12], [16.6, 10.6]
]

function inPolygon(x, y, pts) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/** Color del punto (x, y) o null si es transparente. Las capas de arriba se evalúan primero. */
function colorAt(x, y, size) {
  if (!inRoundedRect(x, y, 0, 0, 64, 64, 14)) return null
  if (inPolygon(x, y, RECEIPT)) {
    // En tamaños chicos se omiten las líneas finas para que el icono no se vea sucio.
    if (inRoundedRect(x, y, 22, 39, 20, 4, 2)) return PRIMARY
    if (size >= 32) {
      if (inRoundedRect(x, y, 22, 17, 20, 3, 1.5)) return LINE
      if (inRoundedRect(x, y, 22, 24, 14, 3, 1.5)) return LINE
      if (inRoundedRect(x, y, 22, 31, 17, 3, 1.5)) return LINE
    }
    return WHITE
  }
  return PRIMARY
}

/** Rasteriza a RGBA (fila superior primero) con supermuestreo de 8 × 8 por píxel. */
function render(size) {
  const ss = 8
  const px = new Uint8Array(size * size * 4)
  const scale = 64 / size
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = colorAt((pxl + (sx + 0.5) / ss) * scale, (py + (sy + 0.5) / ss) * scale, size)
          if (!c) continue
          r += c[0]
          g += c[1]
          b += c[2]
          a += 1
        }
      }
      const i = (py * size + pxl) * 4
      if (a > 0) {
        px[i] = Math.round(r / a)
        px[i + 1] = Math.round(g / a)
        px[i + 2] = Math.round(b / a)
        px[i + 3] = Math.round((a / (ss * ss)) * 255)
      }
    }
  }
  return px
}

/* ---- PNG ---- */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bits por canal
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0 // filtro: ninguno
    Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/* ---- BMP de icono (DIB de 32 bits, filas de abajo hacia arriba, con máscara AND) ---- */

function bmp(size, rgba) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8) // alto doble: color + máscara
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  const maskRow = Math.ceil(size / 32) * 4
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20)
  const pixels = Buffer.alloc(size * size * 4)
  const mask = Buffer.alloc(maskRow * size)
  for (let y = 0; y < size; y++) {
    const src = (size - 1 - y) * size * 4
    for (let x = 0; x < size; x++) {
      const s = src + x * 4
      const d = (y * size + x) * 4
      pixels[d] = rgba[s + 2]
      pixels[d + 1] = rgba[s + 1]
      pixels[d + 2] = rgba[s]
      pixels[d + 3] = rgba[s + 3]
      if (rgba[s + 3] === 0) mask[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7)
    }
  }
  return Buffer.concat([header, pixels, mask])
}

/* ---- ICO ---- */

const images = SIZES.map((size) => {
  const rgba = render(size)
  return { size, data: size >= 256 ? png(size, rgba) : bmp(size, rgba) }
})

const dir = Buffer.alloc(6 + images.length * 16)
dir.writeUInt16LE(0, 0)
dir.writeUInt16LE(1, 2) // tipo: icono
dir.writeUInt16LE(images.length, 4)
let offset = dir.length
images.forEach(({ size, data }, i) => {
  const e = 6 + i * 16
  dir[e] = size >= 256 ? 0 : size
  dir[e + 1] = size >= 256 ? 0 : size
  dir[e + 2] = 0
  dir[e + 3] = 0
  dir.writeUInt16LE(1, e + 4)
  dir.writeUInt16LE(32, e + 6)
  dir.writeUInt32LE(data.length, e + 8)
  dir.writeUInt32LE(offset, e + 12)
  offset += data.length
})

mkdirSync(dirname(OUT), { recursive: true })
const ico = Buffer.concat([dir, ...images.map((i) => i.data)])
writeFileSync(OUT, ico)
console.log(`build/icon.ico: ${SIZES.join(', ')} px · ${ico.length} bytes`)
