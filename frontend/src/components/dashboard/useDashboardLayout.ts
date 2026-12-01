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

/**
 * 看板首页只保留市场主区和个人个股摘要。
 *
 * 旧版本曾把「暗黑模拟盘」和「持仓实时工作区」作为页面窗口写进布局，
 * 所以只过滤 widget 类型还不够：历史布局也可能通过 page-panel 把 /paper
 * 或 /portfolio-terminal 带回来。两者都必须留在独立页面，不能污染市场首页。
 */
const HOME_ONLY_WIDGETS = new Set(['paper-summary', 'portfolio-monitor'])

// 看板首屏的最低信息集。用户可以继续拖拽、缩放和移除其它组件，
// 但升级后不能因为旧的自定义布局而永远看不到市场情绪、板块和竞价信息。
const COCKPIT_WIDGETS = [
  'market-cockpit', 'distribution', 'concept-rank', 'industry-rank',
  'auction-benchmark', 'recommendations',
] as const

function isStandalonePortfolioPage(item: DashboardItem): boolean {
  if (item.t !== 'page-panel') return false
  const path = item.p?.path?.trim().toLowerCase() || ''
  return path === '/paper' || path.startsWith('/paper?')
    || path === '/portfolio-terminal' || path.startsWith('/portfolio-terminal?')
}

function sanitizeHomeItems(items: DashboardItem[]): DashboardItem[] {
  return items.filter(item => !HOME_ONLY_WIDGETS.has(item.t) && !isStandalonePortfolioPage(item))
}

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
    const defaultIds = new Set(DEFAULT_LAYOUT.map(item => item.i))
    const hasLegacyHomeLayout = normalized.some(item => removedFromHome.has(item.t) || isStandalonePortfolioPage(item))
    const oldDefaultMarketFirstLayout = normalized.some(item => item.t === 'market-overview' && item.x === 0 && item.y === 4 && item.w === 8)
      && normalized.some(item => item.t === 'holdings' && item.x === 8 && item.y === 4 && item.w === 4)
      && normalized.every(item => defaultIds.has(item.i))
    const oldNarrowMarketLayout = normalized.some(item => item.t === 'market-overview' && item.x === 0 && item.y === 2 && item.w === 9)
      && normalized.some(item => item.t === 'holdings' && item.x === 9 && item.y === 2 && item.w === 3)
      && normalized.every(item => defaultIds.has(item.i))
    // 旧版“市场 + 持仓”只有 3~4 个窗口时，不能继续沿用旧的简化首屏，
    // 否则新版的情绪雷达、板块强弱和集合竞价窗口永远不会出现。
    // 早期版本的“市场看板”通常保存了 2~7 个窗口(指数/KPI/榜单/旧持仓),
    // 这些布局即使不是严格的 3~4 个窗口, 也会把新版雷达、竞价和预测区挤到页面很下面。
    // 只对明显属于旧版的“小布局”升级; 完整自定义布局仍允许用户删掉任意组件。
    const oldMinimalMarketLayout = normalized.length <= 7
      && normalized.every(item => defaultIds.has(item.i))
      && !normalized.some(item => ['radar', 'distribution', 'concept-rank', 'industry-rank', 'auction-benchmark', 'ladder', 'trend'].includes(item.t))
    // 不能只按窗口数量判断。用户早期可能保存了 8 个以上窗口，但仍然没有
    // 新驾驶舱的情绪、竞价、推荐三条证据链；此时若只 append，新内容会沉到
    // 页面底部，看起来仍像旧的“简单看板”。缺少任一核心窗口就整体迁移到
    // 市场优先默认布局；完整自定义布局（已包含核心窗口）仍然保留坐标。
    const incompleteCockpit = !normalized.some(item => item.t === 'market-overview')
      || !normalized.some(item => item.t === 'market-cockpit')
      || !normalized.some(item => item.t === 'auction-benchmark')
      || !normalized.some(item => item.t === 'recommendations')
    // 旧版默认把驾驶舱和持仓窗口都设成 20 行，造成首屏出现大块空白。
    // 只识别这组旧默认坐标并迁移；用户后来主动调整过的高度不覆盖。
    const legacyTallCockpitDefault = normalized.some(item => item.t === 'market-cockpit' && item.x === 0 && item.y === 2 && item.w === 8 && item.h >= 20)
      && normalized.some(item => item.t === 'holdings' && item.x === 8 && item.y === 2 && item.w === 4 && item.h >= 20)
      && normalized.every(item => defaultIds.has(item.i))
    const oldFullWidthCockpit = normalized.some(item => item.t === 'market-cockpit' && item.x === 0 && item.y === 2 && item.w === 12)
      && normalized.some(item => item.t === 'holdings' && item.y >= 22)
    const customWindows = sanitizeHomeItems(normalized.filter(item =>
      (item.t === 'page-panel' || item.t === 'ext-link') && !removedFromHome.has(item.t),
    ))
    const needsFullReset = hasLegacyHomeLayout || oldDefaultMarketFirstLayout || oldNarrowMarketLayout || oldMinimalMarketLayout || legacyTallCockpitDefault || oldFullWidthCockpit
      || (incompleteCockpit && customWindows.length === 0)
    // 驾驶舱升级不能吞掉用户自己添加的页面/外链窗口：核心区使用新版默认布局，
    // 自定义窗口作为附加窗口保留并由 compactLayout 安全排布。
    const next = needsFullReset
      ? cloneItems(DEFAULT_LAYOUT)
      : incompleteCockpit
        ? [...cloneItems(DEFAULT_LAYOUT), ...customWindows]
        : sanitizeHomeItems(normalized.filter(item => !removedFromHome.has(item.t)))
    if (!next.some(item => item.t === 'market-overview')) {
      next.push({ i: 'market-overview', t: 'market-overview', x: 0, y: 0, w: 12, h: 16 })
    }
    if (!next.some(item => item.t === 'kpi')) {
      next.push({ i: 'kpi', t: 'kpi', x: 0, y: 0, w: 12, h: 2 })
    }
    if (!next.some(item => item.t === 'holdings')) {
      next.push({ i: 'holdings', t: 'holdings', x: 0, y: 0, w: 4, h: 12 })
    }
    // 对仍保留的自定义布局只补缺失的驾驶舱组件，不覆盖用户原有坐标。
    // compactLayout 会把新增组件放到现有内容之后，用户随后仍可自由调整。
    const existingTypes = new Set(next.map(item => item.t))
    let appendY = next.reduce((max, item) => Math.max(max, item.y + item.h), 0)
    for (const type of COCKPIT_WIDGETS) {
      if (existingTypes.has(type)) continue
      const def = DEFAULT_LAYOUT.find(item => item.t === type)
      if (!def) continue
      next.push({ ...def, i: `${def.i}-upgrade`, y: appendY })
      appendY += def.h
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

  return {
    items: local ?? saved,
    // 布局导入、拖拽和旧版恢复都经过同一条入口，避免暗黑模拟盘重新写回首页。
    setItems: next => setLocal(sanitizeHomeItems(next)),
    saveError,
    retrySave: () => setRetry(value => value + 1),
  }
}
