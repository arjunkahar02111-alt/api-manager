import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../../services/api';
import { CheckCircle2, RefreshCw, Wallet, Link2, Calculator, ShieldCheck, Zap, Settings } from 'lucide-react';

const calcCredits = (amount: number, costPerHit: number, bonusPercent = 0): number => {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (!Number.isFinite(costPerHit) || costPerHit <= 0) return Math.floor(amount);
  return Math.floor((amount * (1 + Math.max(0, bonusPercent) / 100)) / costPerHit);
};

export const AdminPayments: React.FC = () => {
  const [orders, setOrders] = useState<any[]>([]);
  const [bankEvents, setBankEvents] = useState<any[]>([]);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [apis, setApis] = useState<any[]>([]);
  const [integrations, setIntegrations] = useState<any>(null);
  const [tokenFormula, setTokenFormula] = useState({ inrPerToken: 1, minPaymentInr: 1, bonusPercent: 0 });
  const [savingFormula, setSavingFormula] = useState(false);
  const [loading, setLoading] = useState(true);
  const [checkingOrderId, setCheckingOrderId] = useState<string | null>(null);
  const [walletForm, setWalletForm] = useState({
    customerId: '',
    amount: 100,
    type: 'credit',
    description: 'Automated API credit adjustment',
    apiId: '',
    costPerHit: 1,
  });
  const [orderForm, setOrderForm] = useState({
    customerId: '',
    amount: 499,
    currency: 'INR',
    purpose: 'wallet_topup',
    extendDays: 30,
  });
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchPayments();
  }, []);

  const fetchPayments = async () => {
    setLoading(true);
    const [ordRes, bankRes, txRes, custRes, apiRes, intRes, formulaRes] = await Promise.all([
      apiRequest('/api/v1/admin/billing/orders', {}, 'admin'),
      apiRequest('/api/v1/admin/billing/bank-events', {}, 'admin'),
      apiRequest('/api/v1/admin/billing/transactions', {}, 'admin'),
      apiRequest('/api/v1/admin/customers?limit=100', {}, 'admin'),
      apiRequest('/api/v1/admin/apis?limit=100', {}, 'admin'),
      apiRequest('/api/v1/admin/system/integrations', {}, 'admin'),
      apiRequest('/api/v1/admin/system/token-formula', {}, 'admin'),
    ]);
    if (ordRes.success) setOrders(ordRes.data || []);
    if (bankRes.success) setBankEvents(bankRes.data || []);
    if (txRes.success) setTransactions(txRes.data || []);
    if (intRes.success) setIntegrations(intRes.data);
    if (formulaRes.success && formulaRes.data) {
      setTokenFormula({
        inrPerToken: Number(formulaRes.data.inrPerToken || 1),
        minPaymentInr: Number(formulaRes.data.minPaymentInr || 1),
        bonusPercent: Number(formulaRes.data.bonusPercent || 0),
      });
    }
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
                costPerHit: Number(firstPaid.pricePerCall) > 0 ? Number(firstPaid.pricePerCall) : 1,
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

  const handleSaveTokenFormula = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingFormula(true);
    setActionMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/system/token-formula',
      {
        method: 'PUT',
        body: JSON.stringify({
          inrPerToken: Number(tokenFormula.inrPerToken),
          minPaymentInr: Number(tokenFormula.minPaymentInr),
          bonusPercent: Number(tokenFormula.bonusPercent),
        }),
      },
      'admin'
    );
    setSavingFormula(false);
    setActionMsg(
      res.success
        ? `Token conversion formula saved! ₹${tokenFormula.inrPerToken} = 1 Token (₹100 → ${calcCredits(100, tokenFormula.inrPerToken, tokenFormula.bonusPercent)} Tokens)`
        : res.error?.message || 'Failed to save formula'
    );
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
    const credits = res.data?.credits ?? res.data?.customer?.credits;
    setActionMsg(
      res.success
        ? `Credits updated! Unified Balance: ${credits ?? bal} API Credits (= INR ${bal})${
            creditsGranted > 0 && walletForm.type !== 'debit' ? ` (+${creditsGranted} tokens unlocked)` : ''
          }`
        : res.error?.message || 'Failed'
    );
    fetchPayments();
  };

  const handleClearAllCredits = async () => {
    if (!walletForm.customerId) return;
    setActionMsg(null);
    const res = await apiRequest(
      `/api/v1/admin/billing/customers/${walletForm.customerId}/wallet`,
      {
        method: 'POST',
        body: JSON.stringify({
          amount: 0,
          type: 'debit',
          clearAllCredits: true,
          description: 'All credits cleared by administrator',
        }),
      },
      'admin'
    );
    setActionMsg(
      res.success
        ? `All credits deleted! Unified Balance is now 0 API Credits (= INR 0).`
        : res.error?.message || 'Failed to clear credits'
    );
    fetchPayments();
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/billing/orders',
      {
        method: 'POST',
        body: JSON.stringify({ ...orderForm, amount: Number(orderForm.amount), extendDays: Number(orderForm.extendDays) }),
      },
      'admin'
    );
    setActionMsg(
      res.success
        ? `Automated Order ${res.data?.orderId} created (${res.data?.provider}). Share checkout: ${window.location.origin}/pay/${res.data?.orderId}`
        : res.error?.message || 'Failed'
    );
    fetchPayments();
  };

  const handleAutoCheckOrder = async (orderId: string) => {
    setCheckingOrderId(orderId);
    setActionMsg(null);
    const res = await apiRequest(`/api/v1/pay/orders/${orderId}/verify`, { method: 'POST', body: JSON.stringify({}) }, 'none');
    setCheckingOrderId(null);
    setActionMsg(
      res.success
        ? res.data?.message || `Checked ${orderId}: ${res.data?.status}`
        : res.error?.message || 'Unable to verify order'
    );
    fetchPayments();
  };

  return (
    <div className="p-8 space-y-6 font-mono">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2A1A4A] pb-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight uppercase">
            Automated Payments &amp; Unified API Credits
          </h1>
          <p className="text-xs text-[#A39BAD] mt-1">
            Zero manual approval — instant gateway confirmation via Razorpay Checkout/Orders, Cashfree PG, or UPI Bank Alert Webhook
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/admin/system"
            className="px-3.5 py-2 bg-[#100D17] border border-[#2A1A4A] hover:border-[#A020F0] text-xs text-white uppercase font-bold flex items-center gap-1.5"
          >
            <Settings className="w-3.5 h-3.5 text-[#C77DFF]" /> Configure Gateway Keys
          </Link>
          <a
            href="/pay"
            target="_blank"
            rel="noreferrer"
            className="px-3.5 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-xs text-white uppercase font-bold flex items-center gap-1.5"
          >
            <Zap className="w-3.5 h-3.5" /> Public Checkout (/pay)
          </a>
        </div>
      </div>

      {/* Active Automated Payment Rails Status */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <div className="bg-[#100D17] border border-[#2A1A4A] p-4 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[#A39BAD] uppercase text-[10px]">Razorpay Orders &amp; Checkout</span>
            <span className={integrations?.razorpay?.configured ? 'text-emerald-400 font-bold' : 'text-amber-400 font-bold'}>
              {integrations?.razorpay?.configured ? 'AUTO LIVE' : 'KEYS NOT SET'}
            </span>
          </div>
          <div className="text-[11px] text-[#7A7185]">
            Instant HMAC signature + 5s background settlement polling
          </div>
        </div>
        <div className="bg-[#100D17] border border-[#2A1A4A] p-4 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[#A39BAD] uppercase text-[10px]">Cashfree Payment Gateway</span>
            <span className={integrations?.cashfree?.configured ? 'text-emerald-400 font-bold' : 'text-[#7A7185] font-bold'}>
              {integrations?.cashfree?.configured ? `AUTO LIVE (${integrations.cashfree.env})` : 'OPTIONAL'}
            </span>
          </div>
          <div className="text-[11px] text-[#7A7185]">
            PG Orders v2023-08-01 + signed webhook auto-crediting
          </div>
        </div>
        <div className="bg-[#100D17] border border-[#2A1A4A] p-4 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[#A39BAD] uppercase text-[10px]">No-KYC UPI SMS / Email Auto-Verify</span>
            <span className={integrations?.imapAlert?.configured || integrations?.razorpay?.upiVpa ? 'text-emerald-400 font-bold' : 'text-amber-400 font-bold'}>
              {integrations?.imapAlert?.configured ? 'EMAIL + SMS LIVE' : integrations?.razorpay?.upiVpa ? 'UPI + SMS LIVE' : 'SETUP NEEDED'}
            </span>
          </div>
          <div className="text-[11px] text-[#7A7185] truncate">
            POST /api/v1/webhooks/payments/upi-alert • {bankEvents.length} event(s)
          </div>
        </div>
      </div>

      {actionMsg && (
        <div className="p-3 bg-[#100D17] border border-[#A020F0]/50 text-xs text-purple-200">{actionMsg}</div>
      )}

      {/* Customizable Token Conversion Formula */}
      <form onSubmit={handleSaveTokenFormula} className="bg-[#100D17] border-2 border-[#A020F0]/50 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2A1A4A] pb-3">
          <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
            <Calculator className="w-4 h-4 text-[#C77DFF]" /> Global Automated Payment → Token Formula
          </div>
          <span className="text-[11px] text-emerald-400 font-bold">
            Live Preview: ₹100 = {calcCredits(100, tokenFormula.inrPerToken, tokenFormula.bonusPercent)} API Tokens
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs items-end">
          <div>
            <label className="block text-[10px] text-[#7A7185] uppercase mb-1">INR Cost Per 1 Token (₹)</label>
            <input
              type="number"
              min="0.01"
              step="0.01"
              required
              value={tokenFormula.inrPerToken}
              onChange={(e) => setTokenFormula({ ...tokenFormula, inrPerToken: Number(e.target.value) })}
              className="w-full bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Minimum Top-up (₹)</label>
            <input
              type="number"
              min="1"
              step="1"
              required
              value={tokenFormula.minPaymentInr}
              onChange={(e) => setTokenFormula({ ...tokenFormula, minPaymentInr: Number(e.target.value) })}
              className="w-full bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Bonus Tokens (%)</label>
            <input
              type="number"
              min="0"
              max="500"
              step="1"
              value={tokenFormula.bonusPercent}
              onChange={(e) => setTokenFormula({ ...tokenFormula, bonusPercent: Number(e.target.value) })}
              className="w-full bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] px-3 py-2 text-white"
            />
          </div>
          <button
            type="submit"
            disabled={savingFormula}
            className="py-2 px-4 bg-[#A020F0] hover:bg-[#7B2FFF] disabled:opacity-50 text-white text-xs font-bold uppercase"
          >
            {savingFormula ? 'Saving Formula...' : 'Save Token Formula'}
          </button>
        </div>
        <p className="text-[11px] text-[#A39BAD]">
          Example: Set <strong>INR Cost Per 1 Token = 2</strong> so ₹2 = 1 Token (₹100 payment automatically delivers 50 Tokens on /pay and Telegram Bot).
        </p>
      </form>

      {/* Automated Orders Table */}
      <div className="bg-[#100D17] border border-[#2A1A4A] overflow-hidden">
        <div className="px-5 py-3 border-b border-[#2A1A4A] flex items-center justify-between bg-[#08060D]">
          <div className="flex items-center gap-2 text-xs font-bold text-white uppercase">
            <ShieldCheck className="w-4 h-4 text-emerald-400" /> Live Automated Payment Orders ({orders.length})
          </div>
          <button
            type="button"
            onClick={fetchPayments}
            className="text-xs text-[#C77DFF] hover:text-white flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#2A1A4A] bg-[#050508] text-[10px] text-[#7A7185] uppercase">
                <th className="py-3 px-4">Order ID</th>
                <th className="py-3 px-4">Client</th>
                <th className="py-3 px-4">Provider</th>
                <th className="py-3 px-4">Amount / Credits</th>
                <th className="py-3 px-4">Verification Source</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Auto-Sync</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F1930]">
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-[#7A7185]">
                    No automated checkout orders yet. Share /pay with clients to accept instant automated payments.
                  </td>
                </tr>
              ) : (
                orders.slice(0, 20).map((o) => (
                  <tr key={o._id} className="hover:bg-[#140F22]">
                    <td className="py-3 px-4 text-white font-bold">{o.orderId}</td>
                    <td className="py-3 px-4 text-[#A39BAD]">{o.customerUsername || o.customerId || 'Auto-Provision'}</td>
                    <td className="py-3 px-4 uppercase text-[#C77DFF]">{o.provider}</td>
                    <td className="py-3 px-4 text-white">
                      {o.currency} {o.amount}
                    </td>
                    <td className="py-3 px-4 text-[#A39BAD]">
                      {o.verificationSource || (o.status === 'paid' ? 'system:auto' : 'awaiting settlement')}
                    </td>
                    <td className="py-3 px-4">
                      {o.status === 'paid' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-emerald-950/50 border border-emerald-500/40 text-emerald-300 text-[10px] uppercase font-bold">
                          <CheckCircle2 className="w-3 h-3" /> Paid &amp; Credited
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 bg-purple-950/50 border border-purple-500/40 text-purple-300 text-[10px] uppercase font-bold">
                          {o.status}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {o.status !== 'paid' && o.status !== 'failed' && (
                        <button
                          type="button"
                          disabled={checkingOrderId === o.orderId}
                          onClick={() => handleAutoCheckOrder(o.orderId)}
                          className="px-2.5 py-1 bg-[#1B1230] border border-[#A020F0]/50 hover:bg-[#A020F0] text-white text-[10px] uppercase font-bold"
                        >
                          {checkingOrderId === o.orderId ? 'Checking...' : 'Sync Gateway'}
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

      {/* Unified Credit Manager & Order Generator */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form onSubmit={handleWalletAdjust} className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
              <Wallet className="w-4 h-4 text-[#A020F0]" /> Unified Client Credits (= API Tokens)
            </div>
            <span className="text-[10px] px-2 py-0.5 bg-[#1B1230] border border-[#2A1A4A] text-[#C87EFF] uppercase">
              Credits = Tokens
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
                  {c.username} ({c.credits ?? Math.floor(c.walletBalance ?? 0)} credits)
                </option>
              ))}
            </select>
            <select
              value={walletForm.type}
              onChange={(e) => setWalletForm({ ...walletForm, type: e.target.value })}
              className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            >
              <option value="credit">Add Credits (+)</option>
              <option value="debit">Deduct Credits (-)</option>
              <option value="refund">Refund Credits (+)</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Target API</label>
              <select
                value={walletForm.apiId}
                onChange={(e) => {
                  const selected = apis.find((a) => a._id === e.target.value);
                  setWalletForm({
                    ...walletForm,
                    apiId: e.target.value,
                    costPerHit: selected && Number(selected.pricePerCall) > 0 ? Number(selected.pricePerCall) : 1,
                  });
                }}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              >
                <option value="">All APIs (1 INR = 1 Credit)</option>
                {apis.map((api) => (
                  <option key={api._id} value={api._id}>
                    {api.name} (INR {Number(api.pricePerCall) || 1}/hit)
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">INR Per Credit / Token</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={walletForm.costPerHit}
                onChange={(e) => setWalletForm({ ...walletForm, costPerHit: Number(e.target.value) })}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Amount (INR)</label>
              <input
                type="number"
                min="1"
                step="0.01"
                value={walletForm.amount}
                onChange={(e) => setWalletForm({ ...walletForm, amount: Number(e.target.value) })}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="block text-[10px] text-[#7A7185] uppercase mb-1">Ledger Note</label>
              <input
                type="text"
                value={walletForm.description}
                onChange={(e) => setWalletForm({ ...walletForm, description: e.target.value })}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
              />
            </div>
          </div>
          <div className="bg-[#050508] border border-[#2A1A4A] px-3 py-2.5 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2 text-[#A39BAD]">
              <Calculator className="w-3.5 h-3.5 text-[#C87EFF]" />
              <span>
                INR {Number(walletForm.amount) || 0} ÷ INR {Number(walletForm.costPerHit) || 1}/hit
              </span>
            </div>
            <span className="text-emerald-400 font-bold">
              = {calcCredits(Number(walletForm.amount), Number(walletForm.costPerHit))} Unified Credits (Tokens)
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="px-4 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase">
              Update Client Credits
            </button>
            <button
              type="button"
              onClick={handleClearAllCredits}
              className="px-4 py-2 bg-rose-950/60 hover:bg-rose-800/80 border border-rose-500/40 text-rose-200 text-xs font-bold uppercase"
            >
              Delete All Credits
            </button>
          </div>
        </form>

        <form onSubmit={handleCreateOrder} className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
            <Link2 className="w-4 h-4 text-[#A020F0]" /> Generate Automated Checkout Link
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
              <option value="wallet_topup">Credit Top-up</option>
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
            Create Automated Checkout Order
          </button>
          <p className="text-[11px] text-[#7A7185]">
            Once the client pays through Razorpay Checkout, Cashfree PG, or UPI Bank Alert Webhook, the order transitions to Paid automatically and credits unlock immediately.
          </p>
        </form>
      </div>

      {bankEvents.length > 0 && (
        <div className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="text-xs font-bold text-emerald-400 uppercase tracking-wider">
            Incoming Bank SMS &amp; Email Credit Events ({bankEvents.length})
          </div>
          <div className="divide-y divide-[#1F1930] text-xs max-h-48 overflow-y-auto">
            {bankEvents.slice(0, 10).map((ev) => (
              <div key={ev._id} className="py-2 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <span className="text-white font-bold">{ev.currency} {ev.amount}</span>{' '}
                  <span className="text-[#A39BAD]">UTR/Ref: <code>{ev.utr}</code> ({ev.source})</span>
                </div>
                <span className={ev.consumedByOrderId ? 'text-emerald-400 font-bold' : 'text-amber-300'}>
                  {ev.consumedByOrderId ? `Matched ${ev.consumedByOrderId}` : 'Awaiting Order'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {transactions.length > 0 && (
        <div className="bg-[#100D17] border border-[#2A1A4A] p-5 space-y-3">
          <div className="text-xs font-bold text-white uppercase tracking-wider">Recent Credit &amp; Token Ledger</div>
          <div className="divide-y divide-[#1F1930] text-xs max-h-56 overflow-y-auto">
            {transactions.slice(0, 12).map((tx) => (
              <div key={tx._id} className="py-2 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <span className="text-[#A39BAD]">{tx.description}</span>
                  {tx.creditsGranted !== undefined && (
                    <span className="px-1.5 py-0.5 bg-[#1B1230] border border-[#2A1A4A] text-[10px] text-[#C87EFF]">
                      {tx.creditsGranted > 0 ? `+${tx.creditsGranted}` : tx.creditsGranted} tokens
                    </span>
                  )}
                </div>
                <span className={tx.type === 'debit' ? 'text-rose-400' : 'text-emerald-400'}>
                  {tx.type === 'debit' ? '-' : '+'}
                  {tx.currency} {tx.amount} (Bal: {tx.balanceAfter})
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
