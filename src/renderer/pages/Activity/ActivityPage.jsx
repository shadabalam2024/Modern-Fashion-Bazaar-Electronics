import { useState, useEffect, useCallback } from 'react'
import Navbar from '../../components/Navbar'
import Sidebar from '../../components/Sidebar'

const pad = (n) => String(n).padStart(2, '0')
const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return dateStr(d) }
const money = (n) => `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// badge colour per kind of action
const TONES = {
  sale: 'bg-green-100 text-green-700',
  return: 'bg-orange-100 text-orange-700',
  purchase: 'bg-blue-100 text-blue-700',
  inventory: 'bg-purple-100 text-purple-700',
  customer: 'bg-teal-100 text-teal-700',
  money: 'bg-yellow-100 text-yellow-800',
  user: 'bg-pink-100 text-pink-700',
  system: 'bg-gray-200 text-gray-700'
}
// actions worth drawing the eye to
const isRisky = (a) => /deleted|edited|cleared|restored|imported|adjusted|reset/i.test(a)

export default function ActivityPage() {
  const [from, setFrom] = useState(daysAgo(30))
  const [to, setTo] = useState(dateStr(new Date()))
  const [category, setCategory] = useState('all')
  const [search, setSearch] = useState('')
  const [rows, setRows] = useState([])
  const [categories, setCategories] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    const res = await window.ipcRenderer.invoke('get-activity-log', { startDate: from, endDate: to, category, search, limit: 1000 })
    if (res?.success) {
      setRows(res.rows)
      setCategories(res.categories || {})
    } else {
      setError(res?.message || 'Could not load the activity log')
    }
    setLoading(false)
  }, [from, to, category, search])

  useEffect(() => {
    const t = setTimeout(load, search ? 250 : 0) // wait a moment while typing in the search box
    return () => clearTimeout(t)
  }, [load, search])

  const presets = [['Today', 0], ['7 days', 7], ['30 days', 30], ['1 year', 365]]

  return (
    <div className="flex">
      <Sidebar />
      <div className="flex-1 min-w-0">
        <Navbar />
        <div className="p-8">
          <h1 className="text-3xl font-bold mb-1">Activity Log</h1>
          <p className="text-sm text-gray-500 mb-6">Everything done in the shop software, newest first: who did it, when, and what it was.</p>

          <div className="bg-white rounded-lg shadow p-4 mb-4 flex flex-wrap items-end gap-4">
            <div>
              <label className="block text-xs text-gray-500 mb-1">From</label>
              <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className="px-3 py-2 border rounded" />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">To</label>
              <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className="px-3 py-2 border rounded" />
            </div>
            <div className="flex rounded border overflow-hidden text-sm">
              {presets.map(([label, n]) => (
                <button key={label} type="button" onClick={() => { setFrom(daysAgo(n)); setTo(dateStr(new Date())) }}
                  className="px-3 py-2 bg-white hover:bg-gray-50 border-r last:border-r-0">{label}</button>
              ))}
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Type</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)} className="px-3 py-2 border rounded">
                <option value="all">Everything</option>
                {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </div>
            <div className="flex-1 min-w-[200px]">
              <label className="block text-xs text-gray-500 mb-1">Search</label>
              <input type="text" placeholder="Bill number, product, customer, user..." value={search}
                onChange={(e) => setSearch(e.target.value)} className="w-full px-3 py-2 border rounded" />
            </div>
          </div>

          {error && <p className="text-red-600 mb-4">{error}</p>}

          <div className="bg-white rounded-lg shadow overflow-x-auto">
            <table className="w-full min-w-[900px] text-sm">
              <thead className="bg-gray-100 border-b">
                <tr className="text-left">
                  <th className="px-4 py-3 whitespace-nowrap">When</th>
                  <th className="px-4 py-3">Who</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Details</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className="border-b align-top hover:bg-gray-50">
                    <td className="px-4 py-3 whitespace-nowrap text-gray-600">{new Date(String(r.created_at).replace(' ', 'T')).toLocaleString()}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{r.username || <span className="text-gray-400">-</span>}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className={`px-2 py-0.5 rounded text-xs ${TONES[r.category] || 'bg-gray-100 text-gray-700'} ${isRisky(r.action) ? 'ring-1 ring-current' : ''}`}>{r.action}</span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{r.reference || ''}</td>
                    <td className="px-4 py-3 text-gray-600">{r.summary || ''}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">{r.amount != null ? money(r.amount) : ''}</td>
                  </tr>
                ))}
                {!loading && rows.length === 0 && (
                  <tr><td colSpan="6" className="py-10 text-center text-gray-400">Nothing recorded for these filters</td></tr>
                )}
                {loading && (
                  <tr><td colSpan="6" className="py-10 text-center text-gray-400">Loading...</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {rows.length >= 1000 && <p className="text-xs text-gray-500 mt-2">Showing the latest 1,000. Narrow the dates or search to see more.</p>}
        </div>
      </div>
    </div>
  )
}
