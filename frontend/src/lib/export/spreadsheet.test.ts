import { describe, expect, it } from 'vitest'

import { spreadsheetText } from './spreadsheet'

describe('spreadsheetText', () => {
  it.each(['=1', '+1', '-1', '@a', '\t=1', '\r=1'])('marks %j as text', v => expect(spreadsheetText(v)).toBe(`'${v}`))

  it.each([
    ['＝1+1', "'＝1+1"], ['＠SUM(1)', "'＠SUM(1)"], ['web;=1+1', "web;'=1+1"], ['a; @SUM(1);b', "a; '@SUM(1);b"], ['a\t+1', "a\t'+1"], ['=1;=2', "'=1;'=2"],
    ['web;"=1+1;', `web;"'=1+1;`], ['a\t"" =1', `a\t"" '=1`], ['"=1+1', `"'=1+1`], [' =1+1', " '=1+1"], ["a;\u00a0=1", "a;\u00a0'=1"],
  ])('marks every place a spreadsheet may start a cell: %j', (v, out) => expect(spreadsheetText(v)).toBe(out))

  it('leaves other text and numbers as they are', () => {
    expect(['web-01', 'a=b', '', "'x", 'prod;web', 'a;b=c'].map(spreadsheetText)).toEqual(['web-01', 'a=b', '', "'x", 'prod;web', 'a;b=c'])
    expect([-1.5, 0].map(spreadsheetText)).toEqual(['-1.5', '0'])
    expect([null, undefined, true].map(spreadsheetText)).toEqual(['', '', 'true'])
  })
})
