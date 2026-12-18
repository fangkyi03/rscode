import { Check, Coins, Gift, LoaderCircle } from 'lucide-preact'
import type { PublicState } from '../src/types.ts'

type Props = { s: PublicState; send: (type: string, data?: Record<string, unknown>) => void }
export function WalletBar({ s, send, page }: Props & { page: (name: string) => void }) {
  const wallet = s.profile?.wallet
  if (!wallet) return null
  const { free, paid, checked_in: done, streak } = wallet
  const label = `剩余 ${free} 积分 · 充值余额 ¥${paid}`
  return (
    <span class="kw-wallet" onClick={(e) => e.stopPropagation()}>
      <button type="button" title={label} aria-label={label} onClick={() => page('account')}>
        <Coins />
        <span>{free}</span>
        <span class="unit">积分</span>
        <span class="unit">·</span>
        <span>¥{Number(paid).toFixed(2)}</span>
      </button>
      <button
        type="button"
        class="claim"
        disabled={done || s.claiming}
        title={`连续签到 ${streak} 天`}
        aria-label={done ? '今日已签到' : s.claiming ? '领取中' : '签到领积分'}
        onClick={() => send('checkin')}
      >
        {done ? <Check /> : s.claiming ? <LoaderCircle class="spin" /> : <Gift />}
        {done ? '已签到' : s.claiming ? '领取中' : '签到'}
      </button>
    </span>
  )
}
