import { colord } from 'colord'
import { describe, it, expect, beforeEach } from 'vitest'
import { getTagColors, cleanupRegistry } from '../../src/utils/tagColors'

function clearMap() {
  localStorage.removeItem('flowboard-tag-colors')
  localStorage.removeItem('tag-color-map')
}

beforeEach(() => {
  clearMap()
})

const getLightTagColors = (tag: string) => getTagColors(tag, 'light')

describe('getTagColors', () => {
  it('should return deterministic valid color strings', () => {
    const { text, backgroundColor } = getLightTagColors('test')
    expect(typeof text).toBe('string')
    expect(typeof backgroundColor).toBe('string')
    expect(text).toMatch(/^#[0-9A-Fa-f]{6}$/)
    expect(backgroundColor).toMatch(/^#[0-9A-Fa-f]{8}$/)
    expect(getLightTagColors('test')).toEqual({ text, backgroundColor })
  })

  it('keeps tag text readable in either theme without changing its assignment', () => {
    const light = getTagColors('contrast', 'light')
    const assignment = localStorage.getItem('flowboard-tag-colors')
    const dark = getTagColors('contrast', 'dark')

    expect(colord(light.text).isReadable('#F4F6FB', { level: 'AA', size: 'normal' })).toBe(true)
    expect(colord(dark.text).isReadable('#0D0D12', { level: 'AA', size: 'normal' })).toBe(true)
    expect(light.text).not.toBe(dark.text)
    expect(localStorage.getItem('flowboard-tag-colors')).toBe(assignment)
  })

  it('should assign unique colors to different tags', () => {
    const tags = ['念柚', '测试', '五六七', '三四五', '地图', '方斯', '霸遇', '大亨']
    const colors = tags.map((tag) => getLightTagColors(tag).text)
    const unique = new Set(colors)
    expect(unique.size).toBe(tags.length)
  })

  it('should switch to generated colors after palette is full', () => {
    const tags = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10', 't11']
    const colors = tags.map((tag) => getLightTagColors(tag).text)

    expect(new Set(colors.slice(0, 10)).size).toBe(10)
    expect(colors[10]).toMatch(/^#[0-9A-Fa-f]{6}$/)
    expect(colors[10]).not.toBe(colors[0])
  })
})

describe('cleanupRegistry', () => {
  it('should remove unused tags from registry', () => {
    getLightTagColors('keep')
    getLightTagColors('remove')
    const before = localStorage.getItem('flowboard-tag-colors')
    expect(before).toContain('keep')
    expect(before).toContain('remove')

    cleanupRegistry(['keep'])

    const after = localStorage.getItem('flowboard-tag-colors')
    expect(after).toContain('keep')
    expect(after).not.toContain('remove')
  })

  it('should keep tag that still exists in another checklist', () => {
    getLightTagColors('shared')
    getLightTagColors('solo')
    cleanupRegistry(['shared', 'shared'])
    const after = localStorage.getItem('flowboard-tag-colors')
    expect(after).toContain('shared')
    expect(after).not.toContain('solo')
  })

  it('should handle empty active tags', () => {
    getLightTagColors('a')
    getLightTagColors('b')
    cleanupRegistry([])
    const after = localStorage.getItem('flowboard-tag-colors')
    expect(after).toBe('[]')
  })

  it('should not reassign colors to surviving tags after cleanup', () => {
    const a1 = getLightTagColors('alpha')
    const b1 = getLightTagColors('beta')
    getLightTagColors('gamma')

    cleanupRegistry(['alpha', 'beta'])

    const a2 = getLightTagColors('alpha')
    const b2 = getLightTagColors('beta')
    expect(a1).toEqual(a2)
    expect(b1).toEqual(b2)
  })

  it('should not collide after delete-and-add cycle', () => {
    const tags = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
    tags.forEach((tag) => getLightTagColors(tag))
    cleanupRegistry(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j'])
    const newColor = getLightTagColors('k').text
    const jColor = getLightTagColors('j').text
    expect(newColor).not.toBe(jColor)
  })

  it('should read legacy numeric storage format', () => {
    localStorage.setItem('flowboard-tag-colors', JSON.stringify([['legacy', 0]]))

    const colors = getLightTagColors('legacy')

    expect(colors.text).toMatch(/^#[0-9A-Fa-f]{6}$/)
    expect(colors.backgroundColor).toMatch(/^#[0-9A-Fa-f]{8}$/)
    expect(JSON.parse(localStorage.getItem('flowboard-tag-colors')!)).toEqual([
      ['legacy', { kind: 'palette', index: 0 }],
    ])
  })

  it('should migrate the legacy tag map and remove it after verification', () => {
    localStorage.setItem('tag-color-map', JSON.stringify([['legacy', 0]]))
    getLightTagColors('legacy')
    expect(localStorage.getItem('tag-color-map')).toBeNull()
    expect(localStorage.getItem('flowboard-tag-colors')).toContain('legacy')
  })

  it('should keep a conflicting legacy tag map', () => {
    localStorage.setItem(
      'flowboard-tag-colors',
      JSON.stringify([['current', { kind: 'palette', index: 0 }]]),
    )
    localStorage.setItem('tag-color-map', JSON.stringify([['legacy', 1]]))
    getLightTagColors('current')
    expect(localStorage.getItem('tag-color-map')).not.toBeNull()
  })
})
