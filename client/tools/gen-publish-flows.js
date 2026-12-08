#!/usr/bin/env node
'use strict';

// 生成/更新平台发布 flow。
//
// 只写 "已知需要重写" 的 flow 与缺失的 flow；已有的 active/user 修改默认不动。
// 所有非实证流程一律 status:"draft" —— 由 `flow doctor --live --promote` 验证后再启用。
//
//   node tools/gen-publish-flows.js --write
//   node tools/gen-publish-flows.js --dry-run

const fs = require('fs');
const path = require('path');

const FLOWS_DIR = path.join(__dirname, '..', 'flows');
const REWRITE = new Set(['jianshu', 'juejin', '51cto', 'segmentfault', 'csdn']);

function loginWall(name, url) {
  return {
    message: `请在浏览器里完成 ${name} 登录；登录后会自动继续`,
    timeout_ms: 600000,
    auto: { text: '', timeout_ms: 600000 },
  };
}

function openStep(name, verify, loginUrl) {
  const s = {
    step_id: 'open_draft',
    do: { action: 'open', url: '{{url}}', new_tab: true },
    verify: { text: verify, timeout_ms: 25000 },
    fail_when: { text: '扫码登录|密码登录|请先登录' },
    human: false,
    sensitive: false,
  };
  if (loginUrl) s.login_wall = loginWall(name, loginUrl);
  return s;
}

function waitStep(ms, verify) {
  return {
    step_id: 'wait_ready',
    do: { action: 'wait', ms },
    verify: { text: verify || '', timeout_ms: ms + 5000 },
    fail_when: {},
    human: false,
    sensitive: false,
  };
}

function clickStep(id, text, verify, { timeoutMs = 15000, optional = false, real = false, contains = false } = {}) {
  const isSelector = /^[#.[]/.test(String(text));
  const action = real ? 'real_click' : (contains ? 'dom_click_contains'
    : (isSelector ? 'click_selector' : 'click'));
  let doObj;
  if (action === 'click_selector') doObj = { action, selector: text };
  else if (action === 'dom_click_contains') doObj = { action, text };
  else doObj = { action, match: { text } };
  return {
    step_id: id,
    do: doObj,
    verify: { text: verify || '', timeout_ms: timeoutMs },
    fail_when: { text: '请登录|无权限|验证码|人机验证' },
    optional,
    human: false,
    sensitive: false,
  };
}

function typeStep(id, placeholder, value, verify, { optional = true } = {}) {
  return {
    step_id: id,
    do: { action: 'dom_type', match: { placeholder }, value },
    verify: { text: verify || '', timeout_ms: 5000 },
    fail_when: {},
    optional,
    human: false,
    sensitive: false,
  };
}

function flow({ id, vendor, title, entry, status = 'draft', loginUrl, steps }) {
  return {
    id: id + '.publish',
    version: 2,
    status,
    vendor,
    title,
    entry,
    variables: {
      url: 'MCP 返回的草稿链接',
      title: '文章标题（只用于人工核对，不写页面）',
      cover: '封面 URL（可选）',
    },
    steps,
  };
}

const FLOWS = [
  flow({
    id: 'jianshu', vendor: 'jianshu', title: '简书：打开 MCP 草稿、填文集并提交', entry: 'https://www.jianshu.com/writer',
    status: 'active', loginUrl: 'https://www.jianshu.com/sign_in',
    steps: [
      openStep('简书', '发布文章|草稿|字数', 'https://www.jianshu.com/sign_in'),
      clickStep('click_publish', '发布文章', '发布文章|文集|提交|封面', { timeoutMs: 15000 }),
      typeStep('fill_notebook', '请输入文集名', 'AI 工具', '', { optional: true }),
      waitStep(800, '提交|发布'),
      clickStep('submit_publish', '提交|提 交|确定', '已发布|发布成功|文章管理|简书', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'juejin', vendor: 'juejin', title: '掘金：打开 spost 草稿、选分类加标签并发布', entry: 'https://juejin.cn/editor/drafts',
    loginUrl: 'https://juejin.cn/login',
    steps: [
      openStep('掘金', '发布|草稿|写文章|保存', 'https://juejin.cn/login'),
      waitStep(2500, '发布|草稿|保存'),
      clickStep('click_publish', '发布', '发布文章|分类|标签|确定', { timeoutMs: 15000 }),
      clickStep('pick_category', '后端|代码人生|前端', '', { timeoutMs: 5000, optional: true }),
      typeStep('add_tag', '添加标签|搜索标签', 'Java', '', { optional: true }),
      clickStep('confirm_publish', '确定并发布', '发布成功|审核中|已发布|创作中心|文章', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: '51cto', vendor: '51cto', title: '51CTO：打开草稿、选分类并发布', entry: 'https://blog.51cto.com/creator',
    loginUrl: 'https://home.51cto.com/login',
    steps: [
      openStep('51CTO', '发布文章|草稿将自动保存|字数', 'https://home.51cto.com/login'),
      waitStep(1500, '发布文章|草稿'),
      clickStep('open_publish_modal', '发布|发布文章', '基础信息|文章分类|确认', { timeoutMs: 12000 }),
      clickStep('pick_category_l1', '云计算|云服务', '', { timeoutMs: 5000, optional: true }),
      clickStep('pick_category_l2', '云服务', '', { timeoutMs: 5000, optional: true }),
      clickStep('submit_publish', '确认|确定|发布', '审核|成功|文章管理|再写一篇|51CTO', {
        timeoutMs: 30000, real: true,
      }),
    ],
  }),
  flow({
    id: 'segmentfault', vendor: 'segmentfault', title: '思否：打开草稿、加标签并提交', entry: 'https://segmentfault.com/write',
    loginUrl: 'https://segmentfault.com/user/login',
    steps: [
      openStep('思否', '提交|发布到|标题', 'https://segmentfault.com/user/login'),
      clickStep('open_tags', '添加标签', '', { timeoutMs: 8000, optional: true, contains: true }),
      typeStep('type_tag', '搜索标签|添加标签', '建站', '', { optional: true }),
      waitStep(1200, '提交'),
      clickStep('pick_tag', '#tagSearchResult a', '', { timeoutMs: 5000, optional: true }),
      clickStep('submit_publish', '提交|发布', '发布成功|提交成功|审核|文章管理|我的文章|思否', {
        timeoutMs: 30000, real: true,
      }),
    ],
  }),
  flow({
    id: 'csdn', vendor: 'csdn', title: 'CSDN：打开 MCP 草稿、点发布并确认', entry: 'https://editor.csdn.net/md/',
    loginUrl: 'https://passport.csdn.net/login',
    steps: [
      openStep('CSDN', '发布文章|保存|标题|Markdown', 'https://passport.csdn.net/login'),
      clickStep('click_publish', '发布文章', '发布文章|标签|分类|封面|确定', { timeoutMs: 20000, real: true }),
      typeStep('fill_tags', '添加文章标签|请输入标签', '云服务器', '', { optional: true }),
      clickStep('confirm_publish', '确定并发布|发布', '发布成功|已发布|审核|文章管理', {
        timeoutMs: 60000, real: true,
      }),
    ],
  }),
  flow({
    id: 'zhihu', vendor: 'zhihu', title: '知乎：打开草稿并发布', entry: 'https://zhuanlan.zhihu.com/write',
    loginUrl: 'https://www.zhihu.com/signin',
    steps: [
      openStep('知乎', '发布|草稿|写文章|保存', 'https://www.zhihu.com/signin'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|文章管理', { timeoutMs: 15000 }),
      clickStep('confirm_publish', '确认发布|发布', '已发布|发布成功|文章管理', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'cnblogs', vendor: 'cnblogs', title: '博客园：打开草稿并发布', entry: 'https://i.cnblogs.com/posts?status=draft',
    loginUrl: 'https://account.cnblogs.com/signin',
    steps: [
      openStep('博客园', '发布|草稿|标题', 'https://account.cnblogs.com/signin'),
      waitStep(1500, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确定|分类', { timeoutMs: 15000 }),
      clickStep('confirm_publish', '确认发布|发布|确定', '已发布|发布成功|我的博客|文章', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'tencentcloud', vendor: 'tencentcloud', title: '腾讯云开发者社区：打开草稿并发布', entry: 'https://cloud.tencent.com/developer/article/write',
    loginUrl: 'https://cloud.tencent.com/login',
    steps: [
      openStep('腾讯云', '发布|草稿箱|字数', 'https://cloud.tencent.com/login'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|封面|分类|标签|确认', { timeoutMs: 15000 }),
      clickStep('confirm_publish', '确认发布|确定|发布', '已发布|审核|文章管理', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'weibo', vendor: 'weibo', title: '微博：打开头条文章草稿并发布', entry: 'https://card.weibo.com/article/v5/editor',
    loginUrl: 'https://passport.weibo.com/sso/signin',
    steps: [
      openStep('微博', '发布|草稿|头条文章|标题', 'https://passport.weibo.com/sso/signin'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确定|成功', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'netease', vendor: 'netease', title: '网易号：打开草稿并发布', entry: 'https://mp.163.com/index.html',
    loginUrl: 'https://mp.163.com/',
    steps: [
      openStep('网易号', '发布|草稿|标题', 'https://mp.163.com/'),
      waitStep(1500, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|审核', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'aliyun', vendor: 'aliyun', title: '阿里云开发者社区：打开草稿并发布', entry: 'https://developer.aliyun.com/article/new',
    loginUrl: 'https://account.aliyun.com/login/login.htm',
    steps: [
      openStep('阿里云', '发布|草稿|标题|正文', 'https://account.aliyun.com/login/login.htm'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|分类|标签', { timeoutMs: 15000 }),
      clickStep('confirm_publish', '确认发布|确定|发布', '已发布|审核|文章管理', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'bilibili', vendor: 'bilibili', title: 'B站专栏：打开草稿并提交', entry: 'https://member.bilibili.com/platform/upload/text/edit',
    loginUrl: 'https://passport.bilibili.com/login',
    steps: [
      openStep('B站', '发布|草稿|专栏|标题', 'https://passport.bilibili.com/login'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '提交|发布', '提交|确认|分区|封面', { timeoutMs: 15000 }),
      clickStep('confirm_publish', '确认|发布', '提交成功|已提交|审核|专栏管理', { timeoutMs: 30000 }),
    ],
  }),
  flow({
    id: 'xiaohongshu', vendor: 'xiaohongshu', title: '小红书：打开发布页并提交笔记', entry: 'https://creator.xiaohongshu.com/publish/publish',
    loginUrl: 'https://www.xiaohongshu.com/login',
    steps: [
      openStep('小红书', '发布|上传|标题|正文', 'https://www.xiaohongshu.com/login'),
      waitStep(2000, '发布|上传'),
      clickStep('click_publish', '发布', '发布|确认|封面', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'douyin', vendor: 'douyin', title: '抖音：打开创作页并发布', entry: 'https://creator.douyin.com/creator-micro/content/manage',
    loginUrl: 'https://creator.douyin.com/',
    steps: [
      openStep('抖音', '发布|草稿|作品管理', 'https://creator.douyin.com/'),
      waitStep(2000, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|审核', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'toutiao', vendor: 'toutiao', title: '头条号：打开草稿（人工发布）', entry: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    loginUrl: 'https://mp.toutiao.com/',
    steps: [
      openStep('头条号', '发布|草稿|标题|正文', 'https://mp.toutiao.com/'),
      waitStep(1500, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|预览', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'baijiahao', vendor: 'baijiahao', title: '百家号：打开草稿（人工发布）', entry: 'https://baijiahao.baidu.com/builder/rc/edit?type=news',
    loginUrl: 'https://baijiahao.baidu.com/',
    steps: [
      openStep('百家号', '发布|草稿|标题|正文', 'https://baijiahao.baidu.com/'),
      waitStep(1500, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|预览', { timeoutMs: 20000 }),
    ],
  }),
  flow({
    id: 'oschina', vendor: 'oschina', title: '开源中国：打开草稿（人工发布）', entry: 'https://my.oschina.net/u/0/blog/write',
    loginUrl: 'https://www.oschina.net/home/login',
    steps: [
      openStep('开源中国', '发布|草稿|标题|正文', 'https://www.oschina.net/home/login'),
      waitStep(1500, '发布|草稿'),
      clickStep('click_publish', '发布', '发布|确认|审核', { timeoutMs: 20000 }),
    ],
  }),
];

function main() {
  const write = process.argv.includes('--write');
  if (!fs.existsSync(FLOWS_DIR)) fs.mkdirSync(FLOWS_DIR, { recursive: true });
  const report = [];
  for (const f of FLOWS) {
    const file = path.join(FLOWS_DIR, f.id.replace(/\.publish$/, '') + '.publish.json');
    const vendor = f.vendor;
    if (fs.existsSync(file) && !REWRITE.has(vendor)) {
      report.push({ flow: f.id, action: 'skip-existing' });
      continue;
    }
    if (write) fs.writeFileSync(file, JSON.stringify(f, null, 2) + '\n');
    report.push({ flow: f.id, action: write ? 'write' : 'would-write', status: f.status });
  }
  console.log(JSON.stringify({ ok: true, write, report }, null, 2));
}

main();
