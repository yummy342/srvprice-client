'use strict';

// 平台与 CLI 一览（UI-only）：只渲染清单、复制命令、打开网页控制台。
// 不执行命令、不读凭据、不探测本机安装状态。

(function () {
  const doc = self.SRVPRICE_PLATFORMS || { platforms: [] };
  const platforms = Array.isArray(doc.platforms) ? doc.platforms.slice() : [];
  const $ = (id) => document.getElementById(id);

  const state = { filter: 'all', q: '' };

  function safeUrl(u) {
    try {
      const url = new URL(String(u));
      return /^https?:$/.test(url.protocol) ? url.href : null;
    } catch (_) {
      return null;
    }
  }

  function isOfficialCli(p) {
    return p.cli && p.cli.status === 'official';
  }

  function installInfo(p) {
    const ins = p.cli && p.cli.install;
    if (!ins) return null;
    if (ins.manager === 'npm' && ins.name) {
      return { text: `npm install -g ${ins.name}`, note: '' };
    }
    if (ins.manager === 'pip' && ins.name) {
      return { text: `pip install ${ins.name}`, note: '' };
    }
    if (ins.manager === 'npm-prefix' && ins.name) {
      return {
        text: `srvprice-client platforms clis install --only ${p.id}`,
        note: '独立前缀 + wrapper，由客户端安装器处理，避免与同名包冲突'
      };
    }
    if (ins.manager === 'script' && ins.url && /^https:\/\//i.test(ins.url)) {
      if (/\.ps1($|\?)/i.test(ins.url)) {
        return {
          text: `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '${ins.url}' | iex"`,
          note: '官方安装脚本（Windows PowerShell）',
          url: ins.url
        };
      }
      return {
        text: `curl -fsSL '${ins.url}' | bash`,
        note: '官方安装脚本仅 macOS/Linux；Windows 无官方二进制',
        url: ins.url
      };
    }
    return null;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function copyButton(text) {
    const b = el('button', 'copy', '复制');
    b.type = 'button';
    b.dataset.copy = text;
    return b;
  }

  function linkRow(href, label) {
    const url = safeUrl(href);
    if (!url) return null;
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = label;
    return a;
  }

  function renderCard(p) {
    const card = el('article', 'card');
    const head = el('div', 'head');
    head.appendChild(el('span', 'name', p.label));

    const groups = { official: '官方平台', relay: '二转平台' };
    head.appendChild(el('span', 'badge' + (p.group === 'relay' ? ' relay' : ''), groups[p.group] || p.group || '平台'));

    if (isOfficialCli(p)) {
      head.appendChild(el('span', 'badge official-cli', '官方 CLI'));
    } else {
      head.appendChild(el('span', 'badge web-only', '无 CLI · 网页'));
    }
    card.appendChild(head);

    const cli = p.cli || {};
    if (cli.command) {
      const row = el('div', 'row');
      row.appendChild(el('span', 'k', '命令'));
      row.appendChild(el('code', '', cli.command));
      row.appendChild(copyButton(cli.command));
      card.appendChild(row);
    }

    const ins = installInfo(p);
    if (ins) {
      const row = el('div', 'row');
      row.appendChild(el('span', 'k', '安装'));
      row.appendChild(el('code', '', ins.text));
      row.appendChild(copyButton(ins.text));
      if (ins.url) {
        const a = linkRow(ins.url, '脚本');
        if (a) row.appendChild(a);
      }
      card.appendChild(row);
      if (ins.note) card.appendChild(el('div', 'note', ins.note));
    } else if (isOfficialCli(p)) {
      card.appendChild(el('div', 'note', '安装方式以官方文档为准（清单未提供一键命令）'));
    }

    if (cli.verify) {
      const row = el('div', 'row');
      row.appendChild(el('span', 'k', '校验'));
      row.appendChild(el('code', '', cli.verify));
      card.appendChild(row);
    }
    if (cli.notes) card.appendChild(el('div', 'note', cli.notes));

    if (!isOfficialCli(p)) {
      card.appendChild(el('div', 'note', '无官方 CLI：用扩展/网页控制台完成登录、Key 与免费额度领取。'));
    }

    const links = el('div', 'links');
    const keyPage = linkRow(p.key && p.key.page, 'Key / 控制台');
    if (keyPage) links.appendChild(keyPage);
    const claim = linkRow(p.free && p.free.claim_url, '免费额度');
    if (claim) links.appendChild(claim);
    const pricing = linkRow(p.pricing && p.pricing.url, '价格');
    if (pricing) links.appendChild(pricing);
    if (links.children.length) card.appendChild(links);

    return card;
  }

  function sortPlatforms(list) {
    return list.sort((a, b) => {
      const cli = (isOfficialCli(b) ? 1 : 0) - (isOfficialCli(a) ? 1 : 0);
      if (cli) return cli;
      const group = (a.group === 'relay' ? 1 : 0) - (b.group === 'relay' ? 1 : 0);
      if (group) return group;
      return String(a.label).localeCompare(String(b.label), 'zh-CN');
    });
  }

  function matches(p) {
    if (state.filter === 'official' && !isOfficialCli(p)) return false;
    if (state.filter === 'web' && isOfficialCli(p)) return false;
    const q = state.q.trim().toLowerCase();
    if (!q) return true;
    const hay = [
      p.id, p.label, p.group,
      p.cli && p.cli.command, p.cli && p.cli.notes,
      p.cli && p.cli.install && p.cli.install.name,
      p.cli && p.cli.install && p.cli.install.url
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  }

  function render() {
    const list = $('list');
    list.textContent = '';
    const visible = sortPlatforms(platforms.filter(matches));
    if (!visible.length) {
      list.appendChild(el('p', 'empty', '没有匹配的平台，换个关键词试试。'));
    } else {
      for (const p of visible) list.appendChild(renderCard(p));
    }
    $('meta').textContent = `共 ${platforms.length} 个平台：${platforms.filter(isOfficialCli).length} 个有官方 CLI，`
      + `${platforms.filter((p) => !isOfficialCli(p)).length} 个仅网页；当前显示 ${visible.length} 个。`;
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) { /* ignore */ }
    document.body.removeChild(ta);
  }

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('button.copy');
    if (!btn) return;
    const text = btn.dataset.copy || '';
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      fallbackCopy(text);
    }
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = '复制'; }, 1200);
  });

  $('q').addEventListener('input', (e) => {
    state.q = e.target.value;
    render();
  });

  for (const chip of document.querySelectorAll('.chip[data-filter]')) {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      for (const c of document.querySelectorAll('.chip[data-filter]')) {
        const on = c === chip;
        c.classList.toggle('on', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      render();
    });
  }

  $('c-all').textContent = String(platforms.length);
  $('c-official').textContent = String(platforms.filter(isOfficialCli).length);
  $('c-web').textContent = String(platforms.filter((p) => !isOfficialCli(p)).length);
  $('updated').textContent = doc.source_updated_at || '—';
  $('ver').textContent = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest)
    ? chrome.runtime.getManifest().version
    : '—';

  render();
})();
