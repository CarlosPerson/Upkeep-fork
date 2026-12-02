/**
 * Upkeep — Cloudflare Worker: GitHub Issues Creator + Discord Logger
 *
 * Cloudflare Worker Secrets (Settings -> Variables and Secrets -> Add Secret):
 * 1. GITHUB_TOKEN         : Fine-Grained PAT scoped ONLY to `LPauzies/Upkeep` (Issues: Read and write)
 * 2. DISCORD_WEBHOOK_URL  : (optional) Your Discord Webhook URL to log every newly created issue
 *
 * Security:
 * - Neither secret is ever stored in the extension or Git repository.
 * - Enforces extension-origin CORS, payload validation, per-IP rate limiting, and disabled Discord pings.
 */

const GITHUB_OWNER = 'LPauzies';
const GITHUB_REPO = 'Upkeep';
const MAX_BODY_BYTES = 6 * 1024;
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_REPORTS_PER_WINDOW = 3;
const MIN_COOLDOWN_MS = 20 * 1000; // 20 seconds

const ALLOWED_AREAS = new Set([
  'Horizontal Phase Timeline (midline)',
  'Turn / Priority header (top-right)',
  'Opponent Graveyard / Your Graveyard (right rail)',
  'Game Log (left rail)',
  'Decision Surface / Auto-Pass',
  'Player Plates (Life / Deck / Hand / GY / Exile / Targeting)',
  'The Stack / Floating Modals / Right-click Menus',
  'Persistent Pop-out Windows / Layout Profiles',
  'Toolbar Icon / Settings Popup (ON/OFF)',
  'Auto-update / Installation (.xpi / .zip)',
  'Other',
]);

const ipBuckets = new Map();

function getAllowedCorsOrigin(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return null;
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) {
    return origin;
  }
  const extraOrigin = String(env.ALLOWED_ORIGIN || '').trim();
  if (extraOrigin && origin === extraOrigin) {
    return origin;
  }
  return null;
}

function buildCorsHeaders(corsOrigin) {
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
  }
  return headers;
}

function jsonResponse(data, status, corsOrigin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(corsOrigin),
    },
  });
}

function isValidDiscordWebhookUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'discord.com' || parsed.hostname === 'discordapp.com') &&
      parsed.pathname.startsWith('/api/webhooks/')
    );
  } catch {
    return false;
  }
}

function checkRateLimit(ip) {
  const now = Date.now();
  const prev = (ipBuckets.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length > 0 && now - prev[prev.length - 1] < MIN_COOLDOWN_MS) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((MIN_COOLDOWN_MS - (now - prev[prev.length - 1])) / 1000),
    };
  }
  if (prev.length >= MAX_REPORTS_PER_WINDOW) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((RATE_WINDOW_MS - (now - prev[0])) / 1000),
    };
  }
  prev.push(now);
  ipBuckets.set(ip, prev);
  if (ipBuckets.size > 2000) {
    for (const [key, list] of ipBuckets.entries()) {
      if (!list.some((ts) => now - ts < RATE_WINDOW_MS)) ipBuckets.delete(key);
    }
  }
  return { allowed: true, retryAfterSec: 0 };
}

function cleanText(val, maxLen) {
  return String(val || '')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, maxLen);
}

async function notifyDiscord(webhookUrl, info) {
  if (!isValidDiscordWebhookUrl(webhookUrl)) return;

  const fields = [
    { name: 'Affected Area', value: info.area, inline: true },
    { name: 'Upkeep Version', value: `\`${info.version}\``, inline: true },
    { name: 'Browser', value: info.browser, inline: true },
  ];
  if (info.contact) {
    fields.push({ name: 'Reporter', value: info.contact, inline: true });
  }
  if (info.issueUrl) {
    fields.push({
      name: 'GitHub Issue',
      value: `[#${info.issueNumber} — View on GitHub](${info.issueUrl})`,
      inline: false,
    });
  }

  const isFeature = info.type === 'feature';
  const embed = {
    title: `${isFeature ? '[Feature]' : '[Bug]'} ${info.title}`,
    url: info.issueUrl || undefined,
    description: info.description.slice(0, 500),
    color: isFeature ? 0x6ea8f0 : 0xc9a45c,
    fields,
    footer: {
      text: isFeature
        ? 'Upkeep Feedback · GitHub Feature Request Created'
        : 'Upkeep Feedback · GitHub Bug Issue Created',
    },
    timestamp: new Date().toISOString(),
  };

  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Upkeep Feedback',
        allowed_mentions: { parse: [] },
        embeds: [embed],
      }),
    });
  } catch {
    // Discord notification is best-effort and must not fail the GitHub issue creation.
  }
}

export default {
  async fetch(request, env, ctx) {
    const corsOrigin = getAllowedCorsOrigin(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin) });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin);
    }

    if (!corsOrigin) {
      return jsonResponse({ error: 'Forbidden origin' }, 403, null);
    }

    const token = String(env.GITHUB_TOKEN || '').trim();
    if (!token) {
      return jsonResponse({ error: 'GitHub relay secret is not configured' }, 503, corsOrigin);
    }

    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rate = checkRateLimit(clientIp);
    if (!rate.allowed) {
      return jsonResponse(
        { error: `Too many reports. Please wait ${rate.retryAfterSec}s before trying again.` },
        429,
        corsOrigin
      );
    }

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'Payload too large' }, 413, corsOrigin);
    }

    let body;
    try {
      const rawText = await request.text();
      if (rawText.length > MAX_BODY_BYTES) {
        return jsonResponse({ error: 'Payload too large' }, 413, corsOrigin);
      }
      body = JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsOrigin);
    }

    const type = body?.type === 'feature' ? 'feature' : 'bug';
    const isFeature = type === 'feature';
    const title = cleanText(body?.title, 120);
    const description = cleanText(body?.description, 1400);
    const steps = cleanText(body?.steps, 900);
    const contact = cleanText(body?.contact, 64);
    const rawArea = cleanText(body?.area, 90);
    const area = ALLOWED_AREAS.has(rawArea) ? rawArea : 'Other';
    const version = cleanText(body?.version, 24) || 'unknown';
    const browser = cleanText(body?.browser, 48) || 'unknown';
    const screen = cleanText(body?.screen, 24);
    const configFlags = cleanText(body?.configFlags, 300);

    if (!title || !description) {
      return jsonResponse({ error: 'Title and description are required' }, 400, corsOrigin);
    }

    const issueBodyLines = [
      '### Browser',
      browser,
      '',
      '### Upkeep Version',
      `\`${version}\``,
      '',
      '### Affected Area',
      area,
      '',
      isFeature ? '### Proposed Feature' : '### What happened?',
      description,
    ];

    if (steps) {
      issueBodyLines.push('', isFeature ? '### Problem / Use Case' : '### Steps to Reproduce', steps);
    }

    if (contact) {
      issueBodyLines.push('', '### Reporter Contact (optional)', contact);
    }

    if (screen || configFlags) {
      issueBodyLines.push('', '### Diagnostics');
      if (screen) issueBodyLines.push(`- **Screen:** \`${screen}\``);
      if (configFlags) issueBodyLines.push(`- **Active Config:** \`${configFlags}\``);
    }

    issueBodyLines.push('', '---', '_Submitted directly from the Upkeep extension popup._');

    const ghRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/issues`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'Upkeep-Bug-Relay/1.0',
        },
        body: JSON.stringify({
          title: `${isFeature ? '[Feature]' : '[Bug]'}: ${title}`,
          body: issueBodyLines.join('\n'),
          labels: [isFeature ? 'enhancement' : 'bug'],
        }),
      }
    );

    if (!ghRes.ok) {
      return jsonResponse({ error: 'Failed to create GitHub issue' }, 502, corsOrigin);
    }

    const created = await ghRes.json();
    const issueNumber = created?.number ?? null;
    const issueUrl = typeof created?.html_url === 'string' ? created.html_url : '';

    const discordWebhookUrl = String(env.DISCORD_WEBHOOK_URL || '').trim();
    if (discordWebhookUrl) {
      const logPromise = notifyDiscord(discordWebhookUrl, {
        type,
        title,
        description,
        area,
        version,
        browser,
        contact,
        issueNumber,
        issueUrl,
      });
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(logPromise);
      } else {
        await logPromise;
      }
    }

    return jsonResponse({ ok: true, issueNumber, issueUrl }, 201, corsOrigin);
  },
};
