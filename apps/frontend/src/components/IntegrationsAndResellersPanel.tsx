import React, { useEffect, useState } from 'react';
import { apiRequest } from '../services/api';
import { Bot, CreditCard, Users, Plus, Trash2, Send, Save, CheckCircle, AlertCircle, Mail, KeyRound, Copy, Zap } from 'lucide-react';

export const IntegrationsAndResellersPanel: React.FC = () => {
  const [integrations, setIntegrations] = useState<any>(null);
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [tgPolling, setTgPolling] = useState(true);
  const [rzpMeUrl, setRzpMeUrl] = useState('https://razorpay.me/@arjunkahar');
  const [rzpKeyId, setRzpKeyId] = useState('');
  const [rzpKeySecret, setRzpKeySecret] = useState('');
  const [rzpWebhookSecret, setRzpWebhookSecret] = useState('');
  const [genericWebhookSecret, setGenericWebhookSecret] = useState('');
  const [upiVpa, setUpiVpa] = useState('');
  const [upiPayeeName, setUpiPayeeName] = useState('Karvion Technologies');
  const [cfAppId, setCfAppId] = useState('');
  const [cfSecretKey, setCfSecretKey] = useState('');
  const [cfEnv, setCfEnv] = useState<'production' | 'sandbox'>('production');
  const [imapEnabled, setImapEnabled] = useState(false);
  const [imapHost, setImapHost] = useState('imap.gmail.com');
  const [imapPort, setImapPort] = useState(993);
  const [imapUser, setImapUser] = useState('');
  const [imapPassword, setImapPassword] = useState('');
  const [generatedWebhookSecret, setGeneratedWebhookSecret] = useState('');
  const [sampleSmsText, setSampleSmsText] = useState('Dear Customer, INR 10.00 credited to your A/c XXXX1234 via UPI Ref No 434099881122 -SBI');
  const [testingImap, setTestingImap] = useState(false);
  const [testingSms, setTestingSms] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [resellers, setResellers] = useState<any[]>([]);
  const [newReseller, setNewReseller] = useState({
    username: '',
    password: '',
    creditBalance: 1000,
    maxCustomers: 50,
    defaultDeveloperTag: 'arjunkahar',
  });

  const loadData = async () => {
    const [intRes, resRes] = await Promise.all([
      apiRequest('/api/v1/admin/system/integrations', {}, 'admin'),
      apiRequest('/api/v1/admin/resellers', {}, 'admin'),
    ]);
    if (intRes.success && intRes.data) {
      setIntegrations(intRes.data);
      setTgChatId(intRes.data.telegram?.adminChatId || '');
      setTgPolling(intRes.data.telegram?.pollingEnabled ?? true);
      setRzpMeUrl(intRes.data.razorpay?.razorpayMeUrl || 'https://razorpay.me/@arjunkahar');
      setUpiVpa(intRes.data.razorpay?.upiVpa || '');
      setUpiPayeeName(intRes.data.razorpay?.upiPayeeName || 'Karvion Technologies');
      setCfEnv(intRes.data.cashfree?.env || 'production');
      if (intRes.data.imapAlert) {
        setImapEnabled(Boolean(intRes.data.imapAlert.enabled));
        setImapHost(intRes.data.imapAlert.host || 'imap.gmail.com');
        setImapPort(Number(intRes.data.imapAlert.port || 993));
        setImapUser(intRes.data.imapAlert.user || '');
      }
    }
    if (resRes.success) {
      setResellers(resRes.data || []);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const saveIntegrations = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/system/integrations',
      {
        method: 'PUT',
        body: JSON.stringify({
          telegram: {
            ...(tgToken ? { botToken: tgToken } : {}),
            ...(tgChatId ? { adminChatId: tgChatId } : {}),
            pollingEnabled: tgPolling,
          },
          razorpay: {
            ...(rzpMeUrl ? { razorpayMeUrl: rzpMeUrl } : {}),
            ...(rzpKeyId ? { keyId: rzpKeyId } : {}),
            ...(rzpKeySecret ? { keySecret: rzpKeySecret } : {}),
            ...(rzpWebhookSecret ? { webhookSecret: rzpWebhookSecret } : {}),
            ...(genericWebhookSecret ? { genericWebhookSecret } : {}),
            upiVpa,
            upiPayeeName,
          },
          cashfree: {
            ...(cfAppId ? { appId: cfAppId } : {}),
            ...(cfSecretKey ? { secretKey: cfSecretKey } : {}),
            env: cfEnv,
          },
          imapAlert: {
            enabled: imapEnabled,
            host: imapHost,
            port: Number(imapPort) || 993,
            user: imapUser,
            ...(imapPassword ? { password: imapPassword } : {}),
          },
        }),
      },
      'admin'
    );
    if (res.success) {
      setStatusMsg({ type: 'success', text: 'Telegram, UPI, Cashfree & Email Alert settings encrypted and saved.' });
      setTgToken('');
      setRzpKeySecret('');
      setImapPassword('');
      loadData();
    } else {
      setStatusMsg({ type: 'error', text: res.error?.message || 'Failed to save integrations' });
    }
  };

  const generateUpiSecret = async () => {
    setStatusMsg(null);
    const res = await apiRequest('/api/v1/admin/system/integrations/upi-alert/generate-secret', { method: 'POST' }, 'admin');
    if (res.success && res.data?.secret) {
      setGeneratedWebhookSecret(res.data.secret);
      setStatusMsg({
        type: 'success',
        text: `Generated & saved UPI Alert Webhook Secret! Copy it below into MacroDroid / SMS Forwarder.`,
      });
      loadData();
    } else {
      setStatusMsg({ type: 'error', text: res.error?.message || 'Failed to generate secret' });
    }
  };

  const testUpiSmsParser = async () => {
    setTestingSms(true);
    setStatusMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/system/integrations/upi-alert/test',
      { method: 'POST', body: JSON.stringify({ rawText: sampleSmsText, record: false }) },
      'admin'
    );
    setTestingSms(false);
    setStatusMsg({
      type: res.success && res.data?.parsed?.amount && res.data?.parsed?.utr ? 'success' : 'error',
      text: res.message || res.error?.message || 'Parser test completed',
    });
  };

  const testImapConnection = async () => {
    setTestingImap(true);
    setStatusMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/system/integrations/imap/test',
      {
        method: 'POST',
        body: JSON.stringify({
          host: imapHost,
          port: Number(imapPort) || 993,
          user: imapUser,
          ...(imapPassword ? { password: imapPassword } : {}),
          syncNow: true,
        }),
      },
      'admin'
    );
    setTestingImap(false);
    setStatusMsg({
      type: res.success ? 'success' : 'error',
      text: res.message || res.error?.message || 'IMAP connection test finished',
    });
    loadData();
  };

  const testTelegram = async () => {
    setStatusMsg(null);
    const res = await apiRequest('/api/v1/admin/system/integrations/telegram/test', { method: 'POST' }, 'admin');
    setStatusMsg({
      type: res.success ? 'success' : 'error',
      text: res.message || res.error?.message || 'Telegram test completed',
    });
  };

  const createReseller = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    const res = await apiRequest(
      '/api/v1/admin/resellers',
      { method: 'POST', body: JSON.stringify(newReseller) },
      'admin'
    );
    if (res.success) {
      setStatusMsg({ type: 'success', text: `Reseller "${newReseller.username}" created.` });
      setNewReseller({ username: '', password: '', creditBalance: 1000, maxCustomers: 50, defaultDeveloperTag: 'arjunkahar' });
      loadData();
    } else {
      setStatusMsg({ type: 'error', text: res.error?.message || 'Failed to create reseller' });
    }
  };

  const addResellerCredits = async (id: string) => {
    const res = await apiRequest(
      `/api/v1/admin/resellers/${id}`,
      { method: 'PATCH', body: JSON.stringify({ addCredits: 500 }) },
      'admin'
    );
    if (res.success) loadData();
  };

  const deleteReseller = async (id: string) => {
    const res = await apiRequest(`/api/v1/admin/resellers/${id}`, { method: 'DELETE' }, 'admin');
    if (res.success) loadData();
  };

  return (
    <div className="space-y-6 font-mono">
      {statusMsg && (
        <div
          className={`p-3 border text-xs flex items-center gap-2 ${
            statusMsg.type === 'success'
              ? 'bg-emerald-950/30 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-950/30 border-rose-500/40 text-rose-300'
          }`}
        >
          {statusMsg.type === 'success' ? <CheckCircle className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* Telegram & Razorpay Integration Vault */}
      <form onSubmit={saveIntegrations} className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F1930] pb-4">
          <div className="flex items-center gap-2.5">
            <Bot className="w-5 h-5 text-[#A020F0]" />
            <div>
              <h2 className="text-sm font-bold text-white uppercase tracking-wider">
                Telegram Bot &amp; Razorpay Payment Integrations
              </h2>
              <p className="text-[11px] text-[#A39BAD]">
                Encrypted at rest in MongoDB (AES-256-GCM) with .env fallback
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={testTelegram}
            className="px-3 py-1.5 bg-[#050508] border border-[#2A1A4A] hover:border-[#A020F0] text-xs text-[#C77DFF] flex items-center gap-1.5"
          >
            <Send className="w-3.5 h-3.5" /> Test Telegram Bot
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-3">
            <div className="text-xs font-bold text-[#C77DFF] uppercase flex items-center gap-1.5">
              <Bot className="w-3.5 h-3.5" /> Telegram Bot ({integrations?.telegram?.configured ? 'Configured' : 'Not Set'})
            </div>
            <input
              type="password"
              placeholder={integrations?.telegram?.botTokenMasked || 'Bot Token (from @BotFather)'}
              value={tgToken}
              onChange={(e) => setTgToken(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
            />
            <input
              type="text"
              placeholder="Admin Telegram Chat ID (e.g. 2137698437)"
              value={tgChatId}
              onChange={(e) => setTgChatId(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
            />
            <label className="flex items-center gap-2 text-xs text-[#A39BAD] cursor-pointer">
              <input type="checkbox" checked={tgPolling} onChange={(e) => setTgPolling(e.target.checked)} />
              <span>Enable Long Polling (handles /health, /stats, /ban, /link, /status automatically)</span>
            </label>
          </div>

          <div className="space-y-3">
            <div className="text-xs font-bold text-[#C77DFF] uppercase flex items-center gap-1.5">
              <CreditCard className="w-3.5 h-3.5" /> Razorpay.me &amp; API Keys ({integrations?.razorpay?.configured ? 'API Live' : 'Razorpay.me Active'})
            </div>
            <input
              type="url"
              placeholder="Razorpay.me Instant URL (https://razorpay.me/@arjunkahar)"
              value={rzpMeUrl}
              onChange={(e) => setRzpMeUrl(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
            />
            <input
              type="text"
              placeholder={integrations?.razorpay?.keyIdMasked || 'Razorpay Key ID (optional until KYC verified)'}
              value={rzpKeyId}
              onChange={(e) => setRzpKeyId(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
            />
            <input
              type="password"
              placeholder={integrations?.razorpay?.hasKeySecret ? 'Key Secret (saved — enter to rotate)' : 'Razorpay Key Secret'}
              value={rzpKeySecret}
              onChange={(e) => setRzpKeySecret(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="password"
                placeholder="Razorpay Webhook Secret"
                value={rzpWebhookSecret}
                onChange={(e) => setRzpWebhookSecret(e.target.value)}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
              />
              <input
                type="password"
                placeholder="Generic / UPI Alert Secret"
                value={genericWebhookSecret}
                onChange={(e) => setGenericWebhookSecret(e.target.value)}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                placeholder="Merchant UPI ID (e.g. arjun@okaxis)"
                value={upiVpa}
                onChange={(e) => setUpiVpa(e.target.value)}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
              />
              <input
                type="text"
                placeholder="UPI Display Name"
                value={upiPayeeName}
                onChange={(e) => setUpiPayeeName(e.target.value)}
                className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white focus:border-[#A020F0] outline-none"
              />
            </div>
            <div className="bg-[#050508] border border-[#2A1A4A] p-3 space-y-2">
              <div className="text-[11px] font-bold text-emerald-400 uppercase">
                Cashfree Payment Gateway ({integrations?.cashfree?.configured ? 'API Live' : 'Optional Alternative'})
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  placeholder={integrations?.cashfree?.appIdMasked || 'Cashfree App ID'}
                  value={cfAppId}
                  onChange={(e) => setCfAppId(e.target.value)}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                />
                <input
                  type="password"
                  placeholder={integrations?.cashfree?.hasSecretKey ? 'Secret Key (saved)' : 'Cashfree Secret Key'}
                  value={cfSecretKey}
                  onChange={(e) => setCfSecretKey(e.target.value)}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                />
                <select
                  value={cfEnv}
                  onChange={(e) => setCfEnv(e.target.value as 'production' | 'sandbox')}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                >
                  <option value="production">Production</option>
                  <option value="sandbox">Sandbox</option>
                </select>
              </div>
            </div>
            <div className="bg-[#050508] border border-emerald-500/40 p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] font-bold text-emerald-400 uppercase flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5" /> No-KYC Email Auto-Reader (Gmail / IMAP)
                </div>
                <label className="flex items-center gap-1.5 text-[11px] text-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={imapEnabled}
                    onChange={(e) => setImapEnabled(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span>Auto-Poll Bank / Razorpay.me Emails</span>
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  placeholder="imap.gmail.com"
                  value={imapHost}
                  onChange={(e) => setImapHost(e.target.value)}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none sm:col-span-2"
                />
                <input
                  type="number"
                  placeholder="993"
                  value={imapPort}
                  onChange={(e) => setImapPort(Number(e.target.value))}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="email"
                  placeholder="Bank / Razorpay alert Gmail address"
                  value={imapUser}
                  onChange={(e) => setImapUser(e.target.value)}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                />
                <input
                  type="password"
                  placeholder={integrations?.imapAlert?.hasPassword ? 'App Password saved (enter to update)' : '16-char Gmail App Password'}
                  value={imapPassword}
                  onChange={(e) => setImapPassword(e.target.value)}
                  className="bg-[#100D17] border border-[#2A1A4A] px-2.5 py-1.5 text-xs text-white focus:border-[#A020F0] outline-none"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#A39BAD]">
                <span>{integrations?.imapAlert?.lastStatus || 'Polls UNSEEN credit emails every 5s automatically'}</span>
                <button
                  type="button"
                  disabled={testingImap}
                  onClick={testImapConnection}
                  className="px-2.5 py-1 bg-emerald-950/60 border border-emerald-500/40 hover:bg-emerald-800/70 text-emerald-200 font-bold uppercase"
                >
                  {testingImap ? 'Testing...' : 'Test Email & Sync Now'}
                </button>
              </div>
            </div>

            <div className="bg-[#050508] border border-[#2A1A4A] p-3 space-y-2 text-[10px] text-[#A39BAD]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[#C77DFF] font-bold uppercase flex items-center gap-1">
                  <Zap className="w-3.5 h-3.5" /> No-KYC Phone SMS / Notification Webhook
                </span>
                <button
                  type="button"
                  onClick={generateUpiSecret}
                  className="px-2 py-1 bg-[#1B1230] border border-[#A020F0]/50 hover:bg-[#A020F0] text-white font-bold uppercase flex items-center gap-1"
                >
                  <KeyRound className="w-3 h-3" /> Generate Webhook Secret
                </button>
              </div>
              <div>POST URL: <code className="text-white">https://api.karviontechnologies.in/api/v1/webhooks/payments/upi-alert</code></div>
              <div>Header: <code className="text-white">x-webhook-secret</code> ({integrations?.upiAlertWebhook?.secretMasked || 'karvion_payment_webhook_secret'})</div>
              {generatedWebhookSecret && (
                <div className="p-2 bg-emerald-950/50 border border-emerald-500/40 text-emerald-200 flex items-center justify-between gap-2">
                  <span>New Secret: <code>{generatedWebhookSecret}</code></span>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText(generatedWebhookSecret)}
                    className="px-2 py-0.5 bg-emerald-800 text-white uppercase flex items-center gap-1"
                  >
                    <Copy className="w-3 h-3" /> Copy
                  </button>
                </div>
              )}
              <div>JSON Body: <code className="text-white">{'{"rawText": "{sms_or_notification_text}"}'}</code></div>
              <div className="flex gap-2 pt-1">
                <input
                  type="text"
                  value={sampleSmsText}
                  onChange={(e) => setSampleSmsText(e.target.value)}
                  className="flex-1 bg-[#100D17] border border-[#2A1A4A] px-2 py-1 text-[10px] text-white"
                />
                <button
                  type="button"
                  disabled={testingSms}
                  onClick={testUpiSmsParser}
                  className="px-2.5 py-1 bg-[#1B1230] border border-[#2A1A4A] hover:border-[#A020F0] text-white font-bold uppercase"
                >
                  {testingSms ? 'Testing...' : 'Test SMS Parser'}
                </button>
              </div>
              <div className="pt-1 border-t border-[#1F1930]">Razorpay Webhook: <code className="text-white">https://api.karviontechnologies.in/api/v1/webhooks/payments/razorpay</code></div>
              <div>Cashfree Webhook: <code className="text-white">https://api.karviontechnologies.in/api/v1/webhooks/payments/cashfree</code></div>
              <div>Public Checkout: <code className="text-emerald-400">https://api.karviontechnologies.in/pay</code></div>
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            className="px-5 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase tracking-wider flex items-center gap-2"
          >
            <Save className="w-4 h-4" /> Save Integration Secrets
          </button>
        </div>
      </form>

      {/* White-Label Resellers Management */}
      <div className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-5">
        <div className="flex items-center gap-2.5 border-b border-[#1F1930] pb-4">
          <Users className="w-5 h-5 text-[#A020F0]" />
          <div>
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              White-Label Reseller Accounts (Scoped RBAC)
            </h2>
            <p className="text-[11px] text-[#A39BAD]">
              Resellers manage only their own clients, inherit custom developer tags, and spend allocated credits
            </p>
          </div>
        </div>

        <form onSubmit={createReseller} className="grid grid-cols-1 sm:grid-cols-6 gap-2">
          <input
            type="text"
            required
            placeholder="Username"
            value={newReseller.username}
            onChange={(e) => setNewReseller({ ...newReseller, username: e.target.value })}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white"
          />
          <input
            type="password"
            required
            placeholder="Password (8+ chars)"
            value={newReseller.password}
            onChange={(e) => setNewReseller({ ...newReseller, password: e.target.value })}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white"
          />
          <input
            type="number"
            placeholder="Credits"
            value={newReseller.creditBalance}
            onChange={(e) => setNewReseller({ ...newReseller, creditBalance: Number(e.target.value) })}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white"
          />
          <input
            type="number"
            placeholder="Max Clients"
            value={newReseller.maxCustomers}
            onChange={(e) => setNewReseller({ ...newReseller, maxCustomers: Number(e.target.value) })}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white"
          />
          <input
            type="text"
            placeholder="Developer Tag"
            value={newReseller.defaultDeveloperTag}
            onChange={(e) => setNewReseller({ ...newReseller, defaultDeveloperTag: e.target.value })}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-xs text-white"
          />
          <button
            type="submit"
            className="bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase px-3 py-2 flex items-center justify-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Add Reseller
          </button>
        </form>

        <div className="divide-y divide-[#1F1930] border border-[#1F1930]">
          {resellers.map((r) => (
            <div key={r._id} className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div>
                <div className="font-bold text-white">{r.username}</div>
                <div className="text-[11px] text-[#A39BAD]">
                  Tag: {r.resellerConfig?.defaultDeveloperTag || 'arjunkahar'} • Clients: {r.customerCount || 0}/{r.resellerConfig?.maxCustomers || 50} • Credits: {r.resellerConfig?.creditBalance ?? 0}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => addResellerCredits(r._id)}
                  className="px-2.5 py-1 bg-emerald-950/30 border border-emerald-500/40 text-emerald-300 text-[11px]"
                >
                  +500 Credits
                </button>
                <button
                  type="button"
                  onClick={() => deleteReseller(r._id)}
                  className="p-1.5 text-rose-400 hover:bg-rose-950/30 border border-rose-500/30"
                  title="Delete Reseller"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
          {resellers.length === 0 && (
            <div className="p-4 text-center text-xs text-[#A39BAD]">No reseller accounts created yet.</div>
          )}
        </div>
      </div>
    </div>
  );
};
