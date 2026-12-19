'use strict';

// 营销功能的本地设置：两个 key + 非敏感参数，全部放在每用户目录：
//   %LOCALAPPDATA%\srvprice-client\secrets\marketing_llm.json / marketing_image.json（DPAPI）
// 不进 npm 包、不进项目目录、不要求环境变量。

const secrets = require('./secrets');
const modelSupport = require('./model_support');

const LLM_SECRET = 'marketing_llm';
const IMAGE_SECRET = 'marketing_image';

// 默认值来自模型支持包 publish profile（data/model-support.json）；文件缺失/损坏时回退常量。
const msField = (role, field) => modelSupport.roleField('publish', role, field);
const LLM_DEFAULTS = {
  base_url: msField('write', 'base_url') || 'https://alli.website/v1',
  model: modelSupport.roleDefault('publish', 'write') || 'fm-v1-pro',
};
const IMAGE_DEFAULTS = {
  api_base: msField('image', 'base_url') || 'https://open.mxapi.org',
  submit_path: msField('image', 'submit_path') || '/api/v2/nano-pro',
  task_path: msField('image', 'task_path') || '/api/v2/nano/task',
  model: msField('image', 'model') || 'nano-pro',
  size: msField('image', 'size') || '1K',
  aspect: msField('image', 'aspect') || '16:9',
};

function mask(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

function llm() {
  const s = secrets.getSecret(LLM_SECRET) || {};
  return {
    key: String(s.key || ''),
    base_url: String(s.base_url || LLM_DEFAULTS.base_url),
    model: String(s.model || LLM_DEFAULTS.model),
  };
}

function image() {
  const s = secrets.getSecret(IMAGE_SECRET) || {};
  return {
    key: String(s.key || ''),
    api_base: String(s.api_base || IMAGE_DEFAULTS.api_base),
    submit_path: String(s.submit_path || IMAGE_DEFAULTS.submit_path),
    task_path: String(s.task_path || IMAGE_DEFAULTS.task_path),
    model: String(s.model || IMAGE_DEFAULTS.model),
    size: String(s.size || IMAGE_DEFAULTS.size),
    aspect: String(s.aspect || IMAGE_DEFAULTS.aspect),
  };
}

function setLlm({ key, base_url, model } = {}) {
  const cur = llm();
  if (!key && !cur.key) throw new Error('缺少写作模型 key');
  return secrets.setSecret(LLM_SECRET, {
    key: key || cur.key,
    base_url: base_url || cur.base_url,
    model: model || cur.model,
  });
}

function setImage({ key, api_base, submit_path, task_path, model, size, aspect } = {}) {
  const cur = image();
  if (!key && !cur.key) throw new Error('缺少生图 key');
  return secrets.setSecret(IMAGE_SECRET, {
    key: key || cur.key,
    api_base: api_base || cur.api_base,
    submit_path: submit_path || cur.submit_path,
    task_path: task_path || cur.task_path,
    model: model || cur.model,
    size: size || cur.size,
    aspect: aspect || cur.aspect,
  });
}

function status() {
  const l = llm();
  const i = image();
  return {
    home: require('./userconfig').home(),
    llm: { configured: !!l.key, key: mask(l.key), base_url: l.base_url, model: l.model },
    image: { configured: !!i.key, key: mask(i.key), api_base: i.api_base,
             model: i.model, size: i.size, aspect: i.aspect },
  };
}

module.exports = {
  LLM_SECRET, IMAGE_SECRET, LLM_DEFAULTS, IMAGE_DEFAULTS,
  llm, image, setLlm, setImage, status, mask,
};
