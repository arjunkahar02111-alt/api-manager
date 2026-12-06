/**
 * Outcome-Based Billing & Desired Output Evaluator
 * Ensures credits/quota are deducted ONLY when an API returns a genuine, non-empty,
 * successful desired output — never on HTTP errors, server issues, missing params,
 * empty payloads, HTML error pages, or soft "no data / invalid" responses.
 */

export interface BillingEligibilityResult {
  billable: boolean;
  reason: string;
}

const WRAPPER_METADATA_KEYS = new Set([
  'status',
  'success',
  'ok',
  'found',
  'valid',
  'code',
  'statuscode',
  'status_code',
  'http_code',
  'http_status',
  'message',
  'msg',
  'detail',
  'details',
  'error',
  'errors',
  'reason',
  'timestamp',
  'request_id',
  'requestid',
  'trace_id',
  'traceid',
  'developer',
  'req_left',
  'req_total',
  'requests_left',
  'requests_total',
  'credits_left',
  'remaining_credits',
  'expiry',
  'response_time',
  'response_time_seconds',
  'cached',
  'announcement',
  'sandbox',
  'credit',
  'credits',
  'telegram',
]);

const CONTAINER_PAYLOAD_KEYS = new Set([
  'data',
  'result',
  'results',
  'record',
  'records',
  'item',
  'items',
  'details',
  'vehicle',
  'info',
  'output',
  'response',
  'payload',
  'body',
]);

const FAILURE_STATUS_STRINGS = new Set([
  'false',
  '0',
  'fail',
  'failed',
  'failure',
  'error',
  'err',
  'not_found',
  'notfound',
  'no_data',
  'nodata',
  'no_record',
  'norecord',
  'empty',
  'invalid',
  'unavailable',
  'denied',
  'unauthorized',
  'forbidden',
  'timeout',
]);

const NO_DATA_OR_ERROR_MESSAGE_REGEX =
  /\b(no\s+record(s)?\s+(found|available|exist)|no\s+data\s+(found|available|exist)|data\s+not\s+(found|available)|record\s+(not\s+found|does\s+not\s+exist)|not\s+found|nothing\s+found|no\s+result(s)?(\s+found)?|empty\s+response|invalid\s+(input|request|parameter|number|vehicle|rc|pan|aadhaar|aadhar|query|term|id|api\s*key|token)|missing\s+(required\s+)?parameter|please\s+(provide|enter)|bad\s+request|unauthorized|forbidden|access\s+denied|server\s+(error|busy|down|unavailable)|upstream\s+(error|timeout|unavailable)|internal\s+error|service\s+unavailable|timed?\s*out|try\s+again|limit\s+exceeded|quota\s+exceeded|insufficient\s+(balance|credits)|api\s+(expired|down|offline))\b/i;

const HTML_ERROR_SIGNATURES =
  /(\b50[0234]\b\s*(bad\s+gateway|service\s+unavailable|gateway\s+time-?out|internal\s+server\s+error)|\b40[0134]\b\s*(bad\s+request|unauthorized|forbidden|not\s+found)|cloudflare|attention\s+required!|just\s+a\s+moment\.\.\.|error\s+10\d\d|cf-error-details|fatal\s+error:|parse\s+error:|uncaught\s+(typeerror|error):|warning:\s+file_get_contents)/i;

const BINARY_CONTENT_TYPE_PREFIXES = [
  'image/',
  'audio/',
  'video/',
  'application/pdf',
  'application/octet-stream',
  'application/zip',
  'application/vnd.',
];

function hasMeaningfulValue(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (depth > 4) return true;

  if (Array.isArray(value)) {
    return value.some((item) => hasMeaningfulValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return false;
    return entries.some(([k, v]) => {
      if (WRAPPER_METADATA_KEYS.has(k.toLowerCase())) return false;
      return hasMeaningfulValue(v, depth + 1);
    });
  }

  return false;
}

function evaluateJsonObject(obj: Record<string, unknown>): BillingEligibilityResult {
  // 1. Explicit boolean failure flags
  if (
    obj.status === false ||
    obj.success === false ||
    obj.ok === false ||
    obj.found === false ||
    obj.valid === false ||
    obj.result === false
  ) {
    return { billable: false, reason: 'UPSTREAM_FAILURE_FLAG' };
  }

  // 2. Explicit string / numeric failure status codes
  if (
    obj.status === 0 ||
    obj.success === 0 ||
    (typeof obj.status === 'string' && FAILURE_STATUS_STRINGS.has(obj.status.trim().toLowerCase())) ||
    (typeof obj.success === 'string' && FAILURE_STATUS_STRINGS.has(obj.success.trim().toLowerCase()))
  ) {
    return { billable: false, reason: 'UPSTREAM_ERROR_STATUS' };
  }

  const embeddedCode = Number(obj.statusCode ?? obj.status_code ?? obj.http_code ?? obj.http_status);
  if (Number.isFinite(embeddedCode) && (embeddedCode >= 400 || embeddedCode === 204)) {
    return { billable: false, reason: `UPSTREAM_EMBEDDED_HTTP_${embeddedCode}` };
  }
  if (
    (typeof obj.code === 'number' && obj.code >= 400) ||
    (typeof obj.code === 'string' && FAILURE_STATUS_STRINGS.has(obj.code.trim().toLowerCase()))
  ) {
    return { billable: false, reason: 'UPSTREAM_ERROR_CODE' };
  }

  // 3. Inspect substantive domain / container fields
  const entries = Object.entries(obj);
  const meaningfulDomainEntries: [string, unknown][] = [];

  for (const [k, v] of entries) {
    const lk = k.toLowerCase();
    if (WRAPPER_METADATA_KEYS.has(lk)) continue;
    if (CONTAINER_PAYLOAD_KEYS.has(lk)) {
      if (hasMeaningfulValue(v)) {
        meaningfulDomainEntries.push([k, v]);
      }
      continue;
    }
    if (hasMeaningfulValue(v)) {
      meaningfulDomainEntries.push([k, v]);
    }
  }

  // 4. Explicit non-empty error/errors field without meaningful payload data
  const hasTopLevelError =
    (typeof obj.error === 'string' && obj.error.trim().length > 0) ||
    obj.error === true ||
    (typeof obj.error === 'object' && obj.error !== null && Object.keys(obj.error).length > 0) ||
    (Array.isArray(obj.errors) && obj.errors.length > 0) ||
    (typeof obj.errors === 'string' && obj.errors.trim().length > 0);

  if (hasTopLevelError && meaningfulDomainEntries.length === 0) {
    return { billable: false, reason: 'UPSTREAM_ERROR_FIELD' };
  }

  // If explicit error field exists even alongside metadata, only allow if status === true && domain data exists
  if (hasTopLevelError && obj.status !== true && obj.success !== true) {
    return { billable: false, reason: 'UPSTREAM_ERROR_FIELD' };
  }

  // 5. Empty response / empty payload containers
  if (meaningfulDomainEntries.length === 0) {
    const msgCandidate = [obj.message, obj.msg, obj.detail, obj.reason]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .join(' ');

    if (msgCandidate && NO_DATA_OR_ERROR_MESSAGE_REGEX.test(msgCandidate)) {
      return { billable: false, reason: 'NO_DATA_OR_ERROR_MESSAGE' };
    }

    // Even if details/data existed as null/[]/{} with only wrapper keys, there is no actual output!
    return { billable: false, reason: 'EMPTY_PAYLOAD_OUTPUT' };
  }

  return { billable: true, reason: 'VALID_DESIRED_OUTPUT' };
}

/**
 * Evaluates whether an upstream API response delivered a valid, desired output worth charging 1 credit.
 */
export function evaluateBillingEligibility(
  statusCode: number,
  rawBody: Buffer | string | unknown,
  contentType = ''
): BillingEligibilityResult {
  if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300 || statusCode === 204 || statusCode === 205) {
    return { billable: false, reason: `NON_SUCCESS_HTTP_${statusCode || 0}` };
  }

  const ct = String(contentType || '').toLowerCase();
  const isBinaryType = BINARY_CONTENT_TYPE_PREFIXES.some((prefix) => ct.includes(prefix));

  if (Buffer.isBuffer(rawBody)) {
    if (rawBody.length === 0) {
      return { billable: false, reason: 'EMPTY_RESPONSE' };
    }
    if (isBinaryType) {
      return { billable: true, reason: 'VALID_BINARY_OUTPUT' };
    }
    return evaluateBillingEligibility(statusCode, rawBody.toString('utf-8'), contentType);
  }

  if (rawBody === null || rawBody === undefined) {
    return { billable: false, reason: 'EMPTY_RESPONSE' };
  }

  if (typeof rawBody === 'object') {
    if (Array.isArray(rawBody)) {
      if (rawBody.length === 0) {
        return { billable: false, reason: 'EMPTY_ARRAY_OUTPUT' };
      }
      if (rawBody.length === 1 && rawBody[0] && typeof rawBody[0] === 'object' && !Array.isArray(rawBody[0])) {
        return evaluateJsonObject(rawBody[0] as Record<string, unknown>);
      }
      const hasAny = rawBody.some((item) => hasMeaningfulValue(item));
      return hasAny
        ? { billable: true, reason: 'VALID_ARRAY_OUTPUT' }
        : { billable: false, reason: 'EMPTY_ARRAY_OUTPUT' };
    }
    return evaluateJsonObject(rawBody as Record<string, unknown>);
  }

  const trimmed = String(rawBody).trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined' || trimmed === '{}' || trimmed === '[]' || trimmed === '""') {
    return { billable: false, reason: 'EMPTY_RESPONSE' };
  }

  if (isBinaryType) {
    return { billable: true, reason: 'VALID_BINARY_OUTPUT' };
  }

  // Try JSON parse even when content-type is missing/text/plain
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return evaluateBillingEligibility(statusCode, parsed, contentType);
    } catch {
      // Continue to HTML/plaintext checks
    }
  }

  // HTML error pages returned with HTTP 200
  if (ct.includes('text/html') || /^<!doctype html|^<html/i.test(trimmed)) {
    if (HTML_ERROR_SIGNATURES.test(trimmed)) {
      return { billable: false, reason: 'UPSTREAM_HTML_ERROR_PAGE' };
    }
  }

  // Short plaintext failure responses
  if (trimmed.length < 300 && (NO_DATA_OR_ERROR_MESSAGE_REGEX.test(trimmed) || HTML_ERROR_SIGNATURES.test(trimmed))) {
    return { billable: false, reason: 'NO_DATA_OR_ERROR_MESSAGE' };
  }

  return { billable: true, reason: 'VALID_TEXT_OUTPUT' };
}
