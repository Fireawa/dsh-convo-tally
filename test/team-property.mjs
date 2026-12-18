/**
 * 团队聚合属性测试:随机会话图 × 独立参考实现。
 *
 * 期望:侧栏只显示「本对话 · 累计」,但该数字是整棵树(主对话 + 全部智能体)的合计;
 * 不再出现「团队合计」字样。
 *
 * 覆盖真实数据里不常见的结构:缺失父级、环、多层子代理、side/rewind/普通 fork、
 * 缺投影、今日跨天、当前会话自己投影缺失。
 *
 * 随机源固定种子(mulberry32),每次运行可复现。
 */

let failed = 0
const check = (name, actual, expected) => {
  if (Object.is(actual, expected)) { console.log('  ok   ' + name); return }
  failed += 1
  console.log('  FAIL ' + name + '  actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected))
}

// ── 假浏览器环境 ─────────────────────────────────────────────
const mem = new Map()
globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) }
global.document = { head: { appendChild: () => {} }, getElementById: () => ({}) }
global.setInterval = () => 0; global.clearInterval = () => {}
const React = { createElement: (t, p, ...c) => ({ type: t, props: p || {}, children: c }), useState: i => [typeof i === 'function' ? i() : i, () => {}], useEffect: () => {} }
let exports
global.window = { __ModuleLoader__: { load(spec) { exports = spec.factory(n => { if (n === 'react') return React; throw new Error(n) }) } } }
await import('../lib/client.js')
console.info = () => {}

let Probe, Widget
const slots = { inject: (n, cb) => cb(), register: (spec, c) => { if (spec.id === 'convo-tally-probe') Probe = c; if (spec.id === 'convo-tally') Widget = c; return () => {} } }

const textOf = tree => {
  const out = []
  const walk = n => {
    if (n === null || n === undefined || n === false) return
    if (typeof n === 'string') { out.push(n); return }
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.children) n.children.forEach(walk)
  }
  walk(tree)
  return out.join(' ')
}
const rowText = (tree, label) => {
  let found = null
  const walk = n => {
    if (!n || typeof n !== 'object' || found) return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.props?.className === 'ccw-row' && textOf(n).startsWith(label)) found = textOf(n)
    if (n.children) n.children.forEach(walk)
  }
  walk(tree)
  return found
}

function makeRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const todayKey = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
const view = (id, cny, today, day) => ({
  sessionId: id, todayCny: day === todayKey ? today : 0, todayUsd: 0,
  totalCny: cny, totalUsd: 0, dayKey: day, calls: 1, unpriced: 0,
  web: { calls: 0, cny: 0, usd: 0 }, days: [],
})

/** 独立参考实现:找根 + BFS + 求和(不含 UI)。 */
function reference(byId, sessionId) {
  const isSub = row => row && row.origin === 'subagent'
  let root = sessionId
  const seen = new Set([sessionId])
  let cur = byId[sessionId]
  while (isSub(cur) && typeof cur.parentId === 'string' && cur.parentId !== '' && !seen.has(cur.parentId)) {
    root = cur.parentId
    seen.add(root)
    cur = byId[root]
  }
  const kids = new Map()
  for (const [id, row] of Object.entries(byId)) {
    if (!isSub(row)) continue
    const p = typeof row.parentId === 'string' ? row.parentId : ''
    if (p === '') continue
    if (!kids.has(p)) kids.set(p, [])
    kids.get(p).push(id)
  }
  const ids = []
  const queue = [root]
  const visited = new Set([root])
  while (queue.length > 0) {
    const id = queue.shift()
    ids.push(id)
    for (const child of kids.get(id) || []) {
      if (visited.has(child)) continue
      visited.add(child)
      queue.push(child)
    }
  }
  let total = 0
  let today = 0
  let missing = 0
  for (const id of ids) {
    const row = byId[id]
    const v = row && row.projectionValues ? row.projectionValues.convoCost : undefined
    if (v === undefined || v === null) { missing += 1; continue }
    total += v.totalCny
    if (v.dayKey === todayKey) today += v.todayCny
  }
  return { ids, total, today, missing }
}

const random = makeRandom(20261218)
const int = n => Math.floor(random() * n)
const ORIGINS = [undefined, undefined, undefined, 'subagent', 'subagent', 'side', 'rewind']

let mismatches = 0
let teamLabelSeen = 0
let single = 0
let noSelfView = 0
const RUNS = 500
for (let iter = 0; iter < RUNS; iter++) {
  const n = 1 + int(9)
  const ids = Array.from({ length: n }, (_, i) => 's' + i)
  const byId = {}
  for (let i = 0; i < n; i++) {
    const origin = i === 0
      ? (random() < 0.8 ? undefined : ORIGINS[int(ORIGINS.length)])
      : (random() < 0.7 ? 'subagent' : ORIGINS[int(ORIGINS.length)])
    const parentId = i > 0 && random() < 0.8 ? ids[int(i)] : undefined
    const row = { id: ids[i], displayTitle: '标题' + i, origin, parentId }
    if (random() >= 0.08) {
      row.projectionValues = {
        convoCost: view(ids[i], Math.round(random() * 1000) / 100, Math.round(random() * 500) / 100, random() < 0.2 ? '2000-01-01' : todayKey),
      }
    }
    byId[ids[i]] = row
  }
  if (n >= 2 && random() < 0.1) {
    byId[ids[0]].parentId = ids[1]
    byId[ids[1]].parentId = ids[0]
    byId[ids[0]].origin = 'subagent'
    byId[ids[1]].origin = 'subagent'
  }
  const current = ids[int(n)]
  exports.apply({ slots, sessions: { list: { getSnapshot: () => ({ byId, ids }) } } })
  const selfView = byId[current].projectionValues?.convoCost
  if (selfView === undefined) noSelfView += 1
  Probe({ sessionId: current, useProjection: () => selfView })
  const tree = Widget()
  const want = reference(byId, current)
  const totalRow = rowText(tree, '本对话 · 累计')
  const todayRow = rowText(tree, '本对话 · 今日')
  const allText = textOf(tree)
  if (allText.includes('团队合计')) teamLabelSeen += 1
  const norm = s => (s === null ? null : s.replace(/\s+/g, ''))
  const eq = (a, b) => norm(a) === norm(b)
  if (want.ids.length <= 1) {
    single += 1
    const own = byId[current].projectionValues?.convoCost
    const expTotal = own === undefined ? '本对话 · 累计 —' : '本对话 · 累计 ¥' + own.totalCny.toFixed(2)
    const expToday = own === undefined ? '本对话 · 今日 —' : '本对话 · 今日 ¥' + (Number(own.todayCny) || 0).toFixed(2)
    if (!eq(totalRow, expTotal) || !eq(todayRow, expToday)) {
      mismatches += 1
      if (mismatches <= 3) console.log('  ✗ iter ' + iter + ' 单人 累计[' + totalRow + '] 今日[' + todayRow + ']')
    }
    continue
  }
  const expTotal = '本对话 · 累计 ¥' + want.total.toFixed(2)
  const expToday = '本对话 · 今日 ¥' + want.today.toFixed(2)
  if (!eq(totalRow, expTotal) || !eq(todayRow, expToday)) {
    mismatches += 1
    if (mismatches <= 3) console.log('  ✗ iter ' + iter + ' 累计期望[' + expTotal + '] 实际[' + totalRow + '] 今日期望[' + expToday + '] 实际[' + todayRow + ']')
  }
}

console.log('\n[1] 随机会话图(' + RUNS + ' 个)与独立参考一致')
check('本对话 · 累计 与 今日(含智能体合计)显示值全部一致', mismatches, 0)
check('不再出现「团队合计」字样', teamLabelSeen, 0)
check('单人会话覆盖(' + single + ' 个)', single > 0, true)
check('覆盖到"当前会话无自身投影"的情况(' + noSelfView + ' 个)', noSelfView > 0, true)

console.log('\n' + (failed === 0 ? '全部通过' : failed + ' 项失败'))
process.exit(failed === 0 ? 0 : 1)
