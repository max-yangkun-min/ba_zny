/** BA 地址推导 Hub 地址：agent.* -> hub.*；IP 8020 -> 8010。 */
export function hubBaseUrl(baUrl: string): string {
  const url = new URL(baUrl);
  if (/^agent\./i.test(url.hostname)) {
    url.hostname = url.hostname.replace(/^agent\./i, 'hub.');
  } else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) && url.port === '8020') {
    url.port = '8010';
  } else if (!/^hub\./i.test(url.hostname)) {
    url.hostname = `hub.${url.hostname}`;
  }
  url.pathname = '';
  url.search = '';
  url.hash = '';
  return url.origin;
}

export function hubSkillUrl(baUrl: string, skillId: string): string {
  return `${hubBaseUrl(baUrl)}/skills/${skillId.split('/').map(encodeURIComponent).join('/')}`;
}

export function hubKnowledgeUrl(baUrl: string, kbId: string): string {
  return `${hubBaseUrl(baUrl)}/kb/${encodeURIComponent(kbId)}/docs/`;
}
