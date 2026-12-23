import { useState, useEffect } from 'react'

const pad = (n) => String(n).padStart(2, '0')
const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const todayStr = () => dateStr(new Date())
// India's financial year runs 1 April to 31 March
const fyStart = () => { const d = new Date(); return `${d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1}-04-01` }
const yearStart = () => `${new Date().getFullYear()}-01-01`

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const monthLabel = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })

const th = 'py-2 px-3 text-right whitespace-nowrap'
const td = 'py-2 px-3 text-right whitespace-nowrap tabular-nums'

function Payable({ value }) {
  if (Math.abs(value) < 0.005) return <span>{money(0)}</span>
  return value > 0
    ? <span className="font-semibold text-red-600">{money(value)}</span>
    : <span className="font-semibold text-green-700">{money(-value)} <span className="text-xs font-normal">credit</span></span>
}

export default function GstPayableTab() {
  const [from, setFrom] = useState(fyStart())
  const [to, setTo] = useState(todayStr())
  const [data, setData] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!from || !to || from > to) return
    let live = true
    window.ipcRenderer.invoke('get-gst-payable', { from, to }).then(res => {
      if (!live) return
      if (res && res.success) { setData(res); setError('') } else { setData(null); setError(res?.message || 'Could not load GST') }
    })
    return () => { live = false }
  }, [from, to])

  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <div>
          <label className="block text-xs text-gray-500 mb-1">From</label>
          <input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} className="px-4 py-2 border rounded" />
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">To</label>
          <input type="date" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} className="px-4 py-2 border rounded" />
        </div>
        <div className="flex gap-3 mb-2 text-sm">
          <button onClick={() => { setFrom(fyStart()); setTo(todayStr()) }} className="text-blue-600 hover:underline">This financial year</button>
          <button onClick={() => { setFrom(yearStart()); setTo(todayStr()) }} className="text-blue-600 hover:underline">This year</button>
        </div>
      </div>

      {error && <p className="text-red-600 mb-4">{error}</p>}

      {data && (
        <>
          <div className="bg-white rounded-lg shadow overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-gray-600 text-xs uppercase">
                  <th className="py-2 px-3 text-left">Month</th>
                  <th className={th} title="Bill totals without GST">Sales (no GST)</th>
                  <th className={th} title="GST charged on tax invoices">GST collected</th>
                  <th className={th} title="GST given back with customer returns">Returned to customers</th>
                  <th className={th} title="GST collected - returned">GST on sales</th>
                  <th className={th} title="GST paid on purchases received">GST paid on purchases</th>
                  <th className={th} title="GST that came back with goods returned to the supplier">Back from supplier</th>
                  <th className={th} title="GST paid - back from supplier">Input credit</th>
                  <th className={th} title="GST on sales - input credit">GST to pay</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map(r => (
                  <tr key={r.month} className="border-b">
                    <td className="py-2 px-3 whitespace-nowrap">{monthLabel(r.month)}</td>
                    <td className={td}>{money(r.sales_ex_gst)}</td>
                    <td className={td}>{money(r.collected)}</td>
                    <td className={td}>{money(r.returned_out)}</td>
                    <td className={td}>{money(r.output)}</td>
                    <td className={td}>{money(r.paid)}</td>
                    <td className={td}>{money(r.returned_in)}</td>
                    <td className={td}>{money(r.input)}</td>
                    <td className={td}><Payable value={r.payable} /></td>
                  </tr>
                ))}
                {data.rows.length === 0 && (
                  <tr><td colSpan={9} className="py-6 text-center text-gray-400">No sales or purchases in this period</td></tr>
                )}
                {data.rows.length > 0 && (
                  <tr className="bg-gray-50 font-bold">
                    <td className="py-2 px-3">Total</td>
                    <td className={td}>{money(data.total.sales_ex_gst)}</td>
                    <td className={td}>{money(data.total.collected)}</td>
                    <td className={td}>{money(data.total.returned_out)}</td>
                    <td className={td}>{money(data.total.output)}</td>
                    <td className={td}>{money(data.total.paid)}</td>
                    <td className={td}>{money(data.total.returned_in)}</td>
                    <td className={td}>{money(data.total.input)}</td>
                    <td className={td}><Payable value={data.total.payable} /></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-500 mt-3">
            GST to pay = GST collected on your bills (less what was given back with returns) minus the GST you paid on purchases (less what came back with
            goods returned to the supplier). For example, selling at ₹125 with GST (₹19.07 of it GST) an item bought at ₹118 with GST (₹18.00 of it GST)
            leaves ₹1.07 to pay. A month that shows <span className="text-green-700 font-medium">credit</span> means you paid more GST than you collected;
            that credit can be used against the following months. Only tax invoices carry GST, and every received purchase's GST is counted as input
            credit here, so check with your accountant what you can claim.
          </p>
        </>
      )}
    </div>
  )
}
