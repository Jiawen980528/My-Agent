// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDashboardLayout } from './useDashboardLayout'
import { DEFAULT_LAYOUT } from './registry'
import type { DashboardItem } from './layout'

// api.saveDashboardLayout 打桩捕获 PUT 载荷
const saveMock = vi.fn((_layout: unknown) => Promise.resolve({ dashboard_layout: null }))
vi.mock('@/lib/api', () => ({
  api: { saveDashboardLayout: (layout: unknown) => saveMock(layout) },
}))

// usePreferences: 返回可控的 prefs 数据
let prefsData: { dashboard_layout: unknown } | undefined
vi.mock('@/lib/useSharedQueries', () => ({
  usePreferences: () => ({ data: prefsData }),
}))

// 无 testing-library: 自建 harness 组件, 把 hook 结果外抛到变量
let latest: { items: DashboardItem[]; setItems: (n: DashboardItem[]) => void; saveError: string | null; retrySave: () => void } | null = null
function Harness() {
  const h = useDashboardLayout()
  latest = h
  return null
}

let root: Root | null = null
let host: HTMLDivElement | null = null

function mountHarness() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root!.render(<Harness />))
}

beforeEach(() => {
  saveMock.mockClear()
  prefsData = undefined
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  act(() => root?.unmount())
  host?.remove()
  latest = null
})

const CUSTOM: DashboardItem[] = [
  { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
  { i: 'ext-link-x', t: 'ext-link', x: 0, y: 2, w: 6, h: 8, p: { title: 'T', url: 'https://example.com/' } },
]

describe('useDashboardLayout', () => {
  it('renders default layout when prefs have no saved layout', () => {
    prefsData = { dashboard_layout: null }
    mountHarness()
    expect(latest!.items).toEqual(DEFAULT_LAYOUT)
  })

  it('keeps a user-resized 18-row cockpit instead of migrating it back', () => {
    prefsData = { dashboard_layout: { v: 1, items: DEFAULT_LAYOUT.map(item => item.t === 'market-cockpit' ? { ...item, h: 18 } : { ...item }) } }
    mountHarness()
    expect(latest!.items.find(item => item.t === 'market-cockpit')?.h).toBe(18)
  })

  it('keeps a user-resized 16-row cockpit when it is within the new minimum', () => {
    prefsData = { dashboard_layout: { v: 1, items: DEFAULT_LAYOUT.map(item => item.t === 'market-cockpit' ? { ...item, h: 16 } : { ...item }) } }
    mountHarness()
    expect(latest!.items.find(item => item.t === 'market-cockpit')?.h).toBe(16)
  })

  it('migrates the previous 20-row default cockpit to the compact default', () => {
    prefsData = { dashboard_layout: { v: 1, items: DEFAULT_LAYOUT.map(item => {
      if (item.t === 'market-cockpit') return { ...item, h: 20 }
      if (item.t === 'holdings') return { ...item, h: 20 }
      if (item.t === 'market-overview') return { ...item, y: 22 }
      return item
    }) } }
    mountHarness()
    expect(latest!.items.find(item => item.t === 'market-cockpit')?.h).toBe(14)
    expect(latest!.items.find(item => item.t === 'holdings')?.h).toBe(14)
  })

  it('renders normalized saved layout from prefs', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [{ i: 'indices', t: 'indices', x: 0, y: 0, w: 99, h: 2 }] },
    }
    mountHarness()
    // 旧布局会迁移到新版市场驾驶舱，不再带入暗黑模拟盘或完整持仓工作区。
    expect(latest!.items).toHaveLength(DEFAULT_LAYOUT.length)
    expect(latest!.items.find(item => item.t === 'indices')?.w).toBe(12) // 越界已规范化
    expect(latest!.items.some(item => item.t === 'market-overview')).toBe(true)
    expect(latest!.items.some(item => item.t === 'holdings')).toBe(true)
    expect(latest!.items.some(item => item.t === 'paper-summary')).toBe(false)
    expect(latest!.items.some(item => item.t === 'portfolio-monitor')).toBe(false)
    expect(latest!.items.some(item => item.t === 'recommendations')).toBe(true)
    expect(latest!.items.some(item => item.t === 'page-panel')).toBe(false)
  })

  it('migrates the previous large portfolio/paper home layout to market-first', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [
        { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
        { i: 'portfolio-monitor', t: 'portfolio-monitor', x: 0, y: 4, w: 12, h: 24 },
        { i: 'paper-summary', t: 'paper-summary', x: 0, y: 70, w: 12, h: 10 },
      ] },
    }
    mountHarness()
    expect(latest!.items.some(item => item.t === 'portfolio-monitor')).toBe(false)
    expect(latest!.items.some(item => item.t === 'paper-summary')).toBe(false)
    expect(latest!.items.find(item => item.t === 'market-cockpit')?.y).toBe(2)
    expect(latest!.items.find(item => item.t === 'market-overview')?.y).toBe(16)
    expect(latest!.items.find(item => item.t === 'holdings')?.y).toBe(2)
  })

  it('does not restore standalone portfolio or paper pages into the market home', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [
        { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
        { i: 'paper-page', t: 'page-panel', x: 0, y: 2, w: 6, h: 10, p: { path: '/paper' } },
        { i: 'holdings-page', t: 'page-panel', x: 6, y: 2, w: 6, h: 10, p: { path: '/portfolio-terminal' } },
      ] },
    }
    mountHarness()
    expect(latest!.items.some(item => item.t === 'page-panel')).toBe(false)
    expect(latest!.items.some(item => item.t === 'market-overview')).toBe(true)
    expect(latest!.items.some(item => item.t === 'holdings')).toBe(true)
  })

  it('keeps a user-added custom page panel instead of treating it as a legacy portfolio window', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [
        { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
        { i: 'custom-page', t: 'page-panel', x: 0, y: 2, w: 6, h: 8, p: { path: '/regime', title: '市场状态' } },
      ] },
    }
    mountHarness()
    expect(latest!.items.find(item => item.i === 'custom-page')).toMatchObject({ t: 'page-panel', p: { path: '/regime' } })
    expect(latest!.items.some(item => item.t === 'market-overview')).toBe(true)
    expect(latest!.items.some(item => item.t === 'holdings')).toBe(true)
    expect(latest!.items.some(item => item.t === 'market-cockpit')).toBe(true)
    expect(latest!.items.some(item => item.t === 'auction-benchmark')).toBe(true)
    expect(latest!.items.some(item => item.t === 'recommendations')).toBe(true)
  })

  it('migrates the first market-first layout to the wider market and compact holdings window', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [
        { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
        { i: 'market-overview', t: 'market-overview', x: 0, y: 2, w: 9, h: 18 },
        { i: 'holdings', t: 'holdings', x: 9, y: 2, w: 3, h: 10 },
        { i: 'kpi', t: 'kpi', x: 0, y: 20, w: 12, h: 2 },
      ] },
    }
    mountHarness()
    expect(latest!.items.find(item => item.t === 'market-overview')?.w).toBe(8)
    expect(latest!.items.find(item => item.t === 'holdings')?.x).toBe(8)
    expect(latest!.items.find(item => item.t === 'holdings')?.w).toBe(4)
    expect(latest!.items.find(item => item.t === 'kpi')?.w).toBe(6)
  })

  it('migrates an older large layout missing cockpit evidence to the market cockpit', () => {
    prefsData = {
      dashboard_layout: { v: 1, items: [
        { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
        { i: 'market-overview', t: 'market-overview', x: 0, y: 2, w: 8, h: 18 },
        { i: 'kpi', t: 'kpi', x: 0, y: 20, w: 12, h: 2 },
        { i: 'gainers', t: 'gainers', x: 0, y: 22, w: 3, h: 10 },
        { i: 'losers', t: 'losers', x: 3, y: 22, w: 3, h: 10 },
        { i: 'turnover', t: 'turnover', x: 6, y: 22, w: 3, h: 10 },
        { i: 'activity', t: 'activity', x: 9, y: 22, w: 3, h: 10 },
        { i: 'fund-flow', t: 'fund-flow', x: 0, y: 32, w: 6, h: 13 },
      ] },
    }
    mountHarness()
    expect(latest!.items).toEqual(DEFAULT_LAYOUT)
    expect(latest!.items.find(item => item.t === 'holdings')?.y).toBe(2)
    expect(latest!.items.find(item => item.t === 'auction-benchmark')).toBeDefined()
    expect(latest!.items.find(item => item.t === 'recommendations')).toBeDefined()
  })

  it('debounces save with blob payload after local edit', () => {
    prefsData = { dashboard_layout: null }
    mountHarness()
    act(() => latest!.setItems(CUSTOM))
    act(() => vi.advanceTimersByTime(500))
    expect(saveMock).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(400))
    expect(saveMock).toHaveBeenCalledTimes(1)
    const payload = saveMock.mock.calls[0][0] as { v: number; items: DashboardItem[] }
    expect(payload.v).toBe(1)
    expect(payload.items).toHaveLength(2)
    expect(payload.items[1]!.p!.url).toBe('https://example.com/')
  })

  it('saves null (restore default semantics) when local edit equals default layout', () => {
    prefsData = { dashboard_layout: null }
    mountHarness()
    act(() => latest!.setItems(DEFAULT_LAYOUT.map(it => ({ ...it }))))
    act(() => vi.advanceTimersByTime(1000))
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock.mock.calls[0][0]).toBeNull()
  })

  it('does not save when no local edit happened', () => {
    prefsData = { dashboard_layout: { v: 1, items: [{ i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 }] } }
    mountHarness()
    act(() => vi.advanceTimersByTime(5000))
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('re-saves with latest items when edits arrive within debounce window', () => {
    prefsData = { dashboard_layout: null }
    mountHarness()
    act(() => latest!.setItems(CUSTOM))
    act(() => vi.advanceTimersByTime(500))
    act(() => latest!.setItems([{ ...CUSTOM[0], w: 6 }]))
    act(() => vi.advanceTimersByTime(900)) // 第二次编辑重置防抖, 须再满 800ms
    // 第一次编辑被防抖取消, 只有最终态落盘一次
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect((saveMock.mock.calls[0][0] as { items: DashboardItem[] }).items[0].w).toBe(6)
  })

  it('keeps local layout and exposes retry when save fails', async () => {
    saveMock.mockRejectedValueOnce(new Error('network down'))
    prefsData = { dashboard_layout: null }
    mountHarness()
    act(() => latest!.setItems(CUSTOM))
    act(() => vi.advanceTimersByTime(1000))
    await act(async () => { await Promise.resolve() })
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(latest!.items).toEqual(CUSTOM)
    expect(latest!.saveError).toBe('network down')
    act(() => latest!.retrySave())
    act(() => vi.advanceTimersByTime(900))
    await act(async () => { await Promise.resolve() })
    expect(saveMock).toHaveBeenCalledTimes(2)
    expect(latest!.saveError).toBeNull()
  })
})
