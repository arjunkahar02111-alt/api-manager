import React, { useEffect, useState } from 'react';
import { apiRequest } from '../services/api';
import { Wand2, Save, CheckCircle, AlertCircle } from 'lucide-react';

function previewTransform(payload: any, config: any) {
  if (!config?.enabled || !payload || typeof payload !== 'object') return payload;
  const clone = JSON.parse(JSON.stringify(payload));
  const resolveParent = (obj: any, path: string) => {
    const parts = path.split('.').filter(Boolean);
    if (!parts.length || !obj || typeof obj !== 'object') return null;
    let curr = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      curr = curr?.[parts[i]];
      if (!curr || typeof curr !== 'object') return null;
    }
    return { parent: curr, key: parts[parts.length - 1] };
  };
  for (const path of config.stripFields || []) {
    const t = resolveParent(clone, path);
    if (t) delete t.parent[t.key];
  }
  if (config.renameFields) {
    for (const [oldPath, newKey] of Object.entries(config.renameFields) as [string, string][]) {
      const t = resolveParent(clone, oldPath);
      if (t && newKey && Object.prototype.hasOwnProperty.call(t.parent, t.key)) {
        t.parent[newKey] = t.parent[t.key];
        if (t.key !== newKey) delete t.parent[t.key];
      }
    }
  }
  for (const rule of config.maskFields || []) {
    const t = rule?.path ? resolveParent(clone, rule.path) : null;
    if (t && t.parent[t.key] !== undefined && t.parent[t.key] !== null) {
      const vis = rule.visibleChars ?? 4;
      const str = String(t.parent[t.key]);
      t.parent[t.key] = str.length <= vis ? '*'.repeat(Math.max(4, str.length)) : `${'*'.repeat(Math.max(4, str.length - vis))}${str.slice(-vis)}`;
    }
  }
  if (config.injectFields && typeof config.injectFields === 'object' && !Array.isArray(clone)) {
    Object.assign(clone, config.injectFields);
  }
  return clone;
}

export const ResponseTransformerPanel: React.FC = () => {
  const [apis, setApis] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [stripFieldsText, setStripFieldsText] = useState('data.internal_vendor_id');
  const [renameFieldsText, setRenameFieldsText] = useState('{"data.rc_number":"vehicle_no"}');
  const [maskFieldsText, setMaskFieldsText] = useState('[{"path":"data.mobile","visibleChars":4}]');
  const [injectFieldsText, setInjectFieldsText] = useState('{"provider":"KARVION"}');
  const [sampleInput, setSampleInput] = useState(
    JSON.stringify(
      {
        success: true,
        data: {
          rc_number: 'DL01AB1234',
          mobile: '9876543210',
          internal_vendor_id: 'secret_991',
        },
      },
      null,
      2
    )
  );
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    apiRequest('/api/v1/admin/apis', {}, 'admin').then((res) => {
      if (res.success && Array.isArray(res.data)) {
        setApis(res.data);
        if (res.data[0]) {
          selectApi(res.data[0]);
        }
      }
    });
  }, []);

  const selectApi = (api: any) => {
    setSelectedId(api._id);
    const rt = api.responseTransform || {};
    setEnabled(Boolean(rt.enabled));
    setStripFieldsText((rt.stripFields || []).join(', '));
    setRenameFieldsText(JSON.stringify(rt.renameFields || {}, null, 2));
    setMaskFieldsText(JSON.stringify(rt.maskFields || [], null, 2));
    setInjectFieldsText(JSON.stringify(rt.injectFields || {}, null, 2));
  };

  const buildConfig = () => {
    const parseSafe = (str: string, fallback: any) => {
      try {
        return JSON.parse(str);
      } catch {
        return fallback;
      }
    };
    return {
      enabled,
      stripFields: stripFieldsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      renameFields: parseSafe(renameFieldsText, {}),
      maskFields: parseSafe(maskFieldsText, []),
      injectFields: parseSafe(injectFieldsText, {}),
    };
  };

  const getPreview = () => {
    try {
      const parsed = JSON.parse(sampleInput);
      const out = previewTransform(parsed, buildConfig());
      return JSON.stringify(out, null, 2);
    } catch {
      return '// Invalid JSON sample input';
    }
  };

  const saveTransform = async () => {
    if (!selectedId) return;
    setMsg(null);
    const res = await apiRequest(
      `/api/v1/admin/apis/${selectedId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ responseTransform: buildConfig() }),
      },
      'admin'
    );
    setMsg({
      type: res.success ? 'success' : 'error',
      text: res.success ? 'Response transform rules saved and gateway cache purged.' : res.error?.message || 'Save failed',
    });
  };

  return (
    <div className="bg-[#100D17] border-2 border-[#2A1A4A] p-6 space-y-5 font-mono">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2A1A4A] pb-4">
        <div className="flex items-center gap-2.5">
          <Wand2 className="w-5 h-5 text-[#A020F0]" />
          <div>
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              Per-API Visual Response Field Transformer
            </h2>
            <p className="text-[11px] text-[#A39BAD]">
              Strip, rename, mask, or inject JSON fields live on Gateway responses without modifying upstream code
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <select
            value={selectedId}
            onChange={(e) => {
              const found = apis.find((a) => a._id === e.target.value);
              if (found) selectApi(found);
            }}
            className="bg-[#050508] border border-[#2A1A4A] px-3 py-1.5 text-xs text-white"
          >
            {apis.map((a) => (
              <option key={a._id} value={a._id}>
                {a.name} ({a.gatewayPath})
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={saveTransform}
            className="px-4 py-1.5 bg-[#A020F0] hover:bg-[#7B2FFF] text-white text-xs font-bold uppercase flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" /> Save Rules
          </button>
        </div>
      </div>

      {msg && (
        <div
          className={`p-2.5 border text-xs flex items-center gap-2 ${
            msg.type === 'success'
              ? 'bg-emerald-950/30 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-950/30 border-rose-500/40 text-rose-300'
          }`}
        >
          {msg.type === 'success' ? <CheckCircle className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
          <span>{msg.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="space-y-3 text-xs">
          <label className="flex items-center gap-2 text-white font-bold cursor-pointer">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span>Enable Response Field Transformation for Selected API</span>
          </label>
          <div>
            <label className="block text-[11px] text-[#A39BAD] uppercase mb-1">Strip Dot-Paths (comma-separated)</label>
            <input
              type="text"
              value={stripFieldsText}
              onChange={(e) => setStripFieldsText(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#A39BAD] uppercase mb-1">Rename Map (JSON: oldPath → newKey)</label>
            <textarea
              rows={2}
              value={renameFieldsText}
              onChange={(e) => setRenameFieldsText(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#A39BAD] uppercase mb-1">Mask Rules (JSON array)</label>
            <textarea
              rows={2}
              value={maskFieldsText}
              onChange={(e) => setMaskFieldsText(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#A39BAD] uppercase mb-1">Inject Fields (JSON object)</label>
            <textarea
              rows={2}
              value={injectFieldsText}
              onChange={(e) => setInjectFieldsText(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] px-3 py-2 text-white"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 text-xs">
          <div>
            <label className="block text-[11px] text-[#A39BAD] uppercase mb-1">Sample Upstream JSON</label>
            <textarea
              rows={5}
              value={sampleInput}
              onChange={(e) => setSampleInput(e.target.value)}
              className="w-full bg-[#050508] border border-[#2A1A4A] p-3 text-gray-300"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#C77DFF] uppercase mb-1">Transformed Client Output Preview</label>
            <pre className="bg-[#050508] border border-[#2A1A4A] p-3 text-emerald-300 overflow-x-auto max-h-48">
              {getPreview()}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
};
