import { fileURLToPath } from 'node:url';
import { resolve, join, dirname } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadConfig } from './server/config.ts';
import { defaultServerUrl, normalizeServerUrl } from './shared/clientUrl.ts';
import { serviceName, serviceVersion } from './shared/service.ts';
import { keptSessions, manageService, servicePaths, readState, writeState } from './service/manager.ts';
import { processStamp } from './service/process.ts';
import { probeService } from './service/probe.ts';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    url: { type: 'string', default: defaultServerUrl }, home: { type: 'string' }, config: { type: 'string' },
    version: { type: 'boolean' }, help: { type: 'boolean' }, vsix: { type: 'string' }, all: { type: 'boolean' },
  } });
  if (values.version) { console.log(JSON.stringify({ service: serviceName, version: serviceVersion })); return; }
  const action = positionals[0] || 'start';
  if (values.help) {
    console.log('web-terminal [start|restart|stop|status] [--url http://localhost:3840] [--config /path/config.yaml] [--home /path/state]\nweb-terminal stop --all    停止服务并结束全部终端会话（restart 同样支持 --all）\nweb-terminal install-vscode [--vsix /path/web-terminal.vsix]\n安装自带插件到已检测到的 VS Code Stable/Insiders；WSL 下同时安装 Windows 宿主。\n配置、token、进程状态和日志默认位于 ~/.web-terminal/。restart 和 stop 只影响网页后端，终端会话及其中的程序继续运行。'); return;
  }
  if (action === 'install-vscode') {
    const { installVSCodeExtension } = await import('./vscodeInstaller.ts');
    await installVSCodeExtension({ vsixPath: values.vsix, onInstalled: result => console.log(`${result.target} 已安装 ${result.extension}`) });
    console.log('请在已打开的 VS Code 窗口运行 Developer: Reload Window 以加载插件。');
    return;
  }
  if (values.vsix) throw new Error('--vsix 仅用于 install-vscode');
  const url = normalizeServerUrl(values.url!);
  if (action === 'status') { console.log(JSON.stringify(await probeService(url))); return; }
  if (values.all && !['stop', 'restart'].includes(action)) throw new Error('--all 仅用于 stop 和 restart');
  if (action !== 'serve') {
    if (!['start', 'restart', 'stop'].includes(action)) throw new Error(`未知命令：${action}`);
    const options = { url, entry: fileURLToPath(import.meta.url), home: values.home, config: values.config, all: values.all };
    const identity = await manageService(action as 'start' | 'restart' | 'stop', options);
    const kept = action === 'stop' && !values.all ? await keptSessions(options) : 0;
    if (kept) console.error(`${kept} 个终端会话仍在后台运行，下次启动后可继续使用；全部结束请运行 web-terminal stop --all`);
    console.log(JSON.stringify({ ok: true, url, identity })); return;
  }
  const paths = servicePaths(url, values.home);
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const configFile = resolve(values.config || process.env.WEB_TERMINAL_CONFIG || paths.config);
  process.env.WEB_TERMINAL_CONFIG = configFile;
  // 全局安装不依赖客户端的工作目录，配置中的相对路径以配置文件目录为准。
  process.chdir(dirname(configFile));
  const config = loadConfig({
    dataDir: join(paths.directory, 'data'), uploadDir: join(paths.base, 'uploads'),
    host: new URL(url).hostname === 'localhost' ? '127.0.0.1' : new URL(url).hostname.replace(/^\[|\]$/g, ''),
  });
  // 监听地址遵循 HOST / 配置；管理 URL 仅提供默认地址，并决定服务端口。
  config.port = Number(new URL(url).port || 80);
  const instanceId = randomUUID();
  const { createApp } = await import('./server/app.ts');
  const runtime = await createApp(config, { managed: true, instanceId, ptyHostDir: paths.directory, staticDir: fileURLToPath(new URL('../dist/', import.meta.url)) });
  const stamp = await processStamp(process.pid);
  if (!stamp) throw new Error('无法取得进程启动标识，拒绝启动不可安全管理的后台');
  await new Promise<void>((done, reject) => { runtime.server.once('error', reject); runtime.server.listen(config.port, config.host, done); });
  await writeState(paths.state, { pid: process.pid, stamp, instanceId, url, config: configFile });
  console.log(`Web Terminal ${serviceVersion}: ${url}\n配置和登录 token：${config.configFile}（token 字段，或 WEB_TERMINAL_TOKEN）`);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    if (closing) return;
    closing = true;
    void (async () => {
      await runtime.close();
      if ((await readState(paths.state))?.instanceId === instanceId) await rm(paths.state, { force: true });
    })().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  });
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
