import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { extractReasoningMiddleware, streamText, wrapLanguageModel, type LanguageModel } from 'ai';
import type { ProviderProtocol, ReasoningFormat } from '@luobi/shared';
import { decryptSecret } from './crypto.js';

export interface ResolvedModelTarget {
  providerId: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  customHeaders: Record<string, string>;
  modelConfigId: string;
  modelId: string;
  displayName: string;
  contextLimit: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  reasoningFormat: ReasoningFormat;
  supportsTemperature: boolean;
  maxTemperature: number;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  sampleText?: string;
  sampleReasoning?: string;
  availableModelCount?: number;
}

export function parseCustomHeaders(jsonStr: string | null | undefined): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(jsonStr ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([key, value]) =>
      /^[!#$%&'*+.^_`|~\w-]+$/.test(key) && typeof value === 'string' && !/[\r\n\0]/.test(value),
    ));
  } catch {
    return {};
  }
}

export function decryptCustomHeaders(
  encrypted: string | null | undefined,
  appSecret: string,
): Record<string, string> {
  if (!encrypted) return {};
  try {
    return parseCustomHeaders(decryptSecret(encrypted, appSecret));
  } catch {
    return {};
  }
}

type ModelEndpoint = Pick<
  ResolvedModelTarget,
  'protocol' | 'baseUrl' | 'apiKey' | 'customHeaders' | 'modelId' | 'reasoningFormat'
> & { supportsReasoning?: boolean };

function buildModel(target: ModelEndpoint) {
  const options = {
    baseURL: target.baseUrl.replace(/\/+$/, ''),
    apiKey: target.apiKey,
    headers: target.customHeaders,
  };
  const { modelId } = target;
  const model = (() => {
    switch (target.protocol) {
      case 'openai_compatible':
        return createOpenAICompatible({ ...options, name: 'relay' }).chatModel(modelId);
      case 'openai_responses':
        return createOpenAI(options).responses(modelId);
      case 'anthropic':
        return createAnthropic(options).messages(modelId);
      case 'google':
        return createGoogleGenerativeAI(options).chat(modelId);
    }
  })();
  const reasoningEnabled = target.supportsReasoning ?? target.reasoningFormat !== 'none';
  if (
    reasoningEnabled &&
    (target.reasoningFormat === 'auto' || target.reasoningFormat === 'think_tag')
  ) {
    return wrapLanguageModel({ model, middleware: extractReasoningMiddleware({ tagName: 'think' }) });
  }
  return model;
}

export function createLanguageModelFromTarget(target: ResolvedModelTarget): LanguageModel {
  return buildModel(target);
}

export function resolveSafeTemperature(
  requested: number | undefined,
  supportsTemperature: boolean,
  maxTemperature: number,
): number | undefined {
  if (!supportsTemperature || requested === undefined || !Number.isFinite(requested) ||
      !Number.isFinite(maxTemperature)) return undefined;
  return Math.max(0, Math.min(requested, maxTemperature));
}

const statusMessages: Record<number, string> = {
  401: '模型通道认证失败，请管理员检查通道密钥。',
  402: '模型通道余额或额度不足，请联系管理员。',
  403: '模型通道拒绝访问，请管理员检查模型权限。',
  404: '模型或接口不存在，请管理员检查模型标识与协议。',
  429: '模型通道请求过于频繁或已达限额，请稍后重试。',
  500: '模型服务内部出错，请稍后重试。',
  502: '模型网关连接上游失败，请稍后重试。',
  503: '模型服务暂时不可用，请稍后重试。',
  504: '模型网关等待上游超时，请稍后重试。',
};

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const NON_RETRYABLE_HTTP_STATUS = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422]);

export interface UpstreamErrorContext {
  /** 本轮请求是否实际向模型发送了图片/截图 */
  hasImages?: boolean;
}

function collectUpstreamErrorInfo(err: unknown): { statusCode: number; description: string } {
  let current = err;
  let description = '';
  let statusCode = 0;
  for (let depth = 0; current && depth < 6; depth++) {
    if (typeof current !== 'object') {
      if (typeof current === 'string') description += ' ' + current;
      break;
    }
    const entry = current as Record<string, unknown>;
    const status = Number(entry.statusCode ?? entry.status);
    if (!statusCode && Number.isFinite(status) && status > 0) statusCode = status;
    description +=
      ' ' +
      [entry.name, entry.message, entry.code, entry.responseBody]
        .filter((v) => typeof v === 'string')
        .join(' ');
    current = entry.lastError ?? entry.cause;
  }
  return { statusCode, description };
}

/**
 * 明确识别“模型不支持工具/函数调用”的错误（优先于视觉能力判断，避免“当前视觉模型不支持工具调用”或
 * “This vision model does not support tools”被误判为不支持看图）。
 */
export function isExplicitToolUnsupportedError(err: unknown): boolean {
  const { statusCode, description } = collectUpstreamErrorInfo(err);
  if (statusCode && ![400, 404, 422, 500, 501].includes(statusCode)) {
    return false;
  }
  return (
    /(does\s+not|doesn't|do\s+not|cannot|can't)\s+support\s+(tools?|function_call|functions?|tool_use|tool_choice)/i.test(
      description,
    ) ||
    /(tools?|function_call|functions?|tool_use|tool_choice)\s+(is|are)\s+(not\s+supported|unsupported|not\s+allowed|disabled)/i.test(
      description,
    ) ||
    /unsupported.{0,20}(tools?|function_call|tool_use|tool_choice)/i.test(description) ||
    /(不支持|暂不支持|未开启|无法使用).{0,10}(工具调用|工具|函数调用|函数|function|tool)/i.test(
      description,
    ) ||
    /(工具调用|函数调用).{0,10}(不支持|不受支持|未开启)/i.test(description)
  );
}

/**
 * 判断上游是否因具体图片类型、格式、编码或尺寸问题拒收（优先于“模型不支持看图”判断）。
 */
export function isUpstreamImageContentError(err: unknown, ctx?: UpstreamErrorContext): boolean {
  if (!ctx?.hasImages) return false;
  if (isExplicitToolUnsupportedError(err)) return false;
  const { statusCode, description } = collectUpstreamErrorInfo(err);
  if (statusCode && ![400, 413, 415, 422].includes(statusCode)) {
    return false;
  }
  return (
    /(image_url|input_image|image|media_type|image\/\w+).{0,32}(invalid|corrupt|malformed|decode|too\s+large|exceeds|unsupported\s+format)/i.test(
      description,
    ) ||
    /unsupported\s+(file|image|media)\s*(type|format)|image\s*(type|format)\s+(is\s+)?(not\s+supported|unsupported)|could\s+not\s+process\s+image|invalid\s+image/i.test(
      description,
    ) ||
    /(不支持|无法解析|无法解码).{0,10}(该|此)?(图片|图像|文件)?(格式|类型|编码)|(图片|图像)(格式|类型|编码|尺寸).{0,10}(不支持|不受支持|无效|过大)/i.test(
      description,
    )
  );
}

/**
 * 判断上游模型异常是否明确表示“当前模型本身不支持图片/视觉多模态输入”（含中英文正反语序及中转站 500 包装）。
 * 严格排在工具拒绝和具体图片格式错之后，且仅在 hasImages === true 时触发。
 */
export function isUnsupportedVisionError(err: unknown, ctx?: UpstreamErrorContext): boolean {
  if (!ctx?.hasImages) return false;
  if (isExplicitToolUnsupportedError(err) || isUpstreamImageContentError(err, ctx)) return false;
  const { statusCode, description } = collectUpstreamErrorInfo(err);
  if (statusCode && ![400, 404, 415, 422, 500, 501].includes(statusCode)) {
    return false;
  }
  return (
    // 正序否定：does not support images / cannot process image / not a vision model
    /(does\s+not|doesn't|do\s+not|cannot|can't|unable\s+to)\s+(support|accept|process|read|handle|understand).{0,32}(image_url|input_image|images?|image\s+inputs?|image\s+content|vision|multimodal)/i.test(
      description,
    ) ||
    // 反序否定：images are not supported by this model / image_url is unsupported
    /(image_url|input_image|images?|image\s+inputs?|image\s+content|vision|multimodal)\s+(is|are|not)?\s*(not\s+supported|unsupported|not\s+allowed|not\s+accepted|disabled)/i.test(
      description,
    ) ||
    // 明确能力声明：not a vision model / text-only model / unsupported image input (不匹配 unsupported image type/format)
    /not\s+a\s+(vision|multimodal)\s+model|text-only\s+model|model\s+is\s+not\s+multimodal|unsupported\s+(image\s+(input|content|part)|vision|multimodal)|unknown\s+variant\s+[`'"]?(image_url|input_image)/i.test(
      description,
    ) ||
    // 中文正反语序（排除“视觉模型不支持工具”——主语含“模型”且否定对象并非图片/视觉）
    /(不支持|暂不支持|无法识别|不能识别|未开启|不具备).{0,16}(图片|图像|截图|识图|看图|视觉输入|视觉能力|多模态)|(图片|图像|截图|识图|看图|多模态)(输入|识别|功能)?(不|暂不|未)(支持|受支持|开启)/i.test(
      description,
    )
  );
}

/**
 * 判断上游模型异常是否属于可自动重连的瞬时网络/限流/网关故障（不重试密钥错误、额度不足、参数错误、不支持看图与图片内容错等确定性异常）。
 */
export function isRetryableUpstreamError(err: unknown, ctx?: UpstreamErrorContext): boolean {
  if (isUnsupportedVisionError(err, ctx) || isUpstreamImageContentError(err, ctx)) return false;
  let current = err;
  let description = '';
  for (let depth = 0; current && depth < 6; depth++) {
    if (typeof current !== 'object') {
      if (typeof current === 'string') description += ' ' + current;
      break;
    }
    const entry = current as Record<string, unknown>;
    const status = Number(entry.statusCode ?? entry.status);
    if (Number.isFinite(status) && status > 0) {
      if (NON_RETRYABLE_HTTP_STATUS.has(status)) return false;
      if (RETRYABLE_HTTP_STATUS.has(status)) return true;
    }
    if (entry.isRetryable === true) return true;
    description +=
      ' ' + [entry.name, entry.message, entry.code].filter((v) => typeof v === 'string').join(' ');
    current = entry.lastError ?? entry.cause;
  }
  const nonRetryCode = description.match(/\b(400|401|402|403|404|413|422)\b/);
  if (nonRetryCode) return false;
  const retryCode = description.match(/\b(408|429|500|502|503|504|520|521|522|523|524|529)\b/);
  if (retryCode) return true;
  return /timeout|timed?\s*out|econnreset|econnrefused|etimedout|ehostunreach|enetunreach|epipe|enotfound|eai_again|socket|network|fetch failed|premature close|terminated|other side closed|overload|rate.?limit|temporarily unavailable|超时|网络/i.test(
    description,
  );
}

export function formatUpstreamErrorMessage(err: unknown, ctx?: UpstreamErrorContext): string {
  if (isUpstreamImageContentError(err, ctx)) {
    return '模型通道无法解析这张图片的格式或尺寸，建议重新截图并保存为标准 PNG/JPG 后重试。';
  }
  if (isUnsupportedVisionError(err, ctx)) {
    return '当前所选模型暂不支持识别图片或截图，请在输入框右下角切换支持看图的模型后重试。';
  }
  let current = err;
  let description = '';
  for (let depth = 0; current && depth < 6; depth++) {
    if (typeof current !== 'object') {
      if (typeof current === 'string') description += ' ' + current;
      break;
    }
    const entry = current as Record<string, unknown>;
    const status = Number(entry.statusCode ?? entry.status);
    if (statusMessages[status]) return statusMessages[status];
    description += ' ' + [entry.name, entry.message, entry.code].filter(v => typeof v === 'string').join(' ');
    current = entry.lastError ?? entry.cause;
  }
  const httpCode = description.match(/\b(401|402|403|404|429|500|502|503|504)\b/);
  if (httpCode) return statusMessages[Number(httpCode[1])]!;
  if (/timeout|timed?\s*out|abort|超时/i.test(description)) return '等待模型回复超时，请稍后重试。';
  if (/fetch|network|socket|econn|enotfound|eai_again|网络/i.test(description)) {
    return '无法连接模型通道，请稍后重试或联系管理员检查网络。';
  }
  return '模型通道未能返回有效结果，请重试或联系管理员检查配置。';
}

export async function testProviderConnection(params: {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  customHeaders?: Record<string, string>;
  modelId?: string;
  reasoningFormat?: ReasoningFormat;
}): Promise<ProviderTestResult> {
  const start = performance.now();
  const latency = () => Math.round(performance.now() - start);
  const signal = AbortSignal.timeout(30_000);
  try {
    if (!params.modelId) {
      const headers = new Headers();
      if (params.protocol === 'anthropic') {
        headers.set('x-api-key', params.apiKey);
        headers.set('anthropic-version', '2023-06-01');
      } else if (params.protocol === 'google') {
        headers.set('x-goog-api-key', params.apiKey);
      } else {
        headers.set('authorization', 'Bearer ' + params.apiKey);
      }
      for (const [key, value] of Object.entries(params.customHeaders ?? {})) headers.set(key, value);
      const response = await fetch(params.baseUrl.replace(/\/+$/, '') + '/models', { headers, signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(), { statusCode: response.status });
      }
      const body = await response.json();
      const models = body?.data ?? body?.models;
      if (!Array.isArray(models)) throw new Error();
      return { ok: true, latencyMs: latency(), message: '已读取模型目录。', availableModelCount: models.length };
    }
    const model = buildModel({ ...params, modelId: params.modelId, reasoningFormat: params.reasoningFormat ?? 'auto',
      customHeaders: params.customHeaders ?? {} });
    const result = streamText({ model, prompt: '请用两个字回复“收到”。', maxOutputTokens: 128,
      maxRetries: 0, abortSignal: signal, onError: () => {} });
    let sampleText = '';
    let sampleReasoning = '';
    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'error': throw part.error;
        case 'abort': throw signal.reason ?? new Error('abort');
        case 'text-delta': sampleText = (sampleText + part.text).slice(0, 240); break;
        case 'reasoning-delta': sampleReasoning = (sampleReasoning + part.text).slice(0, 240); break;
      }
    }
    if (!sampleText.trim()) throw new Error();
    return { ok: true, latencyMs: latency(), message: '已收到模型正文流。', sampleText,
      ...(sampleReasoning && { sampleReasoning }) };
  } catch (error) {
    return { ok: false, latencyMs: latency(), message: formatUpstreamErrorMessage(error) };
  }
}
