import { zlibSync } from 'fflate'

export type RgbaStrip = {
  height: number
  data: Uint8Array | Uint8ClampedArray
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array, initial = 0xffffffff): number => {
  let c = initial >>> 0
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

const crc32Parts = (parts: readonly Uint8Array[]): number => {
  let c = 0xffffffff
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      c = CRC_TABLE[(c ^ part[i]) & 0xff] ^ (c >>> 8)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

const writeUint32BE = (target: Uint8Array, offset: number, value: number): void => {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

const createPngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ])
  const chunk = new Uint8Array(12 + data.length)
  writeUint32BE(chunk, 0, data.length)
  chunk.set(typeBytes, 4)
  chunk.set(data, 8)
  const crc = data.length > 0 ? crc32Parts([typeBytes, data]) : crc32(typeBytes)
  writeUint32BE(chunk, 8 + data.length, crc)
  return chunk
}

/**
 * 将多个分段光栅化后的 RGBA 像素条直接拼接并编码为单张标准 PNG 字节流。
 * 因为 PNG 的 IHDR 高度为 32 位整数，可彻底规避浏览器单 Canvas 16,384px 高度截断与面积上限问题。
 */
export const encodePngFromRgbaStrips = (
  width: number,
  strips: readonly RgbaStrip[]
): Uint8Array => {
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`Invalid PNG width: ${width}`)
  }
  const totalHeight = strips.reduce((sum, strip) => sum + strip.height, 0)
  if (!Number.isInteger(totalHeight) || totalHeight <= 0) {
    throw new Error(`Invalid PNG total height: ${totalHeight}`)
  }

  const rowStride = width * 4
  const scanlineStride = rowStride + 1
  const rawScanlines = new Uint8Array(scanlineStride * totalHeight)

  let destRow = 0
  for (const strip of strips) {
    const expectedLen = strip.height * rowStride
    if (strip.data.length < expectedLen) {
      throw new Error('RGBA strip data length mismatch')
    }
    for (let y = 0; y < strip.height; y++) {
      const destOffset = destRow * scanlineStride
      rawScanlines[destOffset] = 0 // Filter type 0 (None)
      rawScanlines.set(
        strip.data.subarray(y * rowStride, (y + 1) * rowStride),
        destOffset + 1
      )
      destRow += 1
    }
  }

  const ihdrData = new Uint8Array(13)
  writeUint32BE(ihdrData, 0, width)
  writeUint32BE(ihdrData, 4, totalHeight)
  ihdrData[8] = 8 // bit depth
  ihdrData[9] = 6 // color type: RGBA
  ihdrData[10] = 0 // compression method: deflate
  ihdrData[11] = 0 // filter method: adaptive
  ihdrData[12] = 0 // interlace: none

  const ihdrChunk = createPngChunk('IHDR', ihdrData)
  const compressed = zlibSync(rawScanlines, { level: 6 })
  const idatChunk = createPngChunk('IDAT', compressed)
  const iendChunk = createPngChunk('IEND', new Uint8Array(0))

  const output = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length
  )
  let offset = 0
  output.set(PNG_SIGNATURE, offset)
  offset += PNG_SIGNATURE.length
  output.set(ihdrChunk, offset)
  offset += ihdrChunk.length
  output.set(idatChunk, offset)
  offset += idatChunk.length
  output.set(iendChunk, offset)
  return output
}
