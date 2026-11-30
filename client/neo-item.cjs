const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const version = '21.1.265';
const library = path.join('libraries', 'net', 'neoforged', 'neoforge', version);
const java = tool => tool !== 'docker' && process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', tool) : tool;
const supported = p => p.minecraft === '1.21.1' && p.loader === 'neoforge';

function processRun(tool, args, cwd, minutes, onLine) {
  return new Promise((resolve, reject) => {
    const child = spawn(java(tool), args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let tail = '';
    let pending = '';
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); }, minutes * 60000);
    child.stdin.on('error', () => {});
    child.stderr.on('data', chunk => { tail = (tail + chunk).slice(-4000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      tail = (tail + chunk).slice(-4000);
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop().slice(-16000);
      if (onLine) for (const line of lines) onLine(line, child);
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && !expired) resolve();
      else reject(new Error(expired ? 'Minecraft: истекло время проверки. ' + tail : tool + ': ' + tail));
    });
  });
}

async function put(root, relative, value) {
  const filename = path.join(root, relative);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, typeof value === 'string' ? value : Buffer.from(value.base64,'base64'));
}

async function scaffold(project) {
  const file = 'src/main/java/' + project.javaPackage.replaceAll('.', '/') + '/ModItem.java';
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(project.javaPackage)) throw Error('Некорректный Java-пакет.');
  const code = `package ${project.javaPackage};

import net.neoforged.fml.common.Mod;

@Mod("${project.modId.replaceAll('-', '_')}")
public final class ModItem {}
`;
  await fs.mkdir(path.dirname(path.join(project.folder, file)), { recursive: true });
  try { await fs.writeFile(path.join(project.folder, file), code, { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

async function environment(cache) {
  const args = path.join(library, process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt');
  const home = path.join(cache, 'neoforge-' + version);
  try { await fs.access(path.join(home, args)); return { home, args }; } catch {}
  await fs.mkdir(cache, { recursive: true });
  const stage = await fs.mkdtemp(path.join(cache, 'install-'));
  try {
    const url = 'https://maven.neoforged.net/releases/net/neoforged/neoforge/' + version + '/neoforge-' + version + '-installer.jar';
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw Error('NeoForge HTTP ' + response.status);
    await fs.writeFile(path.join(stage, 'installer.jar'), Buffer.from(await response.arrayBuffer()));
    await processRun('java', ['-jar', 'installer.jar', '--installServer'], stage, 15);
    await fs.access(path.join(stage, args));
    await fs.rename(stage, home);
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
  return { home, args };
}

async function jars(folder) {
  const files = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await jars(file));
    else if (entry.name.endsWith('.jar')) files.push(file);
  }
  return files;
}

function checkPath(file) {
  if (typeof file !== 'string' || file.length > 240 || file.split('/').some(part =>
    !/^[a-zA-Z0-9_$-]+(?:[.][a-zA-Z0-9_$-]+)*$/.test(part)) ||
    !(file.startsWith('java/') && file.endsWith('.java') || file.startsWith('resources/'))) {
    throw Error('Некорректный путь исходника: ' + file);
  }
  if (file.toLowerCase() === 'resources/meta-inf/neoforge.mods.toml') throw Error('Метаданные загрузчика создаёт ModMind.');
}

async function readSources(project) {
  const revision = project.sourceRevision;
  if (revision && !/^[0-9a-f-]{36}$/.test(revision)) throw Error('Некорректная версия исходников.');
  const base = revision ? path.join(project.folder, 'modmind-src', revision) : path.join(project.folder, 'src/main');
  const files = {};
  async function visit(dir, prefix) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (entry.isDirectory()) { await visit(path.join(dir, entry.name), file + '/'); continue; }
      if (!entry.isFile() || file.toLowerCase() === 'resources/meta-inf/neoforge.mods.toml') continue;
      checkPath(file);
      files[file] = file.endsWith('.png') ? { base64: await fs.readFile(path.join(dir,entry.name),'base64') } : await fs.readFile(path.join(dir,entry.name),'utf8');
    }
  }
  for (const category of ['java','resources']) {
    try { await visit(path.join(base,category),category + '/'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return files;
}

function mergeSources(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('Нужен словарь изменений files.');
  const files = { ...base };
  for (const [file,value] of Object.entries(patch)) {
    checkPath(file);
    if (value === null) delete files[file];
    else if (typeof value === 'string') files[file] = value;
    else if (file.startsWith('resources/') && file.endsWith('.png') && typeof value?.base64 === 'string' &&
      Buffer.from(value.base64,'base64').subarray(0,8).toString('hex') === '89504e470d0a1a0a') files[file] = { base64: value.base64 };
    else throw Error('Файл должен содержать текст: ' + file);
  }
  if (!Object.keys(files).some(file => file.startsWith('java/'))) throw Error('Нет Java-исходников.');
  return files;
}

const image = 'eclipse-temurin:21-jre';
async function prepareRuntime(cache) {
  try { await processRun('docker',['info','--format','{{.ServerVersion}}'],cache,1); }
  catch { throw Error('Запусти Docker Desktop или OrbStack для изолированного запуска мода.'); }
  try { await processRun('docker',['image','inspect',image],cache,1); }
  catch { await processRun('docker',['pull',image],cache,10); }
}

async function build(project, files, env, log) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'modmind-build-'));
  try {
    const cls = path.join(root,'classes');
    const sources = [];
    for (const [file,value] of Object.entries(files)) {
      checkPath(file);
      if (file.startsWith('java/')) { await put(root,file,value); sources.push(file); }
      else await put(cls,file.slice('resources/'.length),value);
    }
    const mod = project.modId.replaceAll('-', '_');
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(mod)) throw Error('Некорректный ID мода.');
    const metadata = 'modLoader="javafml"\nloaderVersion="[1,)"\nlicense="All Rights Reserved"\n[[mods]]\nmodId=' +
      JSON.stringify(mod) + '\nversion="1.0.0"\ndisplayName=' + JSON.stringify(project.name) + '\ndescription=' + JSON.stringify(project.description || '') + '\n';
    await put(cls,'META-INF/neoforge.mods.toml',metadata);
    log('Компиляция Java-файлов Opus…');
    const cp = await jars(path.join(env.home,'libraries'));
    cp.sort((a,b) => Number(b.endsWith('-server.jar')) - Number(a.endsWith('-server.jar')));
    const flags = ['--release','21','-encoding','UTF-8','-proc:none','-classpath',cp.join(path.delimiter),'-d',cls,...sources];
    await put(root,'compile.args',flags.map(f => JSON.stringify(f)).join('\n'));
    await processRun('javac',['@compile.args'],root,2);
    const jar = path.join(root,'mod.jar');
    await processRun('jar',['--create','--file',jar,'-C',cls,'.'],root,1);
    await put(root,'eula.txt','eula=true\n');
    await put(root,'server.properties','server-ip=127.0.0.1\nserver-port=0\nonline-mode=false\nview-distance=2\nsimulation-distance=2\n');
    const name = 'modmind-' + randomUUID();
    const mount = (from,to) => ['-v',from + ':/game/' + to + ':ro'];
    let ready = false;
    log('Запуск Minecraft с готовым JAR…');
    try {
      await processRun('docker',['run','--rm','-i','--name',name,'--network=none','--read-only','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--pids-limit=512','--memory=3g','--cpus=2','--tmpfs','/tmp:rw,size=256m',
        '--tmpfs','/game:rw,size=1g','-w','/game',...mount(path.join(env.home,'libraries'),'libraries'),
        ...mount(jar,'mods/generated.jar'),...mount(path.join(root,'eula.txt'),'eula.txt'),
        ...mount(path.join(root,'server.properties'),'server.properties'),image,'java','-Xmx1500m',
        '@' + path.posix.join('libraries/net/neoforged/neoforge',version,'unix_args.txt'),'nogui'],root,6,(line,child) => {
          if (!ready && /\[Server thread\/INFO\].*Done \([\d.]+s\)! For help/.test(line)) {
            ready = true;
            child.stdin.end('stop\n');
          }
        });
    } finally { await processRun('docker',['rm','-f',name],root,1).catch(() => {}); }
    if (!ready) throw Error('Minecraft завершился до готовности сервера.');
    const revision = randomUUID();
    for (const [file,value] of Object.entries(files)) await put(path.join(project.folder,'modmind-src',revision),file,value);
    return { bytes: await fs.readFile(jar), revision };
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}

module.exports = { supported, scaffold, environment, prepareRuntime, build, mergeSources, readSources };
