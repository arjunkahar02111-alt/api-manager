import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../services/api';
import { Activity, CheckCircle2, AlertTriangle, XCircle, RefreshCw, Shield, Server, Clock } from 'lucide-react';

export const PublicStatusPage: React.FC = () => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const loadStatus = async () => {
    try {
      const res = await apiRequest('/api/v1/status');
      if (res.success) setData(res.data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadStatus();
    const timer = setInterval(loadStatus, 30000);
    return () => clearInterval(timer);
  }, []);

  const overall = data?.overallStatus || 'operational';
  const statusStyles: Record<string, { label: string; color: string; bg: string }> = {
    operational: {
      label: 'ALL SYSTEMS OPERATIONAL',
      color: 'text-emerald-400',
      bg: 'bg-emerald-500/10 border-emerald-500/40',
    },
    degraded: {
      label: 'PARTIAL SERVICE DEGRADATION',
      color: 'text-amber-400',
      bg: 'bg-amber-500/10 border-amber-500/40',
    },
    maintenance: {
      label: 'SCHEDULED MAINTENANCE ACTIVE',
      color: 'text-[#C77DFF]',
      bg: 'bg-[#A020F0]/10 border-[#A020F0]/40',
    },
  };

  const activeBadge = statusStyles[overall] || statusStyles.operational;

  return (
    <div className="min-h-screen bg-[#050508] text-[#F5F3FA] font-mono p-4 sm:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 border-[#1F1930] pb-4">
          <div className="flex items-center gap-3">
            <Shield className="w-6 h-6 text-[#A020F0]" />
            <div>
              <h1 className="text-xl font-black uppercase tracking-wider">KARVION API STATUS</h1>
              <p className="text-xs text-[#A39BAD]">Live Gateway, Endpoint &amp; Infrastructure Telemetry</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={loadStatus}
              className="px-3 py-1.5 bg-[#100D17] border border-[#2A1A4A] text-xs hover:border-[#A020F0] flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5 text-[#C77DFF]" />
              Refresh
            </button>
            <Link
              to="/login"
              className="px-3 py-1.5 bg-[#A020F0] text-white text-xs font-bold uppercase tracking-wider hover:bg-[#8A18D6]"
            >
              Admin Login
            </Link>
          </div>
        </div>

        <div className={`p-5 border-2 flex items-center justify-between ${activeBadge.bg}`}>
          <div className="flex items-center gap-3">
            {overall === 'operational' ? (
              <CheckCircle2 className="w-6 h-6 text-emerald-400" />
            ) : overall === 'maintenance' ? (
              <AlertTriangle className="w-6 h-6 text-[#C77DFF]" />
            ) : (
              <XCircle className="w-6 h-6 text-amber-400" />
            )}
            <div>
              <div className={`text-sm font-black uppercase tracking-widest ${activeBadge.color}`}>
                {loading ? 'CHECKING PLATFORM TELEMETRY...' : activeBadge.label}
              </div>
              <div className="text-[11px] text-[#A39BAD] mt-0.5">
                Last updated: {data?.timestamp ? new Date(data.timestamp).toLocaleString() : '—'}
              </div>
            </div>
          </div>
          <Activity className="w-5 h-5 text-[#A39BAD]" />
        </div>

        {/* Core Services */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {[
            { name: 'API Gateway Proxy', state: data?.services?.gateway || 'operational' },
            { name: 'Primary Database', state: data?.services?.database || 'operational' },
            { name: 'Redis Rate-Limit Engine', state: data?.services?.cache || 'operational' },
          ].map((svc) => (
            <div key={svc.name} className="bg-[#100D17] border border-[#2A1A4A] p-4 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Server className="w-4 h-4 text-[#C77DFF]" />
                <span className="text-xs font-bold uppercase">{svc.name}</span>
              </div>
              <span
                className={`text-[10px] px-2 py-0.5 border uppercase font-bold ${
                  svc.state === 'operational'
                    ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
                    : 'text-amber-400 border-amber-500/40 bg-amber-500/10'
                }`}
              >
                {svc.state}
              </span>
            </div>
          ))}
        </div>

        {/* API Endpoints */}
        <div className="bg-[#100D17] border-2 border-[#2A1A4A]">
          <div className="px-4 py-3 border-b border-[#2A1A4A] flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider">Published API Endpoints</span>
            <span className="text-[11px] text-[#A39BAD]">{data?.apis?.length || 0} monitored routes</span>
          </div>
          <div className="divide-y divide-[#1F1930]">
            {(data?.apis || []).map((api: any) => (
              <div key={api.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <div className="font-bold text-white">{api.name}</div>
                  <div className="text-[11px] text-[#A39BAD]">
                    {api.gatewayPath} • {api.category} ({api.version})
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  {api.lastLatencyMs !== undefined && (
                    <span className="text-[11px] text-[#A39BAD] flex items-center gap-1">
                      <Clock className="w-3 h-3" /> {api.lastLatencyMs}ms
                    </span>
                  )}
                  <span className="text-[11px] text-emerald-400">{api.uptimePercentage ?? 100}% uptime</span>
                  <span
                    className={`px-2 py-0.5 text-[10px] uppercase border font-bold ${
                      api.status === 'active'
                        ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
                        : 'text-amber-400 border-amber-500/40 bg-amber-500/10'
                    }`}
                  >
                    {api.status}
                  </span>
                </div>
              </div>
            ))}
            {(!data?.apis || data.apis.length === 0) && !loading && (
              <div className="p-6 text-center text-xs text-[#A39BAD]">No active public API routes published.</div>
            )}
          </div>
        </div>

        {/* Incidents & Announcements */}
        {(data?.incidents?.length > 0 || data?.announcements?.length > 0) && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-[#100D17] border border-[#2A1A4A] p-4 space-y-3">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[#C77DFF]">Recent Incidents</h2>
              {(data?.incidents || []).slice(0, 5).map((inc: any) => (
                <div key={inc._id} className="border-t border-[#1F1930] pt-2 text-xs">
                  <div className="flex justify-between">
                    <span className="font-bold">{inc.title}</span>
                    <span className="text-[10px] uppercase text-[#A39BAD]">{inc.status}</span>
                  </div>
                  {inc.summary && <p className="text-[11px] text-[#A39BAD] mt-1">{inc.summary}</p>}
                </div>
              ))}
              {(!data?.incidents || data.incidents.length === 0) && (
                <p className="text-xs text-[#A39BAD]">No recent incidents reported.</p>
              )}
            </div>

            <div className="bg-[#100D17] border border-[#2A1A4A] p-4 space-y-3">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[#C77DFF]">Platform Announcements</h2>
              {(data?.announcements || []).map((ann: any) => (
                <div key={ann._id} className="border-t border-[#1F1930] pt-2 text-xs">
                  <div className="font-bold">{ann.title}</div>
                  <p className="text-[11px] text-[#A39BAD] mt-0.5">{ann.message}</p>
                </div>
              ))}
              {(!data?.announcements || data.announcements.length === 0) && (
                <p className="text-xs text-[#A39BAD]">No active announcements.</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
