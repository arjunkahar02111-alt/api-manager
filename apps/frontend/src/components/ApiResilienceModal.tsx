import React, { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { apiRequest } from '../services/api';
import { Shield, Plus, Trash2, RotateCcw, Save, Key } from 'lucide-react';

interface ApiResilienceModalProps {
  api: any | null;
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export const ApiResilienceModal: React.FC<ApiResilienceModalProps> = ({
  api,
  isOpen,
  onClose,
  onSaved,
}) => {
  const [pricePerCall, setPricePerCall] = useState(0);
  const [cbEnabled, setCbEnabled] = useState(true);
  const [cbThreshold, setCbThreshold] = useState(5);
  const [cbResetMs, setCbResetMs] = useState(30000);
  const [backupUrl, setBackupUrl] = useState('');
  const [backupPath, setBackupPath] = useState('');
  const [backups, setBackups] = useState<any[]>([]);
  const [poolLabel, setPoolLabel] = useState('');
  const [poolSecret, setPoolSecret] = useState('');
  const [keyPool, setKeyPool] = useState<any[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (api) {
      setPricePerCall(api.pricePerCall ?? 0);
      setCbEnabled(api.circuitBreaker?.enabled !== false);
      setCbThreshold(api.circuitBreaker?.failureThreshold ?? 5);
      setCbResetMs(api.circuitBreaker?.resetTimeoutMs ?? 30000);
      setBackups(api.backupUpstreams || []);
      setKeyPool(api.upstreamKeyPool || []);
      setMsg(null);
    }
  }, [api]);

  if (!api) return null;

  const addBackup = () => {
    if (!backupUrl.trim()) return;
    setBackups([
      ...backups,
      { url: backupUrl.trim(), path: backupPath.trim() || undefined, priority: backups.length + 1, enabled: true },
    ]);
    setBackupUrl('');
    setBackupPath('');
  };

  const saveResilience = async () => {
    setMsg(null);
    const res = await apiRequest(
      `/api/v1/admin/apis/${api._id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          pricePerCall: Number(pricePerCall) || 0,
          backupUpstreams: backups,
          circuitBreaker: {
            enabled: cbEnabled,
            failureThreshold: Number(cbThreshold) || 5,
            resetTimeoutMs: Number(cbResetMs) || 30000,
          },
        }),
      },
      'admin'
    );
    if (res.success) {
      setMsg('Failover, circuit breaker, and pricing saved.');
      onSaved();
    } else {
      setMsg(res.error?.message || 'Save failed');
    }
  };

  const addPoolKey = async () => {
    if (!poolSecret.trim()) return;
    const res = await apiRequest(
      `/api/v1/admin/apis/${api._id}/key-pool`,
      { method: 'POST', body: JSON.stringify({ label: poolLabel || 'Backup Key', credential: poolSecret.trim() }) },
      'admin'
    );
    if (res.success) {
      setKeyPool(res.data?.upstreamKeyPool || []);
      setPoolLabel('');
      setPoolSecret('');
      onSaved();
    }
  };

  const removePoolKey = async (keyId: string) => {
    const res = await apiRequest(`/api/v1/admin/apis/${api._id}/key-pool/${keyId}`, { method: 'DELETE' }, 'admin');
    if (res.success) {
      setKeyPool(res.data?.upstreamKeyPool || []);
      onSaved();
    }
  };

  const resetCircuit = async () => {
    const res = await apiRequest(`/api/v1/admin/apis/${api._id}/reset-circuit`, { method: 'POST' }, 'admin');
    if (res.success) setMsg('Circuit breakers reset to CLOSED.');
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Resilience, Failover & Pricing: ${api.name}`}>
      <div className="space-y-5 font-mono text-xs">
        {msg && <div className="p-2.5 bg-[#100D17] border border-[#A020F0] text-purple-200">{msg}</div>}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[10px] text-[#A39BAD] uppercase mb-1">Price Per Successful Call (Wallet Mode)</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={pricePerCall}
              onChange={(e) => setPricePerCall(Number(e.target.value))}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <div className="flex items-end justify-between gap-2">
            <label className="flex items-center gap-2 text-white cursor-pointer pb-2">
              <input type="checkbox" checked={cbEnabled} onChange={(e) => setCbEnabled(e.target.checked)} />
              <span>Circuit Breaker</span>
            </label>
            <button
              type="button"
              onClick={resetCircuit}
              className="px-3 py-2 bg-[#100D17] border border-[#2A1A4A] hover:border-[#A020F0] text-[#C77DFF] flex items-center gap-1"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Reset Circuit
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[10px] text-[#A39BAD] uppercase mb-1">Failure Threshold</label>
            <input
              type="number"
              min="1"
              value={cbThreshold}
              onChange={(e) => setCbThreshold(Number(e.target.value))}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[10px] text-[#A39BAD] uppercase mb-1">Reset Timeout (ms)</label>
            <input
              type="number"
              min="5000"
              step="1000"
              value={cbResetMs}
              onChange={(e) => setCbResetMs(Number(e.target.value))}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
        </div>

        {/* Backup Upstreams */}
        <div className="border-t border-[#1F1930] pt-4 space-y-2">
          <div className="font-bold text-white uppercase flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5 text-[#A020F0]" /> Backup Failover Upstreams
          </div>
          <div className="flex gap-2">
            <input
              type="url"
              placeholder="https://backup-provider.com"
              value={backupUrl}
              onChange={(e) => setBackupUrl(e.target.value)}
              className="flex-1 bg-[#050508] border border-[#2A1A4A] px-3 py-1.5 text-white"
            />
            <input
              type="text"
              placeholder="/path (optional)"
              value={backupPath}
              onChange={(e) => setBackupPath(e.target.value)}
              className="w-36 bg-[#050508] border border-[#2A1A4A] px-3 py-1.5 text-white"
            />
            <button type="button" onClick={addBackup} className="px-3 py-1.5 bg-[#A020F0] text-white font-bold">
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
          {backups.map((b, i) => (
            <div key={i} className="flex items-center justify-between bg-[#050508] border border-[#1F1930] px-3 py-1.5">
              <span className="truncate">{b.url}{b.path || ''}</span>
              <button
                type="button"
                onClick={() => setBackups(backups.filter((_, idx) => idx !== i))}
                className="text-rose-400"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>

        {/* Upstream Key Pool */}
        <div className="border-t border-[#1F1930] pt-4 space-y-2">
          <div className="font-bold text-white uppercase flex items-center gap-1.5">
            <Key className="w-3.5 h-3.5 text-[#C77DFF]" /> Upstream Key Pool (Auto-Rotation)
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Label"
              value={poolLabel}
              onChange={(e) => setPoolLabel(e.target.value)}
              className="w-32 bg-[#050508] border border-[#2A1A4A] px-3 py-1.5 text-white"
            />
            <input
              type="password"
              placeholder="Provider Secret / Token"
              value={poolSecret}
              onChange={(e) => setPoolSecret(e.target.value)}
              className="flex-1 bg-[#050508] border border-[#2A1A4A] px-3 py-1.5 text-white"
            />
            <button type="button" onClick={addPoolKey} className="px-3 py-1.5 bg-[#A020F0] text-white font-bold">
              Add Key
            </button>
          </div>
          {keyPool.map((k: any) => (
            <div key={k.id} className="flex items-center justify-between bg-[#050508] border border-[#1F1930] px-3 py-1.5">
              <span>{k.label} ({k.credentialPrefix})</span>
              <button type="button" onClick={() => removePoolKey(k.id)} className="text-rose-400">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>

        <div className="flex justify-end pt-3 border-t border-[#1F1930]">
          <button
            type="button"
            onClick={saveResilience}
            className="px-5 py-2 bg-[#A020F0] hover:bg-[#7B2FFF] text-white font-bold uppercase flex items-center gap-1.5"
          >
            <Save className="w-4 h-4" /> Save Configuration
          </button>
        </div>
      </div>
    </Modal>
  );
};
