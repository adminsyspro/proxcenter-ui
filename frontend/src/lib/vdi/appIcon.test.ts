/** The icon of an application: whatever a guest or a browser sent, a small PNG of ours or nothing. */
import { createHash } from 'node:crypto'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { appIcon, ICON_RECEIVED_MAX, iconFromUri, iconUri } from './appIcon'

const plain = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: '#1e293b' } })
const noise = (side: number) => sharp(createHash('shake256', { outputLength: side * side * 4 }).update('noise').digest(), { raw: { width: side, height: side, channels: 4 } })
const about = (png: Buffer | null) => sharp(png!).metadata()

describe('appIcon', () => {
  it.each([[32, 32], [64, 64], [256, 256], [200, 50]])('makes a PNG of 64 px of one of %i by %i', async (width, height) => {
    expect(await about(await appIcon(await plain(width, height).png().toBuffer()))).toMatchObject({ format: 'png', width: 64, height: 64 })
  })

  it('keeps what is transparent', async () => {
    const icon = await appIcon(await plain(200, 50).png().toBuffer())
    const { data } = await sharp(icon!).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect([data[3], data[(32 * 64 + 32) * 4 + 3]]).toEqual([0, 255])
  })

  it('takes 6 KiB at most, for the busiest picture too', async () => {
    const source = await noise(64).png().toBuffer()
    expect(source.length).toBeGreaterThan(6 * 1024)
    const icon = await appIcon(source)
    expect(icon!.length).toBeLessThanOrEqual(6 * 1024)
    expect(await about(icon)).toMatchObject({ format: 'png', width: 64, height: 64 })
  })

  it('leaves out what the file says beside the picture', async () => {
    const source = await plain(64, 64).withExif({ IFD0: { Copyright: 'somebody-else' } }).png().toBuffer()
    expect((await about(source)).exif).toBeDefined()
    expect((await about(await appIcon(source))).exif).toBeUndefined()
  })

  it('is nothing for what is no picture, or a cut one', async () => {
    const png = await noise(64).png().toBuffer()
    for (const source of [Buffer.alloc(0), Buffer.from('MZ not a picture'), png.subarray(0, 8), png.subarray(0, png.length / 2)]) expect(await appIcon(source)).toBeNull()
  })

  it('is nothing for a picture that is no PNG', async () => {
    expect(await appIcon(await plain(64, 64).jpeg().toBuffer())).toBeNull()
    expect(await appIcon(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>'))).toBeNull()
  })

  it.each([[20_000, 20_000], [20_000, 1]])('is nothing for a small file of %i by %i px', async (width, height) => {
    const bomb = await sharp({ create: { width, height, channels: 3, background: '#000' }, limitInputPixels: false }).png({ palette: true, colours: 2, compressionLevel: 9 }).toBuffer()
    expect(bomb.length).toBeLessThan(ICON_RECEIVED_MAX)
    expect(await appIcon(bomb)).toBeNull()
  }, 60_000)

  it('is nothing past 64 KiB', async () => {
    const source = await noise(150).png().toBuffer()
    expect(source.length).toBeGreaterThan(ICON_RECEIVED_MAX)
    expect(await appIcon(source)).toBeNull()
  })
})

describe('the address of an icon', () => {
  it('goes and comes back, re-encoded', async () => {
    const png = await plain(48, 48).png().toBuffer()
    expect(iconUri(null)).toBeNull()
    expect(iconUri(png)).toBe(`data:image/png;base64,${png.toString('base64')}`)
    expect(await about(await iconFromUri(iconUri(png)!))).toMatchObject({ format: 'png', width: 64 })
  })

  it('is nothing for another address', async () => {
    const png = (await plain(48, 48).png().toBuffer()).toString('base64')
    for (const uri of ['', png, `data:image/svg+xml;base64,${png}`, 'https://x.test/a.png', `data:image/png;base64,${'A'.repeat(200_000)}`]) expect(await iconFromUri(uri)).toBeNull()
  })
})
