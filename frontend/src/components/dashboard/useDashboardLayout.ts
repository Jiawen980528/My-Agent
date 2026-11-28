/**
 * 看板布局持久化 hook — 后端偏好加载 + 本地改动防抖落盘。
 *
 * 返回 { items, setItems }:
 * - items: 本地有改动取本地, 否则取后端保存布局(规范化), 再退内置默认。
 * - setItems: 本地改动入口; 800ms 防抖保存到 PUT /preferences/dashboard-layout,
 *   与内置默认布局完全一致时存 null(清除), 让代码内置默认可随版本演进。
 */
import { useEffect, useMemo, useState } from 'react'
import { api } from '@/lib/api'
import { usePreferences } from '@/lib/useSharedQueries'
import { DEFAULT_LAYOUT } from './registry'
import { normalizeDashboardLayout } from './DashboardGrid'
import { cloneItems, compactLayout, toBlob, type DashboardItem } from './layout'

const SAVE_DEBOUNCE_MS = 800

export function useDashboardLayout(): {
  items: DashboardItem[]
  setItems: (next: DashboardItem[]) => void
  saveError: string | null
  retrySave: () => void
} {
  const { data: prefs } = usePreferences()
  const saved = useMemo(() => {
    const normalized = normalizeDashboardLayout(prefs?.dashboard_layout ?? undefined)
    // 版本升级迁移：旧布局可能只有指数/KPI，导致新版看盘能力一直藏在“添加窗口”里。
    // 只补缺失的核心窗口，不覆盖用户已保存的坐标、尺寸和其他自定义窗口。
    // 看板首页只承担“市场 + 我的个股”监控。暗黑模拟盘和大而全的持仓工作区
    // 仍保留在各自页面，但不再自动塞进首页，避免首页被个人模拟内容淹没。
    const removedFromHome = new Set(['paper-summary', 'portfolio-monitor'])
    const hasLegacyHomeLayout = normalized.some(item => removedFromHome.has(item.t))
    const defaultIds = new Set(DEFAULT_LAYOUT.map(item => item.i))
    const customItems = normalized.filter(item => !defaultIds.has(item.i) && !removedFromHome.has(item.t))
    const oldHoldingsBelowMarket = normalized.some(item => item.t === 'market-overview' && item.y === 4)
      && normalized.some(item => item.t === 'holdings' && item.y >= 20)
      && normalized.every(item => defaultIds.has(item.i))
    const next = hasLegacyHomeLayout || oldHoldingsBelowMarket
      ? [...cloneItems(DEFAULT_LAYOUT), ...customItems.map((item, index) => ({ ...item, x: 0, y: 65 + index * Math.max(1, item.h) }))]
      : normalized.filter(item => !removedFromHome.has(item.t))
    if (!next.some(item => item.t === 'market-overview')) {
      next.push({ i: 'market-overview', t: 'market-overview', x: 0, y: 0, w: 12, h: 16 })
    }
    if (!next.some(item => item.t === 'holdings')) {
      next.push({ i: 'holdings', t: 'holdings', x: 0, y: 0, w: 4, h: 12 })
    }
    if (!next.some(item => item.t === 'recommendations')) {
      next.push({ i: 'recommendations', t: 'recommendations', x: 0, y: 0, w: 6, h: 12 })
    }
    if (!next.some(item => item.t === 'page-panel' && item.p?.path === '/decision-guide')) {
      next.push({ i: 'page-panel-decision-guide', t: 'page-panel', x: 0, y: 0, w: 12, h: 18, p: { path: '/decision-guide' } })
    }
    return compactLayout(next)
  }, [prefs?.dashboard_layout])
  const [local, setLocal] = useState<DashboardItem[] | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (local === null) return
    const blob = toBlob(local)
    const isDefault = JSON.stringify(blob.items) === JSON.stringify(DEFAULT_LAYOUT)
    const timer = window.setTimeout(() => {
      api.saveDashboardLayout(isDefault ? null : blob)
        .then(() => setSaveError(null))
        .catch(error => setSaveError(error instanceof Error ? error.message : '布局保存失败'))
    }, SAVE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [local, retry])

  return { items: local ?? saved, setItems: setLocal, saveError, retrySave: () => setRetry(value => value + 1) }
}
