// 由 tools/build-extension-platforms.js 从 data/platform-capabilities.json 生成，勿手改。
self.SRVPRICE_PLATFORMS = {
  "version": 1,
  "source_updated_at": "2026-12-28",
  "note": "UI-only：本页只展示与复制命令，不执行；有官方 CLI 优先用 CLI，扩展只做网页控制台/领取入口。",
  "platforms": [
    {
      "id": "ali",
      "label": "阿里云百炼",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "aliyun",
        "install": null,
        "verify": "aliyun version",
        "notes": "阿里云通用 CLI；百炼另可用 bl/bailian-cli",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://bailian.console.aliyun.com/"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://bailian.console.aliyun.com/cn-beijing/costing-balance/free-quota"
      },
      "pricing": {
        "url": "https://help.aliyun.com/zh/model-studio/model-pricing"
      }
    },
    {
      "id": "huoshan",
      "label": "火山方舟",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "arkcli",
        "install": {
          "manager": "npm",
          "name": "@volcengine/ark-cli"
        },
        "verify": "arkcli --version",
        "notes": "",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://ark.volcengine.com/region:cn-beijing/apikey"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement"
      },
      "pricing": {
        "url": "https://www.volcengine.com/pricing?product=ark"
      }
    },
    {
      "id": "kimi",
      "label": "Kimi",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "kimi",
        "install": {
          "manager": "npm",
          "name": "@moonshot-ai/kimi-code",
          "entry": "dist/main.mjs"
        },
        "verify": "kimi --version",
        "notes": "npm 包要求 Node >=22.19；安装器在 Node<22.19 时会把 shim 自动指向 npx node@22",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.kimi.com/console/api-keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://platform.kimi.com/docs/pricing/chat"
      }
    },
    {
      "id": "zhipu",
      "label": "智谱 BigModel",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "chelper",
        "install": {
          "manager": "npm",
          "name": "@z_ai/coding-helper"
        },
        "verify": "chelper --version",
        "notes": "Coding Tool Helper；ZCode 为官方终端 Agent（源码构建，较重）",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://bigmodel.cn/apikey/platform"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://bigmodel.cn/console/overview"
      },
      "pricing": {
        "url": "https://docs.bigmodel.cn/cn/guide/start/pricing"
      }
    },
    {
      "id": "deepseek",
      "label": "DeepSeek",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "仅官方 SDK/API，无 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.deepseek.com/api_keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://api-docs.deepseek.com/quick_start/pricing"
      }
    },
    {
      "id": "minimax",
      "label": "MiniMax",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "mmx",
        "install": {
          "manager": "npm",
          "name": "mmx-cli"
        },
        "verify": "mmx --version",
        "notes": "多模态/搜索 CLI；另有 mcode 编程 Agent",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.minimax.cn/console/keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://www.minimaxi.com/price"
      }
    },
    {
      "id": "stepfun",
      "label": "阶跃星辰",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "stepfun",
        "install": {
          "manager": "npm",
          "name": "@stepfun-ai/cli"
        },
        "verify": "stepfun --version",
        "notes": "另有 platform-cli（账号/用量）与 step（Step Code）",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.stepfun.com/interface-key"
      },
      "free": {
        "status": "none",
        "mode": "unsupported",
        "claim_url": "https://platform.stepfun.com/"
      },
      "pricing": {
        "url": "https://platform.stepfun.com/docs/zh/pricing/details"
      }
    },
    {
      "id": "mimo",
      "label": "小米 MiMo",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "mimo",
        "install": {
          "manager": "npm",
          "name": "@mimo-ai/cli"
        },
        "verify": "mimo --version",
        "notes": "MiMo Code 终端 Agent",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://mimo.mi.com/"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://mimo.mi.com/models"
      },
      "pricing": {
        "url": "https://mimo.mi.com/pricing"
      }
    },
    {
      "id": "xunfei",
      "label": "讯飞星辰 MaaS",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "xfyun",
        "install": {
          "manager": "npm",
          "name": "@xfyun/cli"
        },
        "verify": "xfyun --version",
        "notes": "xfyun console login + maas 子命令；skill install --auto",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.xfyun.cn/"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://maas.xfyun.cn/"
      },
      "pricing": {
        "url": "https://maas.xfyun.cn/"
      }
    },
    {
      "id": "agnes",
      "label": "Agnes AI",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI；OpenAI 兼容 API",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.agnes-ai.com/settings/apiKeys"
      },
      "free": {
        "status": "known",
        "mode": "free_models",
        "claim_url": "https://platform.agnes-ai.com/"
      },
      "pricing": {
        "url": "https://platform.agnes-ai.com/"
      }
    },
    {
      "id": "cohere",
      "label": "Cohere",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "co",
        "install": {
          "manager": "script",
          "url": "https://raw.githubusercontent.com/cohere-ai/co/main/install.sh"
        },
        "verify": "co --version",
        "notes": "官方 co CLI；安装脚本面向 macOS/Linux",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://dashboard.cohere.com/api-keys"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://dashboard.cohere.com/api-keys"
      },
      "pricing": {
        "url": "https://cohere.com/pricing"
      }
    },
    {
      "id": "mistral",
      "label": "Mistral",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "vibe",
        "install": {
          "manager": "pip",
          "name": "mistral-vibe"
        },
        "verify": "vibe --version",
        "notes": "Mistral Vibe CLI；需 Python 3.12+",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.mistral.ai/"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://console.mistral.ai/api-keys"
      },
      "pricing": {
        "url": "https://mistral.ai/pricing/api"
      }
    },
    {
      "id": "claude",
      "label": "Anthropic Claude",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "claude",
        "install": {
          "manager": "npm",
          "name": "@anthropic-ai/claude-code"
        },
        "verify": "claude --version",
        "notes": "",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.anthropic.com/settings/keys"
      },
      "free": {
        "status": "none",
        "mode": "unsupported",
        "claim_url": "https://console.anthropic.com/"
      },
      "pricing": {
        "url": "https://www.anthropic.com/pricing"
      }
    },
    {
      "id": "openai",
      "label": "OpenAI",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "openai",
        "install": {
          "manager": "pip",
          "name": "openai"
        },
        "verify": "openai --version",
        "notes": "另有 codex",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://platform.openai.com/api-keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://openai.com/api/pricing/"
      }
    },
    {
      "id": "baidu",
      "label": "百度千帆",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "qianfan",
        "install": {
          "manager": "npm",
          "name": "@baiducloud/qianfan-cli"
        },
        "verify": "qianfan --version",
        "notes": "OAuth 登录 + skill 安装",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.bce.baidu.com/qianfan/overview"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://console.bce.baidu.com/qianfan/overview"
      },
      "pricing": {
        "url": "https://cloud.baidu.com/product/qianfan.html"
      }
    },
    {
      "id": "hunyuan",
      "label": "腾讯 TokenHub / 混元",
      "group": "official",
      "priority": null,
      "cli": {
        "status": "official",
        "command": "thcli",
        "install": {
          "manager": "npm",
          "name": "tencent-tokenhub-cli"
        },
        "verify": "thcli --version",
        "notes": "另有 tccli（腾讯云通用 CLI）",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.cloud.tencent.com/tokenhub/apikey/list"
      },
      "free": {
        "status": "known",
        "mode": "claim",
        "claim_url": "https://console.cloud.tencent.com/tokenhub"
      },
      "pricing": {
        "url": "https://cloud.tencent.com/document/product/1823"
      }
    },
    {
      "id": "novita",
      "label": "Novita AI",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "official",
        "command": "novita",
        "install": {
          "manager": "npm",
          "name": "novita-sandbox-cli"
        },
        "verify": "novita --version",
        "notes": "Sandbox CLI；Novita Connect 的 novi 另案",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://novita.ai/settings/key-management"
      },
      "free": {
        "status": "gated",
        "mode": "research",
        "claim_url": "https://novita.ai/billing"
      },
      "pricing": {
        "url": "https://novita.ai/pricing"
      }
    },
    {
      "id": "silicon",
      "label": "硅基流动",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "official",
        "command": "si",
        "install": {
          "manager": "npm",
          "name": "@siliconflow/si-cli"
        },
        "verify": "si --version",
        "notes": "基于 Gemini CLI 改造的官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://cloud.siliconflow.cn/me/account/ak"
      },
      "free": {
        "status": "known",
        "mode": "free_models",
        "claim_url": "https://cloud.siliconflow.cn/models"
      },
      "pricing": {
        "url": "https://cloud.siliconflow.cn/pricing"
      }
    },
    {
      "id": "dmx",
      "label": "DMXAPI",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://www.dmxapi.cn/keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://www.dmxapi.cn/rmb"
      }
    },
    {
      "id": "aihubmix",
      "label": "AIHubmix",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "official",
        "command": "aihubmix",
        "install": {
          "manager": "script",
          "url": "https://raw.githubusercontent.com/AIhubmix/platfrom-cli/main/install.ps1"
        },
        "verify": "aihubmix --version",
        "notes": "官方单二进制；Manage Key(fd***) 登录",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://console.aihubmix.com/token"
      },
      "free": {
        "status": "known",
        "mode": "free_models",
        "claim_url": "https://aihubmix.com/blog/free-ai-models-on-aihubmix"
      },
      "pricing": {
        "url": "https://aihubmix.com/pricing"
      }
    },
    {
      "id": "poixe",
      "label": "Poixe",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://poixe.com/token"
      },
      "free": {
        "status": "known",
        "mode": "free_models",
        "claim_url": "https://poixe.com/pricing"
      },
      "pricing": {
        "url": "https://poixe.com/pricing"
      }
    },
    {
      "id": "qiniu",
      "label": "七牛云 AI",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "official",
        "command": "qiniu-helper",
        "install": {
          "manager": "npm-prefix",
          "name": "@latekin/coding-helper",
          "prefix": "%LOCALAPPDATA%\\qiniu-helper",
          "bin": "qiniu-helper",
          "target": "node_modules\\@latekin\\coding-helper\\dist\\cli.js"
        },
        "verify": "qiniu-helper --version",
        "notes": "七牛 coding-helper 装到独立前缀并包装为 qiniu-helper，避免与智谱 coding-helper 冲突；qshell 为存储 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://portal.qiniu.com/ai-inference/api-key"
      },
      "free": {
        "status": "known",
        "mode": "claim",
        "claim_url": "https://www.qiniu.com/ai/promotion/invite"
      },
      "pricing": {
        "url": "https://www.qiniu.com/ai/pricing"
      }
    },
    {
      "id": "astraflaw",
      "label": "ModelVerse（UCloud 星图）",
      "group": "relay",
      "priority": "priority",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://astraflow.ucloud.cn/modelverse/api-keys"
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://astraflow.ucloud.cn/experience-modelverse/text-model"
      },
      "pricing": {
        "url": "https://astraflow.ucloud.cn/"
      }
    },
    {
      "id": "api2d",
      "label": "API2D",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": null
      },
      "free": {
        "status": "known",
        "mode": "inspect",
        "claim_url": "https://api2d.com/"
      },
      "pricing": {
        "url": "https://api2d.com/"
      }
    },
    {
      "id": "together",
      "label": "Together AI",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "official",
        "command": "tg",
        "install": {
          "manager": "pip",
          "name": "together[cli]"
        },
        "verify": "tg --version",
        "notes": "官方 together[cli]；推荐 uv tool install",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://api.together.xyz/settings/api-keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://www.together.ai/pricing"
      }
    },
    {
      "id": "uuapi",
      "label": "UUAPI",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://uuapi.net/keys"
      },
      "free": {
        "status": "known",
        "mode": null,
        "claim_url": "https://uuapi.net/dashboard"
      },
      "pricing": {
        "url": "https://uuapi.net/model-plaza?embedded=1"
      }
    },
    {
      "id": "laozhang",
      "label": "老张 API",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://api.laozhang.ai"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://docs.laozhang.ai/pricing"
      }
    },
    {
      "id": "anpin",
      "label": "安品",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://anpin.ai/keys"
      },
      "free": {
        "status": "known",
        "mode": null,
        "claim_url": "https://anpin.ai/dashboard"
      },
      "pricing": {
        "url": "https://anpin.ai/custom/67cd1917b301bacc"
      }
    },
    {
      "id": "dawcode",
      "label": "DawCode",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://dawcode.com/keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://dawcode.com/api/pricing"
      }
    },
    {
      "id": "neko",
      "label": "Neko",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://nekoapi.ai/dashboard"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://nekoapi.ai/pricing"
      }
    },
    {
      "id": "zhihui",
      "label": "智惠",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://api.api2cn.com/dashboard"
      },
      "free": {
        "status": "known",
        "mode": null,
        "claim_url": "https://api.api2cn.com/dashboard"
      },
      "pricing": {
        "url": "https://api.api2cn.com/model-plaza?embedded=1"
      }
    },
    {
      "id": "shensuan",
      "label": "深算",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://api.yuanshancrm.asia/console"
      },
      "free": {
        "status": "known",
        "mode": null,
        "claim_url": "https://api.yuanshancrm.asia/console"
      },
      "pricing": {
        "url": "https://api.yuanshancrm.asia/pricing"
      }
    },
    {
      "id": "julang",
      "label": "聚浪",
      "group": "relay",
      "priority": "pending",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://julangai.com/admin"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://julangai.com/pricing"
      }
    },
    {
      "id": "deepinfra",
      "label": "DeepInfra",
      "group": "relay",
      "priority": "pending",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://deepinfra.com/dash/keys"
      },
      "free": {
        "status": "none",
        "mode": null,
        "claim_url": null
      },
      "pricing": {
        "url": "https://deepinfra.com/pricing"
      }
    },
    {
      "id": "mxapi",
      "label": "MXAPI",
      "group": "relay",
      "priority": "low",
      "cli": {
        "status": "none",
        "command": null,
        "install": null,
        "verify": null,
        "notes": "未见官方 CLI",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://open.mxapi.org/merchant/api-keys"
      },
      "free": {
        "status": "known",
        "mode": null,
        "claim_url": "https://open.mxapi.org/merchant/login"
      },
      "pricing": {
        "url": "https://open.mxapi.org/"
      }
    },
    {
      "id": "openrouter",
      "label": "OpenRouter",
      "group": "relay",
      "priority": "general",
      "cli": {
        "status": "official",
        "command": "ori",
        "install": {
          "manager": "script",
          "url": "https://openrouter.ai/labs/ori/install.ps1"
        },
        "verify": "ori --version",
        "notes": "Ori 官方 CLI；另有 @openrouter/cli",
        "extension_fallback": true
      },
      "key": {
        "status": "known",
        "page": "https://openrouter.ai/settings/keys"
      },
      "free": {
        "status": "known",
        "mode": "free_models",
        "claim_url": "https://openrouter.ai/models"
      },
      "pricing": {
        "url": "https://openrouter.ai/models"
      }
    }
  ]
};
