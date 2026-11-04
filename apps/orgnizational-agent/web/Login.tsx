import { useState } from 'react';
import { login } from './api';
import { AiMark } from './ui';

export function Login({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await login();
      onDone();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '登录没有完成，请重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="login-card">
        <div className="login-brand">
          <AiMark size={34} />
          <div>
            <b>Blade</b>
            <span>组织智能体</span>
          </div>
        </div>
        <h1>每个岗位，一张会自己干活的工作台</h1>
        <p>用你的 Blade 账号登录。管理员可以直接进入工坊搭建岗位蓝图，其他成员进入自己的工作台。</p>
        <button className="btn pri login-submit" disabled={busy} onClick={() => void submit()}>
          {busy ? '正在登录…' : '用 Blade 账号登录'}
        </button>
        {error ? <div className="login-error" role="alert">{error}</div> : null}
        <div className="login-foot">登录后浏览器只保留会话 cookie，访问凭据不会下发到前端。</div>
      </div>
    </div>
  );
}
