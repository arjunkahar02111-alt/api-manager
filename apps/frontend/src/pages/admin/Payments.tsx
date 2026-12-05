import React, { useEffect, useState } from 'react';
import { apiRequest } from '../../services/api';
import { Badge } from '../../components/Badge';
import { Modal } from '../../components/Modal';
import { CheckCircle2, XCircle, FileText, Plus, Wallet, Link2, Calculator, Sparkles } from 'lucide-react';

const calcCredits = (amount: number, costPerHit: number): number => {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (!Number.isFinite(costPerHit) || costPerHit <= 0) return 0;
  return Math.floor(amount / costPerHit);
};

export const AdminPayments: React.FC = () => {
  const [payments, setPayments] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [apis, setApis] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedPayment, setSelectedPayment] = useState<any | null>(null);
  const [extendDays, setExtendDays] = useState(30);
  const [walletForm, setWalletForm] = useState({
    customerId: '',
    amount: 100,
    type: 'credit',
    description: 'Razorpay wallet top-up',
    apiId: '',
    costPerHit: 5,
  });
  const [orderForm, setOrderForm] = useState({ customerId: '', amount: 499, currency: 'INR', purpose: 'wallet_topup', extendDays: 30 });
  const [approvingOrder, setApprovingOrder] = useState<{
    order: any;
    amount: number;
    apiId: string;
    costPerHit: number;
    referenceId: string;
  } | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchPayments();
  }, []);

  const fetchPayments = async () => {
    setLoading(true);
    const [payRes, ordRes, txRes, custRes, apiRes] = await Promise.all([
      apiRequest('/api/v1/admin/payments', {}, 'admin'),
      apiRequest('/api/v1/admin/billing/orders', {}, 'admin'),
      apiRequest('/api/v1/admin/billing/transactions', {}, 'admin'),
      apiRequest('/api/v1/admin/customers?limit=100', {}, 'admin'),
      apiRequest('/api/v1/admin/apis?limit=100', {}, 'admin'),
    ]);
    if (payRes.success) setPayments(payRes.data || []);
    if (ordRes.success) setOrders(ordRes.data || []);
    if (txRes.success) setTransactions(txRes.data || []);
    if (apiRes.success) {
      const apiList = apiRes.data || [];
      setApis(apiList);
      const firstPaid = apiList.find((a: any) => Number(a.pricePerCall) > 0) || apiList[0];
      if (firstPaid) {
        setWalletForm((f) =>
          f.apiId
            ? f
            : {
                ...f,
                apiId: firstPaid._id,
                costPerHit: Number(firstPaid.pricePerCall) > 0 ? Number(firstPaid.pricePerCall) : f.costPerHit,
              }
        );
      }
    }
    if (custRes.success) {
      const list = custRes.data || [];
      setCustomers(list);
      if (list[0] && !walletForm.customerId) {
        setWalletForm((f) => ({ ...f, customerId: list[0]._id }));
        setOrderForm((f) => ({ ...f, customerId: list[0]._id }));
      }
    }
    setLoading(false);
  };

  const handleWalletAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletForm.customerId) return;
    setActionMsg(null);
    const creditsGranted = calcCredits(Number(walletForm.amount), Number(walletForm.costPerHit));
    const res = await apiRequest(
      `/api/v1/admin/billing/customers/${walletForm.customerId}/wallet`,
      {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(walletForm.amount),
          type: walletForm.type,
          description: walletForm.description,
          apiId: walletForm.apiId || undefined,
          costPerHit: Number(walletForm.costPerHit) > 0 ? Number(walletForm.costPerHit) : undefined,
          enablePaidMode: true,
        }),
      },
      'admin'
    );
    const bal = res.data?.customer?.walletBalance;
    setActionMsg(
      res.success
        ? `Wallet updated! New balance: INR ${bal}${creditsGranted > 0 && walletForm.type !== 'debit' ? ` (${creditsGranted} API hits unlocked)` : ''}`
        : res.error?.message || 'Failed'
    );
    fetchPayments();
  };

  const openApproveModal = (order: any) => {
    const defaultApi = apis.find((a) => a._id === walletForm.apiId) || apis.find((a) => Number(a.pricePerCall) > 0) || apis[0];
    setApprovingOrder({
      order,
      amount: Number(order.amount) || 100,
      apiId: defaultApi?._id || '',
      costPerHit: Number(defaultApi?.pricePerCall) > 0 ? Number(defaultApi.pricePerCall) : 5,
      referenceId: order.paymentReference || order.metadata?.utr || '',
    });
  };

  const handleConfirmApproveOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approvingOrder) return;
    setActionMsg(null);
    const { order, amount, apiId, costPerHit, referenceId } = approvingOrder;
    const credits = calcCredits(amount, costPerHit);
    const r = await apiRequest(
      `/api/v1/admin/billing/orders/${order.orderId}/mark-paid`,
      {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(amount) > 0 ? Number(amount) : order.amount,
          apiId: apiId || undefined,
          costPerHit: Number(costPerHit) > 0 ? Number(costPerHit) : undefined,
          referenceId: referenceId.trim() || undefined,
        }),
      },
      'admin'
    );
    setActionMsg(
      r.success
        ? `Order ${order.orderId} approved & credited ${order.currency || 'INR'} ${amount}${credits > 0 ? ` (${credits} hits @ ${order.currency || 'INR'} ${costPerHit}/hit)` : ''}.`
        : r.error?.message || 'Failed'
    );
    setApprovingOrder(null);
    fetchPayments();
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/billing/orders',
      { method: 'POST', body: JSON.stringify({ ...orderForm, amount: Number(orderForm.amount), extendDays: Number(orderForm.extendDays) }) },
      'admin'
    );
    setActionMsg(res.success ? `Order ${res.data?.orderId} created${res.data?.paymentLinkUrl ? `: ${res.data.paymentLinkUrl}` : ''}` : res.error?.message || 'Failed');
    fetchPayments();
  };

  const handleVerify = async (status: 'verified' | 'rejected') => {
    if (!selectedPayment) return;
    await apiRequest(`/api/v1/admin/payments/${selectedPayment._id}/verify`, {
      method: 'POST',
      body: JSON.stringify({
        status,
        extendCustomerDays: status === 'verified' ? extendDays : 0,
      }),
    }, 'admin');
    setSelectedPayment(null);
    fetchPayments();
  };

  return (
    <div className="p-8 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Payments &amp; Instant Credit System</h1>
          <p className="text-xs text-gray-400 mt-1">Real-time UPI/Razorpay orders, per-hit credit calculator, and manual verification</p>
        </div>
        <a
          href="/pay"
          target="_blank"
          rel="noreferrer"
          className="px-3.5 py-2 bg-[#100D17] border border-[#2A1A4A] hover:border-[#A020F0] text-xs font-mono text-[#C77DFF] uppercase font-bold"
        >
          Open Public Instant Checkout (/pay)
        </a>
      </div>

      <div className="bg-[#111A2B] border border-[#1E2D4A] rounded-2xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1E2D4A] bg-[#0B1020]/40 text-[11px] font-mono text-gray-400 uppercase tracking-wider">
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Amount</th>
                <th className="py-3 px-4">Method / Reference</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Recorded At</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E2D4A] text-sm">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-gray-500 font-mono text-xs">
                    Loading payments...
                  </td>
                </tr>
              ) : payments.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-gray-500 font-mono text-xs">
                    No payment entries recorded yet.
                  </td>
                </tr>
              ) : (
                payments.map((p) => (
                  <tr key={p._id} className="hover:bg-[#172338]/50 transition-colors">
                    <td className="py-3.5 px-4">
                      <div className="font-medium text-white">{p.customerId?.fullName || 'Client'}</div>
                      <div className="text-xs text-gray-400 font-mono">@{p.customerId?.username}</div>
                    </td>
                    <td className="py-3.5 px-4 font-mono font-bold text-cyan-400">
                      ${p.amount} {p.currency}
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="text-xs text-white">{p.paymentMethod}</div>
                      <div className="text-[11px] font-mono text-gray-400">Ref: {p.reference}</div>
                    </td>
                    <td className="py-3.5 px-4">
                      <Badge status={p.status} />
                    </td>
                    <td className="py-3.5 px-4 text-xs font-mono text-gray-400">
                      {new Date(p.createdAt).toLocaleDateString()}
                    </td>
                    <td className="py-3.5 px-4 text-right">
                      {p.status === 'pending' && (
                        <button
                          onClick={() => setSelectedPayment(p)}
                          className="px-3 py-1 bg-blue-600/20 text-blue-400 hover:bg-blue-600/30 border border-blue-500/30 rounded-lg text-xs font-medium"
                        >
                          Verify Payment
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* VERIFICATION MODAL */}
      <Modal isOpen={!!selectedPayment} onClose={() => setSelectedPayment(null)} title="Verify Manual Payment">
        <div className="space-y-4">
          <div className="p-4 bg-[#0B1020] border border-[#1E2D4A] rounded-xl text-xs space-y-2 font-mono">
            <div>Customer: @{selectedPayment?.customerId?.username}</div>
            <div>Amount: ${selectedPayment?.amount} {selectedPayment?.currency}</div>
            <div>Reference: {selectedPayment?.reference}</div>
          </div>

          <div>
            <label className="block text-xs text-gray-300 mb-1">
              Extend Customer Validity Upon Approval (Days)
            </label>
            <input
              type="number"
              min={0}
              value={extendDays}
              onChange={(e) => setExtendDays(parseInt(e.target.value, 10))}
              className="w-full bg-[#0B1020] border border-[#1E2D4A] rounded-xl px-3 py-2 text-sm text-white font-mono focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="pt-4 flex justify-end gap-3">
            <button
              onClick={() => handleVerify('rejected')}
              className="px-4 py-2 bg-rose-600/20 text-rose-300 hover:bg-rose-600/30 border border-rose-500/30 rounded-xl text-xs font-medium"
            >
              Reject Payment
            </button>
            <button
              onClick={() => handleVerify('verified')}
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-medium shadow-lg shadow-emerald-600/20"
            >
              Verify & Approve
            </button>
          </div>
        </div>
      </Modal>

      {/* Automated Wallet Credits & Razorpay / Webhook Payment Links */}
      {actionMsg && (
        <div className="p-3 bg-[#100D17] border border-[#A020F0]/50 text-xs font-mono text-purple-200">
          {actionMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 font-mono">
        <form onSubmit={handleWalletAdjust} className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
              <Wallet className="w-4 h-4 text-[#A020F0]" /> Client Wallet &amp; API Credit Calculator
            </div>
            <span className="text-[10px] px-2 py-0.5 bg-[#1B1230] border border-[#2A1A4A] text-[#C87EFF] uppercase">
              Hybrid Per-Hit
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <select
              value={walletForm.customerId}
              onChange={(e) => setWalletForm({ ...walletForm, customerId: e.target.value })}
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            >
              {customers.map((c) => (
                <option key={c._id} value={c._id}>
                  {c.username} ({c.currency || 'INR'} {c.walletBalance ?? 0})
                </option>
              ))}
            </select>
            <select
              value={walletForm.type}
              onChange={(e) => setWalletForm({ ...walletForm, type: e.target.value })}
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            >
              <option value="credit">Credit (+)</option>
              <option value="debit">Debit (-)</option>
              <option value="refund">Refund (+)</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Target API (Auto Price/Hit)</label>
              <select
                value={walletForm.apiId}
                onChange={(e) => {
                  const selected = apis.find((a) => a._id === e.target.value);
                  setWalletForm({
                    ...walletForm,
                    apiId: e.target.value,
                    costPerHit: selected && Number(selected.pricePerCall) > 0 ? Number(selected.pricePerCall) : walletForm.costPerHit,
                  });
                }}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              >
                <option value="">Any / General Wallet</option>
                {apis.map((api) => (
                  <option key={api._id} value={api._id}>
                    {api.name} (INR {Number(api.pricePerCall) || 0}/hit)
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Cost Per Hit (INR)</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={walletForm.costPerHit}
                onChange={(e) => setWalletForm({ ...walletForm, costPerHit: Number(e.target.value) })}
                placeholder="Cost per hit"
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Amount Paid (INR)</label>
              <input
                type="number"
                min="1"
                step="0.01"
                value={walletForm.amount}
                onChange={(e) => setWalletForm({ ...walletForm, amount: Number(e.target.value) })}
                placeholder="Amount"
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Ledger Note</label>
              <input
                type="text"
                value={walletForm.description}
                onChange={(e) => setWalletForm({ ...walletForm, description: e.target.value })}
                placeholder="Description"
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
          </div>
          <div className="bg-[#050508] border border-[#2A1A4A] px-3 py-2.5 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2 text-[#A39BAD]">
              <Calculator className="w-3.5 h-3.5 text-[#C87EFF]" />
              <span>
                INR {Number(walletForm.amount) || 0} ÷ INR {Number(walletForm.costPerHit) || 0}/hit
              </span>
            </div>
            <span className="text-emerald-400 font-bold">
              = {calcCredits(Number(walletForm.amount), Number(walletForm.costPerHit))} Credits (Hits)
            </span>
          </div>
          <button type="submit" className="px-4 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase">
            Apply Wallet Adjustment
          </button>
        </form>

        <form onSubmit={handleCreateOrder} className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
            <Link2 className="w-4 h-4 text-[#A020F0]" /> Generate Razorpay / Automated Payment Link
          </div>
          <div className="grid grid-cols-3 gap-2 text-xs">
            <select
              value={orderForm.customerId}
              onChange={(e) => setOrderForm({ ...orderForm, customerId: e.target.value })}
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            >
              {customers.map((c) => (
                <option key={c._id} value={c._id}>
                  {c.username}
                </option>
              ))}
            </select>
            <select
              value={orderForm.purpose}
              onChange={(e) => setOrderForm({ ...orderForm, purpose: e.target.value })}
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            >
              <option value="wallet_topup">Wallet Top-up</option>
              <option value="plan_renewal">Plan Renewal</option>
              <option value="new_key_provision">Provision New Key</option>
            </select>
            <input
              type="number"
              min="1"
              value={orderForm.amount}
              onChange={(e) => setOrderForm({ ...orderForm, amount: Number(e.target.value) })}
              placeholder="Amount (INR)"
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <button type="submit" className="px-4 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase">
            Create Payment Order / Link
          </button>
          {orders.length > 0 && (
            <div className="text-[11px] text-[#A39BAD] pt-2 border-t border-[#1F1930] space-y-2 max-h-40 overflow-y-auto">
              {orders.slice(0, 6).map((o) => (
                <div key={o._id} className="flex flex-wrap items-center justify-between gap-2">
                  <div className="truncate">
                    <span className="text-white">{o.orderId}</span> ({o.purpose})
                    {o.paymentLinkUrl && (
                      <a
                        href={o.paymentLinkUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-2 text-[#C77DFF] underline"
                      >
                        {o.paymentLinkUrl}
                      </a>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-white">{o.currency} {o.amount} — {o.status}</span>
                    {o.status !== 'paid' && o.status !== 'failed' && (
                      <>
                        <button
                          type="button"
                          onClick={() => openApproveModal(o)}
                          className="px-2 py-0.5 bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-[10px] uppercase font-bold"
                        >
                          Approve &amp; Credit
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await apiRequest(`/api/v1/admin/billing/orders/${o.orderId}/reject`, { method: 'POST' }, 'admin');
                            setActionMsg(r.success ? `Order ${o.orderId} rejected.` : r.error?.message || 'Failed');
                            fetchPayments();
                          }}
                          className="px-2 py-0.5 bg-rose-950/40 border border-rose-500/40 text-rose-300 text-[10px] uppercase font-bold"
                        >
                          Reject
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </form>
      </div>

      {approvingOrder && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 font-mono">
          <form
            onSubmit={handleConfirmApproveOrder}
            className="bg-[#100D17] border border-[#2A1A4A] max-w-md w-full p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-white uppercase">
                <Sparkles className="w-4 h-4 text-[#C87EFF]" /> Approve Order &amp; Credit Hits
              </div>
              <button
                type="button"
                onClick={() => setApprovingOrder(null)}
                className="text-xs text-[#7A7185] hover:text-white"
              >
                Close
              </button>
            </div>
            <div className="text-xs text-[#A39BAD] space-y-1 bg-[#050508] border border-[#2A1A4A] p-3">
              <div>Order ID: <span className="text-white">{approvingOrder.order.orderId}</span></div>
              <div>Razorpay Link: <span className="text-[#C87EFF]">https://razorpay.me/@arjunkahar</span></div>
              {approvingOrder.order.metadata?.utr && (
                <div>Client UTR: <span className="text-emerald-400">{approvingOrder.order.metadata.utr}</span></div>
              )}
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Actual Amount Paid ({approvingOrder.order.currency || 'INR'})</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  required
                  value={approvingOrder.amount}
                  onChange={(e) => setApprovingOrder({ ...approvingOrder, amount: Number(e.target.value) })}
                  className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Target API</label>
                  <select
                    value={approvingOrder.apiId}
                    onChange={(e) => {
                      const selected = apis.find((a) => a._id === e.target.value);
                      setApprovingOrder({
                        ...approvingOrder,
                        apiId: e.target.value,
                        costPerHit: selected && Number(selected.pricePerCall) > 0 ? Number(selected.pricePerCall) : approvingOrder.costPerHit,
                      });
                    }}
                    className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
                  >
                    <option value="">General Wallet</option>
                    {apis.map((api) => (
                      <option key={api._id} value={api._id}>
                        {api.name} (INR {Number(api.pricePerCall) || 0}/hit)
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Cost Per Hit</label>
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={approvingOrder.costPerHit}
                    onChange={(e) => setApprovingOrder({ ...approvingOrder, costPerHit: Number(e.target.value) })}
                    className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[10px] text-[#7A7185] uppercase mb-1">UTR / Razorpay Reference</label>
                <input
                  type="text"
                  value={approvingOrder.referenceId}
                  onChange={(e) => setApprovingOrder({ ...approvingOrder, referenceId: e.target.value })}
                  placeholder="Optional payment reference"
                  className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
                />
              </div>
              <div className="bg-[#050508] border border-emerald-500/40 px-3 py-2.5 flex items-center justify-between">
                <span className="text-[#A39BAD]">
                  {approvingOrder.order.currency || 'INR'} {approvingOrder.amount} ÷ {approvingOrder.costPerHit}/hit
                </span>
                <span className="text-emerald-400 font-bold">
                  = {calcCredits(approvingOrder.amount, approvingOrder.costPerHit)} Hits Unlocked
                </span>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setApprovingOrder(null)}
                className="px-4 py-2 border border-[#2A1A4A] text-xs text-[#A39BAD] uppercase"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold uppercase"
              >
                Confirm &amp; Credit Wallet
              </button>
            </div>
          </form>
        </div>
      )}

      {transactions.length > 0 && (
        <div className="bg-[#100D17] border border-[#2A1A4A] p-5 font-mono space-y-3">
          <div className="text-xs font-bold text-white uppercase tracking-wider">Recent Wallet Ledger</div>
          <div className="divide-y divide-[#1F1930] text-xs max-h-56 overflow-y-auto">
            {transactions.slice(0, 12).map((tx) => (
              <div key={tx._id} className="py-2 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <span className="text-[#A39BAD]">{tx.description}</span>
                  {tx.costPerHit && (
                    <span className="px-1.5 py-0.5 bg-[#1B1230] border border-[#2A1A4A] text-[10px] text-[#C87EFF]">
                      @{tx.costPerHit}/hit{tx.creditsGranted ? ` (${tx.creditsGranted > 0 ? `+${tx.creditsGranted}` : tx.creditsGranted} hits)` : ''}
                    </span>
                  )}
                </div>
                <span className={tx.type === 'debit' ? 'text-rose-400' : 'text-emerald-400'}>
                  {tx.type === 'debit' ? '-' : '+'}{tx.currency} {tx.amount} (Bal: {tx.balanceAfter})
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
