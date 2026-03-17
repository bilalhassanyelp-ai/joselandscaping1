// Business Finder - Adaptive Speed (No 429 Blocks)
let isScraping = false;
let db = null;

// Adaptive concurrency controller - global so all workers share it
const AdaptiveController = {
  current: 8,       // start conservative for photo phase
  min: 2,
  max: 25,
  consecutive429: 0,
  consecutiveOk: 0,

  onSuccess() {
    this.consecutiveOk++;
    this.consecutive429 = 0;
    // After 10 consecutive successes, slowly ramp up
    if (this.consecutiveOk >= 10 && this.current < this.max) {
      this.current = Math.min(this.max, this.current + 1);
      this.consecutiveOk = 0;
    }
  },

  on429() {
    this.consecutive429++;
    this.consecutiveOk = 0;
    // Cut concurrency aggressively on 429
    this.current = Math.max(this.min, Math.floor(this.current * 0.5));
  },

  reset() {
    this.current = 8;
    this.consecutive429 = 0;
    this.consecutiveOk = 0;
  }
};

// Token bucket - limits total requests per second across all workers
const TokenBucket = {
  tokens: 10,
  maxTokens: 10,
  refillRate: 8, // tokens per second
  lastRefill: Date.now(),

  async acquire() {
    while (true) {
      const now = Date.now();
      const elapsed = (now - this.lastRefill) / 1000;
      this.tokens = Math.min(this.maxTokens, this.tokens + elapsed * this.refillRate);
      this.lastRefill = now;

      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      // Wait until next token available
      const waitMs = Math.ceil((1 - this.tokens) / this.refillRate * 1000);
      await new Promise(r => setTimeout(r, waitMs));
    }
  },

  slowDown() {
    this.refillRate = Math.max(2, this.refillRate - 2);
    this.maxTokens = Math.max(4, this.maxTokens - 2);
  },

  speedUp() {
    this.refillRate = Math.min(10, this.refillRate + 0.5);
    this.maxTokens = Math.min(15, this.maxTokens + 0.5);
  },

  reset() {
    this.tokens = 10;
    this.maxTokens = 10;
    this.refillRate = 8;
    this.lastRefill = Date.now();
  }
};

async function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('YelpScraperDB', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { db = request.result; resolve(db); };
    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains('scrapedBusinesses')) {
        const objectStore = database.createObjectStore('scrapedBusinesses', { keyPath: 'url' });
        objectStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
  });
}

async function isBusinessScraped(url) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readonly');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.get(url);
    request.onsuccess = () => resolve(!!request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveScrapedBusiness(url) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readwrite');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.put({ url: url, timestamp: Date.now() });
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function getScrapedCount() {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readonly');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function clearScrapedData() {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readwrite');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.clear();
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function parseUrls(text) {
  if (!text || !text.trim()) return [];
  const lines = text.replace(/\r/g, '').split('\n');
  const urls = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && (trimmed.startsWith('http://') || trimmed.startsWith('https://'))) {
      if (trimmed.includes('yelp.com') || trimmed.includes('yelp.co.uk')) {
        urls.push(trimmed);
      }
    }
  }
  return urls;
}

document.addEventListener('DOMContentLoaded', async function() {
  const scrapeBtn = document.getElementById('scrapeBtn');
  const clearBtn = document.getElementById('clearDbBtn');
  const urlInput = document.getElementById('urlInput');
  const urlCount = document.getElementById('urlCount');
  const logEl = document.getElementById('log');
  const statusEl = document.getElementById('status');

  const log = (msg) => { logEl.textContent += msg + '\n'; logEl.scrollTop = logEl.scrollHeight; };
  const clearLog = () => { logEl.textContent = ''; };
  const updateStatus = (msg) => { statusEl.textContent = msg; };

  urlInput.addEventListener('input', () => {
    const count = parseUrls(urlInput.value).length;
    urlCount.textContent = `${count} URLs`;
    urlCount.style.color = count > 0 ? '#059669' : '#6b7280';
  });

  try {
    await initDB();
    updateStatus(`Cache: ${await getScrapedCount()}`);
  } catch (e) { updateStatus('DB error'); }

  scrapeBtn.addEventListener('click', async () => {
    if (isScraping) return;
    const urls = parseUrls(urlInput.value);
    if (!urls.length) { alert('No valid Yelp URLs found'); return; }

    isScraping = true;
    scrapeBtn.disabled = true;
    scrapeBtn.innerHTML = '<span class="spinner"></span>Running...';
    clearLog();
    AdaptiveController.reset();
    TokenBucket.reset();

    try {
      await startScraping(urls, log, updateStatus);
    } catch (e) {
      log(`Error: ${e.message}`);
    } finally {
      isScraping = false;
      scrapeBtn.disabled = false;
      scrapeBtn.textContent = 'Start';
    }
  });

  clearBtn.addEventListener('click', async () => {
    if (confirm('Clear all cached data?')) {
      try {
        await clearScrapedData();
        clearLog();
        updateStatus('Cleared');
        setTimeout(async () => updateStatus(`Cache: ${await getScrapedCount()}`), 500);
      } catch (e) { updateStatus('Failed'); }
    }
  });
});

// Smart fetch - uses token bucket + signals 429 back to caller
async function smartFetch(url, options = {}) {
  await TokenBucket.acquire();
  try {
    const response = await fetch(url, options);
    if (response.status === 429) {
      return { status: 429, response: null };
    }
    return { status: response.status, response };
  } catch (e) {
    return { status: 0, response: null };
  }
}

// Fetch for Phase 1 (search pages) - simple retry, separate from adaptive controller
async function fetchSearchPage(url, retries = 0) {
  const MAX_RETRIES = 4;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      cache: 'no-store',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (response.status === 429) {
      if (retries < MAX_RETRIES) {
        await new Promise(r => setTimeout(r, 3000 * Math.pow(2, retries)));
        return fetchSearchPage(url, retries + 1);
      }
      return null;
    }
    return response.ok ? response : null;
  } catch (e) {
    if (retries < 2) {
      await new Promise(r => setTimeout(r, 1000));
      return fetchSearchPage(url, retries + 1);
    }
    return null;
  }
}

// Adaptive concurrent runner - workers dynamically adjust to AdaptiveController.current
async function runAdaptive(tasks, onProgress, onConcurrencyChange) {
  const results = new Array(tasks.length);
  let idx = 0;
  let completed = 0;
  let activeWorkers = 0;

  return new Promise((resolve) => {
    function spawnWorkers() {
      const target = AdaptiveController.current;
      while (activeWorkers < target && idx < tasks.length) {
        activeWorkers++;
        const i = idx++;
        tasks[i]().then(result => {
          results[i] = result;
          completed++;
          activeWorkers--;
          if (onProgress) onProgress(completed, tasks.length, AdaptiveController.current);
          if (completed === tasks.length) {
            resolve(results);
          } else {
            spawnWorkers();
          }
        });
      }
      if (idx >= tasks.length && activeWorkers === 0) {
        resolve(results);
      }
    }
    spawnWorkers();
  });
}

// Fixed concurrency runner for Phase 1
async function runConcurrent(tasks, concurrency, onProgress) {
  const results = [];
  let idx = 0;
  let completed = 0;

  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      results[i] = await tasks[i]();
      completed++;
      if (onProgress) onProgress(completed, tasks.length);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, worker);
  await Promise.all(workers);
  return results;
}

async function startScraping(searchUrls, log, updateStatus) {
  log(`URLs: ${searchUrls.length}`);
  updateStatus(`Fetching ${searchUrls.length} pages...`);

  // PHASE 1: Fetch search pages - 50 concurrent (search pages hit different endpoint, less prone to 429)
  const allBusinessUrls = new Set();

  await runConcurrent(
    searchUrls.map(searchUrl => async () => {
      const response = await fetchSearchPage(searchUrl);
      if (response) {
        const html = await response.text();
        extractSponsoredFromHTML(html).forEach(u => allBusinessUrls.add(u));
      }
    }),
    50,
    (done, total) => updateStatus(`Fetching: ${done}/${total}`)
  );

  const urlsArray = [...allBusinessUrls];
  log(`Found: ${urlsArray.length} businesses`);

  if (!urlsArray.length) {
    log('No sponsored ads found');
    updateStatus(`Done - Cache: ${await getScrapedCount()}`);
    return;
  }

  // PHASE 2: Filter cached
  updateStatus('Filtering cache...');
  const newUrls = [];
  for (let i = 0; i < urlsArray.length; i += 100) {
    const chunk = urlsArray.slice(i, i + 100);
    const results = await Promise.all(chunk.map(u => isBusinessScraped(u)));
    chunk.forEach((u, j) => { if (!results[j]) newUrls.push(u); });
  }
  log(`New: ${newUrls.length} | Cached: ${urlsArray.length - newUrls.length}`);

  if (!newUrls.length) {
    log('All already cached');
    updateStatus(`Done - Cache: ${await getScrapedCount()}`);
    return;
  }

  // PHASE 3: Check photos - ADAPTIVE concurrency (auto-adjusts to avoid 429)
  const businessesWithPhotos = [];
  let total429 = 0;

  log(`Checking ${newUrls.length} businesses (adaptive speed)...`);

  await runAdaptive(
    newUrls.map(url => async () => {
      const photosUrl = url.replace('/biz/', '/biz_photos/');

      // Try with smart fetch (token bucket controlled)
      let html = null;
      let got429 = false;
      let retries = 0;
      const MAX_RETRIES = 4;

      while (retries <= MAX_RETRIES) {
        const { status, response } = await smartFetch(photosUrl, {
          signal: AbortSignal.timeout(15000),
          cache: 'no-store'
        });

        if (status === 429) {
          got429 = true;
          total429++;
          AdaptiveController.on429();
          TokenBucket.slowDown();
          // Wait based on how many 429s we've hit
          const wait = 3000 * Math.pow(2, retries);
          await new Promise(r => setTimeout(r, wait));
          retries++;
          continue;
        }

        if (status === 200 && response) {
          html = await response.text();
          AdaptiveController.onSuccess();
          TokenBucket.speedUp();
        }
        break;
      }

      if (html && checkRecentPhotos(html)) {
        businessesWithPhotos.push(url);
      }
      await saveScrapedBusiness(url);
    }),
    (done, total, concurrency) => {
      updateStatus(`Photos: ${done}/${total} | Workers: ${concurrency} | 429s: ${total429} | Found: ${businessesWithPhotos.length}`);
    }
  );

  log(`Checked: ${newUrls.length} | Active: ${businessesWithPhotos.length} | 429s hit: ${total429}`);

  const totalInDb = await getScrapedCount();
  log(`Cache: ${totalInDb}`);

  if (businessesWithPhotos.length > 0) {
    const blob = new Blob([businessesWithPhotos.join('\n')], { type: 'text/plain' });
    chrome.downloads.download({ url: URL.createObjectURL(blob), filename: `results_${Date.now()}.txt` });
    log(`✅ Downloaded ${businessesWithPhotos.length} results`);
  } else {
    log('No active businesses found');
  }
  updateStatus(`Done - Cache: ${totalInDb}`);
}

function extractSponsoredFromHTML(html) {
  const urls = [];
  const adPattern = /href="\/adredir\?[^"]*redirect_url=([^&"]+)/g;
  let match;
  while ((match = adPattern.exec(html)) !== null) {
    try {
      const url = decodeURIComponent(match[1]);
      if (url.includes('/biz/')) urls.push(url.split('?')[0].split('#')[0]);
    } catch (e) {}
  }
  return [...new Set(urls)];
}

function checkRecentPhotos(html) {
  const today = new Date(); today.setHours(0,0,0,0);
  const twoDaysAgo = new Date(); twoDaysAgo.setDate(twoDaysAgo.getDate() - 2); twoDaysAgo.setHours(0,0,0,0);
  const dateMatches = html.match(/"uploadDate":"([^"]+)"/g);
  if (!dateMatches) return false;
  for (const match of dateMatches) {
    const photoDate = new Date(match.match(/"uploadDate":"([^"]+)"/)[1]);
    photoDate.setHours(0,0,0,0);
    if (photoDate >= twoDaysAgo && photoDate <= today) return true;
  }
  return false;
}
