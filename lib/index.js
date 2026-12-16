// 小鲸鱼记账 · dsh-go 手机原生简版
// 账目只在本机计算：监听会话事件里的真实 usage，按 DeepSeek 官方价（空闲/高峰）估算。
// 素材与部分记账思路来自 MIT 项目的 DeepSeek-Balance-Whale-Widget，详见 PROVENANCE.md。

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const name = 'dsh-whale-ledger'

const STORE_VERSION = 1
const STRIP_ID = 'whale-strip'
const NOTE_ID = 'whale-note'
const PANEL_ID = 'whale'
const DSH_HOME = process.env.DSH_HOME || path.join(homedir(), '.dsh')
const STORE_FILE = path.join(DSH_HOME, 'dsh-go', 'dsh-whale-ledger.json')
const SETTINGS_FILE = path.join(DSH_HOME, 'dsh-go', 'dsh-whale-ledger-settings.json')
const IMAGE_TEMP_DIR = path.join(DSH_HOME, 'dsh-go', 'tmp')
const MAX_CUSTOM_IMAGE_URL = 16000
const execFileAsync = promisify(execFile)
const MONEY_SCALE = 1e8

const COMPRESS_IMAGE_SCRIPT = String.raw`
import sys
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
max_side = int(sys.argv[3]) if len(sys.argv) > 3 else 1024
quality = int(sys.argv[4]) if len(sys.argv) > 4 else 82
im = Image.open(src)
im.seek(0)
frame = im.convert('RGBA')
frame.thumbnail((max_side, max_side))
frame.save(dst, format='WEBP', quality=quality, method=6)
`

// 元 / 百万 token；数组顺序 = [空闲, 高峰]
const PRICE_FLASH = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] }
const PRICE_PRO = { hit: [0.15, 0.30], miss: [4.5, 9], out: [13.5, 27] }
const WEEKEND_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 7, 22, 16, 0, 0) / 1000)
const HOLIDAY_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 8, 18, 16, 0, 0) / 1000)
const HOLIDAY_VALLEY = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
])

const RELEVANT = new Set([
  'session/title', 'request/header', 'turn/start', 'turn/end',
  'llm/retry-started', 'assistant/message', 'assistant/attempt',
])
const PEAK_EDGES = [0, 9, 12, 14, 18]

function zhOf(locale) {
  return !String(locale || '').toLowerCase().startsWith('en')
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function roundMoney(n) {
  const x = Number(n)
  if (!Number.isFinite(x)) return 0
  return Math.round((x + Number.EPSILON) * MONEY_SCALE) / MONEY_SCALE
}

function beijingDay(ms) {
  return new Date(Number(ms) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function beijingTime(ms) {
  return new Date(Number(ms) + 8 * 3600 * 1000).toISOString().slice(11, 16)
}

function beijingDateTime(ms) {
  const t = Number(ms)
  if (!Number.isFinite(t) || t <= 0) return '—'
  return `${beijingDay(t).slice(5)} ${beijingTime(t)}`
}

function isPeakTime(ms) {
  const t = Number(ms)
  if (!Number.isFinite(t)) return false
  const sec = Math.floor(t / 1000)
  const bj = new Date(t + 8 * 3600 * 1000)
  const dow = bj.getUTCDay()
  if (sec >= WEEKEND_VALLEY_FROM_SEC && (dow === 0 || dow === 6)) return false
  const day = bj.toISOString().slice(0, 10)
  if (sec >= HOLIDAY_VALLEY_FROM_SEC && HOLIDAY_VALLEY.has(day)) return false
  const hour = bj.getUTCHours()
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

function nextPeakChange(nowMs) {
  const cur = isPeakTime(nowMs)
  const [y, m, d] = beijingDay(nowMs).split('-').map(Number)
  const base = Date.UTC(y, m - 1, d) - 8 * 3600 * 1000
  for (let i = 0; i <= 16; i += 1) {
    for (const h of PEAK_EDGES) {
      const t = base + i * 86400000 + h * 3600 * 1000
      if (t > nowMs && isPeakTime(t) !== cur) return t
    }
  }
  return null
}

function priceFor(model) {
  const m = String(model || '').toLowerCase()
  if (!m) return null
  if (m.includes('deepseek-v4-pro') || m.includes('deepseek-v4.1-pro')) return PRICE_PRO
  if (m.includes('deepseek')) return PRICE_FLASH
  return null
}

function formatYuan(value) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  if (n === 0) return '¥0'
  const abs = Math.abs(n)
  if (abs >= 10000) return `¥${(n / 10000).toFixed(1)}万`
  if (abs >= 100) return `¥${n.toFixed(0)}`
  if (abs >= 1) return `¥${n.toFixed(2)}`
  if (abs >= 0.01) return `¥${n.toFixed(3)}`
  return `¥${n.toFixed(4)}`
}

function formatYuanCompact(value) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  if (n === 0) return '¥0'
  const abs = Math.abs(n)
  if (abs >= 10000) return `¥${(n / 10000).toFixed(0)}万`
  if (abs >= 100) return `¥${n.toFixed(0)}`
  if (abs >= 1) return `¥${n.toFixed(2)}`
  return '¥<0.01'
}

function formatBalance(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return `¥${n.toFixed(2)}`
}

function formatStripMoney(value) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  if (n === 0) return '¥0'
  const abs = Math.abs(n)
  if (abs >= 10000) return `¥${(n / 10000).toFixed(1)}万`
  if (abs >= 100) return `¥${n.toFixed(0)}`
  if (abs >= 0.01) return `¥${n.toFixed(2)}`
  return '¥0.00'
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000))
  if (!Number.isFinite(total)) return '--:--:--'
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function clip(value, max) {
  const chars = Array.from(String(value == null ? '' : value))
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}

function emptyState() {
  return { version: STORE_VERSION, sessions: {} }
}

function emptyTurn(turn) {
  return {
    turn,
    startedAt: 0,
    endedAt: 0,
    lastEventAt: 0,
    complete: false,
    hasModelCall: false,
    usageCount: 0,
    unknownCount: 0,
    tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    cost: 0,
    model: '',
  }
}

function modelFromEvent(event) {
  if (!event || !event.data) return null
  if (event.type === 'request/header') {
    const cfg = event.data.header && event.data.header.config
    if (cfg && cfg.model) return { provider: String(cfg.provider || ''), model: String(cfg.model) }
    return null
  }
  if (event.type === 'assistant/message') {
    const src = event.data.message && event.data.message.source
    if (src && src.model) return { provider: String(src.provider || ''), model: String(src.model) }
  }
  return null
}

function usageFromStream(stream) {
  if (!Array.isArray(stream)) return null
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const rec = stream[i]
    if (rec && rec.type === 'chunk' && rec.chunk && rec.chunk.type === 'usage' && rec.chunk.usage) {
      return rec.chunk.usage
    }
  }
  return null
}

function usageFromEvent(event) {
  if (!event || !event.data) return null
  if (event.type === 'assistant/message') {
    if (event.data.usage) return event.data.usage
    return usageFromStream(event.data.stream)
  }
  if (event.type === 'assistant/attempt') return usageFromStream(event.data.stream)
  return null
}

function imageExtFromFile(file) {
  const type = String(file && file.mediaType ? file.mediaType : '').toLowerCase()
  if (type === 'image/png') return 'png'
  if (type === 'image/jpeg' || type === 'image/jpg') return 'jpg'
  if (type === 'image/webp') return 'webp'
  if (type === 'image/gif') return 'gif'
  const name = String(file && file.name ? file.name : '').toLowerCase()
  const match = /\.(png|jpe?g|webp|gif)$/.exec(name)
  if (!match) return ''
  return match[1] === 'jpeg' ? 'jpg' : match[1]
}

function imageExtFromBytes(bytes) {
  const b = Buffer.from(bytes || [])
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length >= 6 && b.slice(0, 3).toString('ascii') === 'GIF') return 'gif'
  if (b.length >= 12 && b.slice(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return ''
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (child) => {
    let state = emptyState()
    let queueing = true
    let pendingEvents = []
    let rebuildPromise = null
    let emitTimer = null
    let saveTimer = null
    let balanceTimer = null
    let tickTimer = null
    let stripFlash = null
    let flashTimer = null
    let balanceFetching = false
    let lastBalanceFetchAt = 0
    let balanceInfo = null
    let customImage = null
    let imageStatus = 'idle'
    let imageError = ''
    let imageJob = null
    let disposed = false
    const stripFeeds = new Set()
    const noteFeeds = new Set()
    const panelFeeds = new Set()

    function getService(key) {
      try {
        if (typeof child.get === 'function') {
          const value = child.get(key)
          if (value) return value
        }
      } catch {}
      try {
        return child[key]
      } catch {
        return null
      }
    }

    function metaOf(session) {
      const header = session && session.header ? session.header : null
      if (!header) return { header: null, inherited: 0 }
      return {
        header: {
          id: header.id,
          createdAt: header.createdAt,
          origin: header.origin,
          parentSession: header.parentSession,
        },
        inherited: Number(session.inheritedEventCount) || 0,
      }
    }

    function ensureSession(target, id, meta) {
      let s = target.sessions[id]
      if (!s) {
        s = target.sessions[id] = {
          id,
          title: '',
          origin: null,
          parentSession: null,
          createdAt: 0,
          inheritedEventCount: 0,
          lastSeq: -1,
          lastModel: null,
          lastUsage: null,
          turns: {},
          daily: {},
        }
      }
      if (meta && meta.header) {
        const h = meta.header
        if (h.createdAt && !s.createdAt) s.createdAt = Number(h.createdAt) || 0
        if (h.origin != null) s.origin = String(h.origin)
        if (h.parentSession != null) s.parentSession = String(h.parentSession)
      }
      if (meta && Number.isFinite(Number(meta.inherited))) {
        s.inheritedEventCount = Math.max(Number(s.inheritedEventCount) || 0, Number(meta.inherited) || 0)
      }
      return s
    }

    function ensureTurn(s, turnNo) {
      const n = Number(turnNo)
      if (!Number.isFinite(n) || n < 0) return null
      const key = String(n)
      if (!s.turns[key]) s.turns[key] = emptyTurn(n)
      return s.turns[key]
    }

    function addTurnUsage(turn, usage) {
      turn.usageCount += 1
      turn.tokens.uncachedInput += usage.tokens.uncachedInput
      turn.tokens.cacheRead += usage.tokens.cacheRead
      turn.tokens.cacheWrite += usage.tokens.cacheWrite
      turn.tokens.output += usage.tokens.output
      if (usage.known) turn.cost = roundMoney(turn.cost + usage.cost)
      else turn.unknownCount += 1
      if (usage.model) turn.model = usage.model
    }

    function subtractTurnUsage(turn, usage) {
      turn.usageCount = Math.max(0, turn.usageCount - 1)
      turn.tokens.uncachedInput = Math.max(0, turn.tokens.uncachedInput - usage.tokens.uncachedInput)
      turn.tokens.cacheRead = Math.max(0, turn.tokens.cacheRead - usage.tokens.cacheRead)
      turn.tokens.cacheWrite = Math.max(0, turn.tokens.cacheWrite - usage.tokens.cacheWrite)
      turn.tokens.output = Math.max(0, turn.tokens.output - usage.tokens.output)
      if (usage.known) turn.cost = roundMoney(Math.max(0, turn.cost - usage.cost))
      else turn.unknownCount = Math.max(0, turn.unknownCount - 1)
    }

    function addDaily(s, usage) {
      if (!usage.day) return
      const row = s.daily[usage.day] || (s.daily[usage.day] = { cost: 0, unknown: 0 })
      if (usage.known) row.cost = roundMoney(row.cost + usage.cost)
      else row.unknown += 1
    }

    function subtractDaily(s, usage) {
      if (!usage.day) return
      const row = s.daily[usage.day]
      if (!row) return
      if (usage.known) row.cost = roundMoney(Math.max(0, row.cost - usage.cost))
      else row.unknown = Math.max(0, row.unknown - 1)
      if (row.cost === 0 && row.unknown === 0) delete s.daily[usage.day]
    }

    function makeContribution(event, rawUsage, modelInfo) {
      const tokens = {
        uncachedInput: Math.max(0, num(rawUsage.inputTokens)),
        cacheRead: Math.max(0, num(rawUsage.cacheReadTokens)),
        cacheWrite: Math.max(0, num(rawUsage.cacheWriteTokens)),
        output: Math.max(0, num(rawUsage.outputTokens)),
      }
      const model = modelInfo && modelInfo.model ? String(modelInfo.model) : ''
      const prices = priceFor(model)
      const time = Number(event.time) || Date.now()
      const peak = isPeakTime(time)
      const idx = peak ? 1 : 0
      const known = prices !== null
      const cost = known
        ? roundMoney((tokens.uncachedInput * prices.miss[idx]
          + tokens.cacheRead * prices.hit[idx]
          + tokens.cacheWrite * prices.miss[idx]
          + tokens.output * prices.out[idx]) / 1000000)
        : 0
      return { tokens, cost, known, day: beijingDay(time), model }
    }

    function addUsage(s, turn, step, event, rawUsage, modelInfo) {
      const contribution = makeContribution(event, rawUsage, modelInfo)
      if (s.lastUsage && s.lastUsage.turn === turn.turn && s.lastUsage.step === step) {
        subtractTurnUsage(turn, s.lastUsage)
        subtractDaily(s, s.lastUsage)
      }
      addTurnUsage(turn, contribution)
      addDaily(s, contribution)
      s.lastUsage = { turn: turn.turn, step, ...contribution }
    }

    function applyEventTo(target, sessionId, meta, event) {
      if (!event || typeof event.type !== 'string' || typeof event.seq !== 'number') return false
      const s = ensureSession(target, sessionId, meta)
      if (event.seq <= s.lastSeq) return false
      s.lastSeq = event.seq
      const time = Number(event.time) || Date.now()

      if (event.type === 'session/title') {
        const title = event.data && event.data.title
        if (typeof title === 'string' && title.trim()) s.title = clip(title.trim(), 160)
        return true
      }

      const model = modelFromEvent(event)
      if (model && model.model) s.lastModel = model
      if (event.seq < (Number(s.inheritedEventCount) || 0)) return true

      const data = event.data || {}
      if (event.type === 'turn/start') {
        const turn = ensureTurn(s, data.turn)
        if (turn) {
          if (!turn.startedAt) turn.startedAt = time
          turn.lastEventAt = time
        }
        return true
      }
      if (event.type === 'turn/end') {
        const turn = ensureTurn(s, data.turn)
        if (turn) {
          turn.complete = true
          turn.endedAt = time
          turn.lastEventAt = time
        }
        return true
      }
      if (event.type === 'llm/retry-started') {
        if (s.lastUsage && s.lastUsage.turn === data.turn && s.lastUsage.step === data.step) s.lastUsage = null
        return true
      }
      if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
        const turn = ensureTurn(s, data.turn)
        if (!turn) return true
        turn.hasModelCall = true
        turn.lastEventAt = time
        const raw = usageFromEvent(event)
        if (raw) {
          const info = model || s.lastModel
          if (info && info.model) s.lastModel = info
          addUsage(s, turn, data.step, event, raw, info)
        }
        return true
      }
      return true
    }

    function sessionLabel(s, zh) {
      const title = String(s && s.title ? s.title : '').trim()
      if (title) return title
      if (s && s.origin === 'subagent') return zh ? '子代理' : 'Subagent'
      return zh ? '未命名对话' : 'Untitled chat'
    }

    function directChildren(parentId) {
      const out = []
      for (const s of Object.values(state.sessions || {})) {
        if (s && s.origin === 'subagent' && s.parentSession === parentId) out.push(s)
      }
      return out
    }

    function sessionStartAt(s) {
      if (!s) return 0
      if (Number(s.createdAt) > 0) return Number(s.createdAt)
      let min = Infinity
      for (const turn of Object.values(s.turns || {})) {
        const t = Number(turn.startedAt) || Number(turn.lastEventAt) || 0
        if (t > 0 && t < min) min = t
      }
      return Number.isFinite(min) ? min : 0
    }

    function sessionSubtreeCost(s, visited = new Set()) {
      if (!s || visited.has(s.id)) return { total: 0, known: true }
      visited.add(s.id)
      let total = 0
      let known = true
      for (const turn of Object.values(s.turns || {})) {
        if (turn.usageCount > 0) {
          if (turn.unknownCount > 0) known = false
          else total = roundMoney(total + turn.cost)
        } else if (turn.hasModelCall) {
          known = false
        }
      }
      for (const child of directChildren(s.id)) {
        const r = sessionSubtreeCost(child, visited)
        total = roundMoney(total + r.total)
        known = known && r.known
      }
      return { total, known }
    }

    function nestedSubagentCost(parentId, start, end) {
      let total = 0
      let known = true
      const from = Number(start) || 0
      const to = Number(end) || Date.now()
      for (const child of directChildren(parentId)) {
        const at = sessionStartAt(child)
        if (at < from || at > to) continue
        const r = sessionSubtreeCost(child)
        total = roundMoney(total + r.total)
        known = known && r.known
      }
      return { total, known }
    }

    function combinedTurnCost(s, turn) {
      if (!s || !turn) return { known: false, cost: null }
      const ownKnown = turn.usageCount > 0 && turn.unknownCount === 0
      if (!ownKnown) return { known: false, cost: null }
      const from = turn.startedAt || turn.lastEventAt || 0
      const to = turn.endedAt || turn.lastEventAt || Date.now()
      const nested = nestedSubagentCost(s.id, from, to)
      if (!nested.known) return { known: false, cost: null }
      return { known: true, cost: roundMoney(turn.cost + nested.total) }
    }

    function stats(nowMs = Date.now()) {
      const today = beijingDay(nowMs)
      let peak = null
      let low = null
      let peakInfo = null
      let lowInfo = null
      let total = 0
      let completed = 0
      let unknownTurns = 0
      let todayCost = 0
      let todayUnknown = 0
      const recent = []
      const sessions = Object.values(state.sessions || {})

      for (const s of sessions) {
        const d = s.daily ? s.daily[today] : null
        if (d) {
          todayCost = roundMoney(todayCost + d.cost)
          todayUnknown += d.unknown
        }
        for (const turn of Object.values(s.turns || {})) {
          const hasCost = turn.usageCount > 0 && turn.unknownCount === 0
          if (hasCost) total = roundMoney(total + turn.cost)
          if (turn.unknownCount > 0) unknownTurns += 1
          if (turn.complete && hasCost) {
            completed += 1
            if (peak === null || turn.cost > peak) {
              peak = turn.cost
              peakInfo = { session: s, turn }
            }
            if (low === null || turn.cost < low) {
              low = turn.cost
              lowInfo = { session: s, turn }
            }
          }
          if (turn.hasModelCall || turn.usageCount > 0) {
            recent.push({
              session: s,
              turn,
              cost: hasCost ? turn.cost : null,
              time: turn.endedAt || turn.lastEventAt || turn.startedAt || 0,
            })
          }
        }
      }

      recent.sort((a, b) => b.time - a.time)
      const days = []
      const dayCosts = []
      for (let i = 6; i >= 0; i -= 1) {
        const day = beijingDay(nowMs - i * 86400000)
        let sum = 0
        for (const s of sessions) {
          const row = s.daily && s.daily[day]
          if (row) sum = roundMoney(sum + row.cost)
        }
        days.push(day.slice(5))
        dayCosts.push(sum)
      }

      return {
        peak, low, peakInfo, lowInfo, total, completed, unknownTurns,
        todayCost, todayUnknown, recent: recent.slice(0, 20), days, dayCosts,
      }
    }

    function buildStrip(scope, locale) {
      const zh = zhOf(locale)
      if (stripFlash && scope && scope.sessionId === stripFlash.sessionId && Date.now() < stripFlash.until) {
        const text = `${zh ? '本次消费' : 'This turn'} ${stripFlash.known ? formatYuan(stripFlash.cost) : '—'}`
        return { text: Array.from(text).slice(0, 24).join(''), icon: 'coin', tone: 'info' }
      }
      const nowMs = Date.now()
      const st = stats(nowMs)
      const nowPeak = isPeakTime(nowMs)
      const next = nextPeakChange(nowMs)
      const countdown = next ? formatCountdown(next - nowMs) : '--:--:--'
      const period = nowPeak ? (zh ? '峰' : 'P') : (zh ? '谷' : 'O')
      const balance = balanceInfo && balanceInfo.ok ? formatStripMoney(balanceInfo.total) : '—'
      const today = formatStripMoney(st.todayCost)
      const labels = zh ? { balance: '余', today: '今' } : { balance: 'B', today: 'T' }
      const variants = [
        `${labels.balance}${balance} ${labels.today}${today} ${period}${countdown}`,
        `${labels.balance}${balance}${labels.today}${today}${period}${countdown}`,
        `${labels.balance}${balance} ${labels.today}${today} ${period}${countdown.slice(0, 5)}`,
        `${labels.balance}${formatYuanCompact(balanceInfo && balanceInfo.ok ? balanceInfo.total : null)} ${labels.today}${formatYuanCompact(st.todayCost)} ${period}${countdown.slice(0, 5)}`,
      ]
      const text = variants.find((value) => Array.from(value).length <= 24) || variants[variants.length - 1]
      return {
        text: Array.from(text).slice(0, 24).join(''),
        icon: 'coin',
        tone: nowPeak ? 'bad' : 'good',
      }
    }

    function buildNotes(sessionId, locale) {
      const zh = zhOf(locale)
      const session = sessionId ? state.sessions[sessionId] : null
      if (!session) return {}
      const turns = Object.values(session.turns || {})
        .filter((turn) => turn.hasModelCall || turn.usageCount > 0)
        .sort((a, b) => a.turn - b.turn)
        .slice(-64)
      const out = {}
      for (const turn of turns) {
        const combined = combinedTurnCost(session, turn)
        const text = combined.known
          ? `${zh ? '本轮' : 'Turn'} ${formatYuan(combined.cost)}`
          : (zh ? '本轮 —' : '—')
        out[String(turn.turn)] = { text: Array.from(text).slice(0, 16).join('') }
      }
      return out
    }

    function buildPanelData(locale, nowMs = Date.now()) {
      const zh = zhOf(locale)
      const st = stats(nowMs)
      const nowPeak = isPeakTime(nowMs)
      const next = nextPeakChange(nowMs)
      const nextWord = next ? (isPeakTime(next) ? (zh ? '高峰' : 'peak') : (zh ? '空闲' : 'off-peak')) : ''
      const periodNote = next
        ? `${formatCountdown(next - nowMs)} ${zh ? '后转' : 'to '}${nextWord}`
        : ''

      let balanceValue = '—'
      let balanceNote = zh ? '读取中…' : 'Loading…'
      if (balanceInfo) {
        if (balanceInfo.ok) {
          balanceValue = formatBalance(balanceInfo.total)
          balanceNote = `${balanceInfo.source === 'account' ? (zh ? '账号' : 'Account') : 'API Key'} · ${beijingTime(balanceInfo.updatedAt)}`
        } else {
          balanceNote = clip(balanceInfo.error || (zh ? '读取失败' : 'Unavailable'), 28)
        }
      }

      const todayNote = zh
        ? `本机估算 · 含子代理${st.todayUnknown > 0 ? ` · ${st.todayUnknown} 次未计价` : ''}`
        : `Local estimate · subagents included${st.todayUnknown > 0 ? ` · ${st.todayUnknown} unpriced` : ''}`

      const peakCaption = st.peakInfo
        ? clip(`${sessionLabel(st.peakInfo.session, zh)} · ${zh ? '第' : 'turn '}${st.peakInfo.turn.turn}${zh ? '轮' : ''}`, 44)
        : (zh ? '还没有已计价轮次' : 'No priced turns yet')
      const lowCaption = st.lowInfo
        ? clip(`${sessionLabel(st.lowInfo.session, zh)} · ${zh ? '第' : 'turn '}${st.lowInfo.turn.turn}${zh ? '轮' : ''}`, 44)
        : (zh ? '还没有已计价轮次' : 'No priced turns yet')

      const rows = st.recent.length === 0
        ? [{ title: zh ? '暂无记录' : 'No records yet', subtitle: zh ? '开始对话后自动统计' : 'Start a chat to see spending' }]
        : st.recent.map((item) => {
          const title = item.cost === null ? '—' : formatYuan(item.cost)
          const prefix = item.session.origin === 'subagent' ? (zh ? '子代理 · ' : 'Subagent · ') : ''
          const subtitle = `${prefix}${clip(sessionLabel(item.session, zh), 25)} · ${zh ? '第' : 'turn '}${item.turn.turn}${zh ? '轮' : ''} · ${beijingDateTime(item.time)}`
          const row = { title, subtitle, icon: 'coin' }
          if (!item.turn.complete) row.trailing = zh ? '进行中' : 'live'
          if (item.turn.unknownCount > 0) row.tone = 'warn'
          return row
        })

      const prices = [
        ['deepseek-flash', zh
          ? `命中 ${PRICE_FLASH.hit[0]}/${PRICE_FLASH.hit[1]} · 未命中 ${PRICE_FLASH.miss[0]}/${PRICE_FLASH.miss[1]} · 输出 ${PRICE_FLASH.out[0]}/${PRICE_FLASH.out[1]}`
          : `hit ${PRICE_FLASH.hit[0]}/${PRICE_FLASH.hit[1]} · miss ${PRICE_FLASH.miss[0]}/${PRICE_FLASH.miss[1]} · out ${PRICE_FLASH.out[0]}/${PRICE_FLASH.out[1]}`],
        ['deepseek-v4-pro', zh
          ? `命中 ${PRICE_PRO.hit[0]}/${PRICE_PRO.hit[1]} · 未命中 ${PRICE_PRO.miss[0]}/${PRICE_PRO.miss[1]} · 输出 ${PRICE_PRO.out[0]}/${PRICE_PRO.out[1]}`
          : `hit ${PRICE_PRO.hit[0]}/${PRICE_PRO.hit[1]} · miss ${PRICE_PRO.miss[0]}/${PRICE_PRO.miss[1]} · out ${PRICE_PRO.out[0]}/${PRICE_PRO.out[1]}`],
        [zh ? '未计价轮次' : 'Unpriced turns', String(st.unknownTurns)],
      ]
      const imageNote = imageStatus === 'saving'
        ? (zh ? '正在压缩图片…' : 'Compressing image…')
        : imageStatus === 'ok'
          ? (zh ? '图片已更换' : 'Image changed')
          : imageStatus === 'error'
            ? clip(imageError || (zh ? '换图片失败' : 'Failed to change image'), 80)
            : (zh ? '支持 PNG / JPG / WebP / GIF' : 'PNG / JPG / WebP / GIF supported')

      return {
        imageSrc: customImage || 'asset:whale.png',
        imageNote,
        balance: balanceValue,
        balanceNote,
        today: formatYuan(st.todayCost),
        todayNote,
        period: nowPeak ? (zh ? '高峰' : 'Peak') : (zh ? '空闲' : 'Off-peak'),
        periodShort: nowPeak ? (zh ? '峰' : 'Peak') : (zh ? '谷' : 'Off-peak'),
        periodNote,
        periodTone: nowPeak ? 'bad' : 'good',
        peak: formatYuan(st.peak),
        peakCaption,
        low: formatYuan(st.low),
        lowCaption,
        total: formatYuan(st.total),
        totalNote: zh ? '全部对话 · 含子代理' : 'All chats · subagents included',
        days: st.days,
        dayCosts: st.dayCosts,
        rows,
        prices,
      }
    }

    function buildView(locale, features) {
      const zh = zhOf(locale)
      const canPick = Array.isArray(features) && features.includes('files')
      const imageControls = canPick
        ? [{ type: 'actions', items: [
          { label: zh ? '换图片' : 'Change image', action: 'chooseImage', icon: 'image', style: 'primary' },
        ] }]
        : [{ type: 'text', text: zh ? '当前 App 不支持从相册换图' : 'Image picking is not supported in this App', tone: 'muted' }]
      return {
        type: 'stack',
        title: zh ? '小鲸鱼记账' : 'Whale Ledger',
        children: [
          { type: 'image', src: { $: 'data.imageSrc' }, alt: zh ? '小鲸鱼' : 'Whale', caption: zh ? '小鲸鱼 / 自定义图片' : 'Whale / custom image' },
          ...imageControls,
          { type: 'text', text: { $: 'data.imageNote' }, tone: 'muted' },
          { type: 'metric', label: zh ? 'DeepSeek 余额' : 'DeepSeek balance', value: { $: 'data.balance' }, caption: { $: 'data.balanceNote' } },
          { type: 'metric', label: zh ? '今日已用' : 'Today', value: { $: 'data.today' }, caption: { $: 'data.todayNote' } },
          { type: 'metric', label: zh ? '峰谷' : 'Peak / valley', value: { $: 'data.periodShort' }, caption: { $: 'data.periodNote' }, tone: { $: 'data.periodTone' } },
          { type: 'metric', label: zh ? '全局峰值' : 'Peak turn', value: { $: 'data.peak' }, caption: { $: 'data.peakCaption' }, tone: 'warn' },
          { type: 'metric', label: zh ? '全局低值' : 'Low turn', value: { $: 'data.low' }, caption: { $: 'data.lowCaption' }, tone: 'good' },
          { type: 'metric', label: zh ? '累计花费' : 'Total', value: { $: 'data.total' }, caption: { $: 'data.totalNote' } },
          { type: 'chart', kind: 'bar', categories: { $: 'data.days' }, series: [{ name: zh ? '花费' : 'Spend', values: { $: 'data.dayCosts' } }], unit: zh ? '元' : 'CNY', caption: zh ? '最近 7 天（北京时间）' : 'Last 7 days (Beijing time)' },
          { type: 'text', text: zh ? '最近轮次' : 'Recent turns' },
          { type: 'list', items: { $: 'data.rows' } },
          { type: 'text', text: zh ? '价目（元/百万 token，空闲/高峰）' : 'Prices (CNY / 1M tokens, off-peak/peak)', tone: 'muted' },
          { type: 'keyValue', items: { $: 'data.prices' } },
          { type: 'callout', text: zh ? '金额按 DeepSeek 官方价估算，实际以账单为准；小鲸鱼素材沿用原项目，仅本机自用。' : 'Amounts are DeepSeek price estimates. Whale art is reused from the original project for local use only.', tone: 'info' },
          { type: 'actions', items: [
            { label: zh ? '刷新余额' : 'Refresh balance', action: 'refresh', icon: 'refresh', style: 'plain' },
            { label: zh ? '重新扫描' : 'Rescan', action: 'rescan', icon: 'retry', style: 'plain' },
          ] },
        ],
      }
    }

    function safeEmit(rec, value) {
      try { rec.emit(value) } catch {}
    }

    function emitStrip(rec) { safeEmit(rec, buildStrip(rec.scope, rec.locale)) }
    function emitNotes(rec) { safeEmit(rec, buildNotes(rec.scope && rec.scope.sessionId, rec.locale)) }
    function emitPanel(rec) { safeEmit(rec, buildPanelData(rec.locale)) }

    function emitAll() {
      if (disposed) return
      for (const rec of stripFeeds) emitStrip(rec)
      for (const rec of noteFeeds) emitNotes(rec)
      for (const rec of panelFeeds) emitPanel(rec)
    }

    function scheduleEmit() {
      if (disposed || emitTimer) return
      emitTimer = setTimeout(() => {
        emitTimer = null
        emitAll()
      }, 120)
      emitTimer.unref?.()
    }

    async function loadImageSettings() {
      try {
        const raw = await fs.readFile(SETTINGS_FILE, 'utf8')
        const parsed = JSON.parse(raw)
        const data = parsed && typeof parsed.imageData === 'string' ? parsed.imageData : ''
        if (data.length <= MAX_CUSTOM_IMAGE_URL
          && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(data)) {
          customImage = data
        } else {
          customImage = null
        }
      } catch {
        customImage = null
      }
    }

    async function saveImageSettings() {
      try {
        await fs.mkdir(path.dirname(SETTINGS_FILE), { recursive: true })
        await fs.writeFile(SETTINGS_FILE, JSON.stringify({ version: 1, imageData: customImage || '' }), 'utf8')
      } catch {}
    }

    async function saveCustomImage(rawBytes, file, signal, zh = true) {
      const bytes = Buffer.from(rawBytes)
      const ext = imageExtFromBytes(bytes) || imageExtFromFile(file)
      if (!ext) throw new Error(zh ? '只支持 PNG/JPG/WebP/GIF 图片' : 'Only PNG/JPG/WebP/GIF images are supported')
      const stamp = Date.now()
      await fs.mkdir(IMAGE_TEMP_DIR, { recursive: true })
      const tempIn = path.join(IMAGE_TEMP_DIR, `upload-${process.pid}-${stamp}.${ext}`)
      const tempOut = path.join(IMAGE_TEMP_DIR, `upload-${process.pid}-${stamp}.webp`)
      await fs.writeFile(tempIn, bytes)
      let dataUrl = null
      try {
        for (const [side, quality] of [[256, 72], [224, 68], [192, 62], [160, 56], [128, 50]]) {
          await execFileAsync('python3', [
            '-c', COMPRESS_IMAGE_SCRIPT, tempIn, tempOut, String(side), String(quality),
          ], { timeout: 30000, maxBuffer: 1024 * 1024, signal })
          const out = await fs.readFile(tempOut)
          const candidate = `data:image/webp;base64,${out.toString('base64')}`
          if (candidate.length <= MAX_CUSTOM_IMAGE_URL) {
            dataUrl = candidate
            break
          }
        }
      } catch (error) {
        if (signal && signal.aborted) throw error
      } finally {
        await fs.rm(tempIn, { force: true }).catch(() => {})
        await fs.rm(tempOut, { force: true }).catch(() => {})
      }
      if (!dataUrl && bytes.length <= 10000 && ext !== 'gif') {
        const mime = ext === 'jpg' ? 'jpeg' : ext
        const candidate = `data:image/${mime};base64,${bytes.toString('base64')}`
        if (candidate.length <= MAX_CUSTOM_IMAGE_URL) dataUrl = candidate
      }
      if (!dataUrl) throw new Error(zh ? '换图需要本机 Python/Pillow，或图片太大' : 'Changing image needs Python/Pillow on this host, or the image is too large')
      customImage = dataUrl
      await saveImageSettings()
      return dataUrl
    }

    async function loadPersisted() {
      try {
        const raw = await fs.readFile(STORE_FILE, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && parsed.version === STORE_VERSION && parsed.sessions && typeof parsed.sessions === 'object') {
          state = parsed
        }
      } catch {}
    }

    async function persistNow() {
      try {
        await fs.mkdir(path.dirname(STORE_FILE), { recursive: true })
        const tmp = `${STORE_FILE}.tmp-${process.pid}`
        await fs.writeFile(tmp, JSON.stringify(state), 'utf8')
        await fs.rename(tmp, STORE_FILE)
      } catch {}
    }

    function scheduleSave() {
      if (disposed || saveTimer) return
      saveTimer = setTimeout(() => {
        saveTimer = null
        void persistNow()
      }, 800)
      saveTimer.unref?.()
    }

    function showStripFlash(sessionId, cost, known) {
      stripFlash = { sessionId, cost, known, until: Date.now() + 5000 }
      if (flashTimer) clearTimeout(flashTimer)
      flashTimer = setTimeout(() => {
        flashTimer = null
        stripFlash = null
        scheduleEmit()
      }, 5000)
      flashTimer.unref?.()
      scheduleEmit()
    }

    function onSessionEvent(session, event) {
      if (!session || !session.id || !event || !RELEVANT.has(event.type)) return
      const meta = metaOf(session)
      if (queueing) {
        pendingEvents.push({ sessionId: session.id, meta, event })
        return
      }
      const changed = applyEventTo(state, session.id, meta, event)
      if (changed) {
        scheduleSave()
        scheduleEmit()
        if (event.type === 'turn/end') {
          const s = state.sessions[session.id]
          if (s && s.origin !== 'subagent') {
            const turn = s.turns[String(event.data && event.data.turn)]
            if (turn && (turn.hasModelCall || turn.usageCount > 0)) {
              const combined = combinedTurnCost(s, turn)
              showStripFlash(session.id, combined.cost, combined.known)
            }
          }
        }
      }
    }

    function startRebuild() {
      if (rebuildPromise) return rebuildPromise
      queueing = true
      const p = (async () => {
        const next = emptyState()
        let ok = false
        try {
          const sq = getService('sessionQuery')
          if (sq && typeof sq.listSessions === 'function' && typeof sq.readSession === 'function') {
            const records = await sq.listSessions()
            for (const rec of records || []) {
              const id = rec && rec.header ? rec.header.id : null
              if (!id) continue
              try {
                const snap = await sq.readSession(id)
                const meta = { header: snap.session, inherited: snap.inheritedEventCount }
                for (const event of snap.events || []) applyEventTo(next, id, meta, event)
              } catch {}
            }
            ok = true
          }
        } catch {}
        if (ok && !disposed) state = next
        const queued = pendingEvents
        pendingEvents = []
        queueing = false
        for (const item of queued) applyEventTo(state, item.sessionId, item.meta, item.event)
        scheduleSave()
        scheduleEmit()
        return state
      })()
      rebuildPromise = p
      p.then(
        () => { if (rebuildPromise === p) rebuildPromise = null },
        () => { if (rebuildPromise === p) rebuildPromise = null },
      )
      return p
    }

    async function getCredential(name) {
      const credentials = getService('credentials')
      if (!credentials || typeof credentials.resolve !== 'function') return null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const cred = await credentials.resolve(name)
          if (cred) return cred
        } catch {}
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 300))
      }
      return null
    }

    function withTimeout(promise, ms) {
      return new Promise((resolve) => {
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          resolve(null)
        }, ms)
        timer.unref?.()
        Promise.resolve(promise).then((value) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        }, () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(null)
        })
      })
    }

    async function fetchApiKeyBalance(cred) {
      try {
        const res = await fetch('https://api.deepseek.com/user/balance', {
          headers: { Authorization: `Bearer ${cred.value}` },
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) return null
        const data = await res.json()
        const infoList = Array.isArray(data && data.balance_infos) ? data.balance_infos : []
        const pick = infoList.find((x) => x && String(x.currency).toUpperCase() === 'CNY' && num(x.total_balance) > 0)
          || infoList.find((x) => x && num(x.total_balance) > 0)
          || infoList.find((x) => x && String(x.currency).toUpperCase() === 'CNY')
          || infoList[0]
        if (!pick || !Number.isFinite(Number(pick.total_balance))) return null
        return { ok: true, total: Number(pick.total_balance), source: 'apikey' }
      } catch {
        return null
      }
    }

    async function fetchAccountBalance() {
      const account = getService('deepseekAccount')
      if (!account || typeof account.getBalance !== 'function') return null
      const result = await withTimeout(account.getBalance({
        version: String(process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || '') || 'unknown',
        locale: String(process.env.DSH_LOCALE || '') || 'zh_CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      }), 10000)
      if (!result || result.status !== 'ready') return null
      const normal = Array.isArray(result.value) ? result.value : []
      const bonus = Array.isArray(result.bonusWallets) ? result.bonusWallets : []
      const wallets = normal.concat(bonus).filter((w) => w && Number.isFinite(Number(w.balance)))
      if (wallets.length === 0) return null
      const currencyOf = (w) => String((w && w.currency) || 'CNY').toUpperCase()
      const pick = wallets.find((w) => currencyOf(w) === 'CNY' && Number(w.balance) > 0)
        || wallets.find((w) => Number(w.balance) > 0)
        || wallets.find((w) => currencyOf(w) === 'CNY')
        || wallets[0]
      const currency = currencyOf(pick)
      const total = wallets.filter((w) => currencyOf(w) === currency).reduce((sum, w) => sum + Number(w.balance), 0)
      if (!Number.isFinite(total)) return null
      return { ok: true, total, source: 'account' }
    }

    async function fetchBalance() {
      let cred = null
      try { cred = await getCredential('DEEPSEEK_API_KEY') } catch {}
      if (cred && cred.value) {
        const api = await fetchApiKeyBalance(cred)
        if (api) return api
      }
      try {
        const account = await fetchAccountBalance()
        if (account) return account
      } catch {}
      return { ok: false, error: cred && cred.value ? '余额接口读取失败' : '未配置 Key，也未登录账号' }
    }

    async function refreshBalance(force) {
      if (balanceFetching) return
      const now = Date.now()
      if (!force && now - lastBalanceFetchAt < 55000) return
      if (!force && panelFeeds.size === 0 && stripFeeds.size === 0) return
      balanceFetching = true
      lastBalanceFetchAt = now
      try {
        const result = await fetchBalance()
        balanceInfo = result.ok
          ? { ok: true, total: result.total, source: result.source, updatedAt: Date.now() }
          : { ok: false, error: result.error, updatedAt: Date.now() }
      } catch {
        balanceInfo = { ok: false, error: '余额读取失败', updatedAt: Date.now() }
      } finally {
        balanceFetching = false
        scheduleEmit()
      }
    }

    function ensureBalancePolling() {
      if (balanceTimer) return
      void refreshBalance(false)
      balanceTimer = setInterval(() => {
        if (panelFeeds.size > 0 || stripFeeds.size > 0) void refreshBalance(false)
      }, 60000)
      balanceTimer.unref?.()
    }

    function stopBalancePollingIfIdle() {
      if (panelFeeds.size > 0 || stripFeeds.size > 0 || !balanceTimer) return
      clearInterval(balanceTimer)
      balanceTimer = null
    }

    function emitTickingFeeds() {
      for (const rec of stripFeeds) emitStrip(rec)
      for (const rec of panelFeeds) emitPanel(rec)
    }

    function ensureTickTimer() {
      if (tickTimer) return
      tickTimer = setInterval(() => {
        if (stripFeeds.size === 0 && panelFeeds.size === 0) {
          clearInterval(tickTimer)
          tickTimer = null
          return
        }
        emitTickingFeeds()
      }, 1000)
      tickTimer.unref?.()
    }

    function stopTickTimerIfIdle() {
      if (stripFeeds.size > 0 || panelFeeds.size > 0 || !tickTimer) return
      clearInterval(tickTimer)
      tickTimer = null
    }

    child.dshGo.strip(STRIP_ID, async (scope, emit, caps) => {
      const rec = { scope: { ...scope }, emit, locale: caps && caps.locale ? caps.locale : 'zh-CN' }
      stripFeeds.add(rec)
      await loaded
      if (stripFeeds.has(rec)) {
        emitStrip(rec)
        ensureBalancePolling()
        ensureTickTimer()
      }
      return () => {
        stripFeeds.delete(rec)
        stopBalancePollingIfIdle()
        stopTickTimerIfIdle()
      }
    })

    child.dshGo.turnNote(NOTE_ID, async (scope, emit, caps) => {
      const rec = { scope: { ...scope }, emit, locale: caps && caps.locale ? caps.locale : 'zh-CN' }
      noteFeeds.add(rec)
      await loaded
      if (noteFeeds.has(rec)) emitNotes(rec)
      return () => { noteFeeds.delete(rec) }
    })

    child.dshGo.panel(PANEL_ID, {
      view: (scope, caps) => buildView(
        caps && caps.locale ? caps.locale : 'zh-CN',
        caps && caps.features ? caps.features : [],
      ),
      data: async (scope, emit, caps) => {
        const rec = { scope: { ...scope }, emit, locale: caps && caps.locale ? caps.locale : 'zh-CN' }
        panelFeeds.add(rec)
        await loaded
        if (panelFeeds.has(rec)) {
          emitPanel(rec)
          ensureBalancePolling()
          ensureTickTimer()
        }
        return () => {
          panelFeeds.delete(rec)
          stopBalancePollingIfIdle()
          stopTickTimerIfIdle()
        }
      },
      actions: {
        chooseImage: () => ({ type: 'pickImage', action: 'imagePicked', maxFiles: 1 }),
        imagePicked: async (scope, event) => {
          const zh = zhOf(event && event.locale)
          const value = event && event.value ? event.value : null
          if (!value || value.status === 'cancelled') return { toast: zh ? '已取消换图' : 'Cancelled' }
          if (value.status !== 'selected' || !Array.isArray(value.files) || value.files.length === 0) {
            return { toast: zh ? '选图失败' : 'Pick failed' }
          }
          const file = value.files[0]
          let bytes
          try {
            if (typeof child.dshGo.readPickedFile !== 'function') throw new Error('unsupported')
            bytes = child.dshGo.readPickedFile(file.handle)
            if (bytes && typeof bytes.then === 'function') bytes = await bytes
            if (!bytes || typeof bytes.length !== 'number') throw new Error('empty')
          } catch {
            return { toast: zh ? '读取图片失败' : 'Read failed' }
          }
          const raw = Buffer.from(bytes)
          // dsh-go 的文件选择回调只允许返回 patch/refresh/toast，不能用 pending/result。
          // 先把字节副本拿到手，压缩在后台做，完成后通过面板数据通道 emit 新图片。
          if (imageJob) imageJob.abort()
          const controller = new AbortController()
          imageJob = controller
          imageStatus = 'saving'
          imageError = ''
          scheduleEmit()
          void saveCustomImage(raw, file, controller.signal, zh)
            .then(() => {
              if (imageJob !== controller) return
              imageJob = null
              imageStatus = 'ok'
              imageError = ''
              scheduleEmit()
            })
            .catch((error) => {
              if (imageJob !== controller) return
              imageJob = null
              if (controller.signal.aborted) return
              imageStatus = 'error'
              imageError = error && error.message ? String(error.message) : ''
              scheduleEmit()
            })
          return { toast: zh ? '正在换图片' : 'Changing image' }
        },
        refresh: (scope, event) => {
          void refreshBalance(true)
          return { toast: zhOf(event && event.locale) ? '正在刷新余额' : 'Refreshing balance' }
        },
        rescan: (scope, event) => {
          void startRebuild()
          return { toast: zhOf(event && event.locale) ? '正在重新扫描' : 'Rescanning' }
        },
      },
    })

    // 先把监听挂上，再读缓存和全量扫描；扫描期间到达的事件排队，避免漏记。
    child.on('session/event', onSessionEvent)
    if (typeof child.effect === 'function') {
      child.effect(() => () => {
        disposed = true
        if (imageJob) {
          imageJob.abort()
          imageJob = null
        }
        if (emitTimer) clearTimeout(emitTimer)
        if (saveTimer) clearTimeout(saveTimer)
        if (balanceTimer) clearInterval(balanceTimer)
        if (tickTimer) clearInterval(tickTimer)
        if (flashTimer) clearTimeout(flashTimer)
        void persistNow()
      })
    }

    const loaded = (async () => {
      await loadPersisted()
      await loadImageSettings()
    })().then(() => {
      scheduleEmit()
      void startRebuild()
    })

    void loaded
  })
}
