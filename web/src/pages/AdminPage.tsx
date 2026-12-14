import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ModalPortal } from '../components/ModalPortal';
import {
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Play,
  Plus,
  Send,
  Settings,
  Settings2,
  Sparkles,
  Trash2,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ImageGenConfigDTO,
  ImageGenProtocol,
  ImageGenSlotDTO,
  ModelConfigDTO,
  ModelProviderDTO,
  ProviderProtocol,
  ReasoningFormat,
  SubmissionWebhookConfigDTO,
  UserDTO,
  UserRole,
  WebSearchConfigDTO,
  WebSearchProvider,
  WebSearchTestResultDTO,
} from '@luobi/shared';
import {
  apiFetch,
  getAdminWebSearchConfig,
  testAdminWebSearch,
  updateAdminWebSearchConfig,
} from '../lib/api';
import { DialogModal, type DialogConfig } from '../components/DialogModal';
import { CustomSelect } from '../components/CustomSelect';
import { EditorAiSettingsForm } from '../components/EditorAiSettingsModal';

type AdminTab = 'models' | 'editor_ai' | 'cover_gen' | 'web_search' | 'users' | 'webhook';

const WEB_SEARCH_PROVIDER_OPTIONS: Array<{
  value: WebSearchProvider;
  label: string;
  requiresKey: boolean;
  hint: string;
  defaultUrl: string;
}> = [
  {
    value: 'bing_rss',
    label: '必应公开检索（免费免密钥，默认推荐）',
    requiresKey: false,
    hint: '零费用、无需密钥，国内服务器直连即用，适合日常资料查证与灵感检索。',
    defaultUrl: 'https://cn.bing.com/search',
  },
  {
    value: 'tavily',
    label: 'Tavily 搜索（官方每月 1000 次免费）',
    requiresKey: true,
    hint: '需填写 Tavily API Key（注册即可领每月 1000 次免费额度，无需绑卡）。',
    defaultUrl: 'https://api.tavily.com/search',
  },
  {
    value: 'bocha',
    label: '博查中文搜索（Bocha API）',
    requiresKey: true,
    hint: '国内中文检索质量高，需填写博查 API Key（按量计费）。',
    defaultUrl: 'https://api.bochaai.com/v1/web-search',
  },
  {
    value: 'serper',
    label: 'Serper 谷歌搜索（注册送 2500 次免费）',
    requiresKey: true,
    hint: '需填写 Serper API Key，适合补充英文与综合资料检索。',
    defaultUrl: 'https://google.serper.dev/search',
  },
];

const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai_compatible: 'OpenAI 兼容',
  openai_responses: 'OpenAI Responses',
  anthropic: 'Anthropic 原生',
  google: 'Google 原生',
};

const REASONING_FORMAT_LABELS: Record<ReasoningFormat, string> = {
  auto: '自动识别',
  field: '流式思考字段',
  think_tag: '<think> 标签',
  none: '不解析',
};

export function AdminPage() {
  const [tab, setTab] = useState<AdminTab>('models');
  const [providers, setProviders] = useState<ModelProviderDTO[]>([]);
  const [models, setModels] = useState<ModelConfigDTO[]>([]);
  const [users, setUsers] = useState<UserDTO[]>([]);
  const [webhook, setWebhook] = useState<SubmissionWebhookConfigDTO>({
    webhookUrl: '',
    hasWebhookSecret: false,
    enabled: false,
  });
  const [webhookSecretInput, setWebhookSecretInput] = useState('');
  const [webSearchCfg, setWebSearchCfg] = useState<WebSearchConfigDTO>({
    enabled: true,
    provider: 'bing_rss',
    baseUrl: '',
    hasApiKey: false,
    maskedApiKey: '',
    updatedAt: null,
  });
  const [savedWebSearchTarget, setSavedWebSearchTarget] = useState<{
    provider: WebSearchProvider;
    baseUrl: string;
    hasApiKey: boolean;
    maskedApiKey: string;
  }>({
    provider: 'bing_rss',
    baseUrl: '',
    hasApiKey: false,
    maskedApiKey: '',
  });
  const [webSearchKeyInput, setWebSearchKeyInput] = useState('');
  const [webSearchClearKey, setWebSearchClearKey] = useState(false);
  const [webSearchSaving, setWebSearchSaving] = useState(false);
  const [webSearchTesting, setWebSearchTesting] = useState(false);
  const [webSearchTestQuery, setWebSearchTestQuery] = useState('明朝锦衣卫官职');
  const [webSearchTestResult, setWebSearchTestResult] = useState<WebSearchTestResultDTO | null>(null);
  const webSearchTestSeqRef = useRef(0);
  const [imageCfg, setImageCfg] = useState<ImageGenConfigDTO>({
    enabled: false,
    autoGenerateOnOutline: false,
    primary: {
      providerId: null,
      protocol: 'openai_images',
      baseUrl: '',
      hasApiKey: false,
      modelId: '',
      size: '1024x1536',
    },
    fallbackEnabled: false,
    fallback: {
      providerId: null,
      protocol: 'dashscope_multimodal',
      baseUrl: '',
      hasApiKey: false,
      modelId: '',
      size: '1140x1472',
    },
  });
  const [primaryKeyInput, setPrimaryKeyInput] = useState('');
  const [fallbackKeyInput, setFallbackKeyInput] = useState('');
  const [imageSwapped, setImageSwapped] = useState(false);
  const [imageTestingSlot, setImageTestingSlot] = useState<'' | 'primary' | 'fallback'>('');
  const [imageTestResult, setImageTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    message: string;
    slot?: 'primary' | 'fallback';
    usedModel?: string;
    previewDataUrl?: string;
  } | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  // 通道弹窗
  const [provOpen, setProvOpen] = useState(false);
  const [editingProv, setEditingProv] = useState<ModelProviderDTO | null>(null);
  const [provName, setProvName] = useState('');
  const [provProtocol, setProvProtocol] = useState<ProviderProtocol>('openai_compatible');
  const [provBaseUrl, setProvBaseUrl] = useState('');
  const [provApiKey, setProvApiKey] = useState('');
  const [provCustomHeaders, setProvCustomHeaders] = useState('');
  const [provClearHeaders, setProvClearHeaders] = useState(false);
  const [provError, setProvError] = useState('');

  // 模型弹窗
  const [modelOpen, setModelOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelConfigDTO | null>(null);
  const [mProviderId, setMProviderId] = useState('');
  const [mModelId, setMModelId] = useState('');
  const [mDisplayName, setMDisplayName] = useState('');
  const [mContextLimit, setMContextLimit] = useState(128000);
  const [mMaxOut, setMMaxOut] = useState(8192);
  const [mReasoning, setMReasoning] = useState(false);
  const [mReasoningFormat, setMReasoningFormat] = useState<ReasoningFormat>('auto');
  const [mSupportsTemp, setMSupportsTemp] = useState(true);
  const [mMaxTemp, setMMaxTemp] = useState(2.0);
  const [mDefaultChat, setMDefaultChat] = useState(false);
  const [mDefaultMem, setMDefaultMem] = useState(false);
  const [modelError, setModelError] = useState('');

  // 实测结果
  const [testingKey, setTestingKey] = useState('');
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    message: string;
    sampleText?: string;
    sampleReasoning?: string;
  } | null>(null);

  // 用户弹窗
  const [userOpen, setUserOpen] = useState(false);
  const [uUsername, setUUsername] = useState('');
  const [uDisplayName, setUDisplayName] = useState('');
  const [uPassword, setUPassword] = useState('');
  const [uRole, setURole] = useState<UserRole>('author');
  const [userError, setUserError] = useState('');

  const loadedDomainsRef = useRef({
    providers: false,
    models: false,
    cover_gen: false,
    web_search: false,
    users: false,
    webhook: false,
  });

  const loadProviders = useCallback(async () => {
    const pRes = await apiFetch<{ providers: ModelProviderDTO[] }>('/api/admin/providers');
    setProviders(pRes.providers);
    loadedDomainsRef.current.providers = true;
  }, []);

  const loadModels = useCallback(async () => {
    const mRes = await apiFetch<{ models: ModelConfigDTO[] }>('/api/admin/models');
    setModels(mRes.models);
    loadedDomainsRef.current.models = true;
  }, []);

  const loadImageConfig = useCallback(async () => {
    const imgRes = await apiFetch<{ config: ImageGenConfigDTO }>('/api/admin/image-config');
    setImageCfg(imgRes.config);
    loadedDomainsRef.current.cover_gen = true;
  }, []);

  const loadUsers = useCallback(async () => {
    const uRes = await apiFetch<{ users: UserDTO[] }>('/api/admin/users');
    setUsers(uRes.users);
    loadedDomainsRef.current.users = true;
  }, []);

  const loadWebhook = useCallback(async () => {
    const wRes = await apiFetch<{ config: SubmissionWebhookConfigDTO }>(
      '/api/admin/submission-webhook',
    );
    setWebhook(wRes.config);
    loadedDomainsRef.current.webhook = true;
  }, []);

  const loadWebSearchConfig = useCallback(async () => {
    const res = await getAdminWebSearchConfig();
    setWebSearchCfg(res.config);
    setSavedWebSearchTarget({
      provider: res.config.provider,
      baseUrl: res.config.baseUrl.trim(),
      hasApiKey: res.config.hasApiKey,
      maskedApiKey: res.config.maskedApiKey,
    });
    setWebSearchKeyInput('');
    setWebSearchClearKey(false);
    setWebSearchTestResult(null);
    loadedDomainsRef.current.web_search = true;
  }, []);

  /** 按当前激活 Tab 按需加载对应域数据（封面生图 Tab 联动加载 providers 以支持通道复用） */
  const loadTabData = useCallback(
    async (targetTab: AdminTab, force = false) => {
      try {
        const tasks: Promise<unknown>[] = [];
        if (targetTab === 'models') {
          if (force || !loadedDomainsRef.current.providers) tasks.push(loadProviders());
          if (force || !loadedDomainsRef.current.models) tasks.push(loadModels());
        } else if (targetTab === 'cover_gen') {
          if (force || !loadedDomainsRef.current.providers) tasks.push(loadProviders());
          if (force || !loadedDomainsRef.current.cover_gen) tasks.push(loadImageConfig());
        } else if (targetTab === 'web_search') {
          if (force || !loadedDomainsRef.current.web_search) tasks.push(loadWebSearchConfig());
        } else if (targetTab === 'users') {
          if (force || !loadedDomainsRef.current.users) tasks.push(loadUsers());
        } else if (targetTab === 'webhook') {
          if (force || !loadedDomainsRef.current.webhook) tasks.push(loadWebhook());
        }
        if (tasks.length > 0) {
          await Promise.all(tasks);
        }
      } catch (err) {
        setNotice({
          type: 'error',
          message: err instanceof Error ? err.message : '加载后台配置失败',
        });
      }
    },
    [loadProviders, loadModels, loadImageConfig, loadWebSearchConfig, loadUsers, loadWebhook],
  );

  useEffect(() => {
    void loadTabData(tab);
  }, [tab, loadTabData]);

  async function saveProvider(e: React.FormEvent) {
    e.preventDefault();
    setProvError('');
    if (provCustomHeaders.trim()) {
      try {
        const parsed = JSON.parse(provCustomHeaders.trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setProvError('附加请求头必须是标准 JSON 对象，例如 {"X-Tenant": "team-a"}');
          return;
        }
      } catch {
        setProvError('附加请求头 JSON 格式有误，请检查引号与逗号');
        return;
      }
    }

    try {
      if (editingProv) {
        const payload: Record<string, unknown> = {
          name: provName,
          protocol: provProtocol,
          baseUrl: provBaseUrl,
        };
        if (provApiKey.trim()) payload.apiKey = provApiKey.trim();
        if (provClearHeaders) {
          payload.clearCustomHeaders = true;
        } else if (provCustomHeaders.trim()) {
          payload.customHeadersJson = provCustomHeaders.trim();
        }
        await apiFetch(`/api/admin/providers/${editingProv.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } else {
        await apiFetch('/api/admin/providers', {
          method: 'POST',
          body: JSON.stringify({
            name: provName,
            protocol: provProtocol,
            baseUrl: provBaseUrl,
            apiKey: provApiKey.trim(),
            ...(provCustomHeaders.trim() ? { customHeadersJson: provCustomHeaders.trim() } : {}),
          }),
        });
      }
      setProvOpen(false);
      setNotice({ type: 'success', message: '模型通道已保存' });
      void Promise.all([
        loadProviders(),
        loadModels(),
        ...(loadedDomainsRef.current.cover_gen ? [loadImageConfig()] : []),
      ]).catch(() => {});
    } catch (err) {
      setProvError(err instanceof Error ? err.message : '保存通道失败');
    }
  }

  async function runTest(providerId: string, modelId?: string, reasoningFormat?: ReasoningFormat) {
    setTestingKey(modelId ? `${providerId}:${modelId}` : providerId);
    setTestResult(null);
    try {
      const res = await apiFetch<{
        result: {
          ok: boolean;
          latencyMs: number;
          message: string;
          sampleText?: string;
          sampleReasoning?: string;
        };
      }>(`/api/admin/providers/${providerId}/test`, {
        method: 'POST',
        body: JSON.stringify({ modelId, reasoningFormat }),
      });
      setTestResult(res.result);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : '实测失败',
      });
    } finally {
      setTestingKey('');
    }
  }

  async function saveModel(e: React.FormEvent) {
    e.preventDefault();
    setModelError('');
    const ctx = Number(mContextLimit);
    const out = Number(mMaxOut);
    if (out >= ctx) {
      setModelError('单次最大输出必须小于上下文上限，请重新调整');
      return;
    }

    const payload = {
      providerId: mProviderId,
      modelId: mModelId,
      displayName: mDisplayName,
      contextLimit: ctx,
      maxOutputTokens: out,
      supportsReasoning: mReasoning,
      reasoningFormat: mReasoning ? mReasoningFormat : 'none',
      supportsTemperature: mSupportsTemp,
      maxTemperature: Number(mMaxTemp),
      isDefaultChat: mDefaultChat,
      isDefaultMemory: mDefaultMem,
    };
    try {
      if (editingModel) {
        await apiFetch(`/api/admin/models/${editingModel.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } else {
        await apiFetch('/api/admin/models', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setModelOpen(false);
      setNotice({ type: 'success', message: '模型配置已保存' });
      void loadModels().catch(() => {});
    } catch (err) {
      setModelError(err instanceof Error ? err.message : '保存模型失败');
    }
  }

  async function createUser(e: React.FormEvent) {
    e.preventDefault();
    setUserError('');
    try {
      await apiFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username: uUsername,
          displayName: uDisplayName,
          password: uPassword,
          role: uRole,
        }),
      });
      setUserOpen(false);
      setUUsername('');
      setUDisplayName('');
      setUPassword('');
      setNotice({ type: 'success', message: '新账号创建成功' });
      void loadUsers().catch(() => {});
    } catch (err) {
      setUserError(err instanceof Error ? err.message : '创建账号失败');
    }
  }

  function requestToggleUserStatus(u: UserDTO) {
    const next = u.status === 'active' ? 'disabled' : 'active';
    const perform = async () => {
      await apiFetch(`/api/admin/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      setNotice({
        type: 'success',
        message:
          next === 'disabled'
            ? `已停用 ${u.displayName}，该账号已强制下线`
            : `已重新启用 ${u.displayName}`,
      });
      void loadUsers().catch(() => {});
    };

    if (next === 'disabled') {
      setDialog({
        mode: 'confirm',
        danger: true,
        title: `停用账号「${u.displayName}」？`,
        description: `停用后账号（${u.username}）将被强制下线且无法再登录，其名下作品数据会完整保留。`,
        confirmLabel: '确认停用',
        onConfirm: perform,
      });
    } else {
      void perform().catch((err) =>
        setNotice({ type: 'error', message: err instanceof Error ? err.message : '操作失败' }),
      );
    }
  }

  function requestResetUserPassword(u: UserDTO) {
    setDialog({
      mode: 'password',
      title: `重置「${u.displayName}」的登录密码`,
      description: `账号：${u.username}。重置成功后，该账号在所有已登录设备将被强制下线。`,
      confirmLabel: '确认重置密码',
      onSubmit: async (password) => {
        await apiFetch(`/api/admin/users/${u.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ password }),
        });
        setNotice({
          type: 'success',
          message: `已重置 ${u.displayName} 的密码，该账号旧登录已强制下线`,
        });
      },
    });
  }

  async function saveWebhook(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    try {
      const res = await apiFetch<{ config: SubmissionWebhookConfigDTO }>(
        '/api/admin/submission-webhook',
        {
          method: 'PUT',
          body: JSON.stringify({
            webhookUrl: webhook.webhookUrl,
            enabled: webhook.enabled,
            ...(webhookSecretInput.trim() ? { webhookSecret: webhookSecretInput.trim() } : {}),
          }),
        },
      );
      setWebhook(res.config);
      setWebhookSecretInput('');
      setNotice({ type: 'success', message: '外部交稿对接配置已保存' });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '保存外部交稿对接失败',
      });
    }
  }

  async function saveImageConfig(e?: React.FormEvent, overrideCfg?: ImageGenConfigDTO, swappedFlag?: boolean) {
    e?.preventDefault();
    setNotice(null);
    const target = overrideCfg ?? imageCfg;
    const isSwapped = swappedFlag ?? imageSwapped;
    try {
      const res = await apiFetch<{ config: ImageGenConfigDTO }>('/api/admin/image-config', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: target.enabled,
          autoGenerateOnOutline: false,
          fallbackEnabled: target.fallbackEnabled,
          swapCustomKeys: isSwapped,
          primary: {
            providerId: target.primary.providerId,
            protocol: target.primary.protocol,
            baseUrl: target.primary.baseUrl,
            modelId: target.primary.modelId,
            size: target.primary.size,
            ...(primaryKeyInput.trim() ? { apiKey: primaryKeyInput.trim() } : {}),
          },
          fallback: {
            providerId: target.fallback.providerId,
            protocol: target.fallback.protocol,
            baseUrl: target.fallback.baseUrl,
            modelId: target.fallback.modelId,
            size: target.fallback.size,
            ...(fallbackKeyInput.trim() ? { apiKey: fallbackKeyInput.trim() } : {}),
          },
        }),
      });
      setImageCfg(res.config);
      setPrimaryKeyInput('');
      setFallbackKeyInput('');
      setImageSwapped(false);
      setNotice({ type: 'success', message: '封面生图主备配置已保存' });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '保存封面生图配置失败',
      });
    }
  }

  function handleSwapImageSlots() {
    const nextCfg: ImageGenConfigDTO = {
      ...imageCfg,
      primary: imageCfg.fallback,
      fallback: imageCfg.primary,
    };
    const nextPrimaryKey = fallbackKeyInput;
    const nextFallbackKey = primaryKeyInput;
    setImageCfg(nextCfg);
    setPrimaryKeyInput(nextPrimaryKey);
    setFallbackKeyInput(nextFallbackKey);
    setImageSwapped((v) => !v);
    setNotice({
      type: 'success',
      message: '已将主力与备用生图模型互换，点击下方「保存生图配置」即可生效',
    });
  }

  function updateImageSlot(slot: 'primary' | 'fallback', patch: Partial<ImageGenSlotDTO>) {
    setImageCfg((prev) => ({
      ...prev,
      [slot]: { ...prev[slot], ...patch },
    }));
  }

  async function testImageConfig(slot: 'primary' | 'fallback') {
    const target = slot === 'primary' ? imageCfg.primary : imageCfg.fallback;
    const keyInput = slot === 'primary' ? primaryKeyInput : fallbackKeyInput;
    setImageTestingSlot(slot);
    setImageTestResult(null);
    try {
      const res = await apiFetch<{
        result: {
          ok: boolean;
          latencyMs: number;
          message: string;
          slot?: 'primary' | 'fallback';
          usedModel?: string;
          previewDataUrl?: string;
        };
      }>('/api/admin/image-config/test', {
        method: 'POST',
        body: JSON.stringify({
          slot,
          providerId: target.providerId,
          protocol: target.protocol,
          baseUrl: target.baseUrl,
          modelId: target.modelId,
          size: target.size,
          ...(keyInput.trim() ? { apiKey: keyInput.trim() } : {}),
        }),
      });
      setImageTestResult(res.result);
    } catch (err) {
      setImageTestResult({
        ok: false,
        latencyMs: 0,
        slot,
        message: err instanceof Error ? err.message : '生图测试失败',
      });
    } finally {
      setImageTestingSlot('');
    }
  }

  const inputCls =
    'w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition';

  return (
    <div className="flex-1 p-6 sm:p-7 max-w-[1280px] w-full mx-auto space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-ink flex items-center gap-2">
            <Settings className="w-5 h-5 text-brand" />
            <span>管理员后台配置</span>
          </h1>
          <p className="text-xs text-ink-muted mt-0.5">
            统一管理中转站/官方多模型通道、封面生图接口、作者账号与外部交稿对接（所有密钥均加密落库，作者端不可见）
          </p>
        </div>

        <div className="flex flex-wrap bg-subtle border border-line rounded-xl p-1 gap-1">
          {([
            ['models', '模型通道与配置', <Cpu className="w-3.5 h-3.5" key="m" />],
            ['editor_ai', '正文工具默认', <Settings2 className="w-3.5 h-3.5" key="ea" />],
            ['cover_gen', '封面生图', <ImageIcon className="w-3.5 h-3.5" key="img" />],
            ['web_search', '联网搜索', <Globe className="w-3.5 h-3.5" key="ws" />],
            ['users', '账号管理', <Users className="w-3.5 h-3.5" key="u" />],
            ['webhook', '外部交稿对接', <Send className="w-3.5 h-3.5" key="w" />],
          ] as const).map(([key, label, icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-3.5 py-1.5 text-xs rounded-lg flex items-center gap-1.5 transition cursor-pointer ${
                tab === key
                  ? 'bg-paper text-brand font-semibold shadow-xs'
                  : 'text-ink-secondary hover:text-ink font-medium'
              }`}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div
          className={`px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between ${
            notice.type === 'error'
              ? 'bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-300'
              : 'bg-brand-soft border-brand-border text-brand'
          }`}
        >
          <span>{notice.message}</span>
          <button type="button" onClick={() => setNotice(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {testResult && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs space-y-1 ${
            testResult.ok
              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
              : 'bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-300'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 font-semibold tabular-nums">
              {testResult.ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
              <span>
                实测结果：{testResult.message}（耗时 {testResult.latencyMs}ms）
              </span>
            </div>
            <button type="button" onClick={() => setTestResult(null)} className="cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {testResult.sampleText && (
            <div className="text-[11px] opacity-90">正文样例：{testResult.sampleText}</div>
          )}
          {testResult.sampleReasoning && (
            <div className="text-[11px] opacity-90">思考样例：{testResult.sampleReasoning}</div>
          )}
        </div>
      )}

      {/* TAB 1: 模型通道与模型列表 */}
      {tab === 'models' && (
        <div className="space-y-5">
          <section className="bg-paper rounded-xl border border-line shadow-card p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-ink">一、API 通道（中转站 / 官方）</h2>
                <p className="text-[11px] text-ink-muted mt-0.5">
                  中转站推荐使用 OpenAI 兼容协议；支持原生 Claude / Gemini / OpenAI Responses 通道
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setEditingProv(null);
                  setProvName('');
                  setProvProtocol('openai_compatible');
                  setProvBaseUrl('');
                  setProvApiKey('');
                  setProvCustomHeaders('');
                  setProvClearHeaders(false);
                  setProvError('');
                  setProvOpen(true);
                }}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover flex items-center gap-1 shrink-0 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>新增通道</span>
              </button>
            </div>

            {providers.length === 0 ? (
              <div className="text-xs text-ink-muted py-6 text-center border border-dashed border-line-strong rounded-xl">
                暂未配置 API 通道，请先点击「新增通道」填入你的中转站地址与密钥。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {providers.map((p) => (
                  <div
                    key={p.id}
                    className="border border-line rounded-xl p-3.5 flex items-center justify-between gap-3 bg-surface"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-sm text-ink">{p.name}</span>
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-brand-soft text-brand font-medium">
                          {PROTOCOL_LABELS[p.protocol] || p.protocol}
                        </span>
                        <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">
                          {p.hasApiKey ? '密钥已加密' : '未设密钥'}
                        </span>
                      </div>
                      <div className="text-[11px] text-ink-muted truncate mt-1">{p.baseUrl}</div>
                      {p.hasCustomHeaders && (
                        <div className="text-[10.5px] text-ink-secondary mt-0.5 truncate">
                          已加密附加头：{p.customHeaderNames.join('、')}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={testingKey === p.id}
                        onClick={() => void runTest(p.id)}
                        className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong bg-paper hover:border-brand-border text-ink-secondary hover:text-brand flex items-center gap-1 transition cursor-pointer"
                      >
                        <Play className="w-3 h-3 text-brand" />
                        <span>{testingKey === p.id ? '测速中' : '测连通'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingProv(p);
                          setProvName(p.name);
                          setProvProtocol(p.protocol);
                          setProvBaseUrl(p.baseUrl);
                          setProvApiKey('');
                          setProvCustomHeaders('');
                          setProvClearHeaders(false);
                          setProvError('');
                          setProvOpen(true);
                        }}
                        className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong bg-paper text-ink-secondary hover:border-brand-border hover:text-ink transition cursor-pointer"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDialog({
                            mode: 'confirm',
                            danger: true,
                            title: `删除通道「${p.name}」？`,
                            description: '删除该通道会同时移除其下属的全部模型配置，此操作不可恢复。',
                            confirmLabel: '确认删除',
                            onConfirm: async () => {
                              await apiFetch(`/api/admin/providers/${p.id}`, { method: 'DELETE' });
                              setNotice({ type: 'success', message: `已删除通道「${p.name}」` });
                              void Promise.all([
                                loadProviders(),
                                loadModels(),
                                ...(loadedDomainsRef.current.cover_gen ? [loadImageConfig()] : []),
                              ]).catch(() => {});
                            },
                          })
                        }
                        className="p-1.5 text-ink-muted hover:text-red-500 cursor-pointer"
                        title="删除通道"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="bg-paper rounded-xl border border-line shadow-card p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-ink">二、可用模型清单（对作者端开放）</h2>
                <p className="text-[11px] text-ink-muted mt-0.5">
                  建议指定一个「默认写作模型」（主力文笔）和一个「默认记忆模型」（便宜快速，负责后台整理章摘要）
                </p>
              </div>
              <button
                type="button"
                disabled={providers.length === 0}
                onClick={() => {
                  setEditingModel(null);
                  setMProviderId(providers[0]?.id || '');
                  setMModelId('');
                  setMDisplayName('');
                  setMContextLimit(128000);
                  setMMaxOut(8192);
                  setMReasoning(false);
                  setMReasoningFormat('auto');
                  setMSupportsTemp(true);
                  setMMaxTemp(2.0);
                  setMDefaultChat(models.length === 0);
                  setMDefaultMem(models.length === 0);
                  setModelError('');
                  setModelOpen(true);
                }}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:opacity-40 flex items-center gap-1 shrink-0 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加模型</span>
              </button>
            </div>

            {models.length === 0 ? (
              <div className="text-xs text-ink-muted py-6 text-center border border-dashed border-line-strong rounded-xl">
                暂未添加模型，添加后作者即可在「小豹」底部下拉选择。
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-surface border-b border-line text-[11.5px] text-ink-muted">
                      <th className="py-2.5 px-3 font-medium">展示名称 / 模型 ID</th>
                      <th className="py-2.5 px-3 font-medium">所属通道</th>
                      <th className="py-2.5 px-3 font-medium">思考 / 温度能力</th>
                      <th className="py-2.5 px-3 font-medium">默认角色</th>
                      <th className="py-2.5 px-3 font-medium text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {models.map((m) => (
                      <tr key={m.id} className="hover:bg-surface/60 transition">
                        <td className="py-3 px-3">
                          <div className="font-semibold text-ink">{m.displayName}</div>
                          <div className="text-[11px] text-ink-muted font-mono">{m.modelId}</div>
                        </td>
                        <td className="py-3 px-3 text-ink-secondary">{m.providerName}</td>
                        <td className="py-3 px-3 text-[11px] text-ink-secondary">
                          <div>
                            思考：
                            {m.supportsReasoning
                              ? `支持（${REASONING_FORMAT_LABELS[m.reasoningFormat] || m.reasoningFormat}）`
                              : '普通模型'}
                          </div>
                          <div className="tabular-nums">
                            温度：{m.supportsTemperature ? `0 ~ ${m.maxTemperature}` : '不支持调节'}
                          </div>
                        </td>
                        <td className="py-3 px-3 space-x-1 whitespace-nowrap">
                          {m.isDefaultChat && (
                            <span className="text-[10.5px] px-2 py-0.5 rounded bg-brand-soft text-brand font-medium">
                              默认写作
                            </span>
                          )}
                          {m.isDefaultMemory && (
                            <span className="text-[10.5px] px-2 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                              默认记忆
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={testingKey === `${m.providerId}:${m.modelId}`}
                            onClick={() => void runTest(m.providerId, m.modelId, m.reasoningFormat)}
                            className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong text-ink-secondary hover:border-brand-border hover:text-brand transition cursor-pointer"
                          >
                            {testingKey === `${m.providerId}:${m.modelId}` ? '实测中...' : '一键实测'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingModel(m);
                              setMProviderId(m.providerId);
                              setMModelId(m.modelId);
                              setMDisplayName(m.displayName);
                              setMContextLimit(m.contextLimit);
                              setMMaxOut(m.maxOutputTokens);
                              setMReasoning(m.supportsReasoning);
                              setMReasoningFormat(m.reasoningFormat);
                              setMSupportsTemp(m.supportsTemperature);
                              setMMaxTemp(m.maxTemperature);
                              setMDefaultChat(m.isDefaultChat);
                              setMDefaultMem(m.isDefaultMemory);
                              setModelError('');
                              setModelOpen(true);
                            }}
                            className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong text-ink-secondary hover:border-brand-border hover:text-ink transition cursor-pointer"
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setDialog({
                                mode: 'confirm',
                                danger: true,
                                title: `删除模型「${m.displayName}」？`,
                                description: '删除后作者端将无法继续选择该模型。',
                                confirmLabel: '确认删除',
                                onConfirm: async () => {
                                  await apiFetch(`/api/admin/models/${m.id}`, { method: 'DELETE' });
                                  setNotice({ type: 'success', message: `已删除模型「${m.displayName}」` });
                                  void loadModels().catch(() => {});
                                },
                              })
                            }
                            className="p-1 text-ink-muted hover:text-red-500 cursor-pointer align-middle"
                            title="删除模型"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 1.5: 专门封面生图接口（主备双通道 + 自动切换 + 一键互换） */}
      {tab === 'cover_gen' && (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 items-start">
          <section className="lg:col-span-3 bg-paper rounded-xl border border-line shadow-card p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-ink flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-brand" />
                  <span>专用作品封面生图接口（主备双通道）</span>
                </h2>
                <p className="text-xs text-ink-muted mt-1 leading-relaxed">
                  可直接关联已接入的 API 通道（自动复用密钥，免重复填写）。主力模型出错时会自动切换到备用模型继续绘制，也支持一键互换主备。
                </p>
              </div>
              <button
                type="button"
                onClick={handleSwapImageSlots}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-line-strong bg-surface hover:border-brand-border hover:text-brand text-ink-secondary flex items-center gap-1.5 shrink-0 transition cursor-pointer"
                title="一键将主力生图与备用生图互换"
              >
                <ArrowLeftRight className="w-3.5 h-3.5 text-brand" />
                <span>主备一键互换</span>
              </button>
            </div>

            <form onSubmit={(e) => void saveImageConfig(e)} className="space-y-4">
              {/* 全局开关 */}
              <div className="space-y-2.5 bg-surface border border-line rounded-xl p-3.5">
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                  <span className="text-xs font-medium text-ink">启用封面生图功能</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={imageCfg.enabled}
                    onClick={() => setImageCfg((prev) => ({ ...prev, enabled: !prev.enabled }))}
                    className={`w-9 h-5 rounded-full transition relative cursor-pointer ${
                      imageCfg.enabled ? 'bg-brand-solid' : 'bg-line-strong'
                    }`}
                  >
                    <span
                      className={`w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all shadow-xs ${
                        imageCfg.enabled ? 'left-4.5' : 'left-0.5'
                      }`}
                    />
                  </button>
                </label>
              </div>

              {/* 主力 / 备用双槽位卡片 */}
              {([
                {
                  key: 'primary' as const,
                  title: '主力生图（优先使用）',
                  badge: '主力',
                  badgeCls: 'bg-brand-soft text-brand',
                  slot: imageCfg.primary,
                  keyInput: primaryKeyInput,
                  setKeyInput: setPrimaryKeyInput,
                  enabled: true,
                },
                {
                  key: 'fallback' as const,
                  title: '备用生图（主力失败时自动切换）',
                  badge: '备用',
                  badgeCls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
                  slot: imageCfg.fallback,
                  keyInput: fallbackKeyInput,
                  setKeyInput: setFallbackKeyInput,
                  enabled: imageCfg.fallbackEnabled,
                },
              ]).map((item) => {
                const linkedProv = item.slot.providerId
                  ? providers.find((p) => p.id === item.slot.providerId)
                  : null;
                const canTest =
                  Boolean(item.slot.modelId.trim()) &&
                  (Boolean(linkedProv) || Boolean(item.slot.baseUrl.trim()));
                const isTestingThis = imageTestingSlot === item.key;

                return (
                  <div
                    key={item.key}
                    className={`rounded-xl border p-4 space-y-3.5 transition ${
                      item.key === 'primary'
                        ? 'border-brand-border/80 bg-surface/55'
                        : 'border-line bg-surface/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`text-[10.5px] px-2 py-0.5 rounded font-semibold ${item.badgeCls}`}>
                          {item.badge}
                        </span>
                        <span className="text-xs font-semibold text-ink">{item.title}</span>
                      </div>

                      <div className="flex items-center gap-2">
                        {item.key === 'fallback' && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={imageCfg.fallbackEnabled}
                            onClick={() =>
                              setImageCfg((prev) => ({
                                ...prev,
                                fallbackEnabled: !prev.fallbackEnabled,
                              }))
                            }
                            className={`w-8 h-4.5 rounded-full transition relative cursor-pointer ${
                              imageCfg.fallbackEnabled ? 'bg-brand-solid' : 'bg-line-strong'
                            }`}
                            title="启用备用自动切换"
                          >
                            <span
                              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-0.5 transition-all shadow-xs ${
                                imageCfg.fallbackEnabled ? 'left-4' : 'left-0.5'
                              }`}
                            />
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={Boolean(imageTestingSlot) || !canTest}
                          onClick={() => void testImageConfig(item.key)}
                          className="px-2.5 py-1 text-[11px] font-medium rounded-lg border border-line-strong bg-paper hover:border-brand-border hover:text-brand text-ink-secondary disabled:opacity-45 flex items-center gap-1 transition cursor-pointer"
                        >
                          <Play className="w-3 h-3 text-brand" />
                          <span>{isTestingThis ? '试画中…' : `实测${item.badge}`}</span>
                        </button>
                      </div>
                    </div>

                    <div className={item.enabled ? 'space-y-3' : 'space-y-3 opacity-45 pointer-events-none'}>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-ink-secondary mb-1">通道来源</label>
                          <CustomSelect
                            value={item.slot.providerId || '__custom__'}
                            onChange={(val) => {
                              if (val === '__custom__') {
                                updateImageSlot(item.key, { providerId: null, providerName: undefined });
                              } else {
                                const p = providers.find((x) => x.id === val);
                                const isBailian = Boolean(
                                  p && /aliyun|dashscope|百炼/i.test(`${p.name} ${p.baseUrl}`),
                                );
                                updateImageSlot(item.key, {
                                  providerId: val,
                                  providerName: p?.name,
                                  baseUrl: p?.baseUrl || '',
                                  hasApiKey: Boolean(p?.hasApiKey),
                                  protocol: isBailian ? 'dashscope_multimodal' : 'openai_images',
                                  size: isBailian ? '1140x1472' : '1024x1536',
                                });
                              }
                            }}
                            className="w-full"
                            options={[
                              ...providers.map((p) => ({
                                value: p.id,
                                label: `复用通道：${p.name}`,
                                description: p.baseUrl,
                              })),
                              {
                                value: '__custom__',
                                label: '自定义独立生图接口',
                                description: '手动填写单独的地址与 API Key',
                              },
                            ]}
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] text-ink-secondary mb-1">生图接口协议</label>
                          <CustomSelect
                            value={item.slot.protocol}
                            onChange={(val) =>
                              updateImageSlot(item.key, { protocol: val as ImageGenProtocol })
                            }
                            className="w-full"
                            maxMenuWidth={380}
                            options={[
                              {
                                value: 'openai_images',
                                label: 'OpenAI 兼容生图（/images/generations）',
                                description: '适配 gpt-image-2.6 / gpt-image-1 / Flux 等',
                              },
                              {
                                value: 'dashscope_multimodal',
                                label: '阿里百炼原生生图（DashScope）',
                                description: '适配 wan2.7-image-pro / qwen-image-*',
                              },
                              {
                                value: 'openai_chat_image',
                                label: '中转站对话生图（/chat/completions）',
                                description: '适配 gemini-image / gpt-4o-image 等对话绘图',
                              },
                              {
                                value: 'google_gemini_image',
                                label: 'Google Gemini 原生生图',
                                description: '适配 gemini-2.5-flash-image 等原生多模态接口',
                              },
                            ]}
                          />
                        </div>
                      </div>

                      {linkedProv ? (
                        <div className="text-[11px] text-ink-muted bg-paper border border-line rounded-lg px-3 py-1.5 flex items-center justify-between gap-2">
                          <span className="truncate">
                            已自动复用「{linkedProv.name}」地址与加密密钥：{linkedProv.baseUrl}
                          </span>
                          <span className="text-emerald-600 dark:text-emerald-400 shrink-0">免填密钥</span>
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-[11px] text-ink-secondary mb-1">
                              接口地址（Base URL）
                            </label>
                            <input
                              type="url"
                              required={imageCfg.enabled && item.enabled && !item.slot.providerId}
                              value={item.slot.baseUrl}
                              onChange={(e) =>
                                updateImageSlot(item.key, { baseUrl: e.target.value })
                              }
                              placeholder="https://your-relay.com/v1"
                              className={inputCls}
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] text-ink-secondary mb-1">
                              API Key（{item.slot.hasApiKey ? '已加密保存，留空沿用' : '必填'}）
                            </label>
                            <input
                              type="password"
                              required={
                                imageCfg.enabled &&
                                item.enabled &&
                                !item.slot.providerId &&
                                !item.slot.hasApiKey
                              }
                              value={item.keyInput}
                              onChange={(e) => item.setKeyInput(e.target.value)}
                              placeholder={item.slot.hasApiKey ? '留空沿用已保存密钥' : 'sk-...'}
                              className={inputCls}
                            />
                          </div>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-ink-secondary mb-1">生图模型 ID</label>
                          <input
                            type="text"
                            required={imageCfg.enabled && item.enabled}
                            value={item.slot.modelId}
                            onChange={(e) => updateImageSlot(item.key, { modelId: e.target.value })}
                            placeholder={
                              item.slot.protocol === 'dashscope_multimodal'
                                ? '如：wan2.7-image-pro'
                                : '如：gpt-image-2.6-sunburst'
                            }
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-ink-secondary mb-1">
                            封面尺寸（3:4 竖版推荐）
                          </label>
                          <CustomSelect
                            value={item.slot.size}
                            onChange={(val) => updateImageSlot(item.key, { size: val })}
                            className="w-full"
                            options={[
                              { value: '1024x1536', label: '1024×1536（GPT 3:4 竖版推荐）' },
                              { value: '1140x1472', label: '1140×1472（百炼 3:4 竖版推荐）' },
                              { value: '768x1024', label: '768×1024（3:4 轻量竖版）' },
                              { value: '1024x1792', label: '1024×1792（长竖版）' },
                              { value: '1024x1024', label: '1024×1024（通用方图）' },
                              { value: 'auto', label: '由模型默认决定' },
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="submit"
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer shadow-xs"
                >
                  保存生图配置
                </button>
              </div>
            </form>
          </section>

          <section className="lg:col-span-2 bg-paper rounded-xl border border-line shadow-card p-5 space-y-3">
            <h3 className="text-xs font-semibold text-ink">实测预览效果</h3>
            {imageTestResult ? (
              <div className="space-y-3">
                <div
                  className={`px-3 py-2 rounded-lg border text-xs flex items-center gap-1.5 ${
                    imageTestResult.ok
                      ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                      : 'bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-300'
                  }`}
                >
                  {imageTestResult.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 shrink-0" />
                  )}
                  <span className="break-words">
                    {imageTestResult.message}
                    {imageTestResult.latencyMs > 0
                      ? `（${(imageTestResult.latencyMs / 1000).toFixed(1)}s）`
                      : ''}
                  </span>
                </div>
                {imageTestResult.previewDataUrl && (
                  <div className="aspect-[3/4] max-w-[260px] mx-auto rounded-xl overflow-hidden border border-line shadow-card bg-surface">
                    <img
                      src={imageTestResult.previewDataUrl}
                      alt="生图实测预览"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="aspect-[3/4] max-w-[260px] mx-auto rounded-xl border border-dashed border-line-strong bg-surface/70 flex flex-col items-center justify-center p-5 text-center text-xs text-ink-muted gap-2">
                <ImageIcon className="w-7 h-7 text-ink-muted/60" />
                <span>
                  点左侧「实测主力」或「实测备用」可分别试画一张 3:4 书封并立刻预览
                </span>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: 账号管理 */}
      {tab === 'users' && (
        <section className="bg-paper rounded-xl border border-line shadow-card p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink tabular-nums">
              作者与管理员账号（共 {users.length} 个）
            </h2>
            <button
              type="button"
              onClick={() => {
                setUserError('');
                setUserOpen(true);
              }}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover flex items-center gap-1 transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新建账号</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left border-collapse text-xs">
              <thead>
                <tr className="bg-surface border-b border-line text-[11.5px] text-ink-muted">
                  <th className="py-2.5 px-3 font-medium">笔名 / 登录账号</th>
                  <th className="py-2.5 px-3 font-medium">角色</th>
                  <th className="py-2.5 px-3 font-medium">状态</th>
                  <th className="py-2.5 px-3 font-medium">创建时间</th>
                  <th className="py-2.5 px-3 font-medium text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-surface/60 transition">
                    <td className="py-3 px-3">
                      <div className="font-semibold text-ink">{u.displayName}</div>
                      <div className="text-[11px] text-ink-muted font-mono">{u.username}</div>
                    </td>
                    <td className="py-3 px-3">
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded-md ${
                          u.role === 'admin'
                            ? 'bg-brand-soft text-brand font-medium'
                            : 'bg-subtle text-ink-secondary'
                        }`}
                      >
                        {u.role === 'admin' ? '管理员' : '作者'}
                      </span>
                    </td>
                    <td className="py-3 px-3">
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                          u.status === 'active'
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-red-600 dark:text-red-300'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            u.status === 'active' ? 'bg-emerald-500' : 'bg-red-500'
                          }`}
                        />
                        {u.status === 'active' ? '正常' : '已停用'}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-ink-muted whitespace-nowrap tabular-nums">
                      {new Date(u.createdAt).toLocaleDateString('zh-CN')}
                    </td>
                    <td className="py-3 px-3 text-right space-x-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => requestResetUserPassword(u)}
                        className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong text-ink-secondary hover:border-brand-border hover:text-brand inline-flex items-center gap-1 transition cursor-pointer"
                      >
                        <KeyRound className="w-3 h-3" />
                        <span>重置密码</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => requestToggleUserStatus(u)}
                        className={`px-2.5 py-1 text-[11px] rounded-lg border transition cursor-pointer ${
                          u.status === 'active'
                            ? 'border-red-500/30 text-red-600 dark:text-red-300 hover:bg-red-500/10'
                            : 'border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10'
                        }`}
                      >
                        {u.status === 'active' ? '停用' : '启用'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB 3: 外部交稿对接 */}
      {tab === 'editor_ai' && (
        <section className="rounded-2xl border border-line bg-paper p-5 shadow-card space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-ink">正文工具全站默认设置</h2>
            <p className="text-xs text-ink-muted mt-0.5">
              配置编辑器顶部「续写正文、推进剧情、纠错润色、防吃书审稿、润色选段」的全站默认模型（未指定时自动优先选用 Gemini4hy）与默认提示词；作者也可在个人设置中单独覆盖。
            </p>
          </div>
          <EditorAiSettingsForm mode="admin" />
        </section>
      )}

      {tab === 'web_search' && (() => {
        const currentTargetMatchesSaved =
          webSearchCfg.provider === savedWebSearchTarget.provider &&
          webSearchCfg.baseUrl.trim() === savedWebSearchTarget.baseUrl;
        const effectiveHasSavedKey = currentTargetMatchesSaved && savedWebSearchTarget.hasApiKey;
        const effectiveMaskedKey = currentTargetMatchesSaved ? savedWebSearchTarget.maskedApiKey : '';
        const resetDraftKeyAndTest = () => {
          webSearchTestSeqRef.current += 1;
          setWebSearchTesting(false);
          setWebSearchKeyInput('');
          setWebSearchClearKey(false);
          setWebSearchTestResult(null);
        };
        return (
        <div className="bg-surface border border-line rounded-2xl p-6 space-y-5 max-w-2xl">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-ink flex items-center gap-2">
                <Globe className="w-4 h-4 text-brand" />
                <span>自由对话联网搜索配置</span>
              </h2>
              <p className="text-xs text-ink-muted mt-1 leading-relaxed">
                仅在「自由对话」中按需开启使用，不影响小豹深度写稿。默认内置免费的必应公开检索，开箱即用；也可随时切换为 Tavily、博查或 Serper 官方接口。
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-ink shrink-0 cursor-pointer">
              <input
                type="checkbox"
                checked={webSearchCfg.enabled}
                onChange={(e) =>
                  setWebSearchCfg((prev) => ({ ...prev, enabled: e.target.checked }))
                }
                className="w-4 h-4 accent-indigo-600 rounded"
              />
              <span>全站开启联网</span>
            </label>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-xs text-ink-secondary mb-1.5">搜索引擎渠道</label>
              <CustomSelect
                value={webSearchCfg.provider}
                onChange={(val) => {
                  const nextProvider = val as WebSearchProvider;
                  if (nextProvider !== webSearchCfg.provider) {
                    setWebSearchCfg((prev) => ({
                      ...prev,
                      provider: nextProvider,
                      baseUrl: '',
                    }));
                    resetDraftKeyAndTest();
                  }
                }}
                className="w-full"
                options={WEB_SEARCH_PROVIDER_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
              />
              <p className="text-[11px] text-ink-muted mt-1.5">
                {
                  WEB_SEARCH_PROVIDER_OPTIONS.find((o) => o.value === webSearchCfg.provider)
                    ?.hint
                }
              </p>
            </div>

            {WEB_SEARCH_PROVIDER_OPTIONS.find((o) => o.value === webSearchCfg.provider)
              ?.requiresKey && (
              <div className="space-y-1.5">
                <label className="block text-xs text-ink-secondary">
                  接口密钥（API Key）
                  {effectiveHasSavedKey && !webSearchClearKey && (
                    <span className="ml-2 text-emerald-600 dark:text-emerald-400">
                      已加密保存：{effectiveMaskedKey}
                    </span>
                  )}
                </label>
                <input
                  type="password"
                  value={webSearchKeyInput}
                  onChange={(e) => {
                    webSearchTestSeqRef.current += 1;
                    setWebSearchTesting(false);
                    setWebSearchTestResult(null);
                    setWebSearchKeyInput(e.target.value);
                    if (e.target.value) setWebSearchClearKey(false);
                  }}
                  placeholder={
                    effectiveHasSavedKey && !webSearchClearKey
                      ? '留空则保持当前已保存密钥不变'
                      : '粘贴该搜索引擎的 API Key'
                  }
                  className={inputCls}
                />
                {effectiveHasSavedKey && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-muted cursor-pointer">
                    <input
                      type="checkbox"
                      checked={webSearchClearKey}
                      onChange={(e) => {
                        webSearchTestSeqRef.current += 1;
                        setWebSearchTesting(false);
                        setWebSearchTestResult(null);
                        setWebSearchClearKey(e.target.checked);
                        if (e.target.checked) setWebSearchKeyInput('');
                      }}
                    />
                    <span>保存时清除已存密钥</span>
                  </label>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs text-ink-secondary mb-1">
                自定义接口地址（可选，留空走官方默认地址）
              </label>
              <input
                type="url"
                value={webSearchCfg.baseUrl}
                onChange={(e) => {
                  const nextUrl = e.target.value;
                  const changedTrimmed = nextUrl.trim() !== webSearchCfg.baseUrl.trim();
                  setWebSearchCfg((prev) => ({ ...prev, baseUrl: nextUrl }));
                  if (changedTrimmed) {
                    resetDraftKeyAndTest();
                  }
                }}
                placeholder={
                  WEB_SEARCH_PROVIDER_OPTIONS.find((o) => o.value === webSearchCfg.provider)
                    ?.defaultUrl || 'https://...'
                }
                className={inputCls}
              />
            </div>

            <div className="pt-2 border-t border-line flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-1 min-w-[220px]">
                <input
                  type="text"
                  value={webSearchTestQuery}
                  onChange={(e) => {
                    webSearchTestSeqRef.current += 1;
                    setWebSearchTesting(false);
                    setWebSearchTestResult(null);
                    setWebSearchTestQuery(e.target.value);
                  }}
                  placeholder="输入测试关键词…"
                  className={inputCls}
                />
                <button
                  type="button"
                  disabled={webSearchTesting}
                  onClick={async () => {
                    const mySeq = ++webSearchTestSeqRef.current;
                    const trimmedKey = webSearchKeyInput.trim();
                    setWebSearchTesting(true);
                    setWebSearchTestResult(null);
                    try {
                      const res = await testAdminWebSearch({
                        query: webSearchTestQuery.trim() || '明朝锦衣卫官职',
                        provider: webSearchCfg.provider,
                        baseUrl: webSearchCfg.baseUrl.trim(),
                        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                        ...(effectiveHasSavedKey && webSearchClearKey && !trimmedKey
                          ? { clearApiKey: true }
                          : {}),
                      });
                      if (webSearchTestSeqRef.current !== mySeq) return;
                      setWebSearchTestResult(res);
                    } catch (err) {
                      if (webSearchTestSeqRef.current !== mySeq) return;
                      setWebSearchTestResult({
                        ok: false,
                        provider: webSearchCfg.provider,
                        providerLabel: webSearchCfg.provider,
                        query: webSearchTestQuery,
                        resultCount: 0,
                        elapsedMs: 0,
                        samples: [],
                        error: err instanceof Error ? err.message : '测试失败',
                      });
                    } finally {
                      if (webSearchTestSeqRef.current === mySeq) {
                        setWebSearchTesting(false);
                      }
                    }
                  }}
                  className="px-3.5 py-2 text-xs rounded-lg border border-line-strong bg-paper hover:bg-hover text-ink shrink-0 flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{webSearchTesting ? '测试中…' : '测试联网'}</span>
                </button>
              </div>

              <button
                type="button"
                disabled={webSearchSaving}
                onClick={async () => {
                  setWebSearchSaving(true);
                  setNotice(null);
                  const trimmedKey = webSearchKeyInput.trim();
                  try {
                    const res = await updateAdminWebSearchConfig({
                      enabled: webSearchCfg.enabled,
                      provider: webSearchCfg.provider,
                      baseUrl: webSearchCfg.baseUrl.trim(),
                      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                      ...(effectiveHasSavedKey && webSearchClearKey && !trimmedKey
                        ? { clearApiKey: true }
                        : {}),
                    });
                    setWebSearchCfg(res.config);
                    setSavedWebSearchTarget({
                      provider: res.config.provider,
                      baseUrl: res.config.baseUrl.trim(),
                      hasApiKey: res.config.hasApiKey,
                      maskedApiKey: res.config.maskedApiKey,
                    });
                    setWebSearchKeyInput('');
                    setWebSearchClearKey(false);
                    setNotice({ type: 'success', message: '联网搜索配置已保存并立即生效' });
                  } catch (err) {
                    setNotice({
                      type: 'error',
                      message: err instanceof Error ? err.message : '保存联网搜索配置失败',
                    });
                  } finally {
                    setWebSearchSaving(false);
                  }
                }}
                className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer disabled:opacity-40"
              >
                {webSearchSaving ? '保存中…' : '保存配置'}
              </button>
            </div>

            {webSearchTestResult && (
              <div
                className={`p-3.5 rounded-xl border text-xs space-y-2 ${
                  webSearchTestResult.ok
                    ? 'bg-emerald-500/8 border-emerald-500/30 text-ink'
                    : 'bg-red-500/8 border-red-500/30 text-red-600 dark:text-red-300'
                }`}
              >
                <div className="flex items-center gap-2 font-medium">
                  {webSearchTestResult.ok ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 text-red-500 shrink-0" />
                  )}
                  <span>
                    {webSearchTestResult.ok
                      ? `连通正常：命中 ${webSearchTestResult.resultCount} 条结果（耗时 ${webSearchTestResult.elapsedMs}ms）`
                      : `测试失败：${webSearchTestResult.error || '请检查网络或密钥'}`}
                  </span>
                </div>
                {webSearchTestResult.samples.length > 0 && (
                  <ul className="space-y-1 pl-6 list-disc text-[11.5px] text-ink-secondary">
                    {webSearchTestResult.samples.map((s, idx) => (
                      <li key={idx} className="truncate">
                        {s.title}（{s.siteName}）
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
        );
      })()}

      {tab === 'webhook' && (
        <section className="bg-paper rounded-xl border border-line shadow-card p-6 max-w-xl">
          <h2 className="text-sm font-semibold text-ink mb-1">外部交稿对接</h2>
          <p className="text-xs text-ink-muted mb-4 leading-relaxed">
            未启用时，作者交稿只在本地留存整书 TXT / Word 存档；启用并填写地址与签名密钥后，每次交稿会自动推送到外部审稿系统，并支持外部通过{' '}
            <code className="bg-subtle text-ink px-1 py-0.5 rounded">POST /api/submissions/callback</code>{' '}
            回传审稿结果。
          </p>
          <form onSubmit={saveWebhook} className="space-y-4">
            <label className="flex items-center gap-2 text-xs font-medium cursor-pointer text-ink">
              <input
                type="checkbox"
                checked={webhook.enabled}
                onChange={(e) => setWebhook({ ...webhook, enabled: e.target.checked })}
                className="accent-brand"
              />
              <span>启用外部交稿同步推送</span>
            </label>

            {!webhook.enabled && (
              <div className="text-[11px] text-ink-muted bg-surface border border-line rounded-lg px-3 py-2">
                当前未启用外部推送。勾选上方开关后可配置接收地址与签名密钥。
              </div>
            )}

            <div className={webhook.enabled ? '' : 'opacity-55'}>
              <label className="block text-xs text-ink-secondary mb-1">外部接收接口地址</label>
              <input
                type="url"
                disabled={!webhook.enabled}
                required={webhook.enabled}
                value={webhook.webhookUrl}
                onChange={(e) => setWebhook({ ...webhook, webhookUrl: e.target.value })}
                placeholder="https://your-company.internal/api/novel-submissions"
                className={`${inputCls} disabled:opacity-60`}
              />
            </div>

            <div className={webhook.enabled ? '' : 'opacity-55'}>
              <label className="block text-xs text-ink-secondary mb-1">
                签名密钥（
                {webhook.hasWebhookSecret
                  ? '已加密保存，留空沿用原密钥'
                  : '启用推送时必填，用于校验审稿回调签名'}
                ）
              </label>
              <input
                type="password"
                disabled={!webhook.enabled}
                required={webhook.enabled && !webhook.hasWebhookSecret}
                value={webhookSecretInput}
                onChange={(e) => setWebhookSecretInput(e.target.value)}
                placeholder="输入新密钥以设置或更新"
                className={`${inputCls} disabled:opacity-60`}
              />
            </div>

            <button
              type="submit"
              className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
            >
              保存对接配置
            </button>
          </form>
        </section>
      )}

      {/* 新增/编辑通道弹窗 */}
      {provOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => setProvOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto p-6"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold">
                {editingProv ? '编辑 API 通道' : '新增 API 通道'}
              </h3>
              <button type="button" onClick={() => setProvOpen(false)} className="cursor-pointer">
                <X className="w-5 h-5 text-ink-muted hover:text-ink" />
              </button>
            </div>
            <form onSubmit={saveProvider} className="space-y-3.5">
              <div>
                <label className="block text-xs text-ink-secondary mb-1">通道名称</label>
                <input
                  type="text"
                  required
                  value={provName}
                  onChange={(e) => setProvName(e.target.value)}
                  placeholder="例如：主力聚合中转站"
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">接口协议</label>
                <CustomSelect
                  value={provProtocol}
                  onChange={(val) => setProvProtocol(val as ProviderProtocol)}
                  className="w-full"
                  options={[
                    { value: 'openai_compatible', label: 'OpenAI 兼容（绝大多数中转站）' },
                    { value: 'openai_responses', label: 'OpenAI Responses 协议' },
                    { value: 'anthropic', label: 'Anthropic (Claude) 原生协议' },
                    { value: 'google', label: 'Google (Gemini) 原生协议' },
                  ]}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">接口基础地址（Base URL）</label>
                <input
                  type="url"
                  required
                  value={provBaseUrl}
                  onChange={(e) => setProvBaseUrl(e.target.value)}
                  placeholder="https://api.example.com/v1"
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">
                  API Key（
                  {editingProv
                    ? '未修改地址时留空将沿用原密钥；若更换了地址请重新填写'
                    : '必填，加密存储'}
                  ）
                </label>
                <input
                  type="password"
                  required={!editingProv}
                  value={provApiKey}
                  onChange={(e) => setProvApiKey(e.target.value)}
                  placeholder="sk-..."
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">
                  附加请求头（可选，JSON 格式，加密保存且不回显原值）
                </label>
                <textarea
                  rows={2}
                  disabled={provClearHeaders}
                  value={provCustomHeaders}
                  onChange={(e) => setProvCustomHeaders(e.target.value)}
                  placeholder={
                    editingProv?.hasCustomHeaders
                      ? `已加密保存：${editingProv.customHeaderNames.join('、')}（留空沿用，填写则覆盖）`
                      : '{"X-Custom-Header": "value"}'
                  }
                  className={`${inputCls} font-mono disabled:opacity-45`}
                />
                {editingProv?.hasCustomHeaders && (
                  <label className="flex items-center gap-1.5 text-[11px] text-ink-secondary mt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={provClearHeaders}
                      onChange={(e) => setProvClearHeaders(e.target.checked)}
                      className="accent-brand"
                    />
                    <span>清空已保存的附加请求头</span>
                  </label>
                )}
              </div>

              {provError && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                  {provError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setProvOpen(false)}
                  className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
                >
                  保存通道
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* 新增/编辑模型弹窗 */}
      {modelOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => setModelOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold">
                {editingModel ? '编辑模型配置' : '添加可用模型'}
              </h3>
              <button type="button" onClick={() => setModelOpen(false)} className="cursor-pointer">
                <X className="w-5 h-5 text-ink-muted hover:text-ink" />
              </button>
            </div>
            <form onSubmit={saveModel} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">所属通道</label>
                  <CustomSelect
                    value={mProviderId}
                    onChange={setMProviderId}
                    className="w-full"
                    options={providers.map((p) => ({ value: p.id, label: p.name }))}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">作者端展示名称</label>
                  <input
                    type="text"
                    required
                    value={mDisplayName}
                    onChange={(e) => setMDisplayName(e.target.value)}
                    placeholder="例如：Claude 4 写作主力"
                    className={inputCls}
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">中转站/上游真实 Model ID</label>
                <input
                  type="text"
                  required
                  value={mModelId}
                  onChange={(e) => setMModelId(e.target.value)}
                  placeholder="例如：claude-sonnet-4-20250514 / deepseek-reasoner / gemini-2.5-pro"
                  className={`${inputCls} font-mono`}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">上下文上限（Token）</label>
                  <input
                    type="number"
                    min={2048}
                    value={mContextLimit}
                    onChange={(e) => setMContextLimit(Number(e.target.value))}
                    className={`${inputCls} tabular-nums`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">单次最大输出（Token）</label>
                  <input
                    type="number"
                    min={256}
                    value={mMaxOut}
                    onChange={(e) => setMMaxOut(Number(e.target.value))}
                    className={`${inputCls} tabular-nums`}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mReasoning}
                    onChange={(e) => setMReasoning(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>具备深度思考输出</span>
                </label>
                <CustomSelect
                  disabled={!mReasoning}
                  value={mReasoningFormat}
                  onChange={(val) => setMReasoningFormat(val as ReasoningFormat)}
                  className="w-full py-1.5"
                  options={[
                    { value: 'auto', label: '自动识别（字段 + think 标签）' },
                    { value: 'field', label: '仅流式思考字段' },
                    { value: 'think_tag', label: '仅正文 <think> 标签' },
                    { value: 'none', label: '不解析思考' },
                  ]}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mSupportsTemp}
                    onChange={(e) => setMSupportsTemp(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>支持调节温度参数</span>
                </label>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-ink-secondary">最高温度</span>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="2"
                    disabled={!mSupportsTemp}
                    value={mMaxTemp}
                    onChange={(e) => setMMaxTemp(Number(e.target.value))}
                    className="w-20 px-2 py-1 bg-surface border border-line-strong rounded-lg text-ink disabled:opacity-40 tabular-nums"
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-5 pt-1">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mDefaultChat}
                    onChange={(e) => setMDefaultChat(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>设为默认写作模型</span>
                </label>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mDefaultMem}
                    onChange={(e) => setMDefaultMem(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>设为默认记忆模型（推荐便宜快模型）</span>
                </label>
              </div>

              {modelError && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                  {modelError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModelOpen(false)}
                  className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
                >
                  保存模型
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* 新建账号弹窗 */}
      {userOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => setUserOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-sm max-h-[90vh] overflow-y-auto p-6"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold">新建账号</h3>
              <button type="button" onClick={() => setUserOpen(false)} className="cursor-pointer">
                <X className="w-5 h-5 text-ink-muted hover:text-ink" />
              </button>
            </div>
            <form onSubmit={createUser} className="space-y-3">
              <div>
                <label className="block text-xs text-ink-secondary mb-1">登录账号</label>
                <input
                  type="text"
                  required
                  value={uUsername}
                  onChange={(e) => setUUsername(e.target.value)}
                  placeholder="例如：zuozhe01"
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">笔名 / 姓名</label>
                <input
                  type="text"
                  required
                  value={uDisplayName}
                  onChange={(e) => setUDisplayName(e.target.value)}
                  placeholder="例如：清风作者"
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">初始密码（至少 6 位）</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={uPassword}
                  onChange={(e) => setUPassword(e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">角色</label>
                <CustomSelect
                  value={uRole}
                  onChange={(val) => setURole(val as UserRole)}
                  className="w-full"
                  options={[
                    { value: 'author', label: '作者（独立管理自己作品）' },
                    { value: 'admin', label: '管理员（可配置通道与账号）' },
                  ]}
                />
              </div>

              {userError && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                  {userError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUserOpen(false)}
                  className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
                >
                  创建账号
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
