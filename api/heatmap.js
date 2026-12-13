const { app } = require('@azure/functions');

const GITEA_URL = process.env.GITEA_URL || 'https://gitea.ffilt.us';
const CF_CLIENT_ID = process.env.CF_ACCESS_CLIENT_ID || '';
const CF_CLIENT_SECRET = process.env.CF_ACCESS_CLIENT_SECRET || '';

const EXCLUDED_HEATMAP_REPOS = ['reeds/obsidian-vault'];

let cached = null;
let cacheTime = 0;
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

app.http('heatmap', {
  methods: ['GET'],
  authLevel: 'anonymous',
  handler: async (request, context) => {
    try {
      const now = Date.now();
      if (cached && (now - cacheTime) < CACHE_TTL) {
        return {
          status: 200,
          headers: getCorsHeaders(86400),
          jsonBody: cached
        };
      }

      const headers = {};
      if (CF_CLIENT_ID) headers['CF-Access-Client-Id'] = CF_CLIENT_ID;
      if (CF_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = CF_CLIENT_SECRET;

      const res = await fetch(`${GITEA_URL}/api/v1/users/reeds/heatmap`, { headers });
      if (!res.ok) {
        return {
          status: 502,
          headers: getCorsHeaders(0),
          jsonBody: { error: `Gitea returned ${res.status}` }
        };
      }

      const raw = await res.json();

      // Gitea returns [{timestamp: unix, count: N}, ...]
      // Aggregate hourly entries to daily counts
      const dailyMap = {};
      for (const entry of raw) {
        const date = new Date(entry.timestamp * 1000).toISOString().slice(0, 10);
        dailyMap[date] = (dailyMap[date] || 0) + (entry.contributions || entry.count || 0);
      }

      // Subtract contributions from excluded repos so private-vault noise does not inflate the graph.
      // Fails open (warn + keep original) so the endpoint never breaks because of this adjustment.
      try {
        const excludedCounts = await getExcludedRepoDailyCounts(headers, dailyMap);
        for (const [date, count] of Object.entries(excludedCounts)) {
          if (dailyMap[date] !== undefined) {
            dailyMap[date] = Math.max(0, dailyMap[date] - count);
          }
        }
      } catch (err) {
        context.log.warn('heatmap exclusion adjustment skipped:', err.message);
      }

      const aggregated = Object.entries(dailyMap).map(([date, count]) => ({
        date,
        count
      }));

      cached = aggregated;
      cacheTime = now;

      return {
        status: 200,
        headers: getCorsHeaders(86400),
        jsonBody: aggregated
      };
    } catch (err) {
      context.log.error('heatmap proxy error:', err.message);
      return {
        status: 502,
        headers: getCorsHeaders(0),
        jsonBody: { error: 'Failed to fetch contribution heatmap' }
      };
    }
  }
});

async function getExcludedRepoDailyCounts(headers, dailyMap) {
  const dates = Object.keys(dailyMap).sort();
  if (dates.length === 0) return {};

  // Only subtract commits that could fall within the displayed heatmap window.
  const windowStart = new Date(`${dates[0]}T00:00:00Z`);
  const excluded = {};

  for (const repo of EXCLUDED_HEATMAP_REPOS) {
    let page = 1;
    const maxPages = 10; // safety cap (500 commits)
    let done = false;

    while (!done && page <= maxPages) {
      const url = `${GITEA_URL}/api/v1/repos/${repo}/commits?limit=50&stat=false&verification=false&page=${page}`;
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`excluded repo commits fetch failed (${res.status})`);
      }

      const commits = await res.json();
      if (!Array.isArray(commits) || commits.length === 0) break;

      for (const commit of commits) {
        const created = commit.created || commit?.commit?.committer?.date || commit?.commit?.author?.date;
        if (!created) continue;
        const createdDate = new Date(created);
        if (Number.isNaN(createdDate.getTime())) continue;

        if (createdDate < windowStart) {
          // Commits are newest-first; once we cross the window start we can stop paginating.
          done = true;
          break;
        }

        const day = createdDate.toISOString().slice(0, 10);
        if (Object.prototype.hasOwnProperty.call(dailyMap, day)) {
          excluded[day] = (excluded[day] || 0) + 1;
        }
      }

      if (commits.length < 50) break;
      page += 1;
    }
  }

  return excluded;
}

function getCorsHeaders(maxAge) {
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-cache'
  };
}