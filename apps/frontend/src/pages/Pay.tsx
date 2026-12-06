import React, { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import QRCode from 'qrcode';
import { apiRequest } from '../services/api';
import {
  Zap,
  CheckCircle2,
  ExternalLink,
  Copy,
  ShieldCheck,
  Clock,
  Smartphone,
  CreditCard,
  Send,
  RefreshCw,
  ArrowLeft,
  AlertCircle,
  Key,
  Sparkles,
} from 'lucide-react';

const PRESET_AMOUNTS = [1, 10, 50, 100, 250, 500, 1000];

export const PublicPayPage: React.FC = () => {
  const { orderId: routeOrderId } = useParams<{ orderId?: string }>();
  const navigate = useNavigate();

  const [config, setConfig] = useState<any>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [amount, setAmount] = useState<number>(100);
  const [selectedApiId, setSelectedApiId] = useState<string>('');
  const [separateKey, setSeparateKey] = useState(false);
  const [creating, setCreating] = useState(false);

  const [order, setOrder] = useState<any>(null);
  const [qrSvg, setQrSvg] = useState<string>('');
  const [verifying, setVerifying] = useState(false);
  const [openingCheckout, setOpeningCheckout] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);
  const [provisionedKey, setProvisionedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    apiRequest('/api/v1/pay/config', {}, 'none').then((res) => {
      if (res.success && res.data) {
        setConfig(res.data);
        const paidApi = (res.data.apis || []).find((a: any) => a.pricePerCall > 0);
        if (paidApi) setSelectedApiId(paidApi.id);
      }
    });
  }, []);

  const loadOrder = async (id: string, activeCheck = false) => {
    const res = await apiRequest(`/api/v1/pay/orders/${id}${activeCheck ? '?check=1' : ''}`, {}, 'none');
    if (res.success && res.data) {
      setOrder(res.data);
      if (res.data.status === 'paid') {
        setFeedback({
          type: 'success',
          text: `Payment Confirmed (${res.data.currency} ${res.data.amount})! Tokens are live in your account.`,
        });
      }
    } else if (res.error?.message) {
      setFeedback({ type: 'error', text: res.error.message });
    }
  };

  useEffect(() => {
    if (!routeOrderId) {
      setOrder(null);
      return;
    }
    loadOrder(routeOrderId, true);
  }, [routeOrderId]);

  // Generate QR SVG whenever order.qrCodeData / upiUri / paymentLinkUrl changes
  useEffect(() => {
    const target = order?.qrCodeData || order?.upiUri || order?.paymentLinkUrl || (order?.orderId ? window.location.href : '');
    if (!target) {
      setQrSvg('');
      return;
    }
    QRCode.toString(target, {
      type: 'svg',
      margin: 2,
      width: 220,
      color: { dark: '#050508', light: '#FFFFFF' },
    })
      .then(setQrSvg)
      .catch(() => setQrSvg(''));
  }, [order?.qrCodeData, order?.upiUri, order?.paymentLinkUrl, order?.orderId]);

  // Real-time Socket.IO subscription + lightweight fallback poll while order is pending
  useEffect(() => {
    const currentId = order?.orderId || routeOrderId;
    if (!currentId || order?.status === 'paid' || order?.status === 'failed') return;

    const socket = io(window.location.origin, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      socket.emit('subscribe:order', currentId);
    });

    socket.on('payment:confirmed', (payload: any) => {
      if (payload?.orderId === currentId) {
        if (payload.provisionedKey) setProvisionedKey(payload.provisionedKey);
        setOrder((prev: any) => ({
          ...(prev || {}),
          ...payload,
          status: 'paid',
        }));
        setFeedback({
          type: 'success',
          text: `Instant Confirmation Received! ${payload.currency} ${payload.amount} credited.`,
        });
      }
    });

    const interval = setInterval(() => {
      loadOrder(currentId, true);
    }, 2000);

    return () => {
      clearInterval(interval);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [order?.orderId, routeOrderId, order?.status]);

  const selectedApi = (config?.apis || []).find((a: any) => a.id === selectedApiId);
  const formulaRate = Number(config?.tokenFormula?.inrPerToken || 1);
  const formulaBonus = Number(config?.tokenFormula?.bonusPercent || 0);
  const minPayment = Number(config?.tokenFormula?.minPaymentInr || 1);
  const calcHits =
    selectedApi && selectedApi.pricePerCall > 0
      ? Math.floor(Number(amount || 0) / Number(selectedApi.pricePerCall))
      : Math.floor((Number(amount || 0) * (1 + formulaBonus / 100)) / formulaRate);

  const launchRazorpayCheckout = async (ord: any) => {
    if (!ord?.razorpayOrderId || !ord?.razorpayKeyId) return;
    setOpeningCheckout(true);
    try {
      if (!(window as any).Razorpay) {
        await new Promise<void>((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://checkout.razorpay.com/v1/checkout.js';
          s.onload = () => resolve();
          s.onerror = () => reject(new Error('Unable to load Razorpay Checkout script'));
          document.body.appendChild(s);
        });
      }
      const rzp = new (window as any).Razorpay({
        key: ord.razorpayKeyId,
        amount: Math.round(Number(ord.amount) * 100),
        currency: ord.currency || 'INR',
        name: 'Karvion API Manager',
        description: `Instant API Credits (${ord.orderId})`,
        order_id: ord.razorpayOrderId,
        handler: async (resp: any) => {
          setVerifying(true);
          const verifyRes = await apiRequest(
            `/api/v1/pay/orders/${ord.orderId}/verify`,
            {
              method: 'POST',
              body: JSON.stringify({
                razorpay_payment_id: resp.razorpay_payment_id,
                razorpay_order_id: resp.razorpay_order_id,
                razorpay_signature: resp.razorpay_signature,
              }),
            },
            'none'
          );
          setVerifying(false);
          if (verifyRes.success && verifyRes.data?.verified) {
            if (verifyRes.data.provisionedKey) setProvisionedKey(verifyRes.data.provisionedKey);
            setOrder((prev: any) => ({ ...(prev || {}), ...verifyRes.data, status: 'paid' }));
            setFeedback({
              type: 'success',
              text: verifyRes.data.message || 'Payment confirmed automatically! Credits unlocked.',
            });
          } else {
            setFeedback({
              type: 'error',
              text: verifyRes.error?.message || verifyRes.data?.message || 'Verification pending',
            });
          }
        },
        theme: { color: '#A020F0' },
      });
      rzp.open();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message || 'Could not open Razorpay Checkout' });
    } finally {
      setOpeningCheckout(false);
    }
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setFeedback(null);
    setProvisionedKey(null);
    const res = await apiRequest(
      '/api/v1/pay/orders',
      {
        method: 'POST',
        body: JSON.stringify({
          apiKey: apiKeyInput.trim() || undefined,
          username: usernameInput.trim() || undefined,
          amount: Number(amount),
          apiId: selectedApiId || undefined,
          separateKey: Boolean(separateKey && apiKeyInput.trim()),
        }),
      },
      'none'
    );
    setCreating(false);
    if (res.success && res.data) {
      setOrder(res.data);
      navigate(`/pay/${res.data.orderId}`, { replace: true });
      if (res.data.razorpayOrderId && res.data.razorpayKeyId) {
        launchRazorpayCheckout(res.data);
      }
    } else {
      setFeedback({ type: 'error', text: res.error?.message || 'Unable to create order' });
    }
  };

  const copyText = (label: string, val: string) => {
    navigator.clipboard.writeText(val).catch(() => {});
    setCopied(label);
    setTimeout(() => setCopied(null), 1800);
  };

  return (
    <div className="min-h-screen bg-[#050508] text-[#F5F3FA] font-mono p-4 sm:p-8 flex flex-col items-center">
      <div className="max-w-3xl w-full space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2A1A4A] pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-[#A020F0]/20 border border-[#A020F0] flex items-center justify-center">
              <Zap className="w-5 h-5 text-[#C77DFF]" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white uppercase">
                KARVION INSTANT TOP-UP &amp; UPI CHECKOUT
              </h1>
              <p className="text-xs text-[#A39BAD]">
                Zero-delay real-time confirmation &amp; automatic per-hit API credit activation
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <a
              href={config?.telegramBotUrl || 'https://t.me/Apimanagerarjunbot?start=topup'}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 bg-[#100D17] border border-[#2A1A4A] hover:border-[#A020F0] text-[#C77DFF] flex items-center gap-1.5"
            >
              <Send className="w-3.5 h-3.5" /> Telegram Bot
            </a>
            <Link
              to="/status"
              className="px-3 py-1.5 bg-[#100D17] border border-[#2A1A4A] text-[#A39BAD] hover:text-white"
            >
              API Status
            </Link>
          </div>
        </div>

        {feedback && (
          <div
            className={`p-4 border text-xs flex items-start gap-2.5 ${
              feedback.type === 'success'
                ? 'bg-emerald-950/40 border-emerald-500/50 text-emerald-300'
                : feedback.type === 'info'
                ? 'bg-purple-950/40 border-[#A020F0]/60 text-[#E9D5FF]'
                : 'bg-rose-950/40 border-rose-500/50 text-rose-300'
            }`}
          >
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            ) : feedback.type === 'info' ? (
              <Clock className="w-4 h-4 shrink-0 mt-0.5 text-[#C77DFF]" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        {!order ? (
          <form onSubmit={handleCreateOrder} className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-5">
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold text-[#C77DFF] uppercase tracking-wider flex items-center gap-2">
                <CreditCard className="w-4 h-4" /> Step 1 — Configure Real Credit Purchase
              </div>
              <span className="text-[11px] text-emerald-400 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5" /> Instant Auto-Verify Ready
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block text-[10px] text-[#7A7185] uppercase mb-1.5">
                  Existing API Key (Leave blank for new key)
                </label>
                <input
                  type="text"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="arjun_live_..."
                  className="w-full bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] outline-none px-3 py-2.5 text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] text-[#7A7185] uppercase mb-1.5">
                  Username / Handle (for new accounts)
                </label>
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder="e.g. rohit_dev"
                  disabled={Boolean(apiKeyInput.trim())}
                  className="w-full bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] outline-none px-3 py-2.5 text-white disabled:opacity-40"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="block text-[10px] text-[#7A7185] uppercase">Select Top-Up Amount (INR ₹)</label>
              <div className="flex flex-wrap gap-2">
                {PRESET_AMOUNTS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setAmount(amt)}
                    className={`px-4 py-2 text-xs font-bold border transition-colors ${
                      amount === amt
                        ? 'bg-[#A020F0] border-[#C77DFF] text-white'
                        : 'bg-[#050508] border-[#2A1A4A] text-[#A39BAD] hover:text-white'
                    }`}
                  >
                    ₹{amt}
                  </button>
                ))}
                <input
                  type="number"
                  min={minPayment}
                  max={500000}
                  value={amount}
                  onChange={(e) => setAmount(Number(e.target.value))}
                  className="w-32 bg-[#050508] border border-[#2A1A4A] focus:border-[#A020F0] outline-none px-3 py-2 text-xs text-white"
                />
              </div>
            </div>

            <div className="bg-[#050508] border border-[#2A1A4A] p-4 space-y-2 text-xs">
              {config?.apis?.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#A39BAD]">Token Conversion Calculator (₹{formulaRate} = 1 Token)</span>
                  <select
                    value={selectedApiId}
                    onChange={(e) => setSelectedApiId(e.target.value)}
                    className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-white"
                  >
                    <option value="">Universal API Tokens (₹{formulaRate}/token)</option>
                    {config.apis.map((api: any) => (
                      <option key={api.id} value={api.id}>
                        {api.name} ({api.pricePerCall > 0 ? `₹${api.pricePerCall}/token` : `₹${formulaRate}/token`})
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {apiKeyInput.trim() && (
                <label className="flex items-center gap-2 text-[11px] text-[#E9D5FF] cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={separateKey}
                    onChange={(e) => setSeparateKey(e.target.checked)}
                    className="accent-[#A020F0]"
                  />
                  <span>Generate a separate new API Key for this API (keeps both keys in your Telegram bot)</span>
                </label>
              )}
              <div className="text-emerald-400 font-bold flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                {selectedApi && selectedApi.pricePerCall > 0
                  ? `₹${amount} ÷ ₹${selectedApi.pricePerCall}/token = ${calcHits} API Tokens (= ${calcHits} Requests)`
                  : `₹${amount} ÷ ₹${formulaRate}/token${formulaBonus > 0 ? ` (+${formulaBonus}% bonus)` : ''} = ${calcHits} API Tokens (= ${calcHits} Requests)`}
              </div>
            </div>

            <button
              type="submit"
              disabled={creating}
              className="w-full py-3 bg-[#A020F0] hover:bg-[#7B2FFF] disabled:opacity-50 text-white text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2"
            >
              <Zap className="w-4 h-4" />
              {creating ? 'Generating Live Order...' : `Create Instant Order for ₹${amount}`}
            </button>
          </form>
        ) : order.status === 'paid' ? (
          <div className="bg-[#081A12] border-2 border-emerald-500/60 p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-emerald-500/30 pb-4">
              <div className="flex items-center gap-3">
                <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                <div>
                  <div className="text-sm font-bold text-white uppercase">
                    PAYMENT VERIFIED &amp; CONFIRMED
                  </div>
                  <div className="text-xs text-emerald-300">
                    Order {order.orderId} · Instant Credit Activation Complete
                  </div>
                </div>
              </div>
              <span className="px-3 py-1 bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-xs font-bold uppercase">
                PAID
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="bg-[#050508] border border-emerald-500/30 p-3">
                <div className="text-[10px] text-[#7A7185] uppercase">Amount Credited</div>
                <div className="text-lg font-bold text-white mt-0.5">
                  {order.currency} {order.amount}
                </div>
              </div>
              <div className="bg-[#050508] border border-emerald-500/30 p-3">
                <div className="text-[10px] text-[#7A7185] uppercase">API Credits (= Request Tokens)</div>
                <div className="text-lg font-bold text-emerald-400 mt-0.5">
                  {order.credits ?? order.creditsGranted ?? Math.floor(order.amount)} Credits
                  <span className="text-xs text-[#A39BAD] font-normal ml-2">
                    (Wallet: {order.currency} {order.walletBalance ?? order.amount})
                  </span>
                </div>
              </div>
              {(order.utr || order.providerPaymentId) && (
                <div className="bg-[#050508] border border-emerald-500/30 p-3 sm:col-span-2">
                  <div className="text-[10px] text-[#7A7185] uppercase">Verified UTR / Payment Reference</div>
                  <div className="text-white mt-0.5 flex items-center justify-between">
                    <span>{order.utr || order.providerPaymentId}</span>
                    <span className="text-[10px] text-emerald-400 uppercase">{order.verificationSource || 'verified'}</span>
                  </div>
                </div>
              )}
              {provisionedKey && (
                <div className="bg-[#140B24] border border-[#A020F0] p-4 sm:col-span-2 space-y-2">
                  <div className="text-xs font-bold text-[#C77DFF] uppercase flex items-center gap-1.5">
                    <Key className="w-4 h-4" /> Your New Live API Key (Save Now)
                  </div>
                  <div className="flex items-center justify-between gap-2 bg-[#050508] border border-[#2A1A4A] px-3 py-2">
                    <code className="text-emerald-300 text-xs break-all">{provisionedKey}</code>
                    <button
                      type="button"
                      onClick={() => copyText('key', provisionedKey)}
                      className="px-2.5 py-1 bg-[#A020F0] text-white text-[10px] font-bold uppercase shrink-0"
                    >
                      {copied === 'key' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => {
                  setOrder(null);
                  setProvisionedKey(null);
                  setFeedback(null);
                  navigate('/pay', { replace: true });
                }}
                className="px-4 py-2 bg-[#100D17] border border-[#2A1A4A] hover:border-[#A020F0] text-xs text-white flex items-center gap-1.5"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> New Payment Order
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Payment Action Panel */}
            <div className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[10px] text-[#7A7185] uppercase">Active Order</div>
                  <div className="text-sm font-bold text-white flex items-center gap-2">
                    <span>{order.orderId}</span>
                    <button
                      type="button"
                      onClick={() => copyText('ord', order.orderId)}
                      className="text-[#C77DFF] hover:text-white"
                      title="Copy Order ID"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] text-[#7A7185] uppercase">Amount Due</div>
                  <div className="text-xl font-bold text-emerald-400">
                    {order.currency} {order.amount}
                  </div>
                </div>
              </div>

              {/* Enforce ONLY ONE payment method: either 1 scannable QR OR 1 single payment link */}
              {order.razorpayQrImageUrl ? (
                <div className="space-y-2 text-center">
                  <div className="bg-white p-2 w-fit mx-auto border-4 border-[#A020F0]">
                    <img src={order.razorpayQrImageUrl} alt="Razorpay UPI QR" className="w-56 h-56 object-contain" />
                  </div>
                  <div className="text-[11px] text-[#A39BAD]">
                    Scan this single QR with GPay, PhonePe, Paytm, or any UPI app.
                  </div>
                </div>
              ) : order.upiUri && qrSvg ? (
                <div className="space-y-2 text-center">
                  <div className="bg-white p-3 w-fit mx-auto border-4 border-[#A020F0]" dangerouslySetInnerHTML={{ __html: qrSvg }} />
                  <div className="text-[11px] text-[#A39BAD]">
                    Scan this single UPI QR with GPay, PhonePe, Paytm, or any UPI app.
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {order.razorpayOrderId && order.razorpayKeyId ? (
                    <button
                      type="button"
                      disabled={openingCheckout || verifying}
                      onClick={() => launchRazorpayCheckout(order)}
                      className="w-full py-3 bg-[#A020F0] hover:bg-[#7B2FFF] disabled:opacity-50 text-white font-bold uppercase flex items-center justify-center gap-2"
                    >
                      <Zap className="w-4 h-4" />
                      {openingCheckout ? 'Opening Razorpay Checkout...' : `Pay ${order.currency} ${order.amount} & Auto-Confirm Instantly`}
                    </button>
                  ) : (
                    <a
                      href={order.paymentLinkUrl || config?.razorpayMeUrl || 'https://razorpay.me/@arjunkahar'}
                      target="_blank"
                      rel="noreferrer"
                      className="w-full py-3 bg-[#A020F0] hover:bg-[#7B2FFF] text-white font-bold uppercase flex items-center justify-center gap-2"
                    >
                      <ExternalLink className="w-4 h-4" />
                      {order.provider === 'cashfree'
                        ? `Pay ${order.currency} ${order.amount} via Cashfree`
                        : `Pay ${order.currency} ${order.amount} Now`}
                    </a>
                  )}
                </div>
              )}

              <div className="bg-[#050508] border border-[#2A1A4A] p-3 text-[11px] text-[#A39BAD] flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                  100% Automated Confirmation Active — verifying every 2s...
                </span>
                <button
                  type="button"
                  onClick={() => loadOrder(order.orderId, true)}
                  className="text-[#C77DFF] hover:text-white flex items-center gap-1"
                >
                  <RefreshCw className="w-3 h-3" /> Check Now
                </button>
              </div>
            </div>

            {/* Automated Verification Status Panel */}
            <div className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-4">
              <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
                <ShieldCheck className="w-4 h-4 text-emerald-400" /> Fully Automated Payment Confirmation
              </div>
              <p className="text-xs text-[#A39BAD] leading-relaxed">
                No manual admin approval needed. As soon as your payment settles via{' '}
                <strong className="text-white">
                  {order.provider === 'razorpay'
                    ? 'Razorpay Checkout / Webhook'
                    : order.provider === 'cashfree'
                      ? 'Cashfree PG / Webhook'
                      : 'Bank UPI Alert Bridge / Razorpay API'}
                </strong>
                , your API credits &amp; tokens unlock automatically on this page.
              </p>

              <div className="bg-[#050508] border border-[#2A1A4A] p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#7A7185] uppercase text-[10px]">Automated Provider</span>
                  <span className="text-[#C77DFF] font-bold uppercase">{order.provider}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#7A7185] uppercase text-[10px]">Tokens Upon Settlement</span>
                  <span className="text-emerald-400 font-bold">
                    +{order.estimatedCredits ?? (order.costPerHit ? Math.floor(order.amount / order.costPerHit) : Math.floor(order.amount / formulaRate))} API Tokens
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#7A7185] uppercase text-[10px]">Approval Mode</span>
                  <span className="text-emerald-400 font-bold">100% SYSTEM AUTOMATED</span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => loadOrder(order.orderId, true)}
                disabled={verifying}
                className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold uppercase flex items-center justify-center gap-2"
              >
                <RefreshCw className={`w-4 h-4 ${verifying ? 'animate-spin' : ''}`} />
                Sync Gateway Settlement Status Now
              </button>

              <p className="text-[11px] text-[#7A7185]">
                Scan the QR code or click Pay above. As soon as your bank/gateway confirms settlement, your API tokens unlock automatically here and on Telegram.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
