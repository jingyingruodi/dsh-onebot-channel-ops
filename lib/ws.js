/**
 * ws.js —— OneBot 正向 WebSocket 事件推送（入站实时化）。
 *
 * 为什么能上：SnowLuma 的 OneBot 配置里本来就开着正向 WS 服务器
 * （config/onebot_<uin>.json → networks.wsServers[0]，独立端口 + 独立 token）。
 *
 * 鉴权：OneBot 11 规范认两种 —— HTTP 头 Authorization: Bearer，或 URL 查询参数
 * ?access_token=。这里两种都带上：Node 内置 WebSocket（undici）对 headers 选项的
 * 支持随版本浮动，带上查询参数最稳。**token 不能进日志**（note 里只打 host:port）。
 *
 * 与轮询的关系：WS 通 → 消息实时到；轮询降频成「补漏」（防 WS 漏事件）；
 * WS 断 → 轮询立刻回到全速。见 poll.js 的 intervalFor()。
 */
import { getConfig } from './config.js'
import { note } from './env.js'

/**
 * 连接运行时放在 globalThis 上，而不是模块作用域。
 *
 * 原因（2026-12-03 真机事故）：插件热重载会重新 import 一份模块图；旧模块图里
 * 的 WebSocket 不会因为新图 startWs() 而被关掉。两份图各持一条连接，OneBot
 * 同一条消息推两遍，而各自的 state/seenIds 又是独立单例 —— 去重完全失效。
 * 实测服务器上 DSH 进程对 OneBot 3001 端口保持了两条 ESTABLISHED 连接，
 * 每条群消息被审查两次、投递两次。
 *
 * 用 Symbol.for 的进程级单例，让「同一进程里只能存在一条 OneBot WS 连接」
 * 成为硬约束：新 startWs() 会先关掉旧连接（包括上一份模块图留下的），
 * 旧回调带 generation 校验，重连也不会复活。
 */
const RUNTIME_KEY = Symbol.for('dsh-onebot-channel.ws-runtime')

/** 取进程级 WS 运行时（第一次访问时创建）。 */
function wsRuntime() {
  let runtime = globalThis[RUNTIME_KEY]
  if (runtime === undefined) {
    runtime = {
      socket: null,
      timer: null,
      stopped: true,
      onEvent: null,
      retryDelay: 1000,
      generation: 0,
      downLogged: false,
      connected: false,
      connectedAt: 0
    }
    globalThis[RUNTIME_KEY] = runtime
  }
  return runtime
}

const state = {
  connected: false,
  connectedAt: 0,
  lastError: '',
  events: 0,
  messages: 0,
  reconnects: 0,
  url: ''
}

export function wsStatus() {
  const runtime = wsRuntime()
  return {
    ...state,
    connected: runtime.connected,
    connectedAt: runtime.connectedAt > 0 ? new Date(runtime.connectedAt).toISOString() : ''
  }
}

export function isWsConnected() {
  return wsRuntime().connected
}

/** 日志里不能带 token，只留 host:port。 */
function safeUrl(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return 'ws://?'
  }
}

/**
 * 关掉当前连接并让所有旧回调失效。
 * 先摘事件处理器再 close：否则 close 会触发 onclose → scheduleReconnect，
 * 在进程卸载/重载时又拉起一条新连接。
 */
function stopSocket() {
  const runtime = wsRuntime()
  runtime.stopped = true
  runtime.generation += 1
  if (runtime.timer !== null) {
    clearTimeout(runtime.timer)
    runtime.timer = null
  }
  const socket = runtime.socket
  runtime.socket = null
  if (socket !== null) {
    try {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
    } catch {
      /* 某些实现不允许改回调，忽略 */
    }
    try {
      socket.close()
    } catch {
      /* 已断开等情况忽略 */
    }
  }
  runtime.onEvent = null
  runtime.connected = false
  runtime.connectedAt = 0
  state.connected = false
}

/** 这条连接是否仍然是当前代际（旧连接的回调一律丢弃）。 */
function isCurrent(runtime, generation, socket) {
  return runtime.stopped === false && runtime.generation === generation && runtime.socket === socket
}

function scheduleReconnect(generation) {
  const runtime = wsRuntime()
  if (runtime.stopped || runtime.generation !== generation) return
  if (runtime.timer !== null) clearTimeout(runtime.timer)
  const delay = runtime.retryDelay
  // 退避封顶 10s（原来 30s）。
  // 实测启动时 QQ 登录完 → OneBot 的 WS 端口才 listen，中间隔了约 2 分钟；
  // 30s 封顶意味着端口开的那一刻，客户端可能还在等下一个 30s 的窗口，
  // 白白多等半个周期。10s 封顶让「端口开了就能尽快接上」，
  // 而断线期间也最多每 10 秒敲一次门，不算吵。
  runtime.retryDelay = Math.min(10000, Math.round(runtime.retryDelay * 1.8))
  state.reconnects += 1
  note('ws', `${Math.round(delay / 1000)} 秒后重连（第 ${state.reconnects} 次）`)
  runtime.timer = setTimeout(() => {
    runtime.timer = null
    if (runtime.generation !== generation) return
    connect()
  }, delay)
}

function connect() {
  const runtime = wsRuntime()
  if (runtime.stopped) return
  const config = getConfig()
  if (config.wsEnabled === false) {
    note('ws', '已按配置禁用，退回 HTTP 轮询')
    return
  }
  const url = String(config.wsUrl ?? '').trim()
  const token = String(config.wsToken ?? '').trim()
  if (url === '' || token === '') {
    note('ws', '没配 wsUrl / wsToken，退回 HTTP 轮询')
    return
  }
  state.url = safeUrl(url)

  const target = (() => {
    try {
      const parsed = new URL(url)
      if (parsed.searchParams.get('access_token') === null) parsed.searchParams.set('access_token', token)
      return parsed.toString()
    } catch {
      return url
    }
  })()

  const generation = runtime.generation
  let socket = null
  try {
    // 第二参数带 headers 只是双保险：不同 Node 版本对 undici WebSocket 的 headers
    // 支持不一致（有的当 protocols 解析会直接抛），带上查询参数最稳。
    socket = new WebSocket(target, { headers: { Authorization: `Bearer ${token}` } })
  } catch (error) {
    // 有些 Node 版本不接受第二参数 → 退到纯 URL（鉴权靠 URL 上的 access_token）
    const message = error instanceof Error ? error.message : String(error)
    try {
      note('ws', `带 headers 建连失败（${message}），改用纯 URL 重试`)
      socket = new WebSocket(target)
    } catch (secondError) {
      state.lastError = secondError instanceof Error ? secondError.message : String(secondError)
      note('ws', `创建连接失败：${state.lastError}`)
      scheduleReconnect(generation)
      return
    }
  }
  runtime.socket = socket

  socket.onopen = () => {
    if (!isCurrent(runtime, generation, socket)) return
    const now = Date.now()
    runtime.connected = true
    runtime.connectedAt = now
    state.connected = true
    state.connectedAt = now
    state.lastError = ''
    runtime.retryDelay = 1000
    // 连上了就把「连不上」的状态清掉：下次再断，才能重新记一条
    runtime.downLogged = false
    note('ws', `已连接 ${state.url}`)
  }

  socket.onmessage = (event) => {
    if (!isCurrent(runtime, generation, socket)) return
    state.events += 1
    let data
    try {
      data = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch (error) {
      note('ws', `事件解析失败：${error instanceof Error ? error.message : error}`)
      return
    }
    if (data === null || typeof data !== 'object') return
    if (data.post_type === 'message') {
      state.messages += 1
      note('ws', `收到消息事件 type=${data.message_type} from=${data.user_id ?? '?'}`)
    }
    const handler = runtime.onEvent
    if (typeof handler === 'function') {
      try {
        handler(data)
      } catch (error) {
        note('ws', `处理事件出错：${error instanceof Error ? error.message : error}`)
      }
    }
  }

  socket.onerror = (event) => {
    if (!isCurrent(runtime, generation, socket)) return
    // undici 的 error 事件不带详细信息，只记个类型
    state.lastError = `websocket error${event?.error?.message !== undefined ? `: ${event.error.message}` : ''}`
    // 不在这里 note：紧接着的 onclose 一定会跟一条「连接断开」，
    // 两条都记就是每轮重连刷两行。onclose 那条信息更全。
  }

  socket.onclose = (event) => {
    if (!isCurrent(runtime, generation, socket)) return
    runtime.socket = null
    runtime.connected = false
    runtime.connectedAt = 0
    state.connected = false
    const code = event?.code ?? '?'
    const reason = event?.reason !== undefined && event.reason !== '' ? ` reason=${event.reason}` : ''
    // 1006 = 异常断开（对端没正常关闭）。协议端还没 listen 时连过去就是这个码，
    // 属于「等一等就好」，不逐次刷屏 —— 只在状态变化时记一条。
    if (code === 1006 && runtime.downLogged) {
      scheduleReconnect(generation)
      return
    }
    runtime.downLogged = true
    note('ws', `连接断开 code=${code}${reason}`)
    scheduleReconnect(generation)
  }
}

/**
 * 启动 WS 客户端。
 *
 * 同一进程里只允许一条连接：重复 start 会先关掉上一条（包括上一次 apply、
 * 甚至上一份模块图留下的），避免 OneBot 把同一条事件推给两个消费者。
 *
 * @param {(event: any) => void} handler 事件回调
 * @returns {() => void} 停止函数
 */
export function startWs(handler) {
  const runtime = wsRuntime()
  // stopSocket 会把 stopped 置 true 并推进 generation，清掉旧定时器与旧 socket。
  stopSocket()
  runtime.stopped = false
  runtime.generation += 1
  const generation = runtime.generation
  runtime.onEvent = handler
  runtime.retryDelay = 1000
  state.connected = false
  state.lastError = ''
  connect()
  return () => {
    // 只允许当前这一次 start 的 stop 真正关闭连接。
    // 旧 apply 的 dispose 晚到时，不能把新 apply 刚建好的连接关掉。
    if (runtime.generation !== generation) return
    stopSocket()
  }
}
