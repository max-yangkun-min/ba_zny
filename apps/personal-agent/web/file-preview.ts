export function htmlPreviewDocument(content: string, interactive = true) {
  // Keep an opaque sandbox origin: scripts can drive the artifact's UI, but
  // cannot read the parent DOM/cookies. Block API requests and embedded frames;
  // permit inline code and common CDN dependencies used by generated HTML.
  const document = new DOMParser().parseFromString(content, 'text/html');
  document.querySelectorAll('base, meta[http-equiv="refresh" i]').forEach(element => element.remove());
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = !interactive ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'" : "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.tailwindcss.com https://unpkg.com; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  document.querySelectorAll('meta[charset], meta[http-equiv="content-type" i]').forEach(element => element.remove());
  const charset = document.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  document.head.prepend(charset, policy);
  // A frame inserted into a modal can initially have a zero-sized viewport.
  // Notify responsive artifacts after layout, including later modal resizes.
  const layout = document.createElement('script');
  layout.textContent = `(() => {
    let width = 0, height = 0;
    const refresh = () => requestAnimationFrame(() => {
      if (innerWidth > 0 && innerHeight > 0 && (width !== innerWidth || height !== innerHeight)) {
        width = innerWidth; height = innerHeight;
        dispatchEvent(new Event('resize'));
      }
    });
    new ResizeObserver(refresh).observe(document.documentElement);
    addEventListener('load', refresh);
    refresh();
  })();`;
  if (interactive) document.body.append(layout);
  return `<!DOCTYPE html>\n${document.documentElement.outerHTML}`;
}
