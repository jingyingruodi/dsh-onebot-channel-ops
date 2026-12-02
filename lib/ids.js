/**
 * ids.js —— QQ message_id 的判定工具。
 *
 * 协议端在个别实现/个别消息上会给 message_id=0（或缺失、字符串形式）。
 * 0 在 QQ 语义里表示「没有 id」，不能拿来当投递/审查的幂等键：
 * 两条不同的消息都传 0 会被误判成同一条，第二条被静默吞掉。
 */

/**
 * 把原始 message_id 归一成可用的去重 id。
 * @param {unknown} value 协议端给的 message_id
 * @returns {string} 合法时返回原始十进制字符串（保留负号），否则返回空串
 */
export function realMessageId(value) {
  const raw = String(value ?? '').trim()
  if (!/^-?\d+$/.test(raw)) return ''
  return Number(raw) === 0 ? '' : raw
}
