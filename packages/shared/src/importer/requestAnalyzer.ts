import { parseCurlCommand, ParsedCurl } from './curlParser.js';
import { parseOpenApiSpec } from './openApiParser.js';
import { parsePostmanCollection } from './postmanParser.js';
import type {
  ParameterDefinition,
  ParameterMapping,
  ProviderAuthConfig,
  ParameterLocation,
  ParameterDataType,
} from '@arjun/types';

// Standard query and search parameter synonyms across all API formats
const SEARCH_SYNONYMS = [
  'term',
  'query',
  'q',
  'search',
  'v_num',
  'vnum',
  'veh_no',
  'vno',
  'vehicle_number',
  'vehicle',
  'rc',
  'rc_number',
  'rc_num',
  'rcnum',
  'rcno',
  'number',
  'num',
  'id',
  'input',
  'keyword',
  'text',
  'license',
  'reg_no',
  'regno',
  'reg_num',
  'registration_number',
  'challan_no',
  'challan',
  'challan_number',
  'dl_no',
  'dl',
  'dlno',
  'driving_license',
  'pan_no',
  'pan',
  'panno',
  'aadhaar',
  'aadhar',
  'aadhaar_no',
  'uid',
  'epic',
  'voter_id',
  'voter',
  'mobile',
  'phone',
  'phone_number',
  'fastag',
  'car_number',
  'car_no',
  'vehicleno',
  'vehicle_num',
  'target',
  'data',
  'value',
  'val',
];

export interface AnalyzedApiResult {
  name: string;
  slug: string;
  gatewayPath: string;
  method: string;
  upstreamBaseUrl: string;
  upstreamPath: string;
  requestBodyType: 'none' | 'json' | 'form-urlencoded' | 'multipart' | 'text' | 'xml' | 'raw' | 'binary' | 'graphql';
  parameterDefinitions: ParameterDefinition[];
  parameterMappings: ParameterMapping[];
  authConfig: ProviderAuthConfig;
  sampleQueryParams?: Record<string, any>;
  sampleHeaders?: Record<string, string>;
  sampleBody?: any;
  cachePolicy: {
    enabled: boolean;
    ttlSeconds: number;
    cacheMethods: string[];
    respectUpstreamCacheControl: boolean;
  };
  responseEnvelope: 'preserve' | 'wrap' | 'header_only';
}

function detectDataType(value: any): ParameterDataType {
  if (value === null || value === undefined) return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  
  // Check if string can be parsed as number or boolean without losing falsy 0/false
  const str = String(value).trim();
  if (str === 'true' || str === 'false') return 'boolean';
  if (/^-?\d+(\.\d+)?$/.test(str) && !isNaN(Number(str))) return 'number';
  
  return 'string';
}

function isLikelySecretKey(paramName: string): boolean {
  const lower = paramName.toLowerCase().replace(/[-_]/g, '');
  return (
    lower === 'k' ||
    lower === 'key' ||
    lower === 'apikey' ||
    lower === 'xapikey' ||
    lower === 'token' ||
    lower === 'secret' ||
    lower === 'auth' ||
    lower === 'accesstoken' ||
    lower === 'authtoken' ||
    lower === 'xauthtoken' ||
    lower === 'clientsecret' ||
    lower === 'appkey' ||
    lower === 'rapidapikey' ||
    lower.includes('key') ||
    lower.includes('secret') ||
    lower.includes('token') ||
    lower.includes('auth')
  );
}

function generateSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'api-service';
}

export class UniversalRequestAnalyzer {
  static analyze(
    rawInput: string,
    inputType: 'curl' | 'openapi' | 'postman' | 'url' | 'auto' = 'auto',
    sampleRequest?: Record<string, any>
  ): AnalyzedApiResult {
    const trimmed = rawInput.trim();

    // 1. Determine input format if auto
    let effectiveType = inputType;
    if (effectiveType === 'auto') {
      if (trimmed.toLowerCase().startsWith('curl ') || trimmed.includes(' -H ') || trimmed.includes(' -X ')) {
        effectiveType = 'curl';
      } else if (trimmed.startsWith('{') && (trimmed.includes('"openapi"') || trimmed.includes('"swagger"'))) {
        effectiveType = 'openapi';
      } else if (trimmed.startsWith('{') && trimmed.includes('"info"') && trimmed.includes('"schema"')) {
        effectiveType = 'postman';
      } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        effectiveType = 'url';
      } else {
        effectiveType = 'curl';
      }
    }

    if (effectiveType === 'openapi') {
      return this.analyzeOpenApi(trimmed);
    }

    if (effectiveType === 'postman') {
      return this.analyzePostman(trimmed);
    }

    // Default to cURL / URL analyzer
    const curlData = effectiveType === 'url' ? parseCurlCommand(`curl "${trimmed}"`) : parseCurlCommand(trimmed);

    return this.analyzeParsedCurl(curlData, sampleRequest);
  }

  private static analyzeParsedCurl(curl: ParsedCurl, extraSample?: Record<string, any>): AnalyzedApiResult {
    const upstreamBaseUrl = curl.origin;
    let upstreamPath = curl.pathname;

    const hostParts = new URL(curl.url).hostname.replace(/^www\./, '').split('.');
    const baseDomain = hostParts[0] === 'api' && hostParts[1] ? hostParts[1] : hostParts[0] || 'service';
    const pathLast = curl.pathname.split('/').filter(Boolean).pop() || 'endpoint';
    const name = `${baseDomain.charAt(0).toUpperCase() + baseDomain.slice(1)} ${pathLast.charAt(0).toUpperCase() + pathLast.slice(1)}`;
    const slug = generateSlug(`${baseDomain}-${pathLast}`);
    const gatewayPath = `/${slug}`;

    const parameterDefinitions: ParameterDefinition[] = [];
    const parameterMappings: ParameterMapping[] = [];
    let detectedAuthConfig: ProviderAuthConfig = { type: 'none' };

    // Analyze Path Parameters ({id} or :id placeholders)
    const pathMatches = Array.from(upstreamPath.matchAll(/\{([^}]+)\}|:([a-zA-Z0-9_]+)/g));
    for (const m of pathMatches) {
      const pName = (m[1] || m[2] || '').trim();
      if (pName && !parameterDefinitions.some((p) => p.name === pName && p.in === 'path')) {
        parameterDefinitions.push({
          name: pName,
          in: 'path',
          type: 'string',
          required: true,
          description: `Path parameter: ${pName}`,
        });
        parameterMappings.push({
          clientName: pName,
          clientIn: 'path',
          providerName: pName,
          providerIn: 'path',
          isStatic: false,
          required: true,
        });
      }
    }

    // Analyze Query Parameters
    const sampleQueryParams: Record<string, any> = { ...curl.queryParams };
    if (extraSample?.queryParams) {
      Object.assign(sampleQueryParams, extraSample.queryParams);
    }

    for (const [key, val] of Object.entries(sampleQueryParams)) {
      const isSecret = isLikelySecretKey(key);

      if (isSecret && detectedAuthConfig.type === 'none') {
        // Mark as provider secret key to be injected server-side
        detectedAuthConfig = {
          type: 'api_key_query',
          paramName: key,
          credentialPrefix: typeof val === 'string' && val.length > 8 ? `${val.substring(0, 4)}...${val.slice(-4)}` : '••••••••',
        };

        parameterMappings.push({
          clientName: key,
          clientIn: 'query',
          providerName: key,
          providerIn: 'query',
          isStatic: true,
          staticValue: val,
          isProviderCredential: true,
          required: true,
        });
      } else {
        const dataType = detectDataType(val);
        const lowerKey = key.toLowerCase();
        const isSearchParam = SEARCH_SYNONYMS.includes(lowerKey);
        const hasSampleValue = val !== undefined && val !== null && String(val).trim().length > 0;

        parameterDefinitions.push({
          name: key,
          in: 'query',
          type: dataType,
          required: isSearchParam,
          defaultValue: isSearchParam ? undefined : (hasSampleValue ? String(val) : undefined),
          sampleValue: val,
          description: `Query parameter: ${key}`,
        });

        parameterMappings.push({
          clientName: key,
          clientIn: 'query',
          providerName: key,
          providerIn: 'query',
          isStatic: false,
          required: isSearchParam,
          defaultValue: isSearchParam ? undefined : (hasSampleValue ? String(val) : undefined),
          staticValue: hasSampleValue ? String(val) : undefined,
        });
      }
    }

    // Analyze Headers
    const sampleHeaders: Record<string, string> = { ...curl.headers };
    for (const [headerKey, headerVal] of Object.entries(sampleHeaders)) {
      const lower = headerKey.toLowerCase();
      if (lower === 'authorization') {
        if (headerVal.toLowerCase().startsWith('bearer ')) {
          detectedAuthConfig = {
            type: 'bearer_token',
            paramName: 'Authorization',
            credentialPrefix: 'Bearer ••••••••',
          };
        } else if (headerVal.toLowerCase().startsWith('basic ')) {
          detectedAuthConfig = {
            type: 'basic_auth',
            paramName: 'Authorization',
            credentialPrefix: 'Basic ••••••••',
          };
        }
      } else if (isLikelySecretKey(lower) && detectedAuthConfig.type === 'none') {
        detectedAuthConfig = {
          type: 'api_key_header',
          paramName: headerKey,
          credentialPrefix: headerVal.length > 8 ? `${headerVal.substring(0, 4)}...` : '••••••••',
        };
      }
    }

    // Analyze Body
    let sampleBody: any = undefined;
    let requestBodyType = curl.bodyType;

    if (curl.body) {
      if (curl.bodyType === 'json') {
        try {
          sampleBody = JSON.parse(curl.body);
          if (typeof sampleBody === 'object' && sampleBody !== null && !Array.isArray(sampleBody)) {
            for (const [bKey, bVal] of Object.entries(sampleBody)) {
              const bType = detectDataType(bVal);
              const isSearch = SEARCH_SYNONYMS.includes(bKey.toLowerCase());
              const hasVal = bVal !== undefined && bVal !== null && String(bVal).trim().length > 0;

              parameterDefinitions.push({
                name: bKey,
                in: 'body',
                type: bType,
                required: isSearch,
                defaultValue: isSearch ? undefined : (hasVal ? bVal : undefined),
                sampleValue: bVal,
                description: `Request body property: ${bKey}`,
              });

              parameterMappings.push({
                clientName: bKey,
                clientIn: 'body',
                providerName: bKey,
                providerIn: 'body',
                isStatic: false,
                required: isSearch,
                defaultValue: isSearch ? undefined : (hasVal ? bVal : undefined),
                staticValue: hasVal ? (typeof bVal === 'object' ? JSON.stringify(bVal) : String(bVal)) : undefined,
              });
            }
          }
        } catch {
          sampleBody = curl.body;
        }
      } else if (curl.bodyType === 'form-urlencoded' || curl.bodyType === 'multipart') {
        const usp = new URLSearchParams(curl.body);
        const formObj: Record<string, string> = {};
        usp.forEach((val, key) => {
          formObj[key] = val;
          const isSearch = SEARCH_SYNONYMS.includes(key.toLowerCase());
          const hasVal = val !== undefined && val !== null && String(val).trim().length > 0;

          parameterDefinitions.push({
            name: key,
            in: 'body',
            type: 'string',
            required: isSearch,
            defaultValue: isSearch ? undefined : (hasVal ? val : undefined),
            sampleValue: val,
            description: `${curl.bodyType === 'multipart' ? 'Multipart' : 'Form'} parameter: ${key}`,
          });

          parameterMappings.push({
            clientName: key,
            clientIn: 'body',
            providerName: key,
            providerIn: 'body',
            isStatic: false,
            required: isSearch,
            defaultValue: isSearch ? undefined : (hasVal ? val : undefined),
            staticValue: hasVal ? String(val) : undefined,
          });
        });
        sampleBody = formObj;
      } else {
        sampleBody = curl.body;
      }
    }

    return {
      name,
      slug,
      gatewayPath,
      method: curl.method,
      upstreamBaseUrl,
      upstreamPath,
      requestBodyType,
      parameterDefinitions,
      parameterMappings,
      authConfig: detectedAuthConfig,
      sampleQueryParams,
      sampleHeaders,
      sampleBody,
      cachePolicy: {
        enabled: true,
        ttlSeconds: 60,
        cacheMethods: ['GET'],
        respectUpstreamCacheControl: true,
      },
      responseEnvelope: 'preserve', // Default preserve so user receives exact original response
    };
  }

  private static analyzeOpenApi(rawSpec: string): AnalyzedApiResult {
    const parsed = parseOpenApiSpec(rawSpec);
    const endpoint = parsed.endpoints[0] || {
      path: '/api',
      method: 'GET',
      parameters: [],
    };

    const hostParts = parsed.baseUrl.replace(/^https?:\/\//, '').split('/')[0].split('.');
    const baseDomain = hostParts[0] || 'service';
    const slug = generateSlug(`${baseDomain}-${endpoint.path.replace(/\//g, '-')}`);

    const parameterDefinitions: ParameterDefinition[] = endpoint.parameters.map((p) => ({
      name: p.name,
      in: p.in as ParameterLocation,
      type: (p.type as ParameterDataType) || 'string',
      required: p.required,
      description: p.description,
      sampleValue: p.sampleValue,
    }));

    const parameterMappings: ParameterMapping[] = endpoint.parameters.map((p) => ({
      clientName: p.name,
      clientIn: p.in as ParameterLocation,
      providerName: p.name,
      providerIn: p.in as ParameterLocation,
      required: p.required,
      defaultValue: p.sampleValue,
    }));

    const sampleQueryParams: Record<string, any> = {};
    for (const p of endpoint.parameters) {
      if (p.in === 'query' && p.sampleValue !== undefined) {
        sampleQueryParams[p.name] = p.sampleValue;
      }
    }

    let authConfig: ProviderAuthConfig = { type: 'none' };
    const secKey = Object.keys(parsed.securitySchemes)[0];
    if (secKey) {
      const scheme = parsed.securitySchemes[secKey];
      if (scheme.type === 'apiKey') {
        authConfig = {
          type: scheme.in === 'header' ? 'api_key_header' : 'api_key_query',
          paramName: scheme.name || 'api_key',
        };
      } else if (scheme.type === 'http' && scheme.scheme === 'bearer') {
        authConfig = { type: 'bearer_token', paramName: 'Authorization' };
      }
    }

    return {
      name: parsed.title,
      slug,
      gatewayPath: `/${slug}`,
      method: endpoint.method,
      upstreamBaseUrl: parsed.baseUrl,
      upstreamPath: endpoint.path,
      requestBodyType: endpoint.requestBodyType || 'none',
      parameterDefinitions,
      parameterMappings,
      authConfig,
      sampleQueryParams: Object.keys(sampleQueryParams).length > 0 ? sampleQueryParams : undefined,
      sampleBody: endpoint.sampleBody,
      cachePolicy: {
        enabled: true,
        ttlSeconds: 60,
        cacheMethods: ['GET'],
        respectUpstreamCacheControl: true,
      },
      responseEnvelope: 'preserve',
    };
  }

  private static analyzePostman(rawCollection: string): AnalyzedApiResult {
    const parsed = parsePostmanCollection(rawCollection);
    const endpoint = parsed.endpoints[0] || {
      name: 'Endpoint',
      method: 'GET',
      url: 'https://api.example.com',
      headers: {},
      queryParams: {},
      bodyType: 'none' as const,
    };

    const rawUrl = endpoint.url.startsWith('http') ? endpoint.url : `https://${endpoint.url}`;
    let origin = rawUrl;
    let pathname = '/';
    const mergedQuery: Record<string, string> = { ...(endpoint.queryParams || {}) };
    try {
      const u = new URL(rawUrl);
      origin = u.origin;
      pathname = u.pathname || '/';
      u.searchParams.forEach((v, k) => {
        if (!(k in mergedQuery)) mergedQuery[k] = v;
      });
    } catch {}

    const syntheticCurl: ParsedCurl = {
      method: endpoint.method || 'GET',
      url: rawUrl,
      origin,
      pathname,
      queryParams: mergedQuery,
      headers: endpoint.headers || {},
      body: endpoint.body,
      bodyType: endpoint.bodyType === 'raw' ? 'text' : (endpoint.bodyType || 'none'),
    };
    const result = this.analyzeParsedCurl(syntheticCurl);
    if (endpoint.name) {
      result.name = endpoint.name;
      result.slug = generateSlug(endpoint.name);
      result.gatewayPath = `/${result.slug}`;
    }
    return result;
  }
}
