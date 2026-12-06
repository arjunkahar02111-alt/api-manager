import zlib from 'node:zlib';
import { request } from 'undici';
import { decryptSecret, redactSensitiveData } from '@arjun/shared';
import type { ApiValidationReport, ProviderAuthConfig, ParameterMapping } from '@arjun/types';

export interface ValidationTestOptions {
  name: string;
  upstreamBaseUrl: string;
  upstreamPath: string;
  method: string;
  authConfig?: ProviderAuthConfig;
  parameterMappings?: ParameterMapping[];
  requestBodyType?: string;
  sampleBody?: any;
  sampleQueryParams?: Record<string, any>;
  samplePathParams?: Record<string, any>;
  sampleHeaders?: Record<string, string>;
  timeoutMs?: number;
}

function decompressResponse(buffer: Buffer, encoding?: string | string[]): Buffer {
  if (!buffer || buffer.length === 0) return buffer;
  const enc = Array.isArray(encoding) ? encoding.join(' ').toLowerCase() : String(encoding || '').toLowerCase();
  try {
    if (enc.includes('br') || enc.includes('brotli')) return zlib.brotliDecompressSync(buffer);
    if (enc.includes('gzip') || (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b)) {
      return zlib.gunzipSync(buffer);
    }
    if (enc.includes('deflate') || (buffer.length >= 2 && buffer[0] === 0x78)) {
      return zlib.inflateSync(buffer);
    }
  } catch {
    // Fall back to raw buffer if decompression fails
  }
  return buffer;
}

function extractResponseSchema(parsed: unknown): { field: string; type: string }[] {
  const sampleObj = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!sampleObj || typeof sampleObj !== 'object') return [];
  return Object.entries(sampleObj as Record<string, unknown>)
    .slice(0, 25)
    .map(([field, val]) => ({
      field,
      type: Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val,
    }));
}

export class ApiValidationRunner {
  static async runValidation(opts: ValidationTestOptions): Promise<ApiValidationReport> {
    const start = Date.now();
    const tests: ApiValidationReport['tests'] = [];
    let overallStatus: ApiValidationReport['status'] = 'PASS';
    let statusCode: number | undefined;
    let targetUrl = '';
    let sampleResponseSnippet: string | undefined;
    let sampleResponseFull: string | undefined;
    let responseContentType: string | undefined;
    let responseSizeBytes: number | undefined;
    let responseHeaders: Record<string, string> | undefined;
    let detectedSchema: { field: string; type: string }[] | undefined;
    let diagnosisSummary = '';
    const method = (opts.method || 'GET').toUpperCase();

    // 1. Substitute path parameters and validate URL structure
    let urlObj: URL;
    try {
      const cleanBase = opts.upstreamBaseUrl.replace(/\/$/, '');
      let cleanPath = opts.upstreamPath || '';
      if (!cleanPath.startsWith('/') && cleanPath) cleanPath = `/${cleanPath}`;

      const pathValues: Record<string, any> = {
        ...(opts.sampleQueryParams || {}),
        ...(opts.samplePathParams || {}),
      };
      for (const m of opts.parameterMappings || []) {
        if (m.providerIn === 'path' || m.clientIn === 'path') {
          const val = pathValues[m.clientName] ?? pathValues[m.providerName] ?? m.staticValue ?? m.defaultValue;
          if (val !== undefined && val !== null) {
            pathValues[m.providerName] = val;
          }
        }
      }
      cleanPath = cleanPath.replace(/\{([^}]+)\}|:([a-zA-Z0-9_]+)/g, (full, braceName, colonName) => {
        const key = braceName || colonName;
        const val = pathValues[key];
        return val !== undefined && val !== null && String(val).trim() !== '' ? encodeURIComponent(String(val)) : full;
      });

      targetUrl = `${cleanBase}${cleanPath}`;
      urlObj = new URL(targetUrl);

      if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
        tests.push({
          name: 'Protocol & DNS Format',
          status: 'FAIL',
          message: `Unsupported protocol: ${urlObj.protocol}. Only http and https are permitted.`,
        });
        return {
          status: 'FAIL',
          checkedAt: new Date().toISOString(),
          durationMs: Date.now() - start,
          method,
          diagnosisSummary: `Unsupported protocol ${urlObj.protocol}.`,
          tests,
        };
      }

      tests.push({
        name: 'Protocol & DNS Format',
        status: 'PASS',
        message: `Target URL protocol (${urlObj.protocol}) and host (${urlObj.hostname}) are valid.`,
      });
    } catch (err: any) {
      tests.push({
        name: 'Protocol & DNS Format',
        status: 'FAIL',
        message: `Invalid URL format: ${err.message}`,
      });
      return {
        status: 'FAIL',
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - start,
        method,
        diagnosisSummary: `Invalid URL format: ${err.message}`,
        tests,
      };
    }

    // 2. SSRF & Security Boundary Check
    const hostname = urlObj.hostname.toLowerCase();
    const isPrivate =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('169.254.') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local');

    if (isPrivate) {
      tests.push({
        name: 'SSRF & Boundary Protection',
        status: 'FAIL',
        message: `Destination host '${hostname}' points to a private, loopback, or metadata network. Access blocked.`,
      });
      return {
        status: 'BLOCKED',
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - start,
        tests,
        method,
        targetUrl,
        diagnosisSummary: `Blocked private/loopback upstream destination '${hostname}'.`,
      };
    }

    tests.push({
      name: 'SSRF & Boundary Protection',
      status: 'PASS',
      message: `Host '${hostname}' verified as public routable network destination.`,
    });

    // 3. Credential Resolution
    let rawSecret: string | undefined = undefined;
    if (opts.authConfig?.encryptedCredential) {
      try {
        rawSecret = decryptSecret(opts.authConfig.encryptedCredential);
        tests.push({
          name: 'Credential Vault Decryption',
          status: 'PASS',
          message: 'Provider credentials decrypted cleanly from AES-256 vault.',
        });
      } catch (err: any) {
        tests.push({
          name: 'Credential Vault Decryption',
          status: 'WARNING',
          message: `Could not decrypt credential: ${err.message}`,
        });
      }
    } else if (opts.authConfig?.type && opts.authConfig.type !== 'none') {
      tests.push({
        name: 'Credential Vault Decryption',
        status: 'WARNING',
        message: 'Auth configured without a credential value.',
      });
    }

    // 4. Parameter Mapping, Auth & Body Construction
    const forwardedHeaders: Record<string, string> = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KarvionApiValidator/2.0',
      accept: 'application/json, text/plain, */*',
      'accept-encoding': 'gzip, deflate, br',
    };

    if (opts.sampleHeaders) {
      for (const [k, v] of Object.entries(opts.sampleHeaders)) {
        const lower = k.toLowerCase();
        if (lower !== 'host' && lower !== 'content-length' && lower !== 'accept-encoding') {
          forwardedHeaders[lower] = String(v);
        }
      }
    }

    if (opts.sampleQueryParams) {
      for (const [k, v] of Object.entries(opts.sampleQueryParams)) {
        if (v !== undefined && v !== null) {
          urlObj.searchParams.set(k, String(v));
        }
      }
    }

    if (opts.authConfig && opts.authConfig.type !== 'none' && rawSecret) {
      const { type, paramName } = opts.authConfig;
      if (type === 'api_key_query') {
        urlObj.searchParams.set(paramName || 'key', rawSecret);
      } else if (type === 'api_key_header') {
        forwardedHeaders[(paramName || 'x-api-key').toLowerCase()] = rawSecret;
      } else if (type === 'bearer_token') {
        forwardedHeaders['authorization'] = rawSecret.startsWith('Bearer ') ? rawSecret : `Bearer ${rawSecret}`;
      } else if (type === 'basic_auth') {
        forwardedHeaders['authorization'] = rawSecret.startsWith('Basic ')
          ? rawSecret
          : `Basic ${Buffer.from(rawSecret).toString('base64')}`;
      } else if (type === 'custom_header' && paramName) {
        forwardedHeaders[paramName.toLowerCase()] = rawSecret;
      }
    }

    if (opts.parameterMappings) {
      for (const m of opts.parameterMappings) {
        if (m.isProviderCredential && rawSecret) {
          if (m.providerIn === 'query') urlObj.searchParams.set(m.providerName, rawSecret);
          if (m.providerIn === 'header') forwardedHeaders[m.providerName.toLowerCase()] = rawSecret;
        } else if (m.isStatic && m.staticValue !== undefined) {
          if (m.providerIn === 'query') urlObj.searchParams.set(m.providerName, String(m.staticValue));
          if (m.providerIn === 'header') forwardedHeaders[m.providerName.toLowerCase()] = String(m.staticValue);
        } else if (m.defaultValue !== undefined && !urlObj.searchParams.has(m.providerName)) {
          if (m.providerIn === 'query') urlObj.searchParams.set(m.providerName, String(m.defaultValue));
          if (m.providerIn === 'header') forwardedHeaders[m.providerName.toLowerCase()] = String(m.defaultValue);
        }
      }
    }

    let requestBody: any = undefined;
    const bodyType = (opts.requestBodyType || 'none').toLowerCase();
    if (method !== 'GET' && method !== 'HEAD' && opts.sampleBody !== undefined && opts.sampleBody !== null && opts.sampleBody !== '') {
      if (bodyType === 'form-urlencoded') {
        if (typeof opts.sampleBody === 'object' && !Array.isArray(opts.sampleBody)) {
          const sp = new URLSearchParams();
          for (const [k, v] of Object.entries(opts.sampleBody)) {
            if (v !== undefined && v !== null) sp.append(k, String(v));
          }
          requestBody = sp.toString();
        } else {
          requestBody = String(opts.sampleBody);
        }
        forwardedHeaders['content-type'] = 'application/x-www-form-urlencoded';
      } else if (bodyType === 'multipart') {
        const boundary = `----KarvionForm${Date.now()}`;
        const parts: string[] = [];
        const entries =
          typeof opts.sampleBody === 'object' && !Array.isArray(opts.sampleBody)
            ? Object.entries(opts.sampleBody)
            : [['payload', String(opts.sampleBody)]];
        for (const [k, v] of entries) {
          parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v ?? '')}\r\n`);
        }
        parts.push(`--${boundary}--\r\n`);
        requestBody = parts.join('');
        forwardedHeaders['content-type'] = `multipart/form-data; boundary=${boundary}`;
      } else if (bodyType === 'xml') {
        requestBody = typeof opts.sampleBody === 'string' ? opts.sampleBody : String(opts.sampleBody);
        forwardedHeaders['content-type'] = forwardedHeaders['content-type'] || 'application/xml';
      } else if (bodyType === 'text' || bodyType === 'raw') {
        requestBody = typeof opts.sampleBody === 'string' ? opts.sampleBody : JSON.stringify(opts.sampleBody);
        forwardedHeaders['content-type'] = forwardedHeaders['content-type'] || 'text/plain';
      } else {
        requestBody = typeof opts.sampleBody === 'string' ? opts.sampleBody : JSON.stringify(opts.sampleBody);
        forwardedHeaders['content-type'] = forwardedHeaders['content-type'] || 'application/json';
      }
    }

    tests.push({
      name: 'Parameter & Credential Injection',
      status: 'PASS',
      message: `Prepared ${method} request with query/path/header/body (${bodyType}) mappings.`,
    });

    // 5. Connectivity & Live Response Check
    targetUrl = urlObj.toString();
    const timeoutMs = opts.timeoutMs || 15000;
    const abortCtrl = new AbortController();
    const timer = setTimeout(() => abortCtrl.abort(), timeoutMs);

    try {
      const res = await request(targetUrl, {
        method: method as any,
        headers: forwardedHeaders,
        body: requestBody,
        signal: abortCtrl.signal,
      });

      clearTimeout(timer);
      statusCode = res.statusCode;

      const safeHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(res.headers)) {
        if (hv !== undefined) safeHeaders[hk] = Array.isArray(hv) ? hv.join(', ') : String(hv);
      }
      responseHeaders = safeHeaders;
      responseContentType = safeHeaders['content-type'] || 'unknown';

      const chunks: Buffer[] = [];
      for await (const chunk of res.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBuffer = Buffer.concat(chunks);
      const decompressed = decompressResponse(rawBuffer, res.headers['content-encoding']);
      responseSizeBytes = decompressed.length;
      const rawBody = decompressed.toString('utf-8');

      // Parse Response
      let parsedJson: unknown = undefined;
      try {
        parsedJson = JSON.parse(rawBody);
        detectedSchema = extractResponseSchema(parsedJson);
        const formatted = JSON.stringify(redactSensitiveData(parsedJson), null, 2);
        sampleResponseFull = formatted.substring(0, 6000);
        sampleResponseSnippet = formatted.substring(0, 1000);
        tests.push({
          name: 'Response Payload Parsing',
          status: 'PASS',
          message: `Parsed JSON response (${decompressed.length} bytes, ${detectedSchema.length} top-level fields).`,
        });
      } catch {
        sampleResponseFull = rawBody.substring(0, 6000);
        sampleResponseSnippet = rawBody.substring(0, 1000);
        tests.push({
          name: 'Response Payload Parsing',
          status: 'PASS',
          message: `Received ${responseContentType} payload (${decompressed.length} bytes).`,
        });
      }

      // Evaluate Upstream HTTP Status strictly: 2xx/3xx = PASS, 4xx/5xx = FAIL
      if (statusCode >= 200 && statusCode < 400) {
        tests.push({
          name: 'Upstream HTTP Status',
          status: 'PASS',
          message: `Live API responded with HTTP ${statusCode} in ${Date.now() - start}ms.`,
        });
        diagnosisSummary = `Live API healthy (HTTP ${statusCode}, ${decompressed.length} bytes${detectedSchema ? `, ${detectedSchema.length} JSON fields` : ''}). Ready to create & publish.`;
      } else if (statusCode === 401 || statusCode === 403) {
        tests.push({
          name: 'Upstream HTTP Status',
          status: 'FAIL',
          message: `Upstream rejected authentication (HTTP ${statusCode}). Provide valid API Key / Bearer Token in Auth Config.`,
        });
        overallStatus = 'FAIL';
        diagnosisSummary = `Authentication failed (HTTP ${statusCode}). Check provider API key, token, or required headers.`;
      } else if (statusCode >= 400 && statusCode < 500) {
        tests.push({
          name: 'Upstream HTTP Status',
          status: 'FAIL',
          message: `Upstream returned HTTP ${statusCode}. Verify required query/body/path parameters or HTTP method (${method}).`,
        });
        overallStatus = 'FAIL';
        diagnosisSummary = `Upstream rejected request (HTTP ${statusCode}). Adjust parameters, request body, or method and re-test.`;
      } else {
        tests.push({
          name: 'Upstream HTTP Status',
          status: 'FAIL',
          message: `Upstream server error HTTP ${statusCode}.`,
        });
        overallStatus = 'FAIL';
        diagnosisSummary = `Upstream server returned error HTTP ${statusCode}.`;
      }

      // Credential Redaction Check
      if (rawSecret && rawSecret.length > 5 && rawBody.includes(rawSecret)) {
        tests.push({
          name: 'Secret Leakage Prevention',
          status: 'FAIL',
          message: 'Provider response echoed raw secret key in response body! Verify upstream configuration.',
        });
        overallStatus = 'FAIL';
        diagnosisSummary = 'Upstream response echoed raw secret credential.';
      } else {
        tests.push({
          name: 'Secret Leakage Prevention',
          status: 'PASS',
          message: 'Verified provider secret was not reflected in client response.',
        });
      }
    } catch (err: any) {
      clearTimeout(timer);
      tests.push({
        name: 'Upstream HTTP Status',
        status: 'FAIL',
        message: `Failed to connect to upstream destination: ${err.message}`,
      });
      overallStatus = 'FAIL';
      diagnosisSummary = `Connection failed: ${err.message}`;
    }

    return {
      status: overallStatus,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      tests,
      statusCode,
      method,
      targetUrl,
      responseContentType,
      responseSizeBytes,
      responseHeaders,
      detectedSchema,
      diagnosisSummary,
      sampleResponseSnippet,
      sampleResponseFull,
    };
  }
}
