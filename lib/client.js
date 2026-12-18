/**
 * dsh-convo-tally —— 浏览器侧。
 *
 * 结构(为什么这么绕,写在最前面):
 *   `sidebar.footer.action` 是 **root 作用域**插槽,框架只传 { wide },拿不到
 *   `useProjection` 这类会话级工具 —— 侧栏自己没法知道"当前是哪个对话"。
 *
 *   解法:在**会话作用域**的 `conversation.composer.dock` 注册一个不可见探针,
 *   它拿得到框架按当前会话绑定的 `useProjection('convoCost')`;探针把值写进
 *   模块级共享变量,侧栏组件读它。同一个 bundle 内共享,切会话时探针重渲染,
 *   侧栏最迟 2s 内跟上 —— 不能用"最近活动会话"这种启发式,那会在切换时显示错数字。
 *
 * 金额:人民币与美元都由宿主按各自官方价目表算好,这里只负责选一个显示,
 * 不做汇率折算(两张官方表不是按固定汇率对齐的)。
 *
 * 团队(DSH 0.3+ 智能体团队):
 *   每个智能体都是一个独立会话(会话头带 parentSession / origin: 'subagent' / delegationDepth),
 *   各自都有自己的 convoCost 投影,所以"分别记录"本来就有。缺的是汇总。
 *   这里在客户端把当前会话所在的 subagent 树聚合:从 ctx.sessions.list 快照里
 *   沿 parentId 找树根、BFS 收全部智能体后代,把各自投影的累计/今日加起来。
 *   成员数据来自会话列表行的 summary 投影(convoCost / subagentCatalog),
 *   宿主侧不需要新的接口,也不改任何记账逻辑。
 */

window.__ModuleLoader__.load({
  id: 'dsh-convo-tally',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const SIDEBAR = 'sidebar.footer.action'
    const PROBE = 'conversation.composer.dock'
    const LS_CURRENCY = 'dsh-convo-tally/currency'
    const LS_RESET = 'dsh-convo-tally/reset'

    /** 探针写入、侧栏读取的模块级共享值:{ sessionId, value }(投影 wire 视图)。 */
    let shared = undefined

    /** 客户端会话服务(提供会话列表快照);拿不到时团队功能自动关闭。 */
    let sessionService = undefined

    /** 「账单」面板是否展开。放模块级而不是组件 state:组件只靠 bump 重渲染,这样测试里也能驱动。 */
    let billOpen = false

    /** 读取本地存储;失败一律回退,不影响渲染。 */
    function readStore(key, fallback) {
      try {
        const raw = globalThis.localStorage?.getItem(key)
        return raw === null || raw === undefined || raw === '' ? fallback : JSON.parse(raw)
      } catch (err) { return fallback }
    }

    /** 写入本地存储;失败静默。 */
    function writeStore(key, value) {
      try { globalThis.localStorage?.setItem(key, JSON.stringify(value)) } catch (err) { /* 隐私模式等 */ }
    }

    /** 重置基线最多保留多少条,避免 localStorage 无限增长。 */
    const RESET_LIMIT = 50

    /** 重置基线的解析缓存:原始字符串没变就不重复 JSON.parse(组件每 2s 重渲染)。 */
    let resetRaw = null
    let resetValue = {}

    /**
     * 读重置基线。按原始字符串做记忆:另一个标签页改了也会立刻生效,但平时不重复解析。
     * @returns {Record<string, object>} 基线表。
     */
    function resets() {
      let raw = null
      try { raw = globalThis.localStorage?.getItem(LS_RESET) ?? null } catch (err) { raw = null }
      if (raw === resetRaw) return resetValue
      resetRaw = raw
      try {
        resetValue = raw === null || raw === '' ? {} : JSON.parse(raw)
      } catch (err) {
        resetValue = {}
      }
      return resetValue
    }

    /**
     * 写入一条重置基线;超出上限时按写入顺序淘汰最旧的。
     * @param {string} key - 会话键。
     * @param {object} entry - 基线快照。
     */
    function saveReset(key, entry) {
      const all = { ...resets() }
      all[key] = entry
      const keys = Object.keys(all)
      if (keys.length > RESET_LIMIT) {
        for (const stale of keys.slice(0, keys.length - RESET_LIMIT)) delete all[stale]
      }
      writeStore(LS_RESET, all)
      resetRaw = null   // 下次读取重新解析
    }

    // ── 峰谷(纯展示用,与宿主计价同一张官方时刻表)──
    const PEAK_WINDOWS = [{ start: 1, end: 4 }, { start: 6, end: 10 }]
    const PEAK_EFFECTIVE_AT = Date.parse('2026-08-01T00:00:00Z')
    const WEEKEND_OFFPEAK_AT = Date.parse('2026-08-22T16:00:00Z')
    const HOLIDAYS = [
      '2026-09-25', '2026-09-26', '2026-09-27',
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
      '2026-10-05', '2026-10-06', '2026-10-07',
    ]

    /** 北京时间日界键。 */
    const dayKeyOf = ms => new Date(Number(ms) + 8 * 3600000).toISOString().slice(0, 10)

    const isWeekend = ms => {
      if (!Number.isFinite(ms) || ms < WEEKEND_OFFPEAK_AT) return false
      const weekday = (Math.floor((ms + 8 * 3600000) / 86400000) + 4) % 7
      return weekday === 0 || weekday === 6
    }

    const isHoliday = ms => Number.isFinite(ms)
      && ms >= WEEKEND_OFFPEAK_AT
      && HOLIDAYS.indexOf(dayKeyOf(ms)) >= 0

    const isPeakAt = ms => {
      if (!Number.isFinite(ms) || ms < PEAK_EFFECTIVE_AT) return false
      if (isWeekend(ms) || isHoliday(ms)) return false
      const hour = new Date(ms).getUTCHours()
      return PEAK_WINDOWS.some(w => hour >= w.start && hour < w.end)
    }

    /** 当前相位与下一次切换点。 */
    function peakPhase(nowMs) {
      const now = Number.isFinite(nowMs) ? nowMs : Date.now()
      const inPeak = isPeakAt(now)
      let nextAtMs = null
      const hourMs = 3600000
      for (let at = Math.floor(now / hourMs) * hourMs + hourMs; at <= now + 10 * 86400000; at += hourMs) {
        if (isPeakAt(at) !== inPeak) { nextAtMs = at; break }
      }
      return {
        inPeak,
        weekend: isWeekend(now),
        holiday: isHoliday(now),
        nextAtMs,
        intoPeak: nextAtMs === null ? false : isPeakAt(nextAtMs),
      }
    }

    /**
     * 金额显示:统一两位小数(用户要求所有金额都保留两位)。
     * @param {number} v - 金额。
     * @param {string} currency - 'CNY' | 'USD'。
     * @returns {string} 显示文本。
     */
    function money(v, currency) {
      const symbol = currency === 'USD' ? '$' : '¥'
      const n = Number(v)
      if (!Number.isFinite(n) || n <= 0) return symbol + '0.00'
      return symbol + n.toFixed(2)
    }

    /**
     * 毫秒差 → 「1天9小时」这种紧凑中文时长。
     * @param {number} ms - 毫秒差。
     * @returns {string} 时长文本。
     */
    function dur(ms) {
      const total = Math.max(0, Math.round(Number(ms) / 60000))
      const d = Math.floor(total / 1440)
      const hh = Math.floor((total % 1440) / 60)
      const mm = total % 60
      if (d > 0) return d + '天' + (hh > 0 ? hh + '小时' : '')
      if (hh > 0) return hh + '小时' + (mm > 0 ? mm + '分' : '')
      return mm + '分'
    }

    /** 会话 id → 重置基线的键。 */
    const resetKeyOf = state => (state && typeof state.sessionId === 'string' && state.sessionId !== '' ? state.sessionId : '_')

    const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

    /**
     * 最近 n 个北京日期(含今天),升序。
     * @param {number} n - 天数。
     * @param {number} nowMs - 参考时刻。
     * @returns {string[]} YYYY-MM-DD 列表。
     */
    function lastDays(n, nowMs) {
      const base = Date.parse(dayKeyOf(nowMs) + 'T00:00:00Z')
      const out = []
      for (let i = n - 1; i >= 0; i -= 1) {
        out.push(new Date(base - i * 86400000).toISOString().slice(0, 10))
      }
      return out
    }

    /**
     * 日期 → 「10-25 周五」。
     * @param {string} day - YYYY-MM-DD。
     * @returns {string} 显示标签。
     */
    function labelOfDay(day) {
      return day.slice(5) + ' 周' + WEEKDAYS[new Date(day + 'T00:00:00Z').getUTCDay()]
    }

    /**
     * 减去重置基线后的**累计**金额。
     *
     * 只作用于「累计」:「今日」始终显示宿主算出的真实值,重置不影响它。
     * (所以重置后「今日」可能大于「累计」,这是这个语义的必然结果。)
     *
     * @param {any} state - 投影视图。
     * @returns {{totalCny:number, totalUsd:number}} 显示用的累计金额。
     */
    function afterReset(state) {
      const cny = Number(state.totalCny) || 0
      const usd = Number(state.totalUsd) || 0
      const base = resets()[resetKeyOf(state)]
      if (base === undefined || base === null) return { totalCny: cny, totalUsd: usd }
      const cut = (value, key) => {
        const v = value - (Number(base[key]) || 0)
        return v > 0 ? v : 0
      }
      return { totalCny: cut(cny, 'totalCny'), totalUsd: cut(usd, 'totalUsd') }
    }

    /** 是否是智能体会话(只有 origin === 'subagent' 的会话才进团队树)。 */
    const isSubagent = row => row !== undefined && row !== null && row.origin === 'subagent'

    /** 会话列表快照的子节点索引缓存:同一份 byId 复用,避免每 2s 重扫几千个会话。 */
    let teamChildCache = null

    /**
     * 按父会话 id 归好的 subagent 子节点表(仅 origin === 'subagent')。
     * @param {Record<string, any>} byId - 会话列表行。
     * @returns {Map<string, string[]>} 父 id → 子 id 列表。
     */
    function teamChildrenOf(byId) {
      if (teamChildCache !== null && teamChildCache.byId === byId) return teamChildCache.childrenOf
      const childrenOf = new Map()
      for (const [id, row] of Object.entries(byId)) {
        if (!isSubagent(row)) continue
        const parentId = typeof row.parentId === 'string' ? row.parentId : ''
        if (parentId === '') continue
        const list = childrenOf.get(parentId)
        if (list === undefined) childrenOf.set(parentId, [id])
        else list.push(id)
      }
      teamChildCache = { byId, childrenOf }
      return childrenOf
    }

    /**
     * 当前会话所在智能体树的成员 id 列表(根在前,BFS 顺序)。
     *
     * 找根:若当前会话是 subagent,就沿 parentId 一路向上,直到父级不是 subagent 或没有父级。
     * 向下:只收 origin === 'subagent' 的后代;side(旁支)/ rewind(回滚)/ 普通 fork 不进树。
     * 找不到的父级也要作为根保留(费用可能缺,但结构不能错)。
     *
     * @param {any} list - 会话列表快照 { byId: Record<string, SessionSummary> }。
     * @param {string} sessionId - 当前会话 id。
     * @returns {{rootId:string, ids:string[]}} 树根与成员 id。
     */
    function teamMemberIds(list, sessionId) {
      const byId = list && list.byId ? list.byId : {}
      if (typeof sessionId !== 'string' || sessionId === '') return { rootId: '', ids: [] }

      let rootId = sessionId
      const seen = new Set([sessionId])
      let cur = byId[sessionId]
      while (isSubagent(cur) && typeof cur.parentId === 'string' && cur.parentId !== '' && !seen.has(cur.parentId)) {
        rootId = cur.parentId
        seen.add(rootId)
        cur = byId[rootId]
      }

      const childrenOf = teamChildrenOf(byId)

      const ids = []
      const queue = [rootId]
      const visited = new Set([rootId])
      while (queue.length > 0) {
        const id = queue.shift()
        ids.push(id)
        for (const child of childrenOf.get(id) || []) {
          if (visited.has(child)) continue
          visited.add(child)
          queue.push(child)
        }
      }
      return { rootId, ids }
    }

    /**
     * 成员显示名:优先父会话 subagentCatalog 里的 name / label,再退回标题,最后截断 id。
     * @param {Record<string, any>} byId - 会话行。
     * @param {string} id - 成员会话 id。
     * @returns {string} 显示名。
     */
    function memberNameOf(byId, id) {
      const row = byId[id]
      const parentId = row && typeof row.parentId === 'string' ? row.parentId : ''
      const parent = parentId ? byId[parentId] : undefined
      const catalog = parent && parent.projectionValues ? parent.projectionValues.subagentCatalog : undefined
      if (Array.isArray(catalog)) {
        const entry = catalog.find(item => item && item.id === id)
        if (entry) {
          const name = typeof entry.name === 'string' ? entry.name.trim() : ''
          const label = typeof entry.label === 'string' ? entry.label.trim() : ''
          if (name !== '' && label !== '') return name + ' · ' + label
          if (name !== '') return name
          if (label !== '') return label
        }
      }
      if (row) {
        if (typeof row.title === 'string' && row.title !== '') return row.title
        if (typeof row.displayTitle === 'string' && row.displayTitle !== '') return row.displayTitle
      }
      return id.length > 10 ? id.slice(0, 8) + '…' : id
    }

    /**
     * 汇总当前会话所在智能体树的费用(主对话 + 全部智能体后代)。
     *
     * 每个成员的累计都各自扣自己的重置基线(与侧栏「本对话」口径一致);
     * 今日只统计各自 dayKey 等于今天的成员;缺投影的成员标 missing,不编数字。
     *
     * @param {any} list - 会话列表快照。
     * @param {string} sessionId - 当前会话。
     * @param {any} selfView - 当前会话的投影视图(探针实时拿到的,比列表新)。
     * @param {number} nowMs - 参考时刻。
     * @returns {{members:Array<object>, totalCny:number, totalUsd:number, todayCny:number, todayUsd:number, missing:number}|null} 汇总结果。
     */
    function teamSummary(list, sessionId, selfView, nowMs) {
      const byId = list && list.byId ? list.byId : {}
      const { ids } = teamMemberIds(list, sessionId)
      if (ids.length === 0) return null
      const todayKey = dayKeyOf(nowMs)
      const rootId = ids[0]
      const members = []
      let totalCny = 0
      let totalUsd = 0
      let todayCny = 0
      let todayUsd = 0
      let missing = 0

      for (const id of ids) {
        const row = byId[id]
        const listed = row && row.projectionValues ? row.projectionValues.convoCost : undefined
        const cached = list && list.projectionsBySession && list.projectionsBySession[id]
          ? list.projectionsBySession[id].values && list.projectionsBySession[id].values.convoCost
          : undefined
        const view = (id === sessionId && selfView !== undefined && selfView !== null)
          ? selfView
          : (listed !== undefined ? listed : cached)
        const name = id === rootId ? '主对话' : memberNameOf(byId, id)
        if (view === undefined || view === null) {
          missing += 1
          members.push({ id, name, isRoot: id === rootId, missing: true, totalCny: 0, totalUsd: 0, todayCny: 0, todayUsd: 0 })
          continue
        }
        const after = afterReset(view)
        const sameDay = view.dayKey === todayKey
        const tCny = sameDay ? Number(view.todayCny) || 0 : 0
        const tUsd = sameDay ? Number(view.todayUsd) || 0 : 0
        totalCny += after.totalCny
        totalUsd += after.totalUsd
        todayCny += tCny
        todayUsd += tUsd
        members.push({ id, name, isRoot: id === rootId, missing: false, totalCny: after.totalCny, totalUsd: after.totalUsd, todayCny: tCny, todayUsd: tUsd })
      }

      const ordered = members.length > 1
        ? [members[0], ...members.slice(1).sort((a, b) => a.name.localeCompare(b.name))]
        : members
      return { members: ordered, totalCny, totalUsd, todayCny, todayUsd, missing }
    }

    /**
     * 会话作用域的不可见探针:按当前对话读投影,刷新共享值。
     *
     * 卸载时必须清空 `shared`,否则离开对话页(或对话被关闭)后,
     * 侧栏会一直显示上一个对话的金额 —— 那是"看得见但不更新"的假数据。
     *
     * 判断归属用**引用相等**:每次投影变化都会得到一个不同的视图对象,
     * 若卸载时 `shared` 仍等于本次发布的对象,说明期间没有别的探针接手,
     * 它才是最后一个,可以安全清空。
     *
     * @param {any} props - 插槽注入的 props,含 useProjection。
     * @returns {null} 不渲染任何内容。
     */
    function Probe(props) {
      const value = typeof props.useProjection === 'function'
        ? props.useProjection('convoCost')
        : undefined
      // 会话 id:优先用插槽给的 sessionId,退而取投影视图里的 sessionId(老测试/降级)。
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== ''
        ? props.sessionId
        : (value && typeof value.sessionId === 'string' ? value.sessionId : undefined)
      const published = sessionId === undefined && (value === undefined || value === null)
        ? undefined
        : { sessionId, value }
      shared = published
      React.useEffect(() => {
        // effect 清理后重跑时(如 StrictMode 双调用)重新发布一次,避免共享值停在 undefined。
        shared = published
        return () => {
          if (shared === published) shared = undefined
        }
      }, [published])
      return null
    }

    /** 侧栏:工具栏(重置 / 币种)+ 两行金额 + 峰谷角标。 */
    function Widget() {
      const [, bump] = React.useState(0)
      const [currency, setCurrency] = React.useState(() => {
        const stored = readStore(LS_CURRENCY, 'CNY')
        return stored === 'USD' ? 'USD' : 'CNY'
      })

      React.useEffect(() => {
        const timer = setInterval(() => bump(n => n + 1), 2000)
        return () => clearInterval(timer)
      }, [])

      const now = Date.now()
      const entry = shared
      const state = entry ? entry.value : undefined
      const has = state !== undefined && state !== null
      const currentSessionId = entry ? entry.sessionId : undefined
      const sameDay = has && state.dayKey === dayKeyOf(now)
      // 今日永远显示宿主真实值(重置不影响);累计才扣重置基线。
      const shownTotal = has ? afterReset(state) : null
      const today = !has || !sameDay
        ? 0
        : (currency === 'USD' ? Number(state.todayUsd) || 0 : Number(state.todayCny) || 0)
      const total = shownTotal === null ? 0 : (currency === 'USD' ? shownTotal.totalUsd : shownTotal.totalCny)
      // 累计里包含的网页搜索费(官方 2026-11-01 起按次收)。只作拆分展示,不额外加钱。
      const webCalls = has && state.web ? Number(state.web.calls) || 0 : 0
      const webAmount = has && state.web
        ? (currency === 'USD' ? Number(state.web.usd) || 0 : Number(state.web.cny) || 0)
        : 0

      // 团队:当前会话所在 subagent 树的汇总(主对话 + 全部智能体)。
      // 数据来自会话列表快照的 summary 投影;拿不到会话服务时自动退化为"只看本对话"。
      let team = null
      try {
        const listState = sessionService && sessionService.list && typeof sessionService.list.getSnapshot === 'function'
          ? sessionService.list.getSnapshot()
          : undefined
        if (listState !== undefined && listState !== null) {
          team = teamSummary(listState, currentSessionId, state, now)
        }
      } catch (err) {
        team = null
      }
      const hasTeam = team !== null && team.members.length > 1
      const teamToday = hasTeam ? (currency === 'USD' ? team.todayUsd : team.todayCny) : 0
      const teamAmount = hasTeam ? (currency === 'USD' ? team.totalUsd : team.totalCny) : 0

      const phase = peakPhase(now)
      const label = phase.inPeak
        ? '高峰价'
        : phase.holiday ? '假日谷价' : phase.weekend ? '周末谷价' : '谷价'
      const tail = phase.nextAtMs === null
        ? ''
        : ' · ' + dur(phase.nextAtMs - now) + '后' + (phase.intoPeak ? '进入高峰' : '转谷价')

      const toggleCurrency = () => {
        const next = currency === 'USD' ? 'CNY' : 'USD'
        writeStore(LS_CURRENCY, next)
        setCurrency(next)
      }

      // 「账单」:最近 7 天,每天一笔,取宿主给的真实按天金额(不受重置影响)。
      // 面板收起时不算,省掉每 2s 一次的无用计算。
      const billRows = []
      let billTotal = 0
      if (billOpen && has) {
        const dayMap = new Map((Array.isArray(state.days) ? state.days : []).map(d => [d.day, d]))
        for (const day of lastDays(7, now)) {
          const entry = dayMap.get(day)
          const amount = entry === undefined ? 0 : (currency === 'USD' ? Number(entry.usd) || 0 : Number(entry.cny) || 0)
          billRows.push({
            day,
            label: labelOfDay(day),
            isToday: day === dayKeyOf(now),
            amount,
            calls: entry === undefined ? 0 : Number(entry.calls) || 0,
          })
          billTotal += amount
        }
      }

      const toggleBill = () => {
        billOpen = !billOpen
        bump(n => n + 1)
      }

      /** 只把「累计」的基线记下来:累计显示归零,今日原样保留。 */
      const reset = () => {
        if (!has) return
        saveReset(resetKeyOf(state), {
          totalCny: Number(state.totalCny) || 0,
          totalUsd: Number(state.totalUsd) || 0,
        })
        bump(n => n + 1)
      }

      return h('div', {
        className: 'ccw-stack',
        'data-dsh-convo-tally': '1',
        'data-ccw-state': has ? 'ready' : 'nodata',
      },
        h('div', { className: 'ccw-tools' },
          h('button', {
            type: 'button',
            className: 'ccw-btn',
            title: '只把「累计」显示清零,「今日」保持不变(纯显示,不改宿主记录)',
            onClick: reset,
            disabled: !has,
          }, '重置'),
          h('button', {
            type: 'button',
            className: 'ccw-btn',
            title: currency === 'USD' ? '切换到人民币(官方人民币价目表)' : '切换到美元(官方美元价目表)',
            onClick: toggleCurrency,
          }, currency === 'USD' ? '$' : '¥'),
          h('button', {
            type: 'button',
            className: 'ccw-btn' + (billOpen ? ' active' : ''),
            title: '查看本对话最近 7 天每天的费用(实际计费,不含重置)',
            onClick: toggleBill,
            disabled: !has,
          }, '账单')),
        h('div', { className: 'ccw-row' },
          h('span', { className: 'ccw-label' }, '本对话 · 今日'),
          h('span', { className: 'ccw-value' }, has ? money(today, currency) : '—')),
        h('div', { className: 'ccw-row' },
          h('span', { className: 'ccw-label' }, '本对话 · 累计'),
          h('span', {
            className: 'ccw-value',
            title: webCalls > 0 ? '含网页搜索 ' + webCalls + ' 次 ' + money(webAmount, currency) : '',
          }, has ? money(total, currency) : '—')),
        hasTeam
          ? h('div', { className: 'ccw-row' },
            h('span', {
              className: 'ccw-label',
              title: '主对话 + ' + (team.members.length - 1) + ' 个智能体'
                + (team.missing > 0 ? '（' + team.missing + ' 个暂无数据）' : ''),
            }, '团队合计 · 今日'),
            h('span', { className: 'ccw-value' }, money(teamToday, currency)))
          : null,
        hasTeam
          ? h('div', { className: 'ccw-row' },
            h('span', {
              className: 'ccw-label',
              title: '主对话 + ' + (team.members.length - 1) + ' 个智能体'
                + (team.missing > 0 ? '（' + team.missing + ' 个暂无数据）' : ''),
            }, '团队合计 · 累计'),
            h('span', { className: 'ccw-value' }, money(teamAmount, currency)))
          : null,
        h('div', {
          className: 'ccw-badge ' + (phase.inPeak ? 'peak' : 'off'),
          title: '按官方价目表,以每次调用的发起时刻判定峰谷',
        },
          h('span', { className: 'ccw-dot ' + (phase.inPeak ? 'peak' : 'off') }),
          h('span', { className: 'ccw-phase' }, label),
          tail ? h('span', { className: 'ccw-note' }, tail) : null),
        has && state.unpriced > 0
          ? h('div', { className: 'ccw-badge off' },
            h('span', { className: 'ccw-note' }, state.unpriced + ' 次调用模型未知,未计价'))
          : null,
        billOpen && has
          ? h('div', { className: 'ccw-bill', 'data-ccw-bill': '1' },
            h('div', { className: 'ccw-bill-head' }, '近 7 天 · 每天的花费'),
            ...billRows.map(row => h('div', {
              key: row.day,
              className: 'ccw-bill-row' + (row.isToday ? ' today' : ''),
            },
              h('span', { className: 'ccw-bill-day' },
                row.label,
                row.calls > 0 ? h('span', { className: 'ccw-bill-calls' }, ' · ' + row.calls + '次') : null),
              h('span', { className: 'ccw-bill-amt' + (row.amount > 0 ? '' : ' zero') }, money(row.amount, currency)),
            )),
            h('div', { className: 'ccw-bill-row total' },
              h('span', { className: 'ccw-bill-day' }, '合计'),
              h('span', { className: 'ccw-bill-amt' }, money(billTotal, currency))),
            // 近 7 天全为 0 但宿主持有更早的记录:说明这只是个旧对话,不是数据丢了。
            billTotal === 0 && Array.isArray(state.days) && state.days.length > 0
              ? h('div', { className: 'ccw-bill-note' }, '近 7 天没有花费')
              : null,
            // 累计里已含的网页搜索费(不是额外加钱,只是拆开给你看)
            webCalls > 0
              ? h('div', { className: 'ccw-bill-note' },
                '累计含网页搜索 ' + webCalls + ' 次 ' + money(webAmount, currency))
              : null,
            // 团队成员明细:主对话 + 每个智能体各自的累计(各扣各的重置基线)
            hasTeam
              ? h('div', { className: 'ccw-bill-team', 'data-ccw-team': '1' },
                h('div', { className: 'ccw-bill-head' }, '团队 · 成员明细（' + team.members.length + '）'),
                ...team.members.map(member => h('div', {
                  key: member.id,
                  className: 'ccw-bill-row' + (member.isRoot ? ' root' : ''),
                },
                  h('span', { className: 'ccw-bill-name' }, member.name),
                  h('span', { className: 'ccw-bill-amt' + (member.missing || member.totalCny <= 0 ? ' zero' : '') },
                    member.missing
                      ? '—'
                      : money(currency === 'USD' ? member.totalUsd : member.totalCny, currency)),
                )),
                h('div', { className: 'ccw-bill-row total' },
                  h('span', { className: 'ccw-bill-day' }, '团队合计'),
                  h('span', { className: 'ccw-bill-amt' }, money(teamAmount, currency))))
              : null,
          )
          : null)
    }

    /** 注册两个贡献:会话作用域探针 + root 作用域侧栏挂件。 */
    function apply(ctx) {
      try {
        // 会话服务:拿得到就用它做团队汇总,拿不到团队功能自动关闭(只显示本对话)。
        sessionService = ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined)
        const slots = ctx.slots ?? (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
        if (!slots || typeof slots.register !== 'function' || typeof slots.inject !== 'function') {
          console.warn('[dsh-convo-tally] slots 服务不可用,挂件未注册')
          return
        }
        // 探针 order 大、自身不渲染,放在 dock 里不影响布局。
        slots.inject(PROBE, () => slots.register({
          name: PROBE,
          id: 'convo-tally-probe',
          order: 900,
        }, Probe))
        slots.inject(SIDEBAR, () => slots.register({
          name: SIDEBAR,
          id: 'convo-tally',
          order: -1,
        }, Widget))
        console.info('[dsh-convo-tally] 已注册探针与侧栏挂件')
      } catch (err) {
        console.warn('[dsh-convo-tally] 注册失败', err)
      }
    }

    // 样式只注入一次。
    try {
      if (typeof document !== 'undefined' && document.head) {
        const id = 'dsh-convo-tally-style'
        if (!document.getElementById(id)) {
          const tag = document.createElement('style')
          tag.id = id
          tag.textContent = [
            '.ccw-stack{display:flex;flex-direction:column;gap:3px;width:100%;',
            'padding:3px 0 8px;font-size:13px;line-height:1.55;',
            'font-family:inherit;-webkit-font-smoothing:antialiased;',
            'font-variant-numeric:tabular-nums;color:inherit}',
            // 工具栏:两个小胶囊按钮
            '.ccw-tools{display:flex;align-items:center;gap:6px;margin-bottom:2px}',
            '.ccw-btn{font:inherit;font-size:11px;line-height:1;padding:3px 8px;',
            'border-radius:999px;border:1px solid currentColor;background:transparent;',
            'color:inherit;opacity:.62;cursor:pointer;transition:opacity .15s,background .15s}',
            '.ccw-btn:hover{opacity:1;background:rgba(127,127,127,.12)}',
            '.ccw-btn.active{opacity:1;background:rgba(127,127,127,.18)}',
            '.ccw-btn:disabled{opacity:.3;cursor:default;background:transparent}',
            // 账单面板:7 天明细
            '.ccw-bill{margin-top:5px;padding-top:5px;border-top:1px dashed rgba(127,127,127,.4);',
            'display:flex;flex-direction:column;gap:1px;font-size:11.5px;line-height:1.5}',
            '.ccw-bill-head{opacity:.6;font-size:11px;margin-bottom:2px}',
            '.ccw-bill-row{display:flex;justify-content:space-between;gap:8px}',
            '.ccw-bill-row.today{font-weight:600}',
            '.ccw-bill-row.total{margin-top:3px;padding-top:3px;border-top:1px solid rgba(127,127,127,.35);font-weight:600}',
            '.ccw-bill-day{opacity:.85;white-space:nowrap}',
            '.ccw-bill-amt{font-variant-numeric:tabular-nums;white-space:nowrap}',
            '.ccw-bill-amt.zero{opacity:.42}',
            '.ccw-bill-calls{opacity:.5;font-weight:400}',
            '.ccw-bill-note{opacity:.5;font-size:11px;margin-top:3px}',
            // 团队成员明细
            '.ccw-bill-team{margin-top:6px;padding-top:5px;border-top:1px dashed rgba(127,127,127,.4);',
            'display:flex;flex-direction:column;gap:1px;max-height:220px;overflow-y:auto}',
            '.ccw-bill-name{opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1}',
            '.ccw-bill-row.root .ccw-bill-name{font-weight:600}',
            '.ccw-row{display:flex;align-items:baseline;justify-content:space-between;gap:8px}',
            '.ccw-label{opacity:.88;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
            '.ccw-value{font-weight:700;white-space:nowrap;letter-spacing:.01em}',
            '.ccw-badge{display:flex;align-items:center;gap:6px;margin-top:4px;',
            'font-size:12.5px;line-height:1.45;white-space:nowrap;',
            'overflow:hidden;text-overflow:ellipsis}',
            '.ccw-dot{width:7px;height:7px;border-radius:50%;flex:none}',
            '.ccw-dot.peak{background:#e8833a}',
            '.ccw-dot.off{background:#34a853}',
            '.ccw-phase{font-weight:600;letter-spacing:.01em}',
            '.ccw-badge.peak .ccw-phase{color:#d4712b}',
            '.ccw-badge.off .ccw-phase{color:#2f9e4c}',
            '.ccw-note{opacity:.62;font-weight:400}',
          ].join('')
          document.head.appendChild(tag)
        }
      }
    } catch (err) { /* 样式失败不影响功能 */ }

    return { inject: ['slots', 'sessions'], apply }
  },
})
