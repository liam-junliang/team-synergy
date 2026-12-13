import type { Locale } from './i18n';

// Only use bundled sample data here. The saved document runs offline in the preview sandbox.
export function visualPrototypeHtml(locale: Locale): string {
  const text = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const prototype = text('视觉原型', 'Visual prototype');
  const screens = [
    ['requirements', text('需求', 'Requirements'), text('确认首次登录需要支持的用户操作。', 'Review what people need to do when they first sign in.'), text('新建需求', 'New requirement')],
    ['design', text('设计', 'Design'), text('查看登录流程中的页面和交互状态。', 'Review the screens and states in the sign-in flow.'), text('新建设计', 'New design')],
    ['plan', text('计划', 'Plan'), text('跟踪从需求评审到上线的里程碑。', 'Track milestones from requirements review to release.'), text('新建里程碑', 'New milestone')],
    ['tasks', text('任务看板', 'Task board'), text('查看登录改版的任务进度、负责人和截止日期。', 'Track progress, owners and due dates for the sign-in update.'), text('新建任务', 'New task')],
    ['defects', text('缺陷', 'Defects'), text('跟踪登录测试中发现的问题。', 'Track issues found during sign-in testing.'), text('提交缺陷', 'Report defect')],
  ];
  const navigation = screens.map(([id, label, description, action]) =>
    `<button data-screen="${id}" data-description="${description}" data-action="${action}" aria-controls="screen-${id}">${label}</button>`).join('\n      ');
  const item = (title: string, meta: string) => `<article class="item"><strong>${title}</strong><small>${meta}</small></article>`;
  const column = (label: string, ...cards: string[]) =>
    `<section class="column"><h2>${label} <span class="count">${cards.length}</span></h2><div class="items">${cards.join('')}</div></section>`;

  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Team Synergy · ${prototype}</title>
  <style>
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; background: #f5f7fa; color: #162638; font: 14px/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
    button, input { font: inherit; color: inherit; border-radius: 8px; }
    button { cursor: pointer; border: 0; background: transparent; padding: 10px 14px; font-weight: 600; }
    button:focus-visible, input:focus-visible { outline: 3px solid #139db5; outline-offset: 2px; }
    header, nav, .heading, .fields, h2 { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
    header { padding: 12px clamp(14px, 3vw, 40px); background: #102236; color: white; gap: 14px 32px; }
    header strong { font-size: 17px; }
    header span { color: #9edce5; font-size: 12px; padding-left: 8px; }
    nav { gap: 4px; }
    nav button { color: #d3dfed; padding: 10px 12px; }
    nav button:hover { background: #233b51; }
    nav [aria-pressed="true"] { background: #155669; color: white; box-shadow: inset 0 -3px #5fd9e2; }
    main { max-width: 1440px; margin: auto; padding: clamp(16px, 3vw, 40px); }
    .heading, h2 { justify-content: space-between; }
    .heading { margin-bottom: 22px; }
    h1, h2, p { margin: 0; }
    h1 { font-size: clamp(23px, 3vw, 30px); letter-spacing: -.02em; }
    p, small { display: block; color: #52667d; margin-top: 5px; }
    .primary { background: #066d80; color: white; }
    .primary:hover { background: #085365; }
    button:disabled { background: #e1e8ee; color: #55677c; cursor: default; }
    .board, .tiles .items { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
    .column { padding: 14px; background: #e7edf3; border-radius: 14px; min-height: 280px; }
    h2 { margin-bottom: 14px; font-size: 14px; border-top: 3px solid #8295ac; padding-top: 10px; }
    .column:nth-child(2) h2 { border-color: #7c73bf; }
    .column:nth-child(3) h2 { border-color: #138da4; }
    .column:nth-child(4) h2 { border-color: #34906c; }
    .count { min-width: 24px; text-align: center; background: white; border-radius: 8px; font-size: 12px; line-height: 24px; }
    .items { display: grid; gap: 10px; }
    .item, #composer { padding: 16px; background: white; border: 1px solid #dce4ec; border-radius: 10px; box-shadow: 0 2px 4px #182c4210; }
    .item small { margin-top: 12px; font-size: 13px; }
    .added { font-weight: 650; border-color: #168398; }
    .list .item { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 20px; }
    .list small { margin-top: 0; }
    .tiles .items { grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); }
    .tiles .item { border-top: 3px solid #168398; }
    #composer { margin-bottom: 20px; }
    .fields { margin-top: 8px; gap: 8px; }
    input { flex: 1 1 240px; min-width: 0; width: 100%; padding: 10px 12px; border: 1px solid #a2b2c3; }
    #feedback:not(:empty) { margin-bottom: 12px; color: #09684f; }
    @media (max-width: 920px) {
      .board { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .column { min-height: 0; }
      nav { width: 100%; }
    }
    @media (max-width: 540px) {
      .board { grid-template-columns: 1fr; }
      nav button { flex: 1 1 26%; padding: 9px 6px; overflow-wrap: normal; }
      .fields input { flex-basis: 100%; }
    }
  </style>
</head>
<body>
  <header>
    <div><strong>Team Synergy</strong><span>${prototype}</span></div>
    <nav aria-label="${text('项目页面', 'Project pages')}">
      ${navigation}
    </nav>
  </header>
  <main>
    <div class="heading">
      <div><h1 id="screen-title"></h1><p id="screen-subtitle"></p></div>
      <button class="primary" id="primary-action" aria-controls="composer" aria-expanded="false"></button>
    </div>
    <section id="composer" hidden>
      <label for="entry-title">${text('标题', 'Title')}</label>
      <div class="fields">
        <input id="entry-title" maxlength="100" autocomplete="off" aria-describedby="preview-hint">
        <button class="primary" id="add-entry" disabled>${text('添加到预览', 'Add to preview')}</button>
        <button id="cancel-entry">${text('取消', 'Cancel')}</button>
      </div>
      <small id="preview-hint">${text('新增内容仅在本次预览中显示，刷新后清空。', 'New items stay in this preview until you reload it.')}</small>
    </section>
    <p id="feedback" role="status" data-saved="${text('已添加到当前预览。', 'Added to this preview.')}"></p>
    <section id="screen-tasks" class="board">
      ${column(text('待处理', 'Backlog'),
        item(text('补充登录失败时的重试提示', 'Explain how to retry a failed sign-in'), text('未分派 · 8月22日', 'Unassigned · Aug 22')),
        item(text('验证窄屏下的登录流程', 'Test sign-in on small screens'), text('未分派 · 8月23日', 'Unassigned · Aug 23')))}
      ${column(text('已分派', 'Assigned'), item(text('支持显示和隐藏密码', 'Add a password visibility toggle'), text('Chen · 8月21日', 'Chen · Aug 21')))}
      ${column(text('执行中', 'In progress'), item(text('引导新成员修改临时密码', 'Guide new members through changing their temporary password'), text('Mia · 今天', 'Mia · Today')))}
      ${column(text('已完成', 'Completed'), item(text('确认首次登录流程', 'Confirm the first sign-in flow'), text('Wang · 8月18日', 'Wang · Aug 18')))}
    </section>
    <section id="screen-requirements" class="list" hidden><div class="items">
      ${item(text('新成员可以使用临时密码登录', 'New members can sign in with a temporary password'), text('已确认 · Wang', 'Confirmed · Wang'))}
      ${item(text('首次登录后需要设置新密码', 'Members must set a new password on first sign-in'), text('实现中 · Mia', 'In progress · Mia'))}
    </div></section>
    <section id="screen-design" class="tiles" hidden><div class="items">
      ${item(text('登录表单', 'Sign-in form'), text('桌面端 · 默认与输入状态', 'Desktop · Empty and filled states'))}
      ${item(text('修改临时密码', 'Change temporary password'), text('移动端 · 实时校验', 'Mobile · Live validation'))}
      ${item(text('登录失败', 'Sign-in error'), text('桌面与移动端 · 重试流程', 'Desktop and mobile · Retry flow'))}
    </div></section>
    <section id="screen-plan" class="tiles" hidden><div class="items">
      ${item(text('需求评审', 'Requirements review'), text('8月12日', 'Aug 12'))}
      ${item(text('设计确认', 'Design sign-off'), text('8月18日', 'Aug 18'))}
      ${item(text('登录流程验收', 'Sign-in acceptance'), text('8月26日', 'Aug 26'))}
      ${item(text('正式上线', 'Release'), text('8月30日', 'Aug 30'))}
    </div></section>
    <section id="screen-defects" class="list" hidden><div class="items">
      ${item(text('键盘挡住移动端登录按钮', 'Mobile keyboard covers the sign-in button'), text('一般 · 已确认', 'Medium · Confirmed'))}
      ${item(text('重试后错误提示仍可见', 'Error message remains visible after retry'), text('较低 · 修复中', 'Low · Fix in progress'))}
    </div></section>
  </main>
  <script>
    const get = id => document.getElementById(id);
    const buttons = document.querySelectorAll('[data-screen]');
    const primary = get('primary-action'), composer = get('composer'), title = get('entry-title');
    const add = get('add-entry'), feedback = get('feedback');
    let current;
    function edit(open) {
      composer.hidden = !open;
      primary.setAttribute('aria-expanded', String(open));
      title.value = '';
      add.disabled = true;
      feedback.textContent = '';
      if (open) title.focus();
      else primary.focus();
    }
    function showScreen(name) {
      buttons.forEach(button => {
        const selected = button.dataset.screen === name;
        const screen = get('screen-' + button.dataset.screen);
        screen.hidden = !selected;
        button.setAttribute('aria-pressed', String(selected));
        if (!selected) return;
        current = screen;
        get('screen-title').textContent = button.textContent;
        get('screen-subtitle').textContent = button.dataset.description;
        primary.textContent = button.dataset.action;
      });
      composer.hidden = true;
      primary.setAttribute('aria-expanded', 'false');
      feedback.textContent = '';
    }
    buttons.forEach(button => button.onclick = () => showScreen(button.dataset.screen));
    primary.onclick = () => edit(composer.hidden);
    get('cancel-entry').onclick = () => edit(false);
    title.oninput = () => add.disabled = !title.value.trim();
    add.onclick = () => {
      if (!title.value.trim()) return;
      const card = document.createElement('article');
      card.className = 'item added';
      card.textContent = title.value.trim();
      const items = current.querySelector('.items');
      items.prepend(card);
      const count = current.querySelector('.count');
      if (count) count.textContent = items.children.length;
      edit(false);
      feedback.textContent = feedback.dataset.saved;
    };
    composer.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Escape') edit(false);
      if (event.key === 'Enter' && event.target === title) {
        event.preventDefault();
        add.click();
      }
    };
    showScreen('tasks');
  </script>
</body>
</html>`;
}
