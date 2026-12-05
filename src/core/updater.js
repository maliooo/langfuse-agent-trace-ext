/**
 * GitHub update checker for unpacked Chrome MV3 extensions.
 * Queries the public repository's manifest.json, latest main commit, and latest release.
 */

export const DEFAULT_GITHUB_REPO = 'maliooo/langfuse-agent-trace-ext';

export function normalizeGithubRepo(input) {
  const s = String(input || '').trim();
  if (!s) return DEFAULT_GITHUB_REPO;
  const m = s.match(/(?:github\.com\/)?([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git|\/.*)?$/);
  return m ? m[1] : DEFAULT_GITHUB_REPO;
}

export function compareSemver(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

async function fetchJsonSafe(url, fetchImpl, timeoutMs = 10000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkGithubUpdate({
  githubRepo = DEFAULT_GITHUB_REPO,
  branch = 'main',
  currentVersion = '1.0.0',
  lastSeenSha = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const repo = normalizeGithubRepo(githubRepo);
  const repoUrl = `https://github.com/${repo}`;
  const rawManifestUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/manifest.json`;
  const commitApiUrl = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
  const releaseApiUrl = `https://api.github.com/repos/${repo}/releases/latest`;

  const [remoteManifest, commitData, releaseData] = await Promise.all([
    fetchJsonSafe(rawManifestUrl, fetchImpl),
    fetchJsonSafe(commitApiUrl, fetchImpl),
    fetchJsonSafe(releaseApiUrl, fetchImpl),
  ]);

  if (!remoteManifest && !commitData && !releaseData) {
    throw new Error(`无法连接 GitHub (${repo})，请检查网络或确认仓库为 Public`);
  }

  const releaseVer = releaseData?.tag_name ? String(releaseData.tag_name).replace(/^v/i, '') : null;
  const manifestVer = remoteManifest?.version ? String(remoteManifest.version).replace(/^v/i, '') : null;
  const remoteVersion =
    releaseVer && manifestVer
      ? (compareSemver(manifestVer, releaseVer) >= 0 ? manifestVer : releaseVer)
      : (manifestVer || releaseVer || currentVersion);

  const latestCommit = commitData?.sha
    ? {
        sha: commitData.sha,
        shortSha: commitData.sha.slice(0, 7),
        message: (commitData.commit?.message || '').split('\n')[0],
        date: commitData.commit?.committer?.date || commitData.commit?.author?.date || '',
        url: commitData.html_url || `${repoUrl}/commit/${commitData.sha}`,
      }
    : null;

  const release = releaseData?.tag_name
    ? {
        tag: releaseData.tag_name,
        name: releaseData.name || releaseData.tag_name,
        url: releaseData.html_url || `${repoUrl}/releases`,
        zipUrl: releaseData.zipball_url || `${repoUrl}/archive/refs/tags/${releaseData.tag_name}.zip`,
        publishedAt: releaseData.published_at || '',
      }
    : null;

  const versionChanged = compareSemver(remoteVersion, currentVersion) > 0;
  const commitChanged = Boolean(lastSeenSha && latestCommit?.sha && latestCommit.sha !== lastSeenSha);
  const hasUpdate = versionChanged || commitChanged;

  return {
    repo,
    branch,
    repoUrl,
    releasesUrl: `${repoUrl}/releases`,
    downloadZipUrl: release?.zipUrl || `${repoUrl}/archive/refs/heads/${encodeURIComponent(branch)}.zip`,
    gitPullCommand: `git pull origin ${branch}`,
    currentVersion,
    remoteVersion,
    versionChanged,
    commitChanged,
    hasUpdate,
    latestCommit,
    release,
    checkedAt: new Date().toISOString(),
  };
}
