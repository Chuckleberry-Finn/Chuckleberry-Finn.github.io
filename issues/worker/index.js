/**
 * Steam Issue Tracker — Cloudflare Worker (GitHub App auth)
 * Uses GitHub App authentication so issues appear as created by a bot
 * instead of a personal account.
 *
 * Environment variables:
 *   GITHUB_APP_ID          — Your GitHub App ID
 *   GITHUB_APP_PRIVATE_KEY — Your GitHub App private key (.pem contents)
 *   GITHUB_INSTALLATION_ID — Installation ID for your repos
 *   GITHUB_OWNER           — Your GitHub username / org
 *   ALLOWED_REPOS          — Comma-separated list of allowed repo names
 *   SESSION_SECRET         — Random string for HMAC session tokens
 *   ALLOWED_ORIGINS        — Comma-separated CORS origins
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = getCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === '/auth/steam')          return handleSteamStart(url, env);
      if (url.pathname === '/auth/steam/callback')  return handleSteamCallback(url, env);
      if (url.pathname === '/api/issues' && request.method === 'POST') {
        return await handleCreateIssue(request, env, cors);
      }
      if (url.pathname === '/api/translate/pr' && request.method === 'POST') {
        return await handleTranslationPR(request, env, cors);
      }
      if (url.pathname === '/health') {
        return json({ status: 'ok', time: new Date().toISOString() }, 200, cors);
      }
      return json({ error: 'Not found' }, 404, cors);
    } catch (err) {
      console.error('Worker error:', err);
      console.error('Error stack:', err.stack);
      return json({ 
        error: 'Internal server error', 
        message: err.message,
        type: err.name
      }, 500, cors);
    }
  }
};

const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;


// STEAM OPENID

function isAllowedReturnUrl(returnUrl, env) {
  try {
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    return allowed.includes(new URL(returnUrl).origin);
  } catch (e) {
    return false;
  }
}

function handleSteamStart(url, env) {
  const returnUrl = url.searchParams.get('return_url');
  if (!returnUrl) return new Response('Missing return_url', { status: 400 });
  if (!isAllowedReturnUrl(returnUrl, env)) return new Response('Invalid return_url', { status: 400 });

  const cb = new URL('/auth/steam/callback', url.origin);
  cb.searchParams.set('return_url', returnUrl);

  const params = new URLSearchParams({
    'openid.ns':         'http://specs.openid.net/auth/2.0',
    'openid.mode':       'checkid_setup',
    'openid.return_to':  cb.toString(),
    'openid.realm':      url.origin,
    'openid.identity':   'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  });

  return Response.redirect(`https://steamcommunity.com/openid/login?${params}`, 302);
}

async function handleSteamCallback(url, env) {
  const returnUrl = url.searchParams.get('return_url');
  if (!isAllowedReturnUrl(returnUrl, env)) return new Response('Invalid return_url', { status: 400 });

  const redirect = new URL(returnUrl);
  const returnTo = url.searchParams.get('openid.return_to') || '';
  if (!returnTo.startsWith(`${url.origin}/auth/steam/callback?`)) {
    redirect.searchParams.set('steam_auth', 'error');
    return Response.redirect(redirect.toString(), 302);
  }

  const verify = new URLSearchParams(url.search);
  verify.set('openid.mode', 'check_authentication');

  const resp = await fetch('https://steamcommunity.com/openid/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: verify.toString(),
  });
  const text = await resp.text();

  if (!text.includes('is_valid:true')) {
    redirect.searchParams.set('steam_auth', 'error');
    return Response.redirect(redirect.toString(), 302);
  }

  const claimed = url.searchParams.get('openid.claimed_id') || '';
  const match = claimed.match(/^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/);
  if (!match) {
    redirect.searchParams.set('steam_auth', 'error');
    return Response.redirect(redirect.toString(), 302);
  }
  const steamId = match[1];

  let steamName = `Steam User ${steamId}`;
  let steamAvatar = '';
  try {
    const pResp = await fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`);
    const pXml = await pResp.text();
    console.log('Steam profile XML fetched, length:', pXml.length);
    
    const nm = pXml.match(/<steamID><!\[CDATA\[(.*?)\]\]><\/steamID>/);
    if (nm) steamName = nm[1];
    
    const av = pXml.match(/<avatarFull><!\[CDATA\[(.*?)\]\]><\/avatarFull>/);
    if (av) {
      steamAvatar = av[1];
      console.log('Avatar URL found:', steamAvatar);
    } else {
      console.log('Avatar not found in XML');
    }
  } catch (e) { 
    console.error('Profile fetch failed:', e); 
  }

  const token = await createSessionToken(steamId, env.SESSION_SECRET);

  redirect.searchParams.set('steam_auth', 'success');
  redirect.searchParams.set('steam_id', steamId);
  redirect.searchParams.set('steam_name', steamName);
  redirect.searchParams.set('steam_avatar', encodeURIComponent(steamAvatar));
  redirect.searchParams.set('session_token', token);

  return Response.redirect(redirect.toString(), 302);
}


// GITHUB APP AUTHENTICATION

async function getGitHubAppToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iat: now - 60, // account for clock drift
    exp: now + 600,
    iss: env.GITHUB_APP_ID
  };

  const jwt = await generateJWT(payload, env.GITHUB_APP_PRIVATE_KEY);

  const resp = await fetch(
    `https://api.github.com/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'SteamIssueTracker',
        'X-GitHub-Api-Version': '2022-11-28',
      }
    }
  );

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Failed to get GitHub App token: ${resp.status} ${err}`);
  }

  const data = await resp.json();
  return data.token;
}

async function generateJWT(payload, privateKeyPem) {
  const pemContents = privateKeyPem
    .replace('-----BEGIN RSA PRIVATE KEY-----', '')
    .replace('-----END RSA PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  
  const binaryKey = base64ToArrayBuffer(pemContents);

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const header = { alg: 'RS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const data = `${encodedHeader}.${encodedPayload}`;

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(data)
  );

  const encodedSignature = base64UrlEncode(signature);
  return `${data}.${encodedSignature}`;
}


// ISSUE CREATION (WITH GITHUB APP)

async function handleCreateIssue(request, env, cors) {
  const body = await request.json();
  const { title, body: issueBody, labels, repo, session_token, steam_id, steam_name, steam_avatar, file_attachment } = body;

  console.log('Issue creation request:', {
    hasTitle: !!title,
    hasBody: !!issueBody,
    hasRepo: !!repo,
    hasSessionToken: !!session_token,
    hasSteamId: !!steam_id,
    hasSteamName: !!steam_name,
    hasSteamAvatar: !!steam_avatar,
    hasFileAttachment: !!file_attachment,
    sessionTokenLength: session_token?.length,
    steamId: steam_id
  });

  if (!title || !issueBody) {
    console.error('Missing title or body');
    return json({ error: 'Missing title or body' }, 400, cors);
  }
  if (!repo) {
    console.error('Missing repo');
    return json({ error: 'Missing repo' }, 400, cors);
  }
  if (!session_token || !steam_id) {
    console.error('Missing authentication', { hasToken: !!session_token, hasId: !!steam_id });
    return json({ error: 'Not authenticated', details: 'Missing session_token or steam_id' }, 401, cors);
  }

  if (!env.SESSION_SECRET) {
    console.error('SESSION_SECRET not configured in worker!');
    return json({ error: 'Server configuration error', details: 'SESSION_SECRET not set' }, 500, cors);
  }
  
  const validSession = await verifySessionToken(session_token, steam_id, env.SESSION_SECRET);
  console.log('Session validation:', { validSession, steamId: steam_id });
  
  if (!validSession) {
    console.error('Session token invalid or expired');
    return json({ 
      error: 'Invalid session', 
      details: 'Session token validation failed. Please sign in again.' 
    }, 403, cors);
  }

  const allowed = (env.ALLOWED_REPOS || '*').split(',').map(s => s.trim());
  if (!allowed.includes('*') && !allowed.includes(repo)) {
    console.error('Repo not allowed:', { repo, allowed });
    return json({ error: `Repo "${repo}" is not in the allowed list` }, 403, cors);
  }

  console.log('Getting GitHub App token...');
  let githubToken;
  try {
    githubToken = await getGitHubAppToken(env);
    console.log('Got GitHub App token');
  } catch (err) {
    console.error('Failed to get GitHub App token:', err);
    return json({
      error: 'GitHub authentication failed',
      details: err.message
    }, 500, cors);
  }

  console.log('Creating GitHub issue:', { owner: env.GITHUB_OWNER, repo });
  
  const owner = env.GITHUB_OWNER;
  const issuePayload = { 
    title, 
    body: issueBody, 
    labels: labels || [] 
  };
  
  console.log('GitHub API request:', {
    url: `https://api.github.com/repos/${owner}/${repo}/issues`,
    payload: issuePayload
  });
  
  let ghResp;
  try {
    ghResp = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${githubToken}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'SteamIssueTracker',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(issuePayload),
    });
  } catch (fetchError) {
    console.error('GitHub API fetch failed:', fetchError);
    return json({ 
      error: 'Failed to reach GitHub API', 
      message: fetchError.message,
      details: 'Network error when connecting to GitHub'
    }, 502, cors);
  }

  console.log('GitHub response status:', ghResp.status);

  if (!ghResp.ok) {
    let errText = '';
    let errJson = null;
    
    try {
      errText = await ghResp.text();
      errJson = JSON.parse(errText);
      console.error(`GitHub API error ${ghResp.status}:`, errJson);
    } catch (e) {
      console.error(`GitHub API error ${ghResp.status}:`, errText);
    }
    
    let userMessage = '';
    if (ghResp.status === 401) {
      userMessage = 'GitHub App authentication failed';
    } else if (ghResp.status === 403) {
      userMessage = 'GitHub App lacks permission to create issues';
    } else if (ghResp.status === 404) {
      userMessage = `Repository ${owner}/${repo} not found or not accessible`;
    } else if (ghResp.status === 422) {
      userMessage = 'Invalid issue data';
    } else {
      userMessage = `GitHub API error (${ghResp.status})`;
    }
    
    return json({ 
      error: 'GitHub API error', 
      message: userMessage,
      status: ghResp.status,
      details: errJson?.message || errText.substring(0, 200)
    }, 502, cors);
  }

  const gh = await ghResp.json();
  console.log('Issue created successfully:', { number: gh.number, url: gh.html_url });
  
  // If there's a file attachment, add it as a comment
  if (file_attachment && file_attachment.content) {
    console.log('Uploading file attachment:', { 
      name: file_attachment.name, 
      size: file_attachment.size,
      type: file_attachment.type
    });
    
    try {
      const binaryData = base64ToArrayBuffer(file_attachment.content);
      
      // GitHub's API doesn't support direct file uploads in issue comments,
      // so just note that and point the user at drag-and-drop instead.
      const commentBody = `### File Attachment\n\n**Filename:** ${file_attachment.name}\n**Size:** ${(file_attachment.size / 1024).toFixed(1)} KB\n\n` +
        `_Note: The file was uploaded but GitHub's API doesn't support direct attachments in comments. ` +
        `Please ask the user to drag-and-drop the file here, or they can share it via an external service._`;
      
      await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${gh.number}/comments`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${githubToken}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'SteamIssueTracker',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ body: commentBody })
      });
      
      console.log('File attachment note added to issue');
    } catch (err) {
      console.error('Failed to add file attachment note:', err);
      // Don't fail the whole request if attachment fails
    }
  }
  
  return json({ success: true, issue_number: gh.number, issue_url: gh.html_url }, 201, cors);
}


// TRANSLATION — PULL REQUEST (WITH GITHUB APP)

async function resolveTargetBranch(owner, repo, targetLang, steamId, defaultBranch, ghHeaders) {
  const baseBranchName = `translate/${targetLang.toLowerCase()}`;

  for (let suffix = 0; suffix <= 5; suffix++) {
    const candidate = suffix === 0 ? baseBranchName : `${baseBranchName}-${suffix + 1}`;

    let existingRef = null;
    try {
      existingRef = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(candidate)}`, ghHeaders);
    } catch (e) {
      if (!/^404 /.test(e.message)) throw e;
    }

    if (!existingRef) {
      const refData = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, ghHeaders);
      const baseCommit = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/commits/${refData.object.sha}`, ghHeaders);
      return { branchName: candidate, parentSha: refData.object.sha, baseTreeSha: baseCommit.tree.sha, isUpdate: false };
    }

    const openPRs = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(owner + ':' + candidate)}&state=open`, ghHeaders);
    const ownedBySameUser = openPRs.some(pr => pr.body && pr.body.includes(`ID: \`${steamId}\``));
    if (ownedBySameUser) {
      const commit = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/commits/${existingRef.object.sha}`, ghHeaders);
      return { branchName: candidate, parentSha: existingRef.object.sha, baseTreeSha: commit.tree.sha, isUpdate: true };
    }
  }

  throw new Error(`Too many conflicting "${baseBranchName}*" branches — ask the repo owner to clean up stale translation branches.`);
}

async function handleTranslationPR(request, env, cors) {
  const body = await request.json();
  const {
    owner, repo, base_branch, translate_root,
    source_lang, target_lang, files,
    session_token, steam_id, steam_name,
  } = body;

  if (!owner || !repo) return json({ error: 'Missing owner or repo' }, 400, cors);
  if (!target_lang) return json({ error: 'Missing target_lang' }, 400, cors);
  if (!Array.isArray(files) || files.length === 0) return json({ error: 'No files to submit' }, 400, cors);
  if (!session_token || !steam_id) return json({ error: 'Not authenticated' }, 401, cors);
  if (!env.SESSION_SECRET) return json({ error: 'Server configuration error' }, 500, cors);

  if (!await verifySessionToken(session_token, steam_id, env.SESSION_SECRET)) {
    return json({ error: 'Steam session expired. Download your translation, then sign out and sign in again.' }, 403, cors);
  }

  const allowed = (env.ALLOWED_REPOS || '*').split(',').map(s => s.trim());
  if (!allowed.includes('*') && !allowed.includes(repo)) {
    return json({ error: `Repo "${repo}" is not in the allowed list` }, 403, cors);
  }

  for (const f of files) {
    if (!f.path || typeof f.content !== 'string') {
      return json({ error: 'Malformed file entry' }, 400, cors);
    }
    if (!/\.json$/i.test(f.path) || f.path.includes('..')) {
      return json({ error: `Refusing to write non-JSON or unsafe path: ${f.path}` }, 400, cors);
    }
  }

  let githubToken;
  try {
    githubToken = await getGitHubAppToken(env);
  } catch (err) {
    return json({ error: 'GitHub authentication failed', message: err.message }, 500, cors);
  }

  const ghHeaders = {
    'Authorization': `Bearer ${githubToken}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'PZTranslationBot',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  try {
    const branch = base_branch || (await ghJson(`https://api.github.com/repos/${owner}/${repo}`, ghHeaders)).default_branch;

    const committerName = steam_name || 'PZ Translation Bot';
    const target = await resolveTargetBranch(owner, repo, target_lang, steam_id, branch, ghHeaders);

    const treeEntries = [];
    for (const f of files) {
      const fullPath = translate_root ? `${translate_root}/${target_lang}/${f.path}` : f.path;
      const blob = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/blobs`, ghHeaders, 'POST', {
        content: f.content,
        encoding: 'utf-8',
      });
      treeEntries.push({ path: fullPath, mode: '100644', type: 'blob', sha: blob.sha });
    }

    const newTree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees`, ghHeaders, 'POST', {
      base_tree: target.baseTreeSha,
      tree: treeEntries,
    });

    const commitMessage = `${target.isUpdate ? 'Update' : 'Add'} ${target_lang} translation${files.length > 1 ? 's' : ''} (${source_lang || 'EN'} → ${target_lang})\n\nSubmitted via the translation tool by Steam user ${committerName} (${steam_id}).`;

    const newCommit = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/commits`, ghHeaders, 'POST', {
      message: commitMessage,
      tree: newTree.sha,
      parents: [target.parentSha],
    });

    if (target.isUpdate) {
      await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(target.branchName)}`, ghHeaders, 'PATCH', {
        sha: newCommit.sha,
      });
    } else {
      await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/refs`, ghHeaders, 'POST', {
        ref: `refs/heads/${target.branchName}`,
        sha: newCommit.sha,
      });
    }

    const langLabel = target_lang;

    if (target.isUpdate) {
      const existingPRs = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(owner + ':' + target.branchName)}&state=open`, ghHeaders);
      if (existingPRs.length > 0) {
        return json({ success: true, pr_number: existingPRs[0].number, pr_url: existingPRs[0].html_url, updated: true }, 200, cors);
      }
    }

    const prBody = [
      `Adds/updates the **${langLabel}** translation, submitted through the translation tool.`,
      '',
      `> **Submitted by Steam user:** [${committerName}](https://steamcommunity.com/profiles/${steam_id}) (ID: \`${steam_id}\`)`,
      '',
      `Source language: \`${source_lang || 'EN'}\` · Files changed: ${files.length}`,
    ].join('\n');

    const pr = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls`, ghHeaders, 'POST', {
      title: `Translation: ${langLabel}`,
      head: target.branchName,
      base: branch,
      body: prBody,
    });

    return json({ success: true, pr_number: pr.number, pr_url: pr.html_url }, 201, cors);
  } catch (err) {
    console.error('Translation PR error:', err);
    const isPermissionIssue = /404|403/.test(err.message || '');
    return json({
      error: 'Could not open pull request',
      message: isPermissionIssue
        ? `The translation bot can't access ${owner}/${repo} for this call. If you've already granted it PR read/write, ` +
          `double-check the App's "Repository access" list (not just its permissions) includes this repo — ` +
          `https://github.com/settings/installations. Underlying error: ${err.message}`
        : err.message,
    }, 502, cors);
  }
}

async function ghJson(url, headers, method = 'GET', body = null) {
  const resp = await fetch(url, {
    method,
    headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`${resp.status} ${url} — ${text.substring(0, 300)}`);
  }
  return resp.json();
}


// UTILS

async function createSessionToken(steamId, secret) {
  const expires = Date.now() + SESSION_MAX_AGE;
  return `${expires}.${await hmacToken(`${steamId}.${expires}`, secret)}`;
}

async function verifySessionToken(token, steamId, secret) {
  const [expires, signature] = String(token).split('.');
  if (!signature || !(Number(expires) > Date.now())) return false;
  return signature === await hmacToken(`${steamId}.${expires}`, secret);
}

async function hmacToken(data, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
  const ok = allowed.includes('*') || allowed.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : '',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function base64UrlEncode(data) {
  let base64;
  if (typeof data === 'string') {
    base64 = btoa(data);
  } else {
    base64 = btoa(String.fromCharCode(...new Uint8Array(data)));
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
