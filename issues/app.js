let mods = [];
let currentMod = null;
let currentTab = 'bug';
let steamState = {
  username: null,
  steamId: null,
  avatar: null,
  token: null
};

let githubStatsCache = {};

document.addEventListener('DOMContentLoaded', async () => {
  initUI();
  restoreSteam();
  const signInResult = checkSteamCallback();
  await loadMods();
  updateSteamUI();
  
  const params = new URLSearchParams(window.location.search);
  const repoParam = params.get('repo');
  const workshopIdParam = params.get('workshop_id');
  
  if (repoParam && mods.length > 0) {
    // Explicit repo parameter takes priority
    const mod = mods.find(m => parseRepoUrl(m.repo_url).repo.toLowerCase() === repoParam.toLowerCase());
    if (mod) {
      showForm(mod);
    }
  } else if (workshopIdParam && mods.length > 0) {
    // works even through Steam's link filter, which strips repo params
    const mod = mods.find(m => m.steam_url && m.steam_url.includes(`id=${workshopIdParam}`));
    if (mod) {
      console.log('Auto-detected mod from workshop_id parameter:', mod.name);
      showForm(mod);
    }
  } else {
    // may not work if the referer link goes through Steam's filter
    const detectedMod = detectModFromReferer();
    if (detectedMod) {
      showForm(detectedMod);
    }
  }

  const draftNote = hasAnyData(tabFormData) ? ' Your report was saved, please check it and submit.' : '';
  if (signInResult === 'success') {
    showToast(`Signed in as ${steamState.username}.${draftNote}`);
  } else if (signInResult === 'error') {
    showToast(`Steam sign-in failed.${draftNote ? ' Your report is still saved.' : ''}`, true);
  } else if (draftNote) {
    showToast('Restored your unfinished report.');
  }
});

function initUI() {
  document.getElementById('back-to-hub').addEventListener('click', (e) => {
    e.preventDefault();
    showHub();
  });

  const signOutLink = document.getElementById('sign-out-link');
  if (signOutLink) {
    signOutLink.addEventListener('click', signOutSteam);
  }

  const form = document.getElementById('issue-form');
  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);
  form.addEventListener('submit', e => e.preventDefault());
}

async function loadMods() {
  const loadingMsg = document.getElementById('loading-msg');
  const modGrid = document.getElementById('mod-grid');
  
  try {
    const response = await fetch(CONFIG.modsJsonPath);
    mods = await response.json();
    
    await fetchGitHubStats();
    
    loadingMsg.style.display = 'none';
    renderModGrid();
  } catch (error) {
    console.error('Failed to load mods:', error);
    loadingMsg.textContent = 'Error loading projects. Please refresh the page.';
  }
}

async function fetchGitHubStats() {
  const cacheKey = 'github_stats_cache';
  const cacheTimeKey = 'github_stats_cache_time';
  const cacheMaxAge = 30 * 60 * 1000; // 30 minutes
  
  try {
    const cachedData = localStorage.getItem(cacheKey);
    const cacheTime = localStorage.getItem(cacheTimeKey);
    
    if (cachedData && cacheTime) {
      const age = Date.now() - parseInt(cacheTime);
      if (age < cacheMaxAge) {
        console.log('Using cached GitHub stats (age:', Math.round(age / 1000 / 60), 'minutes)');
        githubStatsCache = JSON.parse(cachedData);
        return;
      } else {
        console.log('Cache expired, fetching fresh data');
      }
    }
  } catch (e) {
    console.warn('Cache read failed:', e);
  }
  
  console.log('Fetching GitHub stats for', mods.length, 'repositories...');
  const fetchPromises = mods.map(async (mod) => {
    const { owner, repo } = parseRepoUrl(mod.repo_url);
    try {
      const response = await fetch(`https://api.github.com/repos/${owner}/${repo}`);
      if (response.ok) {
        const data = await response.json();
        githubStatsCache[mod.repo_url] = {
          openIssues: data.open_issues_count,
          stars: data.stargazers_count,
          forks: data.forks_count,
          updatedAt: data.updated_at
        };
      } else if (response.status === 403) {
        console.warn(`GitHub API rate limit exceeded for ${owner}/${repo}`);
      } else {
        console.warn(`Failed to fetch stats for ${owner}/${repo}: ${response.status}`);
      }
    } catch (error) {
      console.warn(`Failed to fetch stats for ${owner}/${repo}:`, error);
    }
  });
  
  await Promise.all(fetchPromises);
  
  if (Object.keys(githubStatsCache).length > 0) {
    try {
      localStorage.setItem(cacheKey, JSON.stringify(githubStatsCache));
      localStorage.setItem(cacheTimeKey, Date.now().toString());
      console.log('GitHub stats cached successfully');
    } catch (e) {
      console.warn('Cache write failed:', e);
    }
  }
  
  fetch('https://api.github.com/rate_limit')
    .then(r => r.json())
    .then(data => {
      console.log('GitHub API Rate Limit - Remaining:', data.rate.remaining, '/', data.rate.limit);
      if (data.rate.remaining < 10) {
        console.warn('!️ GitHub API rate limit low! Resets at', new Date(data.rate.reset * 1000).toLocaleTimeString());
      }
    })
    .catch(() => {});
}

function renderModGrid() {
  const grid = document.getElementById('mod-grid');
  grid.innerHTML = '';
  
  mods.forEach(mod => {
    const card = createModCard(mod);
    grid.appendChild(card);
  });
}

function createModCard(mod) {
  const card = document.createElement('div');
  card.className = 'mod-card';
  card.onclick = () => showForm(mod);
  
  const banner = document.createElement('div');
  banner.className = 'mod-card-banner';
  if (mod.banner) {
    banner.style.backgroundImage = `url(${mod.banner})`;
  }
  
  const body = document.createElement('div');
  body.className = 'mod-card-body';
  
  const name = document.createElement('div');
  name.className = 'mod-card-name';
  name.textContent = mod.name;
  
  const meta = document.createElement('div');
  meta.className = 'mod-card-meta';
  
  if (mod.subs !== undefined) {
    const subs = document.createElement('span');
    subs.className = 'mod-card-subs';
    subs.innerHTML = `
      <svg viewBox="0 0 256 259" fill="currentColor">
        <path d="M127.778 0C70.366 0 22.47 42.714 14.107 98.13L68.45 119.82c5.52-3.77 12.176-5.978 19.35-5.978.684 0 1.362.022 2.033.063l24.375-35.343v-.5c0-26.125 21.25-47.375 47.375-47.375 26.124 0 47.374 21.25 47.374 47.375 0 26.124-21.25 47.374-47.374 47.374h-1.093l-34.719 24.844c0 .53.016 1.054.016 1.584 0 19.007-15.46 34.467-34.468 34.467-16.758 0-30.747-12.028-33.875-27.968L9.596 141.03C22.03 201.394 70.84 248.79 129.778 248.79c69.036 0 125-55.964 125-125s-55.964-125-125-125zm-67.53 176.03l-13.25-5.47c2.344 4.874 6.406 8.936 11.75 11.094 11.53 4.687 24.81-.906 29.5-12.468 2.28-5.594 2.28-11.688 0-17.25-2.282-5.563-6.72-9.875-12.313-12.156-5.53-2.28-11.47-2.25-16.78-.155l13.718 5.686c8.5 3.5 12.53 13.28 9.03 21.78-3.5 8.5-13.156 12.437-21.656 8.938z"/>
      </svg>
      ${formatNumber(mod.subs)}
    `;
    meta.appendChild(subs);
  }
  
  const stats = githubStatsCache[mod.repo_url];
  if (stats && stats.openIssues !== undefined) {
    const issues = document.createElement('span');
    issues.className = 'mod-card-issues';
    issues.innerHTML = `
      <svg viewBox="0 0 16 16" fill="currentColor">
        <path d="M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z"/>
        <path d="M8 0a8 8 0 100 16A8 8 0 008 0zM1.5 8a6.5 6.5 0 1113 0 6.5 6.5 0 01-13 0z"/>
      </svg>
      ${stats.openIssues} open
    `;
    meta.appendChild(issues);
  }
  
  const arrow = document.createElement('div');
  arrow.className = 'mod-card-arrow';
  arrow.innerHTML = '→';
  
  body.appendChild(name);
  body.appendChild(meta);
  card.appendChild(banner);
  card.appendChild(body);
  card.appendChild(arrow);
  
  return card;
}

function showHub() {
  document.getElementById('view-hub').classList.add('active');
  document.getElementById('view-form').classList.remove('active');
  currentMod = null;

  window.history.pushState({}, '', window.location.pathname);
  document.getElementById('topbar-sub').textContent = 'Report bugs & request features';
}

function showForm(mod) {
  currentMod = mod;
  document.getElementById('view-hub').classList.remove('active');
  document.getElementById('view-form').classList.add('active');
  
  const banner = document.getElementById('form-mod-banner');
  if (mod.banner) {
    banner.style.backgroundImage = `url(${mod.banner})`;
  } else {
    banner.style.backgroundImage = 'none';
  }
  
  document.getElementById('form-mod-name').textContent = mod.name;
  document.getElementById('form-mod-steam').href = mod.steam_url;
  document.getElementById('form-mod-github').href = mod.repo_url;
  
  document.getElementById('topbar-sub').textContent = mod.name;

  updateSteamUI();
  loadDraft(mod);
  renderTabs();
  renderFields();
  setupSubmitButtons();

  const repoMatch2 = mod.repo_url.match(/github\.com\/([^\/]+)\/([^\/]+)/);
  if (repoMatch2 && typeof IssuesList !== 'undefined') {
    const owner = repoMatch2[1];
    const repo = repoMatch2[2].replace(/\.git$/, '');
    IssuesList.init(owner, repo);
  }
  
  const repoMatch = mod.repo_url.match(/github\.com\/[^\/]+\/([^\/]+)/);
  if (repoMatch) {
    window.history.pushState({}, '', `?repo=${repoMatch[1]}`);
  }
}

function renderTabs() {
  const tabsMount = document.getElementById('tabs-mount');
  tabsMount.innerHTML = '';
  
  Object.entries(CONFIG.issueTypes).forEach(([typeKey, typeConfig]) => {
    const tab = document.createElement('button');
    tab.className = 'tab';
    tab.dataset.type = typeKey;
    
    const hasSavedData = hasTabData(tabFormData[typeKey]);
    
    tab.innerHTML = typeConfig.label;
    
    if (hasSavedData && typeKey !== currentTab) {
      const dot = document.createElement('span');
      dot.className = 'tab-indicator';
      dot.title = 'This tab has saved data';
      tab.appendChild(dot);
    }
    
    tab.onclick = () => switchTab(typeKey);
    
    if (typeKey === currentTab) {
      tab.classList.add('active');
    }
    
    tabsMount.appendChild(tab);
  });
}

let tabFormData = {
  bug: {},
  feature: {}
};

function switchTab(typeKey) {
  if (currentTab === typeKey) return;
  
  saveCurrentTabData();
  currentTab = typeKey;
  if (currentMod) writeDraft(currentMod.repo_url, currentTab, tabFormData);
  
  renderTabs();
  
  renderFields();
}

function hasTabData(data) {
  return Object.values(data || {}).some(value => value.trim());
}

function hasAnyData(tabs) {
  return Object.values(tabs).some(hasTabData);
}

function saveCurrentTabData() {
  const data = {};
  document.querySelectorAll('#issue-form input, #issue-form textarea, #issue-form select').forEach(input => {
    if (input.name && input.type !== 'file') {
      data[input.name] = input.value;
    }
  });
  tabFormData[currentTab] = data;
}

function restoreTabData() {
  const savedData = tabFormData[currentTab];
  if (!hasTabData(savedData)) return;

  const form = document.getElementById('issue-form');
  form.querySelectorAll('input, textarea, select').forEach(input => {
    if (input.type !== 'file' && savedData[input.name]) {
      input.value = savedData[input.name];
    }
  });
  FormValidator.updateQualityScore(form);
}

const DRAFT_PREFIX = 'cfi_draft:';
const DRAFT_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function readDraft(repoUrl) {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_PREFIX + repoUrl));
    if (draft && draft.tabs && Date.now() - draft.timestamp < DRAFT_MAX_AGE) {
      return draft;
    }
    localStorage.removeItem(DRAFT_PREFIX + repoUrl);
  } catch (e) {
    console.warn('Draft read failed:', e);
  }
  return null;
}

function writeDraft(repoUrl, tab, tabs) {
  try {
    if (hasAnyData(tabs)) {
      localStorage.setItem(DRAFT_PREFIX + repoUrl, JSON.stringify({ tab, tabs, timestamp: Date.now() }));
    } else {
      localStorage.removeItem(DRAFT_PREFIX + repoUrl);
    }
    return true;
  } catch (e) {
    console.warn('Draft write failed:', e);
    return false;
  }
}

function saveDraft() {
  if (!currentMod) return true;
  saveCurrentTabData();
  return writeDraft(currentMod.repo_url, currentTab, tabFormData);
}

function loadDraft(mod) {
  const draft = readDraft(mod.repo_url);
  tabFormData = { bug: {}, feature: {}, ...(draft && draft.tabs) };
  if (draft && CONFIG.issueTypes[draft.tab]) currentTab = draft.tab;
}

function clearDraftTab(repoUrl, tab) {
  const draft = readDraft(repoUrl);
  if (draft) writeDraft(repoUrl, draft.tab, { ...draft.tabs, [tab]: {} });
  if (currentMod && currentMod.repo_url === repoUrl) tabFormData[tab] = {};
}

function renderFields() {
  const fieldsMount = document.getElementById('fields-mount');
  const issueTypeConfig = CONFIG.issueTypes[currentTab];
  
  fieldsMount.innerHTML = '';
  
  issueTypeConfig.fields.forEach(fieldConfig => {
    const fieldGroup = FormBuilder.buildField(fieldConfig);
    fieldsMount.appendChild(fieldGroup);
  });
  
  const form = document.getElementById('issue-form');
  FormValidator.initValidation(form, issueTypeConfig.fields);
  
  if (currentTab === 'bug') {
    FormValidator.showQualityIndicator();
  } else {
    FormValidator.hideQualityIndicator();
  }
  
  const githubBtn = document.getElementById('btn-github-submit');
  const steamBtn = document.getElementById('btn-steam-submit');
  if (githubBtn) {
    githubBtn.disabled = true;
    githubBtn.classList.remove('enabled');
  }
  if (steamBtn) {
    steamBtn.disabled = true;
    steamBtn.classList.remove('enabled');
  }

  restoreTabData();
}

function setupSubmitButtons() {
  const githubBtn = document.getElementById('btn-github-submit');
  const steamBtn = document.getElementById('btn-steam-submit');
  
  githubBtn.onclick = submitViaGitHub;
  steamBtn.onclick = handleSteamSubmit;
}

function submitViaGitHub() {
  if (!currentMod) return;
  
  const form = document.getElementById('issue-form');
  if (!FormValidator.validateForm(form)) {
    showToast('Please fill in all required fields', true);
    return;
  }
  
  const data = FormHandler.getFormData(form);
  const issueTypeConfig = CONFIG.issueTypes[currentTab];
  const { owner, repo } = parseRepoUrl(currentMod.repo_url);
  
  const prefix = currentTab === 'bug' ? 'Bug' : 'Feature';
  const title = `[${prefix}] ${data.title}`;
  
  const fileInput = document.getElementById('f-attachment');
  const hasFile = fileInput && fileInput.files && fileInput.files.length > 0;
  
  let body = buildIssueBody(data, issueTypeConfig, false);
  
  if (hasFile) {
    const file = fileInput.files[0];
    body += `\n\n---\n**Note:** User has a file attachment (${file.name}, ${(file.size / 1024).toFixed(1)}KB) that they will need to drag-and-drop into this issue after creation, as GitHub's issue creation URL doesn't support file uploads.`;
  }
  
  const params = new URLSearchParams({
    title: title,
    body: body,
    labels: issueTypeConfig.githubLabel
  });
  
  const url = `https://github.com/${owner}/${repo}/issues/new?${params.toString()}`;
  window.open(url, '_blank');
  
  if (hasFile) {
    showToast('Issue form opened! Don\'t forget to drag-and-drop your attachment into the issue.', false);
  }
}

function isSteamSupported() {
  return !currentMod || parseRepoUrl(currentMod.repo_url).owner.toLowerCase() === CONFIG.defaultOwner.toLowerCase();
}

function handleSteamSubmit() {
  if (!isSteamSupported()) return;

  if (!steamState.token) {
    if (!saveDraft() && !confirm('Your browser is blocking saved data, so signing in will clear this report. Copy your text first. Continue to Steam?')) {
      return;
    }
    const returnUrl = encodeURIComponent(window.location.href);
    window.location.href = `${CONFIG.worker.url}/auth/steam?return_url=${returnUrl}`;
    return;
  }
  
  submitViaSteam();
}

async function submitViaSteam() {
  if (!currentMod) return;
  
  const form = document.getElementById('issue-form');
  if (!FormValidator.validateForm(form)) {
    showToast('Please fill in all required fields', true);
    return;
  }
  
  const submittedRepo = currentMod.repo_url;
  const submittedTab = currentTab;

  const btn = document.getElementById('btn-steam-submit');
  const btnLabel = document.getElementById('steam-btn-label');
  const originalText = btnLabel.textContent;
  
  btn.disabled = true;
  btnLabel.textContent = 'Submitting...';
  
  try {
    const data = FormHandler.getFormData(form);
    const issueTypeConfig = CONFIG.issueTypes[currentTab];
    const { owner, repo } = parseRepoUrl(currentMod.repo_url);
    
    const prefix = currentTab === 'bug' ? 'Bug' : 'Feature';
    const title = `[${prefix}] ${data.title}`;
    let body = buildIssueBody(data, issueTypeConfig, true);
    
    const fileInput = document.getElementById('f-attachment');
    let fileData = null;
    
    if (fileInput && fileInput.files && fileInput.files.length > 0) {
      const file = fileInput.files[0];
      btnLabel.textContent = 'Uploading file...';
      
      try {
        const base64 = await fileToBase64(file);
        fileData = {
          name: file.name,
          size: file.size,
          type: file.type,
          content: base64
        };
        
        body += `\n\n### Attachment\n**File:** ${file.name} (${(file.size / 1024).toFixed(1)}KB)`;
        btnLabel.textContent = 'Creating issue...';
      } catch (err) {
        console.error('File upload error:', err);
        showToast('Failed to process file attachment', true);
        btn.disabled = false;
        btnLabel.textContent = originalText;
        return;
      }
    }
    
    console.log('Submitting to worker:', {
      url: `${CONFIG.worker.url}/api/issues`,
      repo: repo,
      hasToken: !!steamState.token,
      hasFile: !!fileData
    });
    
    const resp = await fetch(`${CONFIG.worker.url}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        body,
        labels: [issueTypeConfig.githubLabel],
        repo: repo,
        session_token: steamState.token,
        steam_id: steamState.steamId,
        steam_name: steamState.username,
        steam_avatar: steamState.avatar,
        file_attachment: fileData
      })
    });
    
    console.log('Worker response status:', resp.status);
    
    if (!resp.ok) {
      let err;
      try {
        err = await resp.json();
      } catch (e) {
        err = { message: await resp.text() };
      }
      
      console.error('Worker error:', err);

      if (resp.status === 401 || resp.status === 403) {
        console.log('Auth error detected:', {
          status: resp.status,
          error: err.error || err.message,
          currentSteamId: steamState.steamId,
          currentTokenLength: steamState.token?.length
        });

        steamState = { username: null, steamId: null, token: null };
        localStorage.removeItem('cfi_steam');
        updateSteamUI();
        
        const errorMsg = err.error || err.message || 'Session expired';
        showToast(`Authentication failed: ${errorMsg}. Please sign in again.`, true);
        
        setTimeout(handleSteamSubmit, 2500);
        return;
      }
      
      throw new Error(err.message || err.error || `HTTP ${resp.status}: ${resp.statusText}`);
    }
    
    const result = await resp.json();
    console.log('✅ Success:', result);
    showToast(`Issue #${result.issue_number} created successfully!`);

    clearDraftTab(submittedRepo, submittedTab);
    form.reset();
    FormValidator.clearValidation(form);

    const fileInfo = document.getElementById('f-attachment-info');
    if (fileInfo) fileInfo.textContent = '';
    const fileLabel = document.querySelector('.file-input-text');
    if (fileLabel) fileLabel.textContent = 'Choose file...';

    if (result.issue_url) {
      window.open(result.issue_url, '_blank');
    }

    setTimeout(() => {
      showHub();
    }, 2000);
    
  } catch (err) {
    console.error('Submit error:', err);
    showToast(`Failed: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btnLabel.textContent = originalText;
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // data URLs are "data:<mime>;base64,<data>" — keep only the data part
      const base64 = reader.result.split(',')[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function buildIssueBody(data, issueTypeConfig, isSteam) {
  const lines = [];
  
  if (isSteam && steamState.username) {
    console.log('Building Steam issue body with:', {
      username: steamState.username,
      steamId: steamState.steamId,
      hasAvatar: !!steamState.avatar,
      avatarUrl: steamState.avatar
    });
    
    lines.push(`> **Submitted by Steam user:** [${steamState.username}](https://steamcommunity.com/profiles/${steamState.steamId}) (ID: \`${steamState.steamId}\`)`);
    if (steamState.avatar) {
      lines.push(`> <img src="${steamState.avatar}" width="48" height="48" alt="${steamState.username}"/>`);
      console.log('Avatar image tag added to issue body');
    } else {
      console.log('No avatar URL available, skipping image');
    }
  }
  lines.push(`> **Mod:** [${currentMod.name}](${currentMod.steam_url})`);
  lines.push('');
  
  issueTypeConfig.fields.forEach(field => {
    if (field.id === 'title' || !data[field.id]) return;
    
    lines.push(`### ${field.label}`);
    lines.push(data[field.id]);
    lines.push('');
  });

  return lines.join('\n');
}

function checkSteamCallback() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('steam_auth') === 'success') {
    const avatarParam = params.get('steam_avatar') || '';
    const decodedAvatar = avatarParam ? decodeURIComponent(avatarParam) : '';
    
    steamState = {
      username: params.get('steam_name') || 'Steam User',
      steamId: params.get('steam_id'),
      avatar: decodedAvatar,
      token: params.get('session_token'),
    };
    
    console.log('Steam auth successful:', {
      username: steamState.username,
      steamId: steamState.steamId,
      hasAvatar: !!steamState.avatar,
      avatarUrl: steamState.avatar
    });
    
    saveSteam();

    // preserve ?repo= while dropping the steam_* callback params
    const repo = params.get('repo');
    window.history.replaceState({}, '', window.location.pathname + (repo ? `?repo=${repo}` : ''));
    updateSteamUI();
    return 'success';
  } else if (params.get('steam_auth') === 'error') {
    const repo = params.get('repo');
    window.history.replaceState({}, '', window.location.pathname + (repo ? `?repo=${repo}` : ''));
    return 'error';
  }
  return null;
}

function restoreSteam() {
  try {
    const s = localStorage.getItem('cfi_steam');
    if (s) steamState = JSON.parse(s);
  } catch (e) {}
}

function saveSteam() {
  try {
    localStorage.setItem('cfi_steam', JSON.stringify(steamState));
  } catch (e) {
    console.warn('Could not save Steam session:', e);
  }
}

function signOutSteam() {
  steamState = { username: null, steamId: null, avatar: null, token: null };
  localStorage.removeItem('cfi_steam');
  updateSteamUI();
  showToast('Signed out of Steam.');
}

function updateSteamUI() {
  const badge = document.getElementById('steam-user-badge');
  const nameEl = document.getElementById('steam-user-name');
  const btnLabel = document.getElementById('steam-btn-label');
  const hint = document.getElementById('steam-submit-hint');
  const steamBtn = document.getElementById('btn-steam-submit');
  const supported = isSteamSupported();
  
  if (!badge) return;

  steamBtn.dataset.supported = supported;
  steamBtn.parentElement.title = supported ? '' : 'This mod is hosted on another GitHub account, so Steam submissions are not available. Please use GitHub instead.';
  
  if (steamState.token) {
    badge.classList.remove('hidden');
    nameEl.textContent = steamState.username;
    btnLabel.textContent = 'Submit via Steam';
    hint.textContent = `Issue will be created on your behalf as "${steamState.username}"`;
  } else {
    badge.classList.add('hidden');
    btnLabel.textContent = 'Sign in with Steam to submit';
    hint.textContent = 'No GitHub account? Submit via your Steam identity instead';
  }

  if (!supported) {
    btnLabel.textContent = 'Steam unavailable for this mod';
    hint.textContent = 'Please submit on GitHub instead';
  }
}

/**
 * Show toast notification
 */
let toastTimer;
function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast show ${isError ? 'error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.className = 'toast', 4000);
}

function detectModFromReferer() {
  const referer = document.referrer;
  
  if (!referer) return null;
  
  if (!referer.includes('steamcommunity.com')) return null;
  
  console.log('Detected Steam Workshop referer:', referer);
  
  // e.g. https://steamcommunity.com/sharedfiles/filedetails/?id=2503622437
  const idMatch = referer.match(/[?&]id=(\d+)/);
  if (!idMatch) return null;
  
  const workshopId = idMatch[1];
  console.log('Workshop ID:', workshopId);
  
  const mod = mods.find(m => m.steam_url && m.steam_url.includes(`id=${workshopId}`));
  
  if (mod) {
    console.log('Auto-detected mod from referer:', mod.name);
  } else {
    console.log('No matching mod found for Workshop ID:', workshopId);
  }
  
  return mod;
}

function parseRepoUrl(url) {
  const m = url.match(/github\.com\/([^/]+)\/([^/]+)/);
  return m ? { owner: m[1], repo: m[2] } : { owner: CONFIG.defaultOwner, repo: 'unknown' };
}

function formatNumber(n) {
  if (!n) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return n.toString();
}
