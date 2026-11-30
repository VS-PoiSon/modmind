const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const minecraft = '1.21.1';
const loader = '0.16.14';
const installer = '1.0.3';
const greetingFile = 'modmind-greeting.txt';

async function download(url, destination) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  await fs.writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

function run(command, args, cwd, timeout, onOutput, verify) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let ready = false;
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    child.stdin.on('error', () => {});
    function collect(chunk) {
      const line = chunk.toString();
      onOutput(line);
      output = (output + line).slice(-24000);
      if (verify && !ready && verify(output)) {
        ready = true;
        child.stdin.end('stop\n');
      }
    }
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(deadline);
      if (code === 0 && !timedOut && (!verify || ready)) resolve();
      else reject(new Error(`${command}: ${timedOut ? 'превышено время ожидания' : `код завершения ${code}, проверка запуска ${ready ? 'пройдена' : 'не пройдена'}`}\n${output.slice(-4000)}`));
    });
  });
}

async function writePack(root, project, functions) {
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(project.modId)) throw new Error('Некорректный ID мода.');
  const folder = path.join(root, 'data', project.modId, 'function');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(root, 'pack.mcmeta'), JSON.stringify({
    pack: { pack_format: 48, description: [project.name, project.description].filter(Boolean).join(' — ') },
  }));
  for (const [name, code] of Object.entries(functions)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || typeof code !== 'string') throw new Error('Некорректная функция.');
    await fs.writeFile(path.join(folder, name + '.mcfunction'), code.replaceAll('{{modId}}', project.modId));
    if (name === 'tick' || name === 'load') {
      const tags = path.join(root, 'data/minecraft/tags/function');
      await fs.mkdir(tags, { recursive: true });
      await fs.writeFile(path.join(tags, name + '.json'), JSON.stringify({ values: [project.modId + ':' + name] }));
    }
  }
}

async function packZip(project, functions) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'modmind-pack-'));
  try {
    const root = path.join(work, 'pack');
    await writePack(root, project, functions);
    const archive = path.join(work, 'pack.zip');
    const jar = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'jar') : 'jar';
    await run(jar, ['--create', '--no-manifest', '--file', archive, '-C', root, '.'], work, 60000, () => {});
    return { filename: project.modId + '.zip', bytes: await fs.readFile(archive) };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

async function buildAndTest(project, greeting, onOutput, functions = {}) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'modmind-'));
  try {
    const source = path.join(work, 'src');
    const classes = path.join(work, 'classes');
    const server = path.join(work, 'server');
    await Promise.all([fs.mkdir(source), fs.mkdir(classes), fs.mkdir(path.join(server, 'mods'), { recursive: true })]);

    await writePack(classes, project, functions);
    const entrypoint = `${project.javaPackage}.GreetingMod`;
    const marker = `[ModMind:${project.modId}] ${greeting}`;
    const java = `package ${project.javaPackage};

import java.io.InputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import net.fabricmc.api.ModInitializer;

public final class GreetingMod implements ModInitializer {
    @Override
    public void onInitialize() {
        try (InputStream text = GreetingMod.class.getResourceAsStream("/${greetingFile}")) {
            if (text == null) throw new IllegalStateException("Missing mod greeting");
            System.out.println(new String(text.readAllBytes(), StandardCharsets.UTF_8));
        } catch (IOException error) {
            throw new IllegalStateException("Cannot read mod greeting", error);
        }
    }
}
`;
    const javaFile = path.join(source, 'GreetingMod.java');
    await fs.writeFile(javaFile, java);
    await fs.writeFile(path.join(classes, greetingFile), marker);
    await fs.writeFile(path.join(classes, 'fabric.mod.json'), JSON.stringify({
      schemaVersion: 1, id: project.modId, version: '1.0.0', name: project.name,
      description: project.description, environment: 'server',
      entrypoints: { main: [entrypoint] }, depends: { fabricloader: `>=${loader}`, minecraft, java: '>=21' },
    }, null, 2));

    onOutput('Загрузка Fabric…\n');
    const dependency = path.join(work, 'fabric-loader.jar');
    const launcher = path.join(server, 'fabric-server.jar');
    await Promise.all([
      download(`https://maven.fabricmc.net/net/fabricmc/fabric-loader/${loader}/fabric-loader-${loader}.jar`, dependency),
      download(`https://meta.fabricmc.net/v2/versions/loader/${minecraft}/${loader}/${installer}/server/jar`, launcher),
    ]);
    const jdk = (tool) => process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', tool) : tool;
    onOutput('Сборка мода…\n');
    await run(jdk('javac'), ['--release', '21', '-cp', dependency, '-d', classes, javaFile], work, 60000, onOutput);
    const filename = `${project.modId}-1.0.0.jar`;
    const artifact = path.join(server, 'mods', filename);
    await run(jdk('jar'), ['--create', '--file', artifact, '-C', classes, '.'], work, 60000, onOutput);

    await fs.writeFile(path.join(server, 'eula.txt'), 'eula=true\n');
    await fs.writeFile(path.join(server, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=0\nlevel-type=minecraft:flat\nview-distance=3\nsimulation-distance=3\n');
    onOutput('Запуск тестового сервера Minecraft…\n');
    let modLoaded = false;
    let serverReady = false;
    await run(jdk('java'), ['-Dfile.encoding=UTF-8', '-Xmx2G', '-jar', launcher, 'nogui'], server, 360000, onOutput, (output) => {
      modLoaded ||= output.includes(marker);
      serverReady ||= /(?:^|\n)[^\n]*\[Server thread\/INFO\]: Done \([\d.]+s\)! For help/.test(output);
      return modLoaded && serverReady;
    });
    return { filename, bytes: await fs.readFile(artifact) };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

module.exports = { buildAndTest, packZip };
