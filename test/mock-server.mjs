// Zero-dependency OpenAI-compatible mock server for token-free testing.
// Supports both Chat Completions (/v1/chat/completions) and Responses API (/v1/responses).
//
// Usage:
//   node test/mock-server.mjs                 # normal mode, port 8787
//   MODE=mismatch node test/mock-server.mjs   # drop one %%N%% marker (exercise fallback)
//   MODE=notemp node test/mock-server.mjs     # 400 if request includes temperature (or model="mock-no-temp")
//   MODE=responses-only node test/mock-server.mjs # /chat/completions returns 404 pointing to /v1/responses (or model="mock-responses-only")
//   MODE=429 node test/mock-server.mjs        # always rate-limited
//   MODE=500 node test/mock-server.mjs        # always server error
//   MODE=slow node test/mock-server.mjs       # 3s delay per request (spinner/concurrency)
//   MODE=badkey node test/mock-server.mjs     # 401 unless Authorization: Bearer test
//   PORT=9000 node test/mock-server.mjs
//
// Point the userscript at: API Base URL = http://localhost:8787/v1, API key = test

import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const MODE = process.env.MODE || 'ok';

// CORS headers let the GM-less browser harness (test/harness.html) call us via
// fetch; the real userscript uses GM_xmlhttpRequest, which ignores CORS.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function reply(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...CORS });
  res.end(JSON.stringify(obj));
}

function chatResponse(content, model) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    model: model || 'mock',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function responsesPayload(content, model) {
  return {
    id: 'resp-mock',
    object: 'response',
    status: 'completed',
    error: null,
    model: model || 'mock',
    output: [
      { id: 'rs_mock', type: 'reasoning', summary: [] },
      {
        id: 'msg_mock',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: content, annotations: [] }],
      },
    ],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

function extractInputText(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) {
    const userMsg = [...input].reverse().find((m) => m && m.role === 'user');
    if (!userMsg) return null;
    if (typeof userMsg.content === 'string') return userMsg.content;
    if (Array.isArray(userMsg.content)) {
      return userMsg.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
    }
  }
  return null;
}

// Translate by prefixing each segment with 【譯】 so output is visually distinct.
function fakeTranslate(text) {
  return '【譯】' + text;
}

function buildContent(userMessage) {
  const markers = [...userMessage.matchAll(/%%\s*(\d+)\s*%%\n([\s\S]*?)(?=\n%%\s*\d+\s*%%|$)/g)];
  if (markers.length === 0) {
    // Single-paragraph request: translate everything after the prompt header.
    const m = /Translate the text below to [^:]+:\s*\n+([\s\S]*)$/.exec(userMessage);
    return fakeTranslate((m ? m[1] : userMessage).trim());
  }
  let segments = markers.map(([, idx, text]) => ({ idx, text: text.trim() }));
  if (MODE === 'mismatch' && segments.length > 1) {
    segments = segments.slice(0, -1); // drop the last marker → parse mismatch
  }
  return segments.map((s) => `%%${s.idx}%%\n${fakeTranslate(s.text)}`).join('\n');
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  const isChat = req.url.endsWith('/chat/completions');
  const isResponses = req.url.endsWith('/responses');
  if (req.method !== 'POST' || (!isChat && !isResponses)) {
    return reply(res, 404, { error: { message: `no route: ${req.method} ${req.url}` } });
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    if (MODE === '429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2', ...CORS });
      return res.end(JSON.stringify({ error: { message: 'mock rate limit exceeded' } }));
    }
    if (MODE === '500') {
      return reply(res, 500, { error: { message: 'mock internal server error' } });
    }
    if (MODE === 'badkey' && req.headers.authorization !== 'Bearer test') {
      return reply(res, 401, { error: { message: 'mock invalid API key' } });
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return reply(res, 400, { error: { message: 'invalid JSON body' } });
    }
    if (isChat && (MODE === 'responses-only' || payload.model === 'mock-responses-only')) {
      return reply(res, 404, {
        error: { message: 'This model is only supported in v1/responses and not in v1/chat/completions.' },
      });
    }
    if ((MODE === 'notemp' || payload.model === 'mock-no-temp') && 'temperature' in payload) {
      return reply(res, 400, {
        error: { message: "Unsupported parameter: 'temperature' is not supported with this model." },
      });
    }

    let userText;
    if (isResponses) {
      userText = extractInputText(payload.input);
      if (typeof userText !== 'string') return reply(res, 400, { error: { message: 'no input text' } });
    } else {
      const userMsg = [...(payload.messages || [])].reverse().find((m) => m.role === 'user');
      if (!userMsg) return reply(res, 400, { error: { message: 'no user message' } });
      userText = userMsg.content;
    }

    if (MODE === 'slow') await new Promise((r) => setTimeout(r, 3000));
    const content = buildContent(userText);
    const kind = isResponses ? 'responses' : 'chat';
    console.log(`[mock] ${kind} | ${payload.model} | ${userText.length} chars in | mode=${MODE}`);
    reply(res, 200, isResponses
      ? responsesPayload(content, payload.model)
      : chatResponse(content, payload.model));
  });
});

server.listen(PORT, () => {
  console.log(`[mock] OpenAI-compatible mock listening on http://localhost:${PORT}/v1 (mode=${MODE})`);
});
