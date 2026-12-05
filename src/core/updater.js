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

async function fetchJsonSafe(url, fetchImpl, { timeoutMs = 10000, sendGithubAccept = false, retries = 1 } = {}) {
  let lastError = '';
  const attempts = Math.max(1, 1 + Number(retries || 0));
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const init = {
        cache: 'no-store',
        ...(sendGithubAccept ? { headers: { Accept: 'application/vnd.github+json' } } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      };
      const resp = await fetchImpl(url, init);
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status >= 500 && attempt + 1 < attempts) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        return { data: null, error: lastError, status: resp.status };
      }
      return { data: await resp.json(), error: null, status: resp.status };
    } catch (err) {
      lastError = err?.name === 'AbortError' ? '请求超时' : (err?.message || String(err));
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      return { data: null, error: lastError, status: 0 };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { data: null, error: lastError || '未知错误', status: 0 };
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
  const commitApiUrl = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
  const releaseApiUrl = `https://api.github.com/repos/${repo}/releases/latest`;

  // Fetch commit & latest release first so manifest.json is read from the EXACT commit SHA (never a drifted branch snapshot!)
  const [commitRes, releaseRes] = await Promise.all([
    fetchJsonSafe(commitApiUrl, fetchImpl, { sendGithubAccept: true }),
    fetchJsonSafe(releaseApiUrl, fetchImpl, { sendGithubAccept: true }),
  ]);
  const commitData = commitRes.data;
  const releaseData = releaseRes.data;
  const commitSha = commitData?.sha ? String(commitData.sha).trim() : '';
  const manifestRef = commitSha || branch;
  const rawManifestUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(manifestRef)}/manifest.json`;
  const manifestRes = await fetchJsonSafe(rawManifestUrl, fetchImpl, { sendGithubAccept: false });
  const remoteManifest = manifestRes.data;

  if (!remoteManifest && !commitData && !releaseData) {
    const reasons = Array.from(
      new Set([manifestRes.error, commitRes.error, releaseRes.error].filter(Boolean)),
    );
    const detail = reasons.length ? `（${reasons.join(' / ')}）` : '';
    const isRateLimit = [commitRes.status, releaseRes.status].includes(403) || [commitRes.status, releaseRes.status].includes(429);
    const hint = isRateLimit
      ? 'GitHub API 触发匿名限流或代理出口受限，请稍后重试'
      : '请检查网络/代理或确认仓库为 Public';
    throw new Error(`无法连接 GitHub (${repo})${detail}，${hint}`);
  }

  const releaseVer = releaseData?.tag_name ? String(releaseData.tag_name).replace(/^v/i, '') : null;
  const manifestVer = remoteManifest?.version ? String(remoteManifest.version).replace(/^v/i, '') : null;

  const latestCommit = commitSha
    ? {
        sha: commitSha,
        shortSha: commitSha.slice(0, 7),
        message: (commitData.commit?.message || '').split('\n')[0],
        date: commitData.commit?.committer?.date || commitData.commit?.author?.date || '',
        url: commitData.html_url || `${repoUrl}/commit/${commitSha}`,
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

  const commitChanged = Boolean(lastSeenSha && commitSha && commitSha !== lastSeenSha);
  const releaseIsNewer = Boolean(releaseVer && compareSemver(releaseVer, currentVersion) > 0);
  const manifestIsNewer = Boolean(manifestVer && compareSemver(manifestVer, currentVersion) > 0);
  const manifestIsOlder = Boolean(manifestVer && compareSemver(manifestVer, currentVersion) < 0);
  // Only pin downloadable ZIP to a verified Release or an exact resolved commit SHA (never a mutable branch archive when SHA is unavailable!)
  const commitZipUrl = commitSha ? `${repoUrl}/archive/${encodeURIComponent(commitSha)}.zip` : null;

  // Pick ONE atomic target (either Release OR exact commit snapshot) so displayed version and download ZIP always match:
  // 1) Release wins when its semver is strictly ahead of currentVersion AND ahead of the commit's manifest (or manifest unavailable when commit didn't change)
  // 2) When commit SHA could not be retrieved (e.g. API 403), still allow a verified Release that is newer than currentVersion
  //    (matching or below branch manifest) so users get an exact downloadable Release target while keeping branch manifest as check info!
  // 3) NEVER treat an older/equal Release as proof that the configured branch is up-to-date when branch manifest could not be fetched!
  // 4) Otherwise target is the exact commit SHA (pinned archive) with the manifest version read from that exact SHA;
  //    if commit SHA could not be retrieved and no newer Release exists, set downloadZipUrl=null (downloadTargetUnavailable=true).
  //    NEVER advertise or offer a downgrade ZIP when the fetched branch manifest is strictly older than currentVersion!
  const manifestMissingOnCommit = Boolean(commitSha && !manifestVer && manifestRes.status === 404);
  const releaseAheadOfManifest = Boolean(releaseVer && (!manifestVer || compareSemver(releaseVer, manifestVer) > 0));
  const useReleaseTarget = Boolean(
    release?.zipUrl &&
    ((releaseIsNewer && releaseAheadOfManifest) || (releaseIsNewer && !commitSha)),
  );

  let effectiveRemoteVersion = null;
  let versionSource = null;
  let downloadZipUrl = commitZipUrl;
  let versionChanged = false;

  if (useReleaseTarget) {
    effectiveRemoteVersion = releaseVer;
    versionSource = 'release';
    downloadZipUrl = release.zipUrl;
    versionChanged = releaseIsNewer;
  } else if (manifestVer || commitSha) {
    effectiveRemoteVersion = manifestVer || null;
    versionSource = manifestVer ? 'manifest' : 'commit';
    if (!manifestIsNewer && !manifestIsOlder && !manifestMissingOnCommit && commitChanged) {
      versionSource = 'commit';
    }
    downloadZipUrl = (manifestIsOlder || manifestMissingOnCommit) ? null : commitZipUrl;
    versionChanged = manifestIsNewer;
  } else if (releaseVer) {
    // Only an older/equal Release was fetched while branch manifest & commit both failed:
    // keep releaseVer for display context, but mark branchVersionUnknown/versionUnknown so UI NEVER claims "已是最新版本"!
    effectiveRemoteVersion = releaseVer;
    versionSource = 'release_only';
    downloadZipUrl = null;
    versionChanged = false;
  }

  const commitChecked = Boolean(commitSha);
  const releaseChecked = Boolean(releaseData || releaseRes.status === 404);
  const branchVersionUnknown = !manifestVer;
  // Treat missing commit SHA as unconfirmed even on initial check (when lastSeenSha is empty)
  // so an unreachable commit API never claims "已是最新版本" without establishing a baseline.
  const commitStatusUnknown = !commitChecked;
  const releaseStatusUnknown = !releaseChecked;
  const commitEligibleForUpdate = Boolean(commitChanged && !manifestIsOlder && !manifestMissingOnCommit);
  const hasUpdate = versionChanged || commitEligibleForUpdate;
  const versionUnknown =
    !effectiveRemoteVersion ||
    (!hasUpdate && (branchVersionUnknown || commitStatusUnknown || releaseStatusUnknown));
  const downloadTargetUnavailable = !downloadZipUrl && !manifestIsOlder && !manifestMissingOnCommit;

  return {
    repo,
    branch,
    repoUrl,
    releasesUrl: `${repoUrl}/releases`,
    downloadZipUrl,
    downloadTargetUnavailable,
    gitPullCommand: `git pull origin ${branch}`,
    currentVersion,
    branchManifestVersion: manifestVer || null,
    branchVersionUnknown,
    commitChecked,
    releaseChecked,
    commitStatusUnknown,
    releaseStatusUnknown,
    remoteVersion: effectiveRemoteVersion,
    remoteVersionResolved: effectiveRemoteVersion,
    versionSource,
    versionUnknown,
    versionChanged,
    commitChanged,
    hasUpdate,
    latestCommit,
    release,
    checkedAt: new Date().toISOString(),
  };
}
