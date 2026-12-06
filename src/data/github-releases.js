const maxInstallerBytes = 100 * 1024 * 1024;
const msiHeader = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function isRateLimited(response) {
  return response.status === 403 || response.status === 429;
}

function githubReleaseUrl(app, suffix) {
  const [owner, repo] = app.repository.split("/");
  return `https://github.com/${owner}/${repo}/releases/${suffix}`;
}

async function findLatestReleaseTagFromPage(app, fetchResource) {
  const latestUrl = githubReleaseUrl(app, "latest");
  const response = await fetchResource(latestUrl, {
    headers: { Accept: "text/html" },
    maxRedirections: 0,
  });
  const isRedirect = response.status >= 300 && response.status < 400;
  const redirectLocation = isRedirect ? response.headers.get("location") : null;
  if (!response.ok && !isRedirect) {
    throw new Error(`Не удалось открыть страницу последнего релиза ${app.name}: HTTP ${response.status}.`);
  }

  let finalUrl;
  try {
    finalUrl = redirectLocation ? new URL(redirectLocation, latestUrl) : new URL(response.url);
  } catch {
    throw new Error(`Не удалось определить версию последнего релиза ${app.name}.`);
  }

  const [owner, repo] = app.repository.split("/");
  const expectedPath = `/${owner}/${repo}/releases/tag/`;
  if (finalUrl.protocol !== "https:" || finalUrl.hostname !== "github.com"
    || !finalUrl.pathname.startsWith(expectedPath)) {
    throw new Error(`GitHub не перенаправил на стабильный релиз ${app.name}.`);
  }

  const encodedTag = finalUrl.pathname.slice(expectedPath.length);
  let tag;
  try {
    tag = decodeURIComponent(encodedTag);
  } catch {
    throw new Error(`GitHub вернул некорректную версию релиза ${app.name}.`);
  }
  if (!tag || tag.includes("/")) {
    throw new Error(`GitHub вернул некорректную версию релиза ${app.name}.`);
  }
  return tag;
}

async function findReleaseInstallerFromPage(app, tag, fetchResource) {
  const response = await fetchResource(
    githubReleaseUrl(app, `expanded_assets/${encodeURIComponent(tag)}`),
    { headers: { Accept: "text/html" } },
  );
  if (!response.ok) {
    throw new Error(`Не удалось получить SHA-256 установщика ${app.name}: HTTP ${response.status}.`);
  }

  const html = await response.text();
  const [owner, repo] = app.repository.split("/");
  const downloadPrefix = `/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/`;
  const msiNames = new Set();
  for (const element of html.match(/<a\b[^>]*>/gi) || []) {
    const href = element.match(/\bhref="([^"]+)"/i)?.[1];
    if (!href) continue;

    let assetUrl;
    try {
      assetUrl = new URL(href, "https://github.com");
    } catch {
      continue;
    }
    if (assetUrl.origin !== "https://github.com" || !assetUrl.pathname.startsWith(downloadPrefix)) continue;

    const encodedName = assetUrl.pathname.slice(downloadPrefix.length);
    if (!encodedName || encodedName.includes("/")) continue;
    let assetName;
    try {
      assetName = decodeURIComponent(encodedName);
    } catch {
      continue;
    }
    if (/^[A-Za-z0-9._-]+\.msi$/i.test(assetName)) msiNames.add(assetName);
  }

  const assetName = msiNames.has(app.assetName)
    ? app.assetName
    : msiNames.size === 1 ? msiNames.values().next().value : null;
  if (!assetName) {
    throw new Error(`В релизе ${tag} не удалось однозначно определить установщик MSI для ${app.name}.`);
  }

  const assetElements = html.match(/<clipboard-copy\b[^>]*>/gi) || [];
  for (const element of assetElements) {
    const digestAssetName = element.match(/\baria-label="Copy to clipboard digest for ([^"]+)"/i)?.[1];
    if (digestAssetName !== assetName) continue;

    const digest = element.match(/\bvalue="sha256:([a-f\d]{64})"/i)?.[1];
    if (digest) return { assetName, digest: `sha256:${digest.toLowerCase()}` };
  }
  throw new Error(`В релизе ${tag} отсутствует SHA-256 установщика ${app.name}.`);
}

function assertReleaseAssetUrl(url, repository) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("GitHub вернул некорректную ссылку на файл релиза.");
  }
  const [owner, repo] = repository.split("/");
  if (parsedUrl.protocol !== "https:"
    || parsedUrl.hostname !== "github.com"
    || !parsedUrl.pathname.startsWith(`/${owner}/${repo}/releases/download/`)) {
    throw new Error("GitHub вернул ссылку на файл вне репозитория приложения.");
  }
  return parsedUrl.href;
}

async function findReleaseAssets(app, fetchResource) {
  const [owner, repo] = app.repository.split("/");
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  const response = await fetchResource(apiUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Cache-Control": "no-cache",
    },
  });
  if (!response.ok) {
    if (isRateLimited(response)) {
      const tag = await findLatestReleaseTagFromPage(app, fetchResource);
      const installer = await findReleaseInstallerFromPage(app, tag, fetchResource);
      return {
        tag,
        installerUrl: assertReleaseAssetUrl(
          githubReleaseUrl(app, `download/${encodeURIComponent(tag)}/${encodeURIComponent(installer.assetName)}`),
          app.repository,
        ),
        installerDigest: installer.digest,
        checksumUrl: null,
      };
    }
    if (response.status === 404) {
      throw new Error("В репозитории пока нет опубликованного стабильного релиза.");
    }

    throw new Error(`Не удалось получить релиз GitHub: HTTP ${response.status}.`);
  }

  let release;
  try {
    release = await response.json();
  } catch {
    throw new Error("GitHub вернул некорректные данные релиза.");
  }
  if (!release || typeof release !== "object"
    || typeof release.tag_name !== "string"
    || !release.tag_name.trim()
    || release.draft === true
    || release.prerelease === true
    || !Array.isArray(release.assets)) {
    throw new Error("GitHub вернул некорректный или нестабильный релиз.");
  }

  const uploadedAssets = release.assets.filter((entry) => (
    entry?.state === "uploaded" && typeof entry.browser_download_url === "string"
  ));
  const findAsset = (name) => {
    const asset = uploadedAssets.find((entry) => (
      entry?.name === name && entry.state === "uploaded" && typeof entry.browser_download_url === "string"
    ));
    return asset || null;
  };
  const configuredInstaller = findAsset(app.assetName);
  const installers = configuredInstaller
    ? [configuredInstaller]
    : uploadedAssets.filter((entry) => typeof entry.name === "string" && /\.msi$/i.test(entry.name));
  if (installers.length !== 1) {
    throw new Error(`В релизе ${release.tag_name} не удалось однозначно определить установщик MSI для ${app.name}.`);
  }
  const installerAsset = installers[0];
  const installerUrl = assertReleaseAssetUrl(installerAsset.browser_download_url, app.repository);
  const checksumAsset = app.checksumName ? findAsset(app.checksumName) : null;

  return {
    tag: release.tag_name,
    installerUrl,
    installerDigest: installerAsset.digest,
    checksumUrl: checksumAsset
      ? assertReleaseAssetUrl(checksumAsset.browser_download_url, app.repository)
      : null,
  };
}

export async function resolveLatestReleaseTag(app, fetchResource) {
  const [owner, repo] = app.repository.split("/");
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  const response = await fetchResource(apiUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    if (isRateLimited(response)) {
      return (await findLatestReleaseTagFromPage(app, fetchResource)).replace(/^v/i, "");
    }
    throw new Error(`Не удалось проверить последнюю версию ${app.name}: HTTP ${response.status}.`);
  }
  const release = await response.json();
  if (!release || typeof release.tag_name !== "string"
    || !release.tag_name.trim()
    || release.draft === true
    || release.prerelease === true) {
    throw new Error(`GitHub вернул некорректный стабильный релиз ${app.name}.`);
  }
  return release.tag_name.trim().replace(/^v/i, "");
}

export function parseSha256Checksum(checksumText, installerName) {
  for (const line of checksumText.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-f\d]{64})(?:\s+[*]?(.+?))?$/i);
    if (!match) continue;
    const fileName = match[2]?.trim();
    if (fileName && fileName !== installerName) continue;
    return match[1].toLowerCase();
  }
  throw new Error("В релизе отсутствует корректная SHA-256 контрольная сумма для установщика.");
}

export async function downloadVerifiedMsi(app, fetchResource, onReleaseFound = () => {}) {
  const release = await findReleaseAssets(app, fetchResource);
  onReleaseFound(release.tag);

  const [installerResponse, checksumResponse] = await Promise.all([
    fetchResource(release.installerUrl),
    release.checksumUrl ? fetchResource(release.checksumUrl) : Promise.resolve(null),
  ]);
  if (!installerResponse.ok) {
    throw new Error(`Не удалось скачать установщик: HTTP ${installerResponse.status}.`);
  }
  if (checksumResponse && !checksumResponse.ok) {
    throw new Error(`Не удалось скачать контрольную сумму: HTTP ${checksumResponse.status}.`);
  }

  const contentLengthHeader = installerResponse.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < msiHeader.length || contentLength > maxInstallerBytes) {
      throw new Error("Размер установщика неизвестен или превышает ограничение 100 МБ.");
    }
  }

  const installerBytes = new Uint8Array(await installerResponse.arrayBuffer());
  if (installerBytes.byteLength < msiHeader.length || installerBytes.byteLength > maxInstallerBytes) {
    throw new Error("Размер установщика некорректен или превышает ограничение 100 МБ.");
  }
  if (!msiHeader.every((byte, index) => installerBytes[index] === byte)) {
    throw new Error("GitHub вернул файл, который не является Windows MSI.");
  }

  const expectedHash = checksumResponse
    ? parseSha256Checksum(await checksumResponse.text(), app.assetName)
    : parseReleaseDigest(release.installerDigest);
  const hashBuffer = await crypto.subtle.digest("SHA-256", installerBytes);
  const actualHash = [...new Uint8Array(hashBuffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  if (actualHash !== expectedHash) {
    throw new Error("Контрольная сумма установщика не совпадает. Файл не сохранён.");
  }

  return { installerBytes, releaseTag: release.tag };
}

function parseReleaseDigest(digest) {
  const match = typeof digest === "string" && digest.match(/^sha256:([a-f\d]{64})$/i);
  if (!match) {
    throw new Error("В метаданных релиза GitHub отсутствует корректная SHA-256 контрольная сумма.");
  }
  return match[1].toLowerCase();
}
