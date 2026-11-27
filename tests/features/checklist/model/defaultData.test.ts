import { createDefaultChecklistData } from '../../../../src/features/checklist/model/defaultData'

describe('localized default data', () => {
  it('creates simplified Chinese presets for zh-CN', () => {
    const data = createDefaultChecklistData('zh-CN')
    expect(data.daily[0]).toMatchObject({
      text: '领一咖舍收益',
      order: 1,
      tags: ['大亨'],
    })
  })

  it('creates English presets for en-US', () => {
    const data = createDefaultChecklistData('en-US')
    expect(data.daily[0]).toMatchObject({
      text: 'Collect earnings from The Cafe by Origen',
      order: 1,
      tags: ['City Tycoon'],
    })
  })

  it('uses sourced English terms in English presets', () => {
    const data = createDefaultChecklistData('en-US')

    expect(data.daily[1].text).toBe("Make a wish at Nacupeda's Pool")
    expect(data.daily[2].text).toBe("Get a fortune at The Witch's House")
    expect(data.daily[3].text).toBe('Make a wish at the Fortune Shades tree')
    expect(data.daily[4].text).toBe('Give Gifts to Characters')
    expect(data.daily[5].text).toContain('City Hangout')
    expect(data.daily[6].text).toBe('Spend Character Pixels')
    expect(data.daily[7].text).toBe('Collect daily Anomaly Furniture rewards')
    expect(data.weekly[0].text).toContain('Anomaly Pilgrimage')
    expect(data.weekly[1].text).toBe('Spend City Stamina')
    expect(data.weekly[2].text).toBe('Realm of Greed')
    expect(data.weekly[3].text).toBe('Special Delivery Commission')
    expect(data.weekly[4].text).toBe("Ebisu's Auction House")
    expect(data.weekly[5].text).toBe('Complete weekly Battle Pass tasks')
    expect(data.monthly[0].text).toBe('Lost Exchange')
    expect(data.monthly[1].text).toBe('Hunter Exchange')
    expect(data.monthly[2].text).toBe('Otherworld Salvage Station')
  })

  it('does not confuse the Lost Exchange with Origami Market', () => {
    const data = createDefaultChecklistData('en-US')
    expect(data.monthly[0].text).toBe('Lost Exchange')
    expect(data.monthly[0].text).not.toContain('Origami Market')
  })

  it('returns independent data instances', () => {
    const first = createDefaultChecklistData('en-US')
    const second = createDefaultChecklistData('en-US')
    first.daily[0].text = 'Changed'
    expect(second.daily[0].text).not.toBe('Changed')
  })
})
