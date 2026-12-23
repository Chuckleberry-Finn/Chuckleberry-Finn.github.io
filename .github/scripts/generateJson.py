import os
import requests
import json
import random
import re
import time
from bs4 import BeautifulSoup
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed
from threading import Lock
from collections import deque

# CONFIG
GITHUB_USERNAME = "Chuckleberry-Finn"
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "")

# Resolve paths relative to the repo root (two levels up from this script)
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.abspath(os.path.join(_SCRIPT_DIR, "..", ".."))

OUTPUT_FILE = os.path.join(_REPO_ROOT, "mods.json")
QUEUE_FILE = os.path.join(_REPO_ROOT, "github_stats_queue.json")
STEAM_RETRY_FILE = os.path.join(_REPO_ROOT, "steam_retry_queue.json")

# GitHub API Rate Limiting
GITHUB_API_LIMIT = 55  # Conservative limit (actual is 60/hour)

# Detect if running in GitHub Actions
IS_GITHUB_ACTIONS = os.environ.get("GITHUB_ACTIONS") == "true"

# Concurrency settings
STEAM_MAX_WORKERS = 1  # For Steam requests (rate limited)
LOOKUP_MAX_WORKERS = 8  # For workshop.txt and banner checks

# Rate limiting - PROACTIVE from the start
STEAM_REQUESTS_PER_MINUTE = 6   # Reduced from 9 to be gentler on Steam
RATE_WINDOW = 65  # seconds

# Steam Web API
STEAM_API_URL = "https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/"
STEAM_API_BATCH_SIZE = 50
STEAM_VIDEO_CHECKS_PER_RUN = 5
STEAM_API_RETRY_DELAYS = [10, 30, 60]  # seconds
STEAM_BANNER_PARAMS = "?imw=268&imh=268&ima=fit&impolicy=Letterbox&imcolor=%23000000&letterbox=true"

# GitHub Actions logging helpers
def gh_group(title):
    """Start a collapsible group in GitHub Actions"""
    if IS_GITHUB_ACTIONS:
        print(f"::group::{title}")
    else:
        print(f"\n{'='*60}")
        print(f"=== {title} ===")
        print(f"{'='*60}")

def gh_endgroup():
    """End a collapsible group in GitHub Actions"""
    if IS_GITHUB_ACTIONS:
        print("::endgroup::")

def gh_notice(message):
    """Print a notice in GitHub Actions"""
    if IS_GITHUB_ACTIONS:
        print(f"::notice::{message}")
    else:
        print(f"{message}")

def gh_warning(message):
    """Print a warning in GitHub Actions"""
    if IS_GITHUB_ACTIONS:
        print(f"::warning::{message}")
    else:
        print(f"! {message}")

def gh_error(message):
    """Print an error in GitHub Actions"""
    if IS_GITHUB_ACTIONS:
        print(f"::error::{message}")
    else:
        print(f"✗ {message}")

class RateLimiter:
    """Thread-safe rate limiter using sliding window"""
    def __init__(self, max_requests, window_seconds):
        self.max_requests = max_requests
        self.window = window_seconds
        self.requests = deque()
        self.lock = Lock()
    
    def acquire(self):
        """Wait until we can make a request within rate limits"""
        with self.lock:
            now = time.time()
            
            # Remove requests outside the window
            while self.requests and now - self.requests[0] >= self.window:
                self.requests.popleft()
            
            # If at capacity, wait for the oldest request to age out
            if len(self.requests) >= self.max_requests:
                sleep_time = self.window - (now - self.requests[0]) + 0.1
                if sleep_time > 0:
                    if IS_GITHUB_ACTIONS:
                        print(f"Rate limit: waiting {sleep_time:.1f}s... ({len(self.requests)}/{self.max_requests} requests in window)")
                    else:
                        print(f"Rate limit: waiting {sleep_time:.1f}s...")
                    time.sleep(sleep_time)
                    # Clean up again after sleeping
                    now = time.time()
                    while self.requests and now - self.requests[0] >= self.window:
                        self.requests.popleft()
            
            # Record this request
            self.requests.append(time.time())

# Global rate limiter - always active
steam_limiter = RateLimiter(STEAM_REQUESTS_PER_MINUTE, RATE_WINDOW)

# ============================================================
# QUEUE MANAGEMENT
# ============================================================

def validate_banner_url(url):
    """Check if a banner URL is still reachable. Returns True if valid."""
    if not url:
        return False
    try:
        r = requests.head(url, timeout=8, allow_redirects=True)
        return r.status_code == 200
    except Exception:
        return False

def load_existing_mods():
    """Load the previous run's mods.json as a dict of repo_url -> mod"""
    if not os.path.exists(OUTPUT_FILE):
        return {}
    try:
        with open(OUTPUT_FILE, 'r', encoding='utf-8') as f:
            return {mod['repo_url']: mod for mod in json.load(f) if mod.get('repo_url')}
    except Exception as e:
        gh_warning(f"Could not load existing mods: {e}")
        return {}

def load_existing_stats():
    """Load existing GitHub stats from mods.json"""
    stats_cache = {}
    
    if os.path.exists(OUTPUT_FILE):
        try:
            with open(OUTPUT_FILE, 'r', encoding='utf-8') as f:
                existing_mods = json.load(f)
                for mod in existing_mods:
                    repo_url = mod.get('repo_url')
                    github_stats = mod.get('github')
                    if repo_url and github_stats:
                        stats_cache[repo_url] = github_stats
        except Exception as e:
            gh_warning(f"Could not load existing stats: {e}")
    
    return stats_cache

def load_existing_banners(fresh_repo_urls):
    """Load existing banner URLs from mods.json, validating each one.
    Returns a dict of repo_url -> banner_url for banners that are still live.
    Mods with empty, broken or freshly fetched banners are excluded."""
    banner_cache = {}

    if not os.path.exists(OUTPUT_FILE):
        return banner_cache

    try:
        with open(OUTPUT_FILE, 'r', encoding='utf-8') as f:
            existing_mods = json.load(f)
    except Exception as e:
        gh_warning(f"Could not load existing banners: {e}")
        return banner_cache

    needs_validation = [(mod['repo_url'], mod['banner'])
                        for mod in existing_mods
                        if mod.get('repo_url') and mod.get('banner')
                        and mod['repo_url'] not in fresh_repo_urls]

    gh_notice(f"Validating {len(needs_validation)} existing banner URLs...")

    with ThreadPoolExecutor(max_workers=LOOKUP_MAX_WORKERS) as executor:
        results = list(executor.map(validate_banner_url, [banner_url for _, banner_url in needs_validation]))

    for (repo_url, banner_url), is_valid in zip(needs_validation, results):
        if is_valid:
            banner_cache[repo_url] = banner_url
        else:
            gh_warning(f"Stale/broken banner for {repo_url.split('/')[-1]}, will re-fetch")

    gh_notice(f"  {len(banner_cache)}/{len(needs_validation)} banners are still valid")
    return banner_cache

def load_queue():
    """Load the queue of repos pending stats fetch"""
    if not os.path.exists(QUEUE_FILE):
        return [], None
    
    try:
        with open(QUEUE_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
            pending = data.get('pending', [])
            timestamp = data.get('timestamp')
            return pending, timestamp
    except Exception as e:
        gh_warning(f"Could not load queue: {e}")
        return [], None

def save_queue(pending_repos):
    """Save the queue of repos that still need stats"""
    queue_data = {
        'pending': pending_repos,
        'timestamp': datetime.utcnow().isoformat() + 'Z'
    }
    
    with open(QUEUE_FILE, 'w', encoding='utf-8') as f:
        json.dump(queue_data, f, indent=2, ensure_ascii=False)

def load_steam_retry_queue():
    """Load steam URLs that failed to scrape (missing banner or subs) last run."""
    if not os.path.exists(STEAM_RETRY_FILE):
        return [], None
    try:
        with open(STEAM_RETRY_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data.get('pending', []), data.get('timestamp')
    except Exception as e:
        gh_warning(f"Could not load steam retry queue: {e}")
        return [], None

def save_steam_retry_queue(steam_urls):
    """Save steam URLs that need to be retried next run."""
    queue_data = {
        'pending': steam_urls,
        'timestamp': datetime.utcnow().isoformat() + 'Z'
    }
    with open(STEAM_RETRY_FILE, 'w', encoding='utf-8') as f:
        json.dump(queue_data, f, indent=2, ensure_ascii=False)

# ============================================================
# GITHUB API - Stats Fetching
# ============================================================

def stats_from_listing(repo):
    """Extract GitHub stats from a repo listing entry"""
    fields = {
        'openIssues': 'open_issues_count',
        'stars': 'stargazers_count',
        'forks': 'forks_count'
    }
    if any(repo.get(key) is None for key in fields.values()):
        return None
    return {name: repo[key] for name, key in fields.items()}

def get_github_stats(repo):
    """
    Fetch GitHub stats for a repository
    Returns dict with openIssues, stars, forks
    """
    owner = repo.get('owner', {}).get('login', GITHUB_USERNAME)
    name = repo.get('name')
    
    if not name:
        return None
    
    url = f"https://api.github.com/repos/{owner}/{name}"
    headers = {"Authorization": f"token {GITHUB_TOKEN}"} if GITHUB_TOKEN else {}
    
    try:
        r = requests.get(url, headers=headers, timeout=10)
        
        if r.status_code == 200:
            data = r.json()
            return {
                'openIssues': data.get('open_issues_count', 0),
                'stars': data.get('stargazers_count', 0),
                'forks': data.get('forks_count', 0)
            }
        elif r.status_code == 404:
            gh_warning(f"Repo not found: {owner}/{name}")
            return None
        else:
            gh_warning(f"GitHub API error for {owner}/{name}: {r.status_code}")
            return None
            
    except Exception as e:
        gh_error(f"Failed to fetch stats for {owner}/{name}: {e}")
        return None

# ============================================================
# GITHUB REPO FETCHING
# ============================================================

def get_repos():
    url = f"https://api.github.com/users/{GITHUB_USERNAME}/repos"
    headers = {"Authorization": f"token {GITHUB_TOKEN}"} if GITHUB_TOKEN else {}
    repos = []
    page = 1

    while True:
        r = requests.get(url, headers=headers, params={
            "page": page,
            "per_page": 100,
            "type": "all",
            "sort": "updated"
        })
        if r.status_code != 200:
            raise Exception("GitHub API error:", r.text)
        page_repos = r.json()
        if not page_repos:
            break
        repos.extend(page_repos)
        page += 1

    return [repo for repo in repos if not repo.get("archived") and not repo.get("private")]

# ============================================================
# WORKSHOP.TXT FETCHING
# ============================================================

def get_workshop_id_from_repo(repo):
    """
    Fetch workshop.txt from repo and extract workshop ID
    Returns (workshop_id, is_highlight, steam_url) tuple
    """
    # Check if repo has homepage with Steam URL (these are highlights)
    homepage = repo.get("homepage", "")
    is_highlight = homepage and "steamcommunity.com" in homepage
    
    # If homepage has Steam URL, extract ID and use the full URL directly
    if is_highlight:
        match = re.search(r'id=(\d+)', homepage)
        if match:
            return (match.group(1), True, homepage)
    
    owner = repo.get('owner', {}).get('login', GITHUB_USERNAME)
    if owner != GITHUB_USERNAME:
        return (None, False, None)

    headers = {"Authorization": f"token {GITHUB_TOKEN}"} if GITHUB_TOKEN else {}

    for branch in ("main", "master"):
        raw_url = f"https://raw.githubusercontent.com/{owner}/{repo['name']}/{branch}/workshop.txt"
        r = requests.get(raw_url, headers=headers, timeout=10)
        if r.status_code == 200:
            for line in r.text.split('\n'):
                line = line.strip()
                if line.startswith('id='):
                    workshop_id = line.split('=', 1)[1].strip()
                    return (workshop_id, False, None)
        elif r.status_code != 404:
            r.raise_for_status()

    return (None, False, None)

# ============================================================
# STEAM WORKSHOP DATA
# ============================================================

def request_workshop_batch(workshop_ids):
    """Request one batch of workshop items from the Steam Web API"""
    payload = {"itemcount": len(workshop_ids)}
    for idx, workshop_id in enumerate(workshop_ids):
        payload[f"publishedfileids[{idx}]"] = workshop_id

    for delay in STEAM_API_RETRY_DELAYS + [None]:
        try:
            r = requests.post(STEAM_API_URL, data=payload, timeout=30)
            r.raise_for_status()
            return r.json()["response"]["publishedfiledetails"]
        except Exception as e:
            if delay is None:
                gh_error(f"Steam API request failed, giving up: {e}")
                return []
            gh_warning(f"Steam API request failed, retrying in {delay}s: {e}")
            time.sleep(delay)

def get_workshop_details(workshop_ids):
    """Fetch title, subscribers and banner for all workshop items.
    Returns a dict of workshop_id -> details"""
    details = {}
    for start in range(0, len(workshop_ids), STEAM_API_BATCH_SIZE):
        for item in request_workshop_batch(workshop_ids[start:start + STEAM_API_BATCH_SIZE]):
            if item.get("result") != 1 or not item.get("title"):
                gh_warning(f"Steam returned no details for workshop item {item.get('publishedfileid')}")
                continue
            banner = item.get("preview_url") or ""
            if banner and "?" not in banner:
                banner += STEAM_BANNER_PARAMS
            details[str(item["publishedfileid"])] = {
                "title": item["title"].strip(),
                "subs": item.get("subscriptions"),
                "banner": banner
            }
    return details

def extract_youtube_videos(soup):
    video_links = []
    for script in soup.find_all("script"):
        if not script.string:
            continue
        for vid in re.findall(r'YOUTUBE_VIDEO_ID\s*:\s*"([a-zA-Z0-9_-]{11})"', script.string):
            link = f"https://www.youtube.com/watch?v={vid}"
            if link not in video_links:
                video_links.append(link)
    return video_links

def update_videos(mods):
    """Refresh video links for a random few highlighted mods from their workshop pages.
    Stops at the first 429, leaving the remaining mods with their existing videos."""
    highlights = [mod for mod in mods if mod["highlight"]]
    selected = random.sample(highlights, min(STEAM_VIDEO_CHECKS_PER_RUN, len(highlights)))
    updated = 0

    for mod in selected:
        steam_limiter.acquire()
        try:
            headers = {
                "User-Agent": "Mozilla/5.0",
                "Accept-Language": "en-US,en;q=0.9"
            }
            r = requests.get(mod["steam_url"], headers=headers, timeout=15)
        except requests.RequestException as e:
            gh_warning(f"Could not load workshop page for {mod['name']}: {e}")
            continue

        if r.status_code == 429:
            gh_notice("Steam is rate limiting workshop pages, keeping existing videos for the rest")
            break

        soup = BeautifulSoup(r.text, "html.parser")
        if r.status_code != 200 or not soup.find("div", class_="workshopItemTitle"):
            continue

        mod["videos"] = extract_youtube_videos(soup)
        updated += 1

    print(f"Refreshed videos for {updated}/{len(selected)} checked mods")

# ============================================================
# PROCESS SINGLE MOD
# ============================================================

def resolve_workshop_ref(repo, existing_mods):
    """Find a repo's workshop ID, falling back to the previous run if GitHub fails"""
    try:
        return get_workshop_id_from_repo(repo)
    except requests.RequestException as e:
        gh_warning(f"Could not check workshop.txt for {repo['name']}: {e}")
        steam_url = existing_mods.get(repo["html_url"], {}).get("steam_url", "")
        match = re.search(r'id=(\d+)', steam_url)
        return (match.group(1), False, steam_url) if match else (None, False, None)

def process_mod(repo, workshop_ref, workshop_details, existing_banners=None, existing_mods=None):
    """Process a single mod - used for concurrent execution"""
    github_url = repo["html_url"]
    repo_name = repo["name"]
    previous = (existing_mods or {}).get(github_url, {})
    cached_banner = (existing_banners or {}).get(github_url)

    workshop_id, is_highlight, steam_url = workshop_ref

    if not workshop_id:
        return None

    if not steam_url:
        steam_url = f"https://steamcommunity.com/sharedfiles/filedetails/?id={workshop_id}"

    if previous and not re.search(rf'id={re.escape(workshop_id)}(?!\d)', previous.get("steam_url", "")):
        previous = {}

    details = workshop_details.get(workshop_id, {})
    title = details.get("title")
    subs = details.get("subs")
    stale = not title or subs is None

    name = title or previous.get("name") or (repo_name if is_highlight else None)
    if not name:
        return None

    if stale and previous:
        gh_warning(f"Steam lookup incomplete for {repo_name}, keeping last known data")

    mod_data = {
        "name": name,
        "steam_url": steam_url,
        "repo_url": github_url,
        "banner": details.get("banner") or cached_banner or "",
        "videos": previous.get("videos", []),
        "highlight": bool(is_highlight),
        "workshop_id": workshop_id,
        "repo_obj": repo,  # Store for GitHub stats fetching
        "stale": stale
    }

    if subs is None:
        subs = previous.get("subs")
    if subs is not None:
        mod_data["subs"] = subs

    return mod_data

# ============================================================
# MAIN JSON GENERATION WITH QUEUE
# ============================================================

def generate_json(repos):
    mods = []
    seen_workshop_ids = set()
    
    existing_mods = load_existing_mods()

    # Load existing GitHub stats
    gh_group("Loading Existing GitHub Stats")
    existing_github_stats = load_existing_stats()
    print(f"Found {len(existing_github_stats)} existing GitHub stats in cache")
    gh_endgroup()

    # Load queue
    gh_group("Loading GitHub Stats Queue")
    pending_queue, queue_timestamp = load_queue()
    print(f"Pending repos in queue: {len(pending_queue)}")
    if queue_timestamp:
        print(f"Queue last updated: {queue_timestamp}")
    gh_endgroup()
    
    # Load steam retry queue (last resort: mods that failed scraping previously)
    gh_group("Loading Steam Retry Queue")
    steam_retry_queue, steam_retry_timestamp = load_steam_retry_queue()
    print(f"Steam URLs pending retry: {len(steam_retry_queue)}")
    if steam_retry_timestamp:
        print(f"Queue last updated: {steam_retry_timestamp}")
    gh_endgroup()

    gh_group("Fetching Steam Workshop Data")
    with ThreadPoolExecutor(max_workers=LOOKUP_MAX_WORKERS) as executor:
        refs = executor.map(lambda repo: resolve_workshop_ref(repo, existing_mods), repos)
        workshop_refs = {repo["html_url"]: ref for repo, ref in zip(repos, refs)}
    workshop_ids = list(dict.fromkeys(ref[0] for ref in workshop_refs.values() if ref[0]))
    workshop_details = get_workshop_details(workshop_ids)
    gh_notice(f"Steam returned data for {len(workshop_details)}/{len(workshop_ids)} workshop items")
    gh_endgroup()

    # Validate existing banner URLs
    gh_group("Validating Existing Banner URLs")
    fresh_repo_urls = {url for url, ref in workshop_refs.items() if workshop_details.get(ref[0], {}).get("banner")}
    existing_banners = load_existing_banners(fresh_repo_urls)
    gh_endgroup()

    # FIRST PASS: Process highlights concurrently (but rate limited)
    gh_group("FIRST PASS: Processing highlighted mods")
    highlight_repos = [repo for repo in repos if repo.get("homepage", "") and "steamcommunity.com" in repo.get("homepage", "")]

    # Reorder: queued (previously failed) highlights go first as last-resort retry
    steam_retry_set = set(u.rstrip('/') for u in steam_retry_queue)

    def highlight_sort_key(repo):
        return 0 if repo.get("html_url", "").rstrip('/') in steam_retry_set else 1
    highlight_repos = sorted(highlight_repos, key=highlight_sort_key)
    queued_highlight_count = sum(1 for r in highlight_repos if r.get("html_url", "").rstrip('/') in steam_retry_set)
    if queued_highlight_count:
        print(f"Prioritising {queued_highlight_count} previously-failed highlights from retry queue:")
        for r in highlight_repos[:queued_highlight_count]:
            print(f"  • {r['name']}")
    
    total_highlights = len(highlight_repos)
    print(f"Found {total_highlights} highlighted repos to process")
    print(f"Processing with {STEAM_MAX_WORKERS} concurrent workers...")
    
    completed = 0
    success_count = 0
    
    with ThreadPoolExecutor(max_workers=STEAM_MAX_WORKERS) as executor:
        future_to_repo = {executor.submit(process_mod, repo, workshop_refs[repo["html_url"]], workshop_details, existing_banners, existing_mods): repo for repo in highlight_repos}
        
        for idx, future in enumerate(as_completed(future_to_repo), 1):
            repo = future_to_repo[future]
            completed += 1
            
            if IS_GITHUB_ACTIONS and completed % 5 == 0:
                progress = (completed / total_highlights) * 100
                print(f"Progress: {completed}/{total_highlights} ({progress:.1f}%)")
            
            print(f"[{idx}/{total_highlights}] {repo['name']}: ", end="", flush=True)
            
            try:
                mod_data = future.result()
                if mod_data and mod_data['workshop_id'] not in seen_workshop_ids:
                    seen_workshop_ids.add(mod_data['workshop_id'])
                    mods.append(mod_data)
                    status = "✓" if mod_data.get('banner') and not mod_data['stale'] else "!️"
                    success_count += 1
                    print(status)
                else:
                    print("SKIP")
            except Exception as e:
                gh_error(f"Failed to process {repo['name']}: {e}")
                print(f"ERROR - {e}")
    
    gh_notice(f"Completed first pass: {success_count}/{total_highlights} highlights added")
    gh_endgroup()
    
    # SECOND PASS: Process remaining repos
    gh_group("SECOND PASS: Processing standard mods")
    remaining_repos = [repo for repo in repos if repo not in highlight_repos]

    # Reorder: previously-failed mods go first
    def remaining_sort_key(repo):
        return 0 if repo.get("html_url", "").rstrip('/') in steam_retry_set else 1
    remaining_repos = sorted(remaining_repos, key=remaining_sort_key)
    queued_remaining_count = sum(1 for r in remaining_repos if remaining_sort_key(r) == 0)
    if queued_remaining_count:
        print(f"Prioritising {queued_remaining_count} previously-failed standard mods from retry queue")

    print(f"Checking {len(remaining_repos)} repos for workshop.txt...")
    print(f"Processing with {STEAM_MAX_WORKERS} concurrent workers...\n")
    
    added = 0
    completed = 0
    total_remaining = len(remaining_repos)
    
    with ThreadPoolExecutor(max_workers=STEAM_MAX_WORKERS) as executor:
        future_to_repo = {executor.submit(process_mod, repo, workshop_refs[repo["html_url"]], workshop_details, existing_banners, existing_mods): repo for repo in remaining_repos}
        
        for future in as_completed(future_to_repo):
            repo = future_to_repo[future]
            completed += 1
            
            if IS_GITHUB_ACTIONS and completed % 10 == 0:
                progress = (completed / total_remaining) * 100
                print(f"Progress: {completed}/{total_remaining} ({progress:.1f}%)")
            
            try:
                mod_data = future.result()
                if mod_data and mod_data['workshop_id'] not in seen_workshop_ids:
                    seen_workshop_ids.add(mod_data['workshop_id'])
                    mods.append(mod_data)
                    added += 1
                    status = "✓" if mod_data.get('banner') and not mod_data['stale'] else "!️"
                    print(f"[+] {repo['name']}: {status}")
            except Exception as e:
                gh_error(f"Failed to process {repo['name']}: {e}")
    
    gh_notice(f"Completed second pass: {added} standard mods added")
    gh_endgroup()

    gh_group("Refreshing Workshop Videos")
    update_videos(mods)
    gh_endgroup()

    # Build steam retry queue: any mod still missing banner or subs gets queued for next run
    gh_group("Updating Steam Retry Queue")
    new_steam_retry = []
    for mod in mods:
        incomplete = not mod.get('banner') or mod['stale']
        if incomplete:
            new_steam_retry.append(mod['repo_url'])  # use repo_url — always consistent

    # Always save (even if empty, to clear stale entries)
    save_steam_retry_queue(new_steam_retry)
    if new_steam_retry:
        gh_warning(f"{len(new_steam_retry)} mod(s) still incomplete after this run, queued for priority retry next run:")
        for url in new_steam_retry:
            print(f"  • {url}")
    else:
        gh_notice("All mods have banners and subscriber counts — steam retry queue cleared")
    gh_endgroup()
    
    # ============================================================
    # GITHUB STATS WITH QUEUE SYSTEM
    # ============================================================
    
    gh_group("GITHUB STATS QUEUE MANAGEMENT")
    
    # Create repo_url to repo_obj mapping for queue processing
    repo_map = {mod['repo_url']: mod.get('repo_obj') for mod in mods if mod.get('repo_obj')}
    
    refreshed = 0
    for repo_url, repo_obj in repo_map.items():
        stats = stats_from_listing(repo_obj)
        if stats:
            existing_github_stats[repo_url] = stats
            refreshed += 1
    print(f"Refreshed GitHub stats for {refreshed}/{len(repo_map)} repos from the repo listing")
    pending_queue = [url for url in pending_queue if url not in existing_github_stats]

    # Determine which repos need stats fetched
    repos_to_fetch = []
    
    # Priority 1: Process queue first (finish what we started)
    print(f"\nProcessing queue...")
    for repo_url in pending_queue:
        if repo_url in repo_map:
            repos_to_fetch.append(repo_url)
        else:
            gh_warning(f"Queued repo no longer exists: {repo_url}")
    
    print(f"  • {len(repos_to_fetch)} repos from queue")
    
    # Priority 2: Repos without stats at all
    print(f"\nFinding repos without stats...")
    repos_without_stats = []
    for mod in mods:
        repo_url = mod['repo_url']
        if repo_url not in existing_github_stats and repo_url not in repos_to_fetch:
            repos_without_stats.append(repo_url)
    
    print(f"  • {len(repos_without_stats)} repos need initial stats")
    repos_to_fetch.extend(repos_without_stats[:max(0, GITHUB_API_LIMIT - len(repos_to_fetch))])
    
    # Limit to API limit
    fetch_count = min(len(repos_to_fetch), GITHUB_API_LIMIT)
    repos_to_fetch = repos_to_fetch[:fetch_count]
    
    print(f"\nGitHub Stats Plan:")
    print(f"  • Will fetch: {fetch_count} repos")
    print(f"  • Already have: {len(existing_github_stats)} repos")
    print(f"  • Will queue: {max(0, len(pending_queue) + len(repos_without_stats) - fetch_count)} repos for next run")
    
    # Fetch GitHub stats for selected repos
    if repos_to_fetch:
        print(f"\nFetching GitHub stats for {len(repos_to_fetch)} repositories...")
        
        for idx, repo_url in enumerate(repos_to_fetch, 1):
            repo_obj = repo_map.get(repo_url)
            if not repo_obj:
                continue
            
            stats = get_github_stats(repo_obj)
            if stats:
                existing_github_stats[repo_url] = stats
                print(f"  ✓ [{idx}/{len(repos_to_fetch)}] {repo_obj['name']}: {stats['openIssues']} issues, {stats['stars']} stars")
            else:
                print(f"  ✗ [{idx}/{len(repos_to_fetch)}] {repo_obj['name']}: Failed to fetch stats")
    
    # Calculate what goes in the queue for next time
    remaining_queue = []
    
    # Add unfetched repos from current queue
    for repo_url in pending_queue[fetch_count:]:
        if repo_url in repo_map:
            remaining_queue.append(repo_url)
    
    # Add repos without stats that we didn't fetch this time
    for mod in mods:
        repo_url = mod['repo_url']
        if repo_url not in existing_github_stats and repo_url not in repos_to_fetch and repo_url not in remaining_queue:
            remaining_queue.append(repo_url)
    
    # Save queue
    save_queue(remaining_queue)
    print(f"\nSaved {len(remaining_queue)} repos to queue for next run")
    
    gh_endgroup()
    
    # ============================================================
    # BUILD FINAL mods.json WITH GITHUB STATS
    # ============================================================
    
    gh_group("Building final mods.json")
    
    # Add GitHub stats to mods and clean up temporary fields
    mods_with_stats = 0
    for mod in mods:
        # Remove temporary field
        mod.pop('repo_obj', None)
        mod.pop('workshop_id', None)
        mod.pop('stale', None)
        
        # Add GitHub stats if available
        repo_url = mod['repo_url']
        if repo_url in existing_github_stats:
            mod['github'] = existing_github_stats[repo_url]
            mods_with_stats += 1
    
    # Sort by subs
    mods.sort(key=lambda x: x.get("subs", 0), reverse=True)

    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump(mods, f, indent=2, ensure_ascii=False)
    
    gh_endgroup()
    
    # Statistics
    highlights = sum(1 for m in mods if m.get("highlight"))
    print(f"{'='*60}")
    print(f"✓ Wrote {len(mods)} mods to {OUTPUT_FILE}")
    print(f"  • {highlights} highlights (main page)")
    print(f"  • {len(mods) - highlights} standard (issue tracker)")
    print(f"  • {mods_with_stats} with GitHub stats")
    print(f"  • {len(remaining_queue)} queued for next run")
    print(f"{'='*60}\n")
    
    gh_notice(f"Successfully generated {OUTPUT_FILE} with {len(mods)} mods ({mods_with_stats} with GitHub stats)")
    
    return mods

# ============================================================
# MAIN
# ============================================================

if __name__ == "__main__":
    if IS_GITHUB_ACTIONS:
        gh_group("Setup")
    
    print(f"{'='*60}")
    print(f"Starting at {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    print(f"{'='*60}\n")
    
    start_time = time.time()
    repos = get_repos()
    print(f"Found {len(repos)} non-archived and non-private repos\n")
    
    if IS_GITHUB_ACTIONS:
        gh_endgroup()
    
    generate_json(repos)
    
    elapsed = time.time() - start_time
    print(f"{'='*60}")
    print(f"Completed in {elapsed:.1f} seconds ({elapsed/60:.1f} minutes)")
    print(f"{'='*60}")
    
    gh_notice(f"Total execution time: {elapsed/60:.1f} minutes")
