import { useEffect, useState } from 'react'

import { loadAuth, type StoredAuth } from '../api/auth.js'
import { request } from '../api/http.js'
import { fetchGiftRecords, type GiftRecord } from '../api/wallet.js'

type TopUp = {
  id: number
  trade_no: string
  amount: number
  money: number
  payment_method: string
  create_time: number
  status: string
}

const statusText = (status: string) => {
  if (status === 'success') return '成功'
  if (status === 'pending') return '待支付'
  if (status === 'cancelled' || status === 'canceled') return '已取消'
  return status || '—'
}

export const BillingContent = ({ auth: authProp }: { auth?: StoredAuth | null }) => {
  const auth = authProp !== undefined ? authProp : loadAuth()
  const [rows, setRows] = useState<TopUp[]>([])
  const [tab, setTab] = useState<'topup' | 'gift'>('topup')
  const [loading, setLoading] = useState(true)
  const [gifts, setGifts] = useState<GiftRecord[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    setRows([])
    setGifts([])
    setError('')
    if (!auth) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    request<{ items?: TopUp[] }>(auth.server, '/api/user/topup/self?p=1&size=50', {
      method: 'GET',
      bearer: auth.token,
    })
      .then((page) => alive && setRows(page?.items ?? []))
      .catch((err: Error) => alive && setError(err.message))
      .finally(() => alive && setLoading(false))
    fetchGiftRecords(auth)
      .then((list) => alive && setGifts(list))
      .catch((err: Error) => alive && setError(err.message))
    return () => {
      alive = false
    }
  }, [auth?.server, auth?.token])

  return (
    <div className='bill-page'>
        <div className='bill-head'>
          <h2>账单</h2>
        </div>
        <div className='bill-tabs'>
          <button type='button' className={tab === 'topup' ? 'on' : ''} onClick={() => setTab('topup')}>
            充值账单
          </button>
          <button type='button' className={tab === 'gift' ? 'on' : ''} onClick={() => setTab('gift')}>
            赠送账单
          </button>
        </div>
        {error ? <div className='bill-error'>{error}</div> : null}
        {tab === 'gift' ? (
          gifts.length === 0 ? (
            <div className='bill-empty'>还没有赠送记录</div>
          ) : (
            <table className='bill-table'>
              <thead>
                <tr>
                  <th>订单编号</th>
                  <th>状态</th>
                  <th>金额</th>
                  <th>创建时间</th>
                  <th>过期时间</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody>
                {gifts.map((g) => (
                  <tr key={g.id}>
                    <td className='mono'>gift-{g.id}</td>
                    <td>{g.status === 'expired' ? '已失效' : '生效中'}</td>
                    <td>¥{g.amount.toFixed(2)}</td>
                    <td>{new Date(g.created_at * 1000).toLocaleString('zh-CN')}</td>
                    <td>{g.expires_at > 0 ? new Date(g.expires_at * 1000).toLocaleString('zh-CN') : '长期有效'}</td>
                    <td><span className='bill-tag'>{g.note}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : loading ? (
          <div className='bill-empty'>加载中…</div>
        ) : rows.length === 0 ? (
          <div className='bill-empty'>还没有充值记录</div>
        ) : (
          <table className='bill-table'>
            <thead>
              <tr>
                <th>订单编号</th>
                <th>状态</th>
                <th>金额</th>
                <th>支付方式</th>
                <th>创建时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className='mono'>{row.trade_no}</td>
                  <td>{statusText(row.status)}</td>
                  <td>¥{Number(row.money ?? 0).toFixed(2)}</td>
                  <td>{row.payment_method || '—'}</td>
                  <td>{new Date(row.create_time * 1000).toLocaleString('zh-CN')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  )
}
