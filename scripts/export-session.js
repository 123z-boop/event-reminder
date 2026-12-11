// 仅在本人已经登录的学校网页 Console 执行。不发网络请求、不打印凭据。
(() => {
  if (location.protocol !== 'https:' || location.hostname !== 'nxg.zwu.edu.cn') { alert('请仅在本人已登录的 nxg.zwu.edu.cn 智慧思政网页执行。'); return; }
  let info; try { info = JSON.parse(localStorage.getItem('teaInfo') || 'null'); } catch { info = null; }
  const token = localStorage.getItem('token');
  if (!token || !info?.id) { alert('未找到本人会话。请先在微信内完成原站登录；带 code 的网址不能代替会话。'); return; }
  document.getElementById('zhxg-session-export')?.remove();
  const dialog = document.createElement('dialog'); dialog.id = 'zhxg-session-export';
  const explanation = document.createElement('p'); explanation.textContent = '以下内容仅粘贴到自己电脑上的验证工具。不要发到聊天、GitHub 或其他网页。关闭窗口后文本会移除。';
  const area = document.createElement('textarea'); area.value = JSON.stringify({ token, studentId: String(info.id) }); area.rows = 5; area.cols = 45; area.readOnly = true;
  const close = document.createElement('button'); close.textContent = '已复制，关闭';
  const cleanup = () => { area.value = ''; dialog.remove(); };
  close.addEventListener('click', cleanup); dialog.addEventListener('cancel', cleanup);
  dialog.append(explanation, area, document.createElement('br'), close); document.body.append(dialog); dialog.showModal(); area.focus(); area.select();
})();
