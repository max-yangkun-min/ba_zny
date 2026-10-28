type ConnectionFailure = {
  code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'CONFLICT' | 'BAD_REQUEST' | 'TOO_MANY_REQUESTS' | 'BAD_GATEWAY';
  message: string;
};

// The connection API exposes sanitized connector failures in JSON detail. Only
// known public messages may select a business hint; never echo arbitrary upstream
// text, including SDK Error.message, HTML, validation payloads or credentials.
const connectorBusinessHints = new Map<string, string>([
  ['邮箱授权失败或已失效，请确认已开启收发服务，并重新填写客户端授权码', '邮箱账号或授权码验证失败，请确认已开启 IMAP/SMTP 服务，并填写有效的客户端授权码。'],
  ['认证失败或登录已过期，请重新连接', '账号授权失败或已过期，请检查登录信息后重新连接。'],
  ['请填写此品牌支持的完整邮箱地址与客户端授权码（不是网页登录密码）', '邮箱地址或授权码格式不正确，请填写此品牌支持的完整邮箱地址和客户端授权码。'],
  ['邮箱未能完成操作，请检查客户端服务是否开启或受到邮箱安全策略限制', '邮箱服务拒绝访问，请在邮箱网页版检查 IMAP/SMTP 服务是否开启，以及账号安全限制。'],
  ['暂时无法连接邮箱服务，请稍后重试', '暂时无法连接邮箱服务器，请稍后重试。'],
  ['当前账号没有执行该操作的权限', '当前连接账号没有访问权限，请检查该服务的账号权限。'],
]);

export async function connectorConnectionFailure(error: unknown): Promise<ConnectionFailure> {
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  if (status === 401) return { code: 'UNAUTHORIZED', message: 'PA 登录已失效，请重新登录后连接账号。' };
  if (status === 403) return { code: 'FORBIDDEN', message: '当前登录账号没有连接权限，请刷新登录状态或联系管理员。' };
  if (status === 409) return { code: 'CONFLICT', message: '配置已更新，请检查最新表单后重新连接。' };
  if (status === 429) return { code: 'TOO_MANY_REQUESTS', message: '连接请求过于频繁，请稍后重试。' };
  if (status === 408 || status === 504 || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)))
    return { code: 'BAD_GATEWAY', message: '后台连接验证超时，请刷新连接状态后重试；若持续超时，请联系管理员。' };
  if (typeof status === 'number' && status >= 500)
    return { code: 'BAD_GATEWAY', message: '后台连接服务异常，暂时无法验证账号，请稍后重试或联系管理员。' };
  if (status === 400 || status === 422) {
    if (typeof error === 'object' && error !== null && 'response' in error && error.response instanceof Response) {
      try {
        if (error.response.headers.get('content-type')?.includes('application/json')) {
          const body: unknown = await error.response.clone().json();
          if (body && typeof body === 'object' && 'detail' in body && typeof body.detail === 'string') {
            const message = connectorBusinessHints.get(body.detail);
            if (message) return { code: 'BAD_REQUEST', message };
          }
        }
      } catch { /* Unknown/malformed responses still get a fixed, safe hint. */ }
    }
    return { code: 'BAD_REQUEST', message: '账号信息或授权方式未通过验证，请检查填写信息及服务设置后重试。' };
  }
  if (error instanceof TypeError)
    return { code: 'BAD_GATEWAY', message: '无法连接后台服务，请检查网络后重试；若持续失败，请联系管理员。' };
  return { code: 'BAD_GATEWAY', message: '连接服务未能确认账号状态，请刷新查看连接结果；若仍未连接，请稍后重试或联系管理员。' };
}
