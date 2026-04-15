/**
 * Hermes → Anthropic 兼容代理
 * 监听端口: 4000
 * 用法: 在 Claude Code 中设置 ANTHROPIC_BASE_URL=http://localhost:4000
 */

import express from 'express';
import { createServer } from 'http';
import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── 配置 ────────────────────────────────────────────────────────────────────

const PORT = 5080;
const AUTH_FILE = 'C:\\Users\\58226\\AppData\\Local\\hermes\\auth.json';
const HERMES_BASE = 'https://inference-api.nousresearch.com/v1';
const HERMES_MODEL = 'xiaomi/mimo-v2-pro';
const PORTAL_BASE = 'https://portal.nousresearch.com';
const CLIENT_ID = 'hermes-cli';

// ─── Token 管理 ───────────────────────────────────────────────────────────────

// access_token 提前 5 分钟视为将过期
const ACCESS_TOKEN_SKEW_MS = 5 * 60 * 1000;
// agent_key 提前 5 分钟视为将过期
const AGENT_KEY_SKEW_MS = 5 * 60 * 1000;
// mint agent_key 时要求剩余最少 TTL（秒）
const AGENT_KEY_MIN_TTL_SECONDS = 300;

function loadAuth() {
  try {
    return JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
  } catch (e) {
    console.error('[auth] 读取 auth.json 失败:', e.message);
    return null;
  }
}

function saveAuth(auth) {
  try {
    auth.updated_at = new Date().toISOString();
    writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), 'utf8');
  } catch (e) {
    console.error('[auth] 写入 auth.json 失败:', e.message);
  }
}

/** 从 credential_pool.nous 中取优先级最高的凭证 */
function getActiveCredential(auth) {
  const creds = auth?.credential_pool?.nous;
  if (!Array.isArray(creds) || creds.length === 0) return null;
  return [...creds].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))[0];
}

/** 判断一个 ISO 时间字符串是否已过期（含 skewMs 缓冲） */
function isExpiring(isoStr, skewMs = 0) {
  if (!isoStr) return true;
  const expiry = new Date(isoStr).getTime();
  return expiry - skewMs <= Date.now();
}

/**
 * 用 refresh_token 换取新的 access_token。
 * Nous 使用 OAuth 设备码流，刷新端点为 /api/oauth/token。
 * refresh_token 可能轮换，需要写回。
 */
async function refreshAccessToken(portalBase, clientId, refreshToken) {
  console.log('[auth] 正在刷新 access_token...');
  const resp = await fetch(`${portalBase}/api/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`access_token 刷新失败 (${resp.status}): ${text}`);
  }

  const data = await resp.json();
  if (!data.access_token) {
    throw new Error(`刷新响应缺少 access_token: ${JSON.stringify(data)}`);
  }
  return data; // { access_token, refresh_token?, expires_in, token_type, ... }
}

/**
 * 用 access_token mint 一个新的 agent_key（短期推理密钥）。
 * 端点: POST /api/oauth/agent-key
 * 响应字段: api_key, key_id, expires_at, expires_in, reused
 */
async function mintAgentKey(portalBase, accessToken, minTtlSeconds = AGENT_KEY_MIN_TTL_SECONDS) {
  console.log('[auth] 正在 mint agent_key...');
  const resp = await fetch(`${portalBase}/api/oauth/agent-key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ min_ttl_seconds: Math.max(60, minTtlSeconds) }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`mint agent_key 失败 (${resp.status}): ${text}`);
  }

  const data = await resp.json();
  if (!data.api_key) {
    throw new Error(`mint 响应缺少 api_key: ${JSON.stringify(data)}`);
  }
  return data; // { api_key, key_id, expires_at, expires_in, reused }
}

/**
 * 将刷新后的 token 状态同步写回到 auth.json 的两处：
 * - providers.nous (顶层状态)
 * - credential_pool.nous[i] (活跃凭证)
 */
function persistState(auth, cred, updates) {
  // 更新 credential_pool 中的凭证
  Object.assign(cred, updates);

  // 同步到 providers.nous
  const provState = auth.providers?.nous;
  if (provState) {
    Object.assign(provState, updates);
  }

  saveAuth(auth);
}

/**
 * 主入口：确保拿到一个仍然有效的 agent_key。
 * 完整流程：
 *   1. agent_key 未过期 → 直接返回
 *   2. access_token 将过期 → 用 refresh_token 刷新 → 写回
 *   3. agent_key 缺失/过期 → mint 新 key → 写回
 *   4. mint 失败（invalid_token）→ 再次刷新 access_token → 重试 mint
 */
async function getValidAgentKey() {
  const auth = loadAuth();
  if (!auth) throw new Error('无法加载 auth.json');

  const cred = getActiveCredential(auth);
  if (!cred) throw new Error('credential_pool.nous 中没有可用的凭证');

  // 从 auth.json 读取配置（允许不同部署使用不同地址）
  const portalBase = (cred.portal_base_url || auth.providers?.nous?.portal_base_url || PORTAL_BASE).replace(/\/$/, '');
  const clientId = cred.client_id || auth.providers?.nous?.client_id || CLIENT_ID;

  // ── Step 1: agent_key 仍有效，直接返回 ──────────────────────────────────────
  const agentKeyUsable =
    cred.agent_key &&
    !isExpiring(cred.agent_key_expires_at, AGENT_KEY_SKEW_MS);

  if (agentKeyUsable) {
    return cred.agent_key;
  }

  // ── Step 2: access_token 将过期则先刷新 ─────────────────────────────────────
  let accessToken = cred.access_token;

  if (isExpiring(cred.expires_at, ACCESS_TOKEN_SKEW_MS)) {
    const refreshTok = cred.refresh_token || auth.providers?.nous?.refresh_token;
    if (!refreshTok) {
      throw new Error('session 已过期且没有 refresh_token，请重新登录（hermes model）');
    }

    let refreshed;
    try {
      refreshed = await refreshAccessToken(portalBase, clientId, refreshTok);
    } catch (e) {
      throw new Error(`无法刷新 access_token: ${e.message}`);
    }

    const now = new Date();
    const expiresIn = Number(refreshed.expires_in) || 900;
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    accessToken = refreshed.access_token;

    // refresh_token 可能轮换（单次使用），必须持久化新的
    const newRefreshToken = refreshed.refresh_token || refreshTok;

    persistState(auth, cred, {
      access_token: accessToken,
      refresh_token: newRefreshToken,
      token_type: refreshed.token_type || 'Bearer',
      scope: refreshed.scope || cred.scope,
      obtained_at: now.toISOString(),
      expires_in: expiresIn,
      expires_at: expiresAt,
    });

    console.log('[auth] access_token 已刷新，过期时间:', expiresAt);
  }

  // ── Step 3: mint 新的 agent_key ───────────────────────────────────────────────
  let mintData;
  try {
    mintData = await mintAgentKey(portalBase, accessToken);
  } catch (mintErr) {
    // Step 4: mint 失败（invalid_token）→ 强制刷新 access_token 后重试
    const errMsg = mintErr.message || '';
    const looksLikeTokenError = /invalid_token|invalid_grant|401|403/.test(errMsg);

    if (looksLikeTokenError) {
      console.warn('[auth] mint 失败，尝试强制刷新 access_token 后重试...');
      const refreshTok = cred.refresh_token || auth.providers?.nous?.refresh_token;
      if (!refreshTok) throw mintErr;

      let refreshed;
      try {
        refreshed = await refreshAccessToken(portalBase, clientId, refreshTok);
      } catch (e) {
        throw new Error(`mint 失败后刷新 access_token 也失败: ${e.message}`);
      }

      const now = new Date();
      const expiresIn = Number(refreshed.expires_in) || 900;
      accessToken = refreshed.access_token;
      const newRefreshToken = refreshed.refresh_token || refreshTok;

      persistState(auth, cred, {
        access_token: accessToken,
        refresh_token: newRefreshToken,
        token_type: refreshed.token_type || 'Bearer',
        scope: refreshed.scope || cred.scope,
        obtained_at: now.toISOString(),
        expires_in: expiresIn,
        expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      });

      // 重试 mint
      mintData = await mintAgentKey(portalBase, accessToken);
    } else {
      throw mintErr;
    }
  }

  const now = new Date();
  persistState(auth, cred, {
    agent_key: mintData.api_key,
    agent_key_id: mintData.key_id,
    agent_key_expires_at: mintData.expires_at,
    agent_key_expires_in: mintData.expires_in,
    agent_key_reused: Boolean(mintData.reused),
    agent_key_obtained_at: now.toISOString(),
  });

  console.log(
    `[auth] agent_key 已${mintData.reused ? '复用' : 'mint'}，过期时间: ${mintData.expires_at}`
  );
  return mintData.api_key;
}

// ─── 格式转换：Anthropic → OpenAI ─────────────────────────────────────────────

function convertMessages(anthropicMessages, system) {
  const messages = [];

  if (system) {
    // system 可能是字符串或 content blocks 数组
    const systemText = typeof system === 'string'
      ? system
      : system.map(b => (b.type === 'text' ? b.text : '')).join('\n');
    messages.push({ role: 'system', content: systemText });
  }

  for (const msg of anthropicMessages) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
    } else if (Array.isArray(msg.content)) {
      const parts = [];
      for (const block of msg.content) {
        if (block.type === 'text') {
          parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          if (block.source?.type === 'base64') {
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
            });
          } else if (block.source?.type === 'url') {
            parts.push({ type: 'image_url', image_url: { url: block.source.url } });
          }
        } else if (block.type === 'tool_use') {
          // 工具调用在 assistant 消息里
          // 转成 OpenAI tool_calls 格式，稍后统一处理
          if (!msg._tool_calls) msg._tool_calls = [];
          msg._tool_calls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input) },
          });
        } else if (block.type === 'tool_result') {
          // 工具结果作为 tool 角色消息
          const resultText = Array.isArray(block.content)
            ? block.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
            : (block.content || '');
          messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: resultText });
        }
      }

      if (msg._tool_calls && msg._tool_calls.length > 0) {
        messages.push({ role: 'assistant', tool_calls: msg._tool_calls, content: parts.length > 0 ? parts : null });
      } else if (parts.length > 0) {
        messages.push({ role: msg.role, content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
      }
    }
  }

  return messages;
}

function convertTools(anthropicTools) {
  if (!anthropicTools || anthropicTools.length === 0) return undefined;
  return anthropicTools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

function buildOpenAIRequest(anthropicBody) {
  const { model, messages, system, max_tokens, temperature, top_p, stop_sequences, tools, tool_choice, stream } = anthropicBody;

  const oaiMessages = convertMessages(messages, system);
  const oaiTools = convertTools(tools);

  const req = {
    model: HERMES_MODEL,
    messages: oaiMessages,
    max_tokens: max_tokens || 8192,
    stream: stream === true,
  };

  if (temperature !== undefined) req.temperature = temperature;
  if (top_p !== undefined) req.top_p = top_p;
  if (stop_sequences && stop_sequences.length > 0) req.stop = stop_sequences;
  if (oaiTools) {
    req.tools = oaiTools;
    if (tool_choice) {
      if (tool_choice.type === 'auto') req.tool_choice = 'auto';
      else if (tool_choice.type === 'any') req.tool_choice = 'required';
      else if (tool_choice.type === 'tool') req.tool_choice = { type: 'function', function: { name: tool_choice.name } };
    }
  }

  return req;
}

// ─── 格式转换：OpenAI → Anthropic ─────────────────────────────────────────────

function oaiChoiceToAnthropicContent(choice) {
  const content = [];
  const msg = choice.message;

  // 处理推理模型的 reasoning 字段（如 mimo-v2-pro）
  const reasoning = msg.reasoning || msg.thinking;
  if (reasoning) {
    content.push({ type: 'thinking', thinking: reasoning });
  }

  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }

  // 如果 content 为空且有 reasoning，把 reasoning 作为文本兜底
  if (content.length === 0 && reasoning) {
    return [{ type: 'text', text: reasoning }];
  }

  if (msg.tool_calls && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      let inputObj = {};
      try { inputObj = JSON.parse(tc.function.arguments); } catch {}
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input: inputObj,
      });
    }
  }

  return content;
}

function oaiFinishToAnthropicStop(finishReason) {
  switch (finishReason) {
    case 'stop': return { stop_reason: 'end_turn', stop_sequence: null };
    case 'length': return { stop_reason: 'max_tokens', stop_sequence: null };
    case 'tool_calls': return { stop_reason: 'tool_use', stop_sequence: null };
    case 'content_filter': return { stop_reason: 'end_turn', stop_sequence: null };
    default: return { stop_reason: 'end_turn', stop_sequence: null };
  }
}

function buildAnthropicResponse(oaiBody, requestId) {
  const choice = oaiBody.choices?.[0];
  const content = oaiChoiceToAnthropicContent(choice);
  const { stop_reason, stop_sequence } = oaiFinishToAnthropicStop(choice?.finish_reason);

  return {
    id: requestId || `msg_${Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    content,
    model: oaiBody.model || HERMES_MODEL,
    stop_reason,
    stop_sequence,
    usage: {
      input_tokens: oaiBody.usage?.prompt_tokens || 0,
      output_tokens: oaiBody.usage?.completion_tokens || 0,
    },
  };
}

// ─── 流式转换 ─────────────────────────────────────────────────────────────────

async function streamOpenAIToAnthropic(oaiStream, res, requestId, inputModel) {
  const msgId = requestId || `msg_${Math.random().toString(36).slice(2)}`;

  const writeSSE = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // 发送 message_start
  writeSSE('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: inputModel || HERMES_MODEL,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  // content block 追踪
  let textBlockIndex = -1;
  let toolBlocks = {}; // id -> index
  let currentBlockIndex = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason = null;

  // 用于累积 tool call arguments
  let toolCallAccum = {}; // index -> { id, name, arguments }

  const reader = oaiStream.getReader();
  const decoder = new TextDecoder();
  let leftover = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      leftover += decoder.decode(value, { stream: true });
      const lines = leftover.split('\n');
      leftover = lines.pop(); // 保留不完整的行

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') break;

        let chunk;
        try { chunk = JSON.parse(raw); } catch { continue; }

        if (chunk.usage) {
          inputTokens = chunk.usage.prompt_tokens || inputTokens;
          outputTokens = chunk.usage.completion_tokens || outputTokens;
        }

        const choices = chunk.choices || [];
        for (const choice of choices) {
          const delta = choice.delta || {};

          if (choice.finish_reason) finishReason = choice.finish_reason;

          // 处理纯文本 delta
          if (delta.content) {
            if (textBlockIndex === -1) {
              textBlockIndex = currentBlockIndex++;
              writeSSE('content_block_start', {
                type: 'content_block_start',
                index: textBlockIndex,
                content_block: { type: 'text', text: '' },
              });
              writeSSE('ping', { type: 'ping' });
            }
            writeSSE('content_block_delta', {
              type: 'content_block_delta',
              index: textBlockIndex,
              delta: { type: 'text_delta', text: delta.content },
            });
          }

          // 处理 tool_calls delta
          if (delta.tool_calls && delta.tool_calls.length > 0) {
            for (const tcDelta of delta.tool_calls) {
              const tcIdx = tcDelta.index ?? 0;

              if (!toolCallAccum[tcIdx]) {
                toolCallAccum[tcIdx] = { id: '', name: '', arguments: '' };
              }
              const accum = toolCallAccum[tcIdx];

              if (tcDelta.id) accum.id = tcDelta.id;
              if (tcDelta.function?.name) accum.name += tcDelta.function.name;
              if (tcDelta.function?.arguments) accum.arguments += tcDelta.function.arguments;

              // 第一次见到这个 tool call 则开启 block
              if (!(tcIdx in toolBlocks) && accum.name) {
                const blockIdx = currentBlockIndex++;
                toolBlocks[tcIdx] = blockIdx;
                writeSSE('content_block_start', {
                  type: 'content_block_start',
                  index: blockIdx,
                  content_block: { type: 'tool_use', id: accum.id, name: accum.name, input: {} },
                });
              }

              // 发送 arguments 增量
              if (tcDelta.function?.arguments && tcIdx in toolBlocks) {
                writeSSE('content_block_delta', {
                  type: 'content_block_delta',
                  index: toolBlocks[tcIdx],
                  delta: { type: 'input_json_delta', partial_json: tcDelta.function.arguments },
                });
              }
            }
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  // 关闭所有打开的 content blocks
  if (textBlockIndex !== -1) {
    writeSSE('content_block_stop', { type: 'content_block_stop', index: textBlockIndex });
  }
  for (const blockIdx of Object.values(toolBlocks)) {
    writeSSE('content_block_stop', { type: 'content_block_stop', index: blockIdx });
  }

  const { stop_reason, stop_sequence } = oaiFinishToAnthropicStop(finishReason || 'stop');

  writeSSE('message_delta', {
    type: 'message_delta',
    delta: { stop_reason, stop_sequence },
    usage: { output_tokens: outputTokens },
  });

  writeSSE('message_stop', { type: 'message_stop' });
}

// ─── Express 服务器 ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: '50mb' }));

// 健康检查
app.get('/health', (req, res) => res.json({ status: 'ok', model: HERMES_MODEL }));

// 模型列表（Claude Code 会查询）
app.get('/v1/models', (req, res) => {
  res.json({
    data: [
      {
        id: 'claude-opus-4-5',
        object: 'model',
        created: 1700000000,
        owned_by: 'hermes-proxy',
        display_name: `Hermes:${HERMES_MODEL}`,
      },
      {
        id: 'claude-sonnet-4-5',
        object: 'model',
        created: 1700000000,
        owned_by: 'hermes-proxy',
        display_name: `Hermes:${HERMES_MODEL}`,
      },
      {
        id: 'claude-haiku-4-5',
        object: 'model',
        created: 1700000000,
        owned_by: 'hermes-proxy',
        display_name: `Hermes:${HERMES_MODEL}`,
      },
    ],
    object: 'list',
  });
});

// Anthropic Messages 端点
app.post('/v1/messages', async (req, res) => {
  const body = req.body;
  const isStream = body.stream === true;
  const requestId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  console.log(`[${new Date().toISOString()}] POST /v1/messages stream=${isStream} model=${body.model}`);

  let agentKey;
  try {
    agentKey = await getValidAgentKey();
  } catch (e) {
    console.error('[auth] 获取 token 失败:', e.message);
    return res.status(500).json({
      type: 'error',
      error: { type: 'authentication_error', message: e.message },
    });
  }

  const oaiBody = buildOpenAIRequest(body);

  if (isStream) {
    oaiBody.stream = true;
    // stream_options 可选，用于获取 usage
    oaiBody.stream_options = { include_usage: true };
  }

  let oaiResp;
  try {
    oaiResp = await fetch(`${HERMES_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentKey}`,
        'X-Request-Id': requestId,
      },
      body: JSON.stringify(oaiBody),
    });
  } catch (e) {
    console.error('[proxy] 上游请求失败:', e.message);
    return res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: `上游请求失败: ${e.message}` },
    });
  }

  if (!oaiResp.ok) {
    const text = await oaiResp.text();
    console.error(`[proxy] 上游错误 ${oaiResp.status}:`, text);
    return res.status(oaiResp.status).json({
      type: 'error',
      error: { type: 'api_error', message: text },
    });
  }

  if (!isStream) {
    const oaiData = await oaiResp.json();
    const anthropicData = buildAnthropicResponse(oaiData, requestId);
    return res.json(anthropicData);
  }

  if (isStream) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    try {
      await streamOpenAIToAnthropic(oaiResp.body, res, requestId, body.model);
    } catch (e) {
      console.error('[stream] 流式转换错误:', e.message);
    } finally {
      res.end();
    }
  }
});

// 捕获其他路径（方便调试）
app.use((req, res) => {
  console.log(`[unhandled] ${req.method} ${req.path}`);
  res.status(404).json({ type: 'error', error: { type: 'not_found', message: `路径 ${req.path} 不存在` } });
});

const server = createServer(app);
server.listen(PORT, '0.0.0.0', () => {
  // 获取本机局域网 IP
  import('os').then(({ networkInterfaces }) => {
    const lanIp = Object.values(networkInterfaces())
      .flat()
      .find(i => i.family === 'IPv4' && !i.internal)?.address || '(未知)';
    console.log(`
╔══════════════════════════════════════════════════╗
║      Hermes → Anthropic 代理已启动               ║
║                                                  ║
║  本机访问:  http://localhost:${PORT}                 ║
║  局域网:    http://${lanIp.padEnd(15, ' ')}:${PORT}      ║
║  上游模型:  ${HERMES_MODEL.padEnd(34, ' ')}║
║                                                  ║
║  在 Claude Code 中设置:                          ║
║  ANTHROPIC_BASE_URL=http://<本机IP>:${PORT}      ║
║  ANTHROPIC_API_KEY=hermes-proxy-key              ║
╚══════════════════════════════════════════════════╝
`);
  });
});

server.on('error', (e) => {
  console.error('服务器错误:', e.message);
  process.exit(1);
});
