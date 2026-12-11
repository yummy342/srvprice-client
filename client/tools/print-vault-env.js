'use strict';
// 由 `vault-cli run <item> "node tools/print-vault-env.js <ENV_NAME>"` 调起：打印 vault 注入到 env 的那个值到 stdout。
// 仅用于把 vault 里的 key 交给父进程短暂使用（不落盘/不打印到日志，父进程用完即清）。
process.stdout.write(process.env[process.argv[2]] || '');
