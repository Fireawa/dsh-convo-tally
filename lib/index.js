/**
 * dsh-convo-tally —— 宿主侧。
 *
 * 只做一件事:注册会话投影 `convoCost`,把本会话的「今日 / 累计」花费
 * 按每次调用的发起时刻算准,并同时给出人民币与美元两份金额
 * (两种货币各用官方自己那张价目表,不做汇率折算)。
 *
 * 折叠语义照搬宿主官方 tokenUsage 投影,这是准确性的关键:
 *   · 同一 turn/step 的新结算**替换**旧值 —— 流式中间结果不重复累加
 *   · 只有 `llm/retry-started` 才开新槽位 —— 重试那次真正算钱
 *   · 同 turn/step 且分桶相同直接短路 —— 重放日志幂等
 *   · init 的 inheritedEventCount 跳过 fork 继承前缀 —— 不重复计父会话的钱
 *   · 模型取自 request/header —— assistant 结算事件本身不带模型
 */

import { z } from 'zod'
import { costOf, beijingDayKey, webSearchFee } from './pricing.js'

const bucketsSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
})

const moneySchema = z.object({
  cny: z.number().nonnegative(),
  usd: z.number().nonnegative(),
  calls: z.number().int().nonnegative(),
})

const stateSchema = z.object({
  /** 会话 id(客户端用来按会话记录重置基线) */
  sessionId: z.string(),
  /** 最近一次计费事件所属的北京时间日期 */
  dayKey: z.string(),
  /** 按天累计(只保留最近几天,供「账单」看一周)。今天的金额由 days[dayKey] 派生 */
  days: z.record(z.string(), moneySchema).optional(),
  /** v3 兼容:旧 checkpoint 只存了当天的 today,没有 days。读了之后由 daysOf() 补成按天表 */
  today: moneySchema.optional(),
  total: moneySchema,
  /** 上一个结算槽(替换语义用) */
  last: z.object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    buckets: bucketsSchema,
    cny: z.number().nonnegative(),
    usd: z.number().nonnegative(),
    day: z.string(),
    priced: z.boolean(),
  }).nullable(),
  /** 无法计价(未知模型)的调用数 */
  unpriced: z.number().int().nonnegative(),
  /** fork 继承的事件前缀长度(不计费) */
  inherited: z.number().int().nonnegative(),
  /** 最近一次 request/header 的模型 */
  model: z.string(),
  /** 网页搜索按次计费(官方 2026-11-01 起):累计成功次数与金额。旧 checkpoint 没有这个字段 */
  web: moneySchema.optional(),
  /** 已发起、还没等到结果的网页搜索:callId → {at: 发起时刻, n: 搜索请求数}。旧 checkpoint 没有这个字段 */
  pendingWeb: z.record(z.string(), z.union([
    z.number(),
    z.object({ at: z.number(), n: z.number().int().positive() }),
  ])).optional(),
})

const viewSchema = z.object({
  sessionId: z.string(),
  todayCny: z.number().nonnegative(),
  todayUsd: z.number().nonnegative(),
  totalCny: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  dayKey: z.string(),
  unpriced: z.number().int().nonnegative(),
  /** 最近几天的按天明细,按日期升序 */
  days: z.array(z.object({
    day: z.string(),
    cny: z.number().nonnegative(),
    usd: z.number().nonnegative(),
    calls: z.number().int().nonnegative(),
  })),
  /** 网页搜索计费部分(已计入 total / days,这里只为界面单独展示) */
  web: z.object({
    calls: z.number().int().nonnegative(),
    cny: z.number().nonnegative(),
    usd: z.number().nonnegative(),
  }),
})

/** 按天明细保留多少天。界面只显示 7 天,多留一天作为边界缓冲。 */
const DAYS_KEPT = 8

/** 已发起但没等到结果的网页搜索最多记多少条(防堆积)。 */
const PENDING_WEB_LIMIT = 32

const zeroMoney = () => ({ cny: 0, usd: 0, calls: 0 })

/**
 * 取「按天表」,并为旧格式补一格。
 *
 * DSH 的投影恢复不允许在已有会话上改 stateVersion:行版本不匹配且 baseSeq > 0 时,
 * `SessionProjectionRegistry.restore()` 会直接抛错(见 dsh-session-projection 的 restore)。
 * 所以 state 必须保持 v3,靠这里把旧的 `today` 折进 `days[dayKey]`,历史金额才不会丢。
 *
 * @param {any} state - 投影状态。
 * @returns {Record<string, {cny:number, usd:number, calls:number}>} 按天表。
 */
function daysOf(state) {
  const days = state.days
  const empty = days === undefined || Object.keys(days).length === 0
  if (!empty) return days
  if (state.today !== undefined && typeof state.dayKey === 'string' && state.dayKey !== '') {
    return { [state.dayKey]: state.today }
  }
  return days ?? {}
}

/**
 * 在 stream 里从后往前找最后一个 usage chunk。
 * 复刻 @deepseek-ai/dsh-llm 的 lastAssistantStreamChunk(stream, 'usage')。
 * @param {any} stream - 事件里的流记录数组。
 * @returns {any} usage 对象,或 undefined。
 */
function lastUsageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const record = stream[i]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === 'usage') {
      return record.chunk.usage
    }
  }
  return undefined
}

/**
 * 取出一个事件携带的用量分桶。
 * `assistant/message` 直接带 usage;`assistant/attempt` 要回到 stream 里找。
 * @param {any} event - 会话事件。
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite:number}|undefined} 分桶。
 */
function usageOf(event) {
  const usage = event.type === 'assistant/message'
    ? event.data?.usage
    : lastUsageChunk(event.data?.stream)
  if (usage === undefined || usage === null) return undefined
  return {
    input: Number(usage.inputTokens) || 0,
    output: Number(usage.outputTokens) || 0,
    cacheRead: Number(usage.cacheReadTokens) || 0,
    cacheWrite: Number(usage.cacheWriteTokens) || 0,
  }
}

/**
 * 替换式累加:减去同一槽位的旧值,加上新值。两种货币同步累加。
 * @param {{cny:number, usd:number, calls:number}} money - 累计对象。
 * @param {any} previous - 该槽位旧值(可能没有)。
 * @param {{cny:number, usd:number}} next - 新值。
 * @returns {{cny:number, usd:number, calls:number}} 新累计。
 */
function addReplacing(money, previous, next) {
  const cny = money.cny - (previous?.cny ?? 0) + next.cny
  const usd = money.usd - (previous?.usd ?? 0) + next.usd
  return {
    cny: cny > 0 ? cny : 0,
    usd: usd > 0 ? usd : 0,
    calls: money.calls + 1 - (previous === undefined ? 0 : 1),
  }
}

const bucketsEqual = (a, b) => a !== undefined && b !== undefined
  && a.input === b.input && a.output === b.output
  && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite

/**
 * 往某一天的桶里加减金额与调用数。
 * @param {Record<string, {cny:number, usd:number, calls:number}>} days - 按天表。
 * @param {string} day - 北京日期。
 * @param {{cny:number, usd:number}} delta - 金额增量(可为负,用于替换)。
 * @param {number} callDelta - 调用数增量。
 * @returns {Record<string, {cny:number, usd:number, calls:number}>} 新表。
 */
function addToDay(days, day, delta, callDelta) {
  const cur = days[day] ?? zeroMoney()
  const cny = cur.cny + delta.cny
  const usd = cur.usd + delta.usd
  const calls = cur.calls + callDelta
  return {
    ...days,
    [day]: { cny: cny > 0 ? cny : 0, usd: usd > 0 ? usd : 0, calls: calls > 0 ? calls : 0 },
  }
}

/**
 * 只保留最新的 N 天。日期键是 YYYY-MM-DD,字典序即时间序,结果确定可重放。
 * @param {Record<string, any>} days - 按天表。
 * @param {number} keep - 保留天数。
 * @returns {Record<string, any>} 裁剪后的表。
 */
function pruneDays(days, keep) {
  const keys = Object.keys(days).sort()
  if (keys.length <= keep) return days
  const kept = keys.slice(keys.length - keep)
  const out = {}
  for (const key of kept) out[key] = days[key]
  return out
}

/** state → view 的弱引用缓存(不进 state,保持 state 是纯 JSON)。 */
const viewCache = new WeakMap()

/**
 * 一次 `web_search` 调用实际会发出多少次搜索请求。
 *
 * 对齐 dsh-tool-web 的语义:参数里的 `queries` 数组会并发执行,但**完全相同的查询只执行一次**。
 * 所以请求数 = 去重后的非空查询个数;参数缺失/解析失败时保守按 1 次算(下限)。
 *
 * @param {any} args - tool/call 的 arguments(JSON 字符串)。
 * @returns {number} 搜索请求数(≥1)。
 */
function searchRequestCount(args) {
  if (typeof args !== 'string' || args === '') return 1
  let parsed
  try {
    parsed = JSON.parse(args)
  } catch (err) {
    return 1
  }
  const queries = Array.isArray(parsed?.queries) ? parsed.queries : []
  const distinct = new Set()
  for (const query of queries) {
    const text = typeof query === 'string' ? query.trim() : ''
    if (text !== '') distinct.add(text)
  }
  return distinct.size > 0 ? distinct.size : 1
}

/** 搜索轮次的输出 token 估计:一轮只产出一个工具调用块(请求体不含 system prompt,输入仅约 43 tokens)。 */
const SEARCH_ROUND_OUTPUT_TOKENS = 80

/**
 * 是否中日韩字符(按 ~1.5 字符/token 折算,其余按 4 字符/token)。
 *
 * 用字符码区间判断而不是正则:`estimateSearchInputTokens` 要对请求体逐字符扫,
 * 正则 `.test()` 每字符都要走一次匹配(实测 14.7 µs/轮),字符码比较快 5 倍以上,结果完全等价。
 *
 * @param {number} code - UTF-16 码元。
 * @returns {boolean} 是否属于 CJK 区间。
 */
function isCjkCode(code) {
  return (code >= 0x3040 && code <= 0x30ff)   // 日文假名
    || (code >= 0x3400 && code <= 0x4dbf)     // CJK 扩展 A
    || (code >= 0x4e00 && code <= 0x9fff)     // CJK 基本区
    || (code >= 0xf900 && code <= 0xfaff)     // CJK 兼容
    || (code >= 0xff00 && code <= 0xffef)     // 全角标点/字母
}

/**
 * 估算一次搜索轮次的输入 token 数。
 *
 * 只用于 `web/deepseek-search-llm-request`:这类请求日志里**没有 usage**,
 * 只能从请求体本身估。请求体只有 model/max_tokens/messages/tools 四个键,
 * 没有 system prompt,所以量级很小(实测 225 字符、约 58 tokens)。
 *
 * @param {any} body - 事件的 data.body。
 * @returns {number} 估算的输入 token 数。
 */
function estimateSearchInputTokens(body) {
  if (body === null || body === undefined) return 0
  const text = JSON.stringify({ messages: body.messages, tools: body.tools })
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i += 1) {
    if (isCjkCode(text.charCodeAt(i))) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk / 1.5 + other / 4)
}

/** 会话投影定义。 */
const definition = {
  key: 'convoCost',
  // v3:按天明细改为 days 表(供「账单」看一周),今天的金额由 days[dayKey] 派生。
  // 升版本会让旧缓存作废并整条重折叠,避免恢复出结构不符的旧状态。
  stateVersion: 3,
  stateSchema,
  init(header, inheritedEventCount) {
    return {
      sessionId: typeof header?.id === 'string' ? header.id : '',
      dayKey: '',
      days: {},
      total: zeroMoney(),
      last: null,
      unpriced: 0,
      inherited: Number.isFinite(inheritedEventCount) ? Number(inheritedEventCount) : 0,
      model: header?.config?.model ?? header?.model ?? '',
      web: zeroMoney(),
      pendingWeb: {},
    }
  },
  apply(state, event) {
    // 模型只出现在 request/header 上;这一步不产生费用,不受 fork 前缀影响。
    if (event.type === 'request/header') {
      const model = event.data?.header?.config?.model
      if (typeof model !== 'string' || model === '' || model === state.model) return state
      return { ...state, model }
    }

    // fork 继承的前缀不计费(父会话已付过)。
    if (Number.isFinite(event?.seq) && event.seq < (Number(state.inherited) || 0)) return state

    // 搜索轮次自身的 token 费。这类请求日志里没有 usage,只能从请求体估输入 + 固定值估输出,
    // 再按同一套官方价目表(含峰谷)计价。它与「按次费」是两笔独立费用,都要算。
    if (event.type === 'web/deepseek-search-llm-request') {
      const atMs = Number(event.time) || 0
      const body = event.data?.body
      const tokens = {
        input: estimateSearchInputTokens(body),
        output: SEARCH_ROUND_OUTPUT_TOKENS,
        cacheRead: 0,
        cacheWrite: 0,
      }
      const bodyModel = typeof body?.model === 'string' && body.model !== '' ? body.model : ''
      let result = costOf(bodyModel !== '' ? bodyModel : state.model, tokens, atMs)
      // 请求体带了个不认识的模型名时别算成 0:退回会话当前模型,总比静默漏算好。
      if (!result.priced && bodyModel !== '' && state.model !== '') {
        result = costOf(state.model, tokens, atMs)
      }
      if (result.cny <= 0 && result.usd <= 0) return state
      const day = beijingDayKey(atMs)
      const days = pruneDays(addToDay(daysOf(state), day, { cny: result.cny, usd: result.usd }, 0), DAYS_KEPT)
      const web = state.web ?? zeroMoney()
      return {
        ...state,
        days,
        // 搜索轮次不是一次「模型调用」,所以 total.calls 不加。
        total: { cny: state.total.cny + result.cny, usd: state.total.usd + result.usd, calls: state.total.calls },
        web: { cny: web.cny + result.cny, usd: web.usd + result.usd, calls: web.calls },
      }
    }

    // 网页搜索按次计费(官方 2026-11-01 起):call 记挂起,result 确认成功后才收费。
    // 一次调用带多个查询时,工具会为每个**不同**查询各发一次请求,所以要按次数累乘。
    // 只对 web_search 计价 —— web_fetch 由本机 HTTP 抓取实现,官方不收 Fetch 费。
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      if (event.data?.name !== 'web_search' || typeof callId !== 'string' || callId === '') return state
      const pendingWeb = { ...(state.pendingWeb ?? {}) }
      pendingWeb[callId] = { at: Number(event.time) || 0, n: searchRequestCount(event.data?.arguments) }
      const keys = Object.keys(pendingWeb)
      if (keys.length > PENDING_WEB_LIMIT) {
        for (const stale of keys.slice(0, keys.length - PENDING_WEB_LIMIT)) delete pendingWeb[stale]
      }
      return { ...state, pendingWeb }
    }

    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      const pending = state.pendingWeb ?? {}
      if (typeof callId !== 'string' || pending[callId] === undefined) return state
      // 兼容旧格式:早期挂起值是纯数字(发起时刻),恒按 1 次算。
      const entry = pending[callId]
      const atMs = typeof entry === 'number' ? entry : Number(entry?.at) || 0
      const count = typeof entry === 'number' ? 1 : Math.max(1, Number(entry?.n) || 1)
      const next = { ...pending }
      delete next[callId]
      // 官方只对**成功**请求收费;失败(含阻断/超时)不收费。
      if (event.data?.message?.isError === true || event.data?.error !== undefined) {
        return { ...state, pendingWeb: next }
      }
      const fee = webSearchFee(atMs, count)
      // 生效前免费:挂起项照样清掉,不留垃圾。
      if (fee.cny <= 0 && fee.usd <= 0) return { ...state, pendingWeb: next }
      const day = beijingDayKey(atMs)
      const days = pruneDays(addToDay(daysOf(state), day, fee, 0), DAYS_KEPT)
      const web = state.web ?? zeroMoney()
      return {
        ...state,
        pendingWeb: next,
        days,
        // 网页请求不计入模型调用数,只加钱。
        total: { cny: state.total.cny + fee.cny, usd: state.total.usd + fee.usd, calls: state.total.calls },
        // calls 记的是「搜索请求数」,与费用口径一致(一次调用可能发多个查询)。
        web: { cny: web.cny + fee.cny, usd: web.usd + fee.usd, calls: web.calls + count },
      }
    }

    // 重试:关掉当前槽位,下一次结算算新增的一次。
    if (event.type === 'llm/retry-started') {
      return state.last !== null
        && state.last.turn === event.data?.turn
        && state.last.step === event.data?.step
        ? { ...state, last: null }
        : state
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state

    const buckets = usageOf(event)
    if (buckets === undefined) return state

    const turn = Number(event.data?.turn) || 0
    const step = Number(event.data?.step) || 0
    const previous = state.last !== null && state.last.turn === turn && state.last.step === step
      ? state.last
      : undefined
    // 同一槽位、同样的分桶:重放日志时短路,保持幂等。
    if (bucketsEqual(previous?.buckets, buckets)) return state

    const atMs = Number(event.time) || 0
    const day = beijingDayKey(atMs)
    const result = costOf(state.model, buckets, atMs)
    const cost = { cny: result.cny, usd: result.usd }

    // 按天累计。替换语义:同一个结算槽被重新上报时,先把它从原来那天的桶里扣掉;
    // 若这次上报落在另一天(极少数:同一槽位跨了零点),两天的桶都要动。
    let days = daysOf(state)
    if (previous !== undefined && previous.day !== day) {
      days = addToDay(days, previous.day, { cny: -previous.cny, usd: -previous.usd }, -1)
    }
    const sameDay = previous !== undefined && previous.day === day
    days = addToDay(
      days,
      day,
      {
        cny: cost.cny - (sameDay ? previous.cny : 0),
        usd: cost.usd - (sameDay ? previous.usd : 0),
      },
      sameDay ? 0 : 1,
    )
    days = pruneDays(days, DAYS_KEPT)

    return {
      ...state,
      // 日志是顺序的;万一遇到乱序事件,别把「最近一天」往回拨。
      dayKey: day >= state.dayKey ? day : state.dayKey,
      days,
      total: addReplacing(state.total, previous, cost),
      last: { turn, step, buckets, cny: result.cny, usd: result.usd, day, priced: result.priced },
      unpriced: Math.max(0, state.unpriced
        + (result.priced ? 0 : 1)
        - (previous !== undefined && previous.priced === false ? 1 : 0)),
    }
  },
  wire: {
    viewSchema,
    // 显式声明:客户端要跨会话汇总"团队费用",依赖会话列表的 summary 带上这个投影。
    summary: true,
    view: state => {
      // 引用稳定:同一 state 复用同一视图,避免"只换了模型"这类内部变化触发前端重渲染。
      const cached = viewCache.get(state)
      if (cached !== undefined) return cached
      const daysMap = daysOf(state)
      const keys = Object.keys(daysMap).sort()
      const today = daysMap[state.dayKey] ?? zeroMoney()
      const view = {
        sessionId: state.sessionId,
        todayCny: today.cny,
        todayUsd: today.usd,
        totalCny: state.total.cny,
        totalUsd: state.total.usd,
        dayKey: state.dayKey,
        unpriced: state.unpriced,
        web: state.web ?? zeroMoney(),
        days: keys.map(day => ({
          day,
          cny: daysMap[day].cny,
          usd: daysMap[day].usd,
          calls: daysMap[day].calls,
        })),
      }
      viewCache.set(state, view)
      return view
    },
  },
}

/** 供本地自测使用(宿主只认 default export)。 */
export { definition as convoCostProjection }

export default {
  name: 'convo-tally',
  apply(ctx) {
    ctx.inject(['sessionProjections'], c => {
      const registry = c.get?.('sessionProjections') ?? c.sessionProjections
      if (registry === undefined || typeof registry.register !== 'function') {
        console.warn('[dsh-convo-tally] sessionProjections 不可用,费用投影未注册')
        return
      }
      registry.register(definition)
    })
  },
}
