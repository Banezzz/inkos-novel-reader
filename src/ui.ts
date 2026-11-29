export function renderLoginPage(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#a8382b" />
  <title>墨韵书阁 · 登录</title>
  <link rel="icon" href="/favicon.ico" />
  <link rel="stylesheet" href="/reader-app.css" />
  <style>
    .login-wrap { min-height:100vh; display:grid; place-items:center; padding:24px; }
    .login-card { width:min(420px,100%); padding:28px 24px; border-radius:24px; background:var(--glass); border:1px solid var(--border); box-shadow:var(--shadow); backdrop-filter:blur(16px); }
    .login-card h1 { margin:0 0 8px; font-size:28px; letter-spacing:.08em; }
    .login-card p { margin:0 0 18px; color:var(--text-secondary); line-height:1.6; }
    .err { color: var(--danger); font-size:13px; min-height:18px; margin-top:8px; }
  </style>
</head>
<body>
  <div class="login-wrap">
    <form class="login-card" id="loginForm">
      <div class="brand" style="margin-bottom:14px;"><span class="brand-seal">墨</span><span>墨韵书阁</span></div>
      <h1>私人藏书</h1>
      <p>输入阅读密码进入书城。支持桌面与移动端阅读，并与 Grok Bot 原生协作。</p>
      <div class="form-row">
        <label for="pwd">阅读密码</label>
        <input id="pwd" type="password" autocomplete="current-password" required placeholder="请输入密码" />
      </div>
      <button class="btn btn-primary" style="width:100%;margin-top:8px;" id="submitBtn" type="submit">进入书阁</button>
      <div class="err" id="errMsg"></div>
    </form>
  </div>
  <script>
    const form = document.getElementById('loginForm');
    const errMsg = document.getElementById('errMsg');
    const btn = document.getElementById('submitBtn');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errMsg.textContent = '';
      btn.disabled = true; btn.textContent = '验证中…';
      try {
        const password = document.getElementById('pwd').value;
        const res = await fetch('/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ password }) });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '登录失败');
        location.reload();
      } catch (err) {
        errMsg.textContent = err.message || '登录失败';
        btn.disabled = false; btn.textContent = '进入书阁';
      }
    });
  </script>
</body>
</html>`;
}

export function renderReaderApp(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#a8382b" />
  <title>墨韵书阁</title>
  <link rel="icon" href="/favicon.ico" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <link rel="stylesheet" href="/reader-app.css" />
</head>
<body>
  <header class="navbar" id="topNav">
    <div class="brand" onclick="navigateHome()">
      <span class="brand-seal">墨</span>
      <span>墨韵书阁</span>
      <span id="globalStatus" class="live-badge"><span class="live-dot"></span>连载同步</span>
    </div>
    <div class="nav-actions">
      <div class="theme-pills" title="阅读配色">
        <div class="theme-dot dot-sepia" onclick="setTheme('sepia')" title="羊皮纸"></div>
        <div class="theme-dot dot-white" onclick="setTheme('white')" title="宣纸白"></div>
        <div class="theme-dot dot-green" onclick="setTheme('green')" title="护眼绿"></div>
        <div class="theme-dot dot-dark" onclick="setTheme('dark')" title="夜间模式"></div>
      </div>
      <button class="btn hide-sm" onclick="openAssistant()">助手</button>
      <button class="btn hide-sm" onclick="refreshCurrentView()">刷新</button>
      <button class="btn" onclick="logout()">退出</button>
    </div>
  </header>
  <main class="container" id="appRoot"><div style="text-align:center;padding:60px 20px;color:var(--text-secondary);">正在装订书页…</div></main>
  <button class="fab-assistant" title="墨韵助手" onclick="openAssistant()">助</button>
  <div class="modal-backdrop" id="modalBackdrop" onclick="if(event.target===this)closeModal()"><div class="modal-panel" id="modalContent"></div></div>
  <script src="/reader-app.js" defer></script>
</body>
</html>`;
}
