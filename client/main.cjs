const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { buildAndTest, packZip } = require('./fabric.cjs');

const neoItem = require('./neo-item.cjs');

let window;

app.whenReady().then(() => {
  let token;
  let active;
  let busy = false;
  function handle(channel, callback) {
    ipcMain.handle(channel, async (event, account) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error('Invalid sender');
      }
      try {
        return await callback(account);
      } catch (error) {
        console.error(`[ModMind] ${channel}: ${error.name} (${error.cause?.code ?? error.code ?? 'unknown'})`);
        throw error;
      }
    });
  }

  function request(route, method, body, authorization, timeout = 10000) {
    return fetch(`http://127.0.0.1:8000/api/${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(authorization && { Authorization: `Bearer ${authorization}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  }

  handle('register', async (account) => (await request('accounts', 'POST', account)).status);
  handle('login', async (account) => {
    const response = await request('auth/login', 'POST', account);
    if (!response.ok) return { status: response.status };
    const { access_token: accessToken } = await response.json();
    const profile = await request('auth/me', 'GET', undefined, accessToken);
    if (!profile.ok) return { status: profile.status };
    token = accessToken;
    return { status: profile.status, account: await profile.json() };
  });
  handle('logout', async () => {
    const response = await request('auth/logout', 'POST', undefined, token);
    if (response.ok || response.status === 401) {
      token = undefined;
      active = undefined;
    }
    return response.status;
  });

  async function chooseFolder() {
    const profile = await request('auth/me', 'GET', undefined, token);
    if (!profile.ok) return { error: 'Сеанс недействителен. Войди снова.' };
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
    return canceled ? {} : { folder: filePaths[0] };
  }

  handle('minecraft-versions', async () => {
    const response = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Minecraft version list unavailable');
    const { versions } = await response.json();
    return versions
      .filter(({ id, type }) => type === 'release' && /^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(id))
      .map(({ id }) => id);
  });

  function validModId(modId) {
    return typeof modId === 'string' && /^[a-z][a-z0-9_-]{1,63}$/.test(modId)
      && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(modId);
  }

  handle('create-project-v2', async (details) => {
    const { modId, name, minecraft, loader, javaPackage, description } = details ?? {};
    if (!validModId(modId)) {
      return { error: 'Укажи другой ID мода, например example-mod.' };
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 80
        || typeof minecraft !== 'string' || !/^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(minecraft) || minecraft.length > 20
        || !['fabric', 'forge', 'neoforge', 'quilt'].includes(loader)
        || typeof javaPackage !== 'string' || javaPackage.length > 120
        || (javaPackage && !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(javaPackage))
        || typeof description !== 'string' || description.length > 500) {
      return { error: 'Проверь название, версию Minecraft и Java-пакет.' };
    }
    const selection = await chooseFolder();
    if (!selection.folder) return selection;
    const folder = path.join(selection.folder, modId);
    try {
      await fs.mkdir(folder);
    } catch (error) {
      if (error.code === 'EEXIST') return { error: 'Папка уже существует. Выбери другой ID или открой проект.' };
      throw error;
    }
    const packageName = javaPackage || `dev.modmind.${loader}.v${minecraft.replaceAll('.', '_')}.mod_${modId.replaceAll('-', '_')}`;
    const project = {
      version: 1, name: name.trim(), modId, minecraft, loader,
      javaPackage: packageName, description: description.trim(),
    };
    try {
      if (neoItem.supported(project)) await neoItem.scaffold({ ...project, folder });
      await fs.writeFile(path.join(folder, 'modmind.json'), JSON.stringify(project, null, 2) + '\n', { flag: 'wx' });
    } catch (error) {
      await fs.rmdir(folder).catch(() => {});
      throw error;
    }
    return { project: { ...project, folder } };
  });

  async function readProject(folder) {
    const project = JSON.parse(await fs.readFile(path.join(folder, 'modmind.json'), 'utf8'));
    if (project.version !== 1 || typeof project.name !== 'string' || typeof project.modId !== 'string') {
      throw new Error('Формат проекта не поддерживается.');
    }
    return { ...project, folder };
  }

  handle('open-project', async () => {
    const selection = await chooseFolder();
    if (!selection.folder) return selection;
    try {
      const { name, folder } = await readProject(selection.folder);
      return { project: { name, folder } };
    } catch {
      return { error: 'Не удалось прочитать modmind.json в выбранной папке.' };
    }
  });

  handle('activate-project', async (folder) => {
    if (!token || busy) return { error: 'Нужен активный сеанс.' };
    active = undefined;
    try {
      const project = await readProject(await fs.realpath(folder));
      const historyPath = path.join(project.folder, 'modmind.chat.json');
      let chats = [];
      let functions = {};
      try {
        if (!(await fs.lstat(historyPath)).isFile()) throw new Error('Invalid history file');
        const history = JSON.parse(await fs.readFile(historyPath, 'utf8'));
        functions = history.functions ?? {};
        chats = Array.isArray(history) ? [{ id: 'original', messages: history }] : history.chats;
        if (!Array.isArray(chats) || !chats.every(chat => typeof chat?.id === 'string'
            && Array.isArray(chat.messages) && chat.messages.every(message =>
              ['user', 'assistant'].includes(message?.role) && typeof message.content === 'string'))) {
          throw new Error('Invalid history');
        }
      } catch (error) {
        if (error.code !== 'ENOENT') return { error: 'Не удалось прочитать modmind.chat.json.' };
      }
      chats = chats.filter(chat => chat.messages.length);
      active = { project, historyPath, chats, functions, selected: chats[0] ?? { id: randomUUID(), messages: [] } };
      return { project, chats };
    } catch {
      return { error: 'Не удалось открыть modmind.json. Проверь папку проекта.' };
    }
  });

  async function ask(project, messages, functions, sources = {}) {
    const { name, modId, minecraft, loader, description, javaPackage } = project;
    const response = await request('chat', 'POST', {
      project: JSON.stringify({ name, modId, minecraft, loader, description, javaPackage }),
      messages, functions, sources,
    }, token, 250000);
    if (response.status === 401) throw new Error('Сеанс истёк. Войди снова.');
    if (response.status === 503) throw new Error('Задай PROXYAPI_API_KEY при запуске FastAPI.');
    if (response.status === 502) {
      const body = await response.json().catch(() => ({}));
      throw new Error(typeof body.detail === 'string' ? body.detail : 'Сервер вернул HTTP 502.');
    }
    if (!response.ok) throw new Error(`Ошибка чата (HTTP ${response.status}).`);
    return response.json();
  }

  function projectAction(channel, action) {
    handle(channel, async (input) => {
      if (!token || !active || busy) return { error: 'Открой проект и дождись завершения текущей операции.' };
      busy = true;
      try {
        return await action(active, input);
      } catch (error) {
        return { error: error.cause?.code ? `${error.message} (${error.cause.code})` : error.message };
      } finally {
        busy = false;
      }
    });
  }

  function promptMessage(content) {
    if (typeof content !== 'string' || !content.trim() || content.length > 8000) {
      throw new Error('Введи запрос длиной до 8000 символов.');
    }
    return { role: 'user', content: content.trim() };
  }

  async function writeChats(current, chats, functions = current.functions) {
    const temporary = `${current.historyPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 2, chats, functions }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, current.historyPath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    current.chats = chats;
    current.functions = functions;
  }

  projectAction('edit-chat', async (current, { id, action, title }) => {
    const chat = current.chats.find(item => item.id === id);
    if (!chat) throw new Error('Чат не найден.');
    let chats;
    if (action === 'delete') {
      chats = current.chats.filter(item => item.id !== id);
    } else {
      let change;
      if (action === 'pin') change = { pinned: !chat.pinned };
      else if (action === 'rename' && typeof title === 'string' && title.trim() && title.length <= 100) {
        change = { title: title.trim() };
      } else throw new Error('Проверь название чата.');
      chats = current.chats.map(item => item.id === id ? { ...item, ...change } : item);
    }
    await writeChats(current, chats);
    current.selected = chats.find(item => item.id === current.selected.id) ?? chats[0] ?? { id: randomUUID(), messages: [] };
    return { chats };
  });

  projectAction('project-chat', async (current, { id, text, recoverIndex }) => {
    const chat = id === '' ? { id: randomUUID(), messages: [] } : current.chats.find(item => item.id === id);
    if (!chat) throw new Error('Чат не найден.');
    const recovering = recoverIndex !== undefined;
    let recovered;
    if (recovering) {
      const message = chat.messages[recoverIndex];
      if (!neoItem.supported(current.project) || message?.role !== 'assistant') throw Error('Ответ для сборки не найден.');
      for (const block of message.content.matchAll(/```json\s*([\s\S]*?)```/gi)) {
        try {
          const payload = JSON.parse(block[1]);
          if (payload?.files && typeof payload.files === 'object' && !Array.isArray(payload.files)) {
            recovered = { content: typeof payload.content === 'string' ? payload.content : 'Повторная сборка ответа Opus.', files: payload.files };
            break;
          }
        } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      if (!recovered) throw Error('В сохранённом ответе не найден корректный JSON с файлами.');
    }
    const messages = recovering ? chat.messages : [...chat.messages, promptMessage(text)];
    const history = messages.slice(-29).map(({ role, content, options }) => ({
      role, content: options?.length ? content + '\n' + options.join(' / ') : content,
    }));
    const sources = neoItem.supported(current.project) ? await neoItem.readSources(current.project) : {};
    let answer = recovered ?? await ask(current.project, history, current.functions, sources);
    const functions = { ...current.functions, ...answer.functions };
    if (JSON.stringify(functions).length > 90000) throw new Error('Превышен размер проекта функций.');
    let buildNote = '';
    let unsavedJar;
    if (neoItem.supported(current.project) && answer.files) {
      const project = current.project;
      try {
        let folder = project.exportFolder;
        if (!folder) {
          const selection = await chooseFolder();
          if (!selection.folder) throw Error(selection.error || 'Папка экспорта не выбрана.');
          folder = selection.folder;
          await updateConfig(project, { exportFolder: folder });
        }
        const consent = await dialog.showMessageBox(window, {
          message: 'Запустить тестовый сервер Minecraft?',
          detail: 'Тест использует Minecraft EULA (https://aka.ms/MinecraftEULA). При первом запуске будут загружены файлы NeoForge 21.1.265 и Minecraft 1.21.1.',
          buttons: ['Отмена', 'Принимаю, запустить'], cancelId: 0, defaultId: 0,
        });
        if (consent.response !== 1) throw Error('Проверка отменена.');
        logBuild('Подготовка сервера NeoForge 1.21.1…');
        await neoItem.prepareRuntime(project.folder);
        const env = await neoItem.environment(path.join(app.getPath('userData'), 'minecraft-tests'));
        let built;
        let candidate = sources;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            candidate = neoItem.mergeSources(candidate, answer.files);
            built = await neoItem.build(project, candidate, env, logBuild);
            break;
          } catch (error) {
            if (recovering || attempt || error.code || /истекло время/.test(error.message)) throw error;
            logBuild('Opus исправляет код после ошибки сборки или проверки…');
            answer = await ask(project, [...history, { role: 'assistant', content: answer.content },
              { role: 'user', content: 'Исправь файлы проекта. Диагностика: ' + error.message.slice(-4000) }], current.functions, candidate);
            if (!answer.files) throw error;
          }
        }
        await updateConfig(project, { sourceRevision: built.revision });
        const filename = project.modId + '-modmind.jar';
        const destination = path.join(folder, filename);
        const temp = destination + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temp, built.bytes, { flag: 'wx' });
          await fs.rename(temp, destination);
        } finally { await fs.rm(temp, { force: true }); }
        buildNote = '\n\nТестовый сервер Minecraft 1.21.1 запустился с модом и штатно остановился. Мод собран: ' + destination;
      } catch (error) {
        buildNote = '\n\nНовый JAR не экспортирован. ' + error.message;
      }
      logBuild('');
    }
    if (answer.recipeJar && neoItem.supported(current.project)) {
      throw Error('Сервер вернул старую сборку без проверки Minecraft. Перезапусти FastAPI.');
    }
    if (answer.recipeJar) {
      const project = current.project;
      if (!validModId(project.modId)) throw new Error('Проверь ID мода.');
      const bytes = Buffer.from(answer.recipeJar, 'base64');
      const filename = project.modId + '-modmind.jar';
      const folder = project.exportFolder || path.join(project.folder, 'build');
      try {
        if (!project.exportFolder) await fs.mkdir(folder, { recursive: true });
        const destination = path.join(folder, filename);
        const temporary = destination + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temporary, bytes, { flag: 'wx' });
          await fs.rename(temporary, destination);
        } finally {
          await fs.rm(temporary, { force: true });
        }
        buildNote = '\n\nМод собран: ' + destination;
      } catch (error) {
        unsavedJar = { filename, data: answer.recipeJar };
        buildNote = '\n\nНе удалось записать файл (' + (error.code || error.message) +
          '). Выбери другую папку через «Путь мода» и нажми «Сохранить готовый JAR».';
      }
    }
    const updated = { ...chat, messages: [...messages, {
      role: 'assistant', content: answer.content + buildNote, options: answer.options, unsavedJar,
    }] };
    await writeChats(current, id ? current.chats.map(item => item.id === id ? updated : item) : [updated, ...current.chats], functions);
    current.selected = updated;
    if (Object.keys(answer.functions).length) current.artifact = undefined;
    return { chat: updated };
  });

  function logBuild(line) {
    if (window && !window.isDestroyed()) window.webContents.send('build-log', line);
  }

  projectAction('project-build', async (current, text) => {
    const { project } = current;
    if (project.minecraft !== '1.21.1' || project.loader !== 'fabric'
        || !/^[a-z][a-z0-9_-]{1,63}$/.test(project.modId)
        || typeof project.javaPackage !== 'string'
        || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(project.javaPackage)) {
      throw new Error('Проверь ID, Java-пакет и конфигурацию Fabric для Minecraft 1.21.1.');
    }
    const consent = await dialog.showMessageBox(window, {
      message: 'Принять Minecraft EULA и запустить тестовый сервер?',
      detail: 'Условия Minecraft доступны на https://aka.ms/MinecraftEULA. Для проверки будет создан временный сервер.',
      buttons: ['Отмена', 'Принимаю EULA'], defaultId: 0, cancelId: 0,
    });
    if (consent.response !== 1) return {};
    current.artifact = undefined;
    try {
      current.artifact = await buildAndTest(project, project.name, logBuild, current.functions);
      return { verified: true };
    } catch (error) {
      return { verified: false, error: error.cause?.code ? `${error.message} (${error.cause.code})` : error.message };
    }
  });

  async function updateConfig(project, changes) {
    const file = path.join(project.folder, 'modmind.json');
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    Object.assign(config, changes);
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    Object.assign(project, changes);
  }

  projectAction('edit-mod', async (current, { name, modId, description }) => {
    if (!validModId(modId)) return { error: 'Укажи корректный ID мода, например example-mod.' };
    if (typeof name !== 'string' || !name.trim() || name.length > 80 ||
        typeof description !== 'string' || description.length > 500) {
      return { error: 'Проверь название и описание.' };
    }
    await updateConfig(current.project, { name: name.trim(), modId, description: description.trim() });
    current.artifact = undefined;
    return { project: current.project };
  });

  projectAction('choose-mod-path', async ({ project }) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Куда сохранять готовый мод', buttonLabel: 'Выбрать папку', properties: ['openDirectory', 'createDirectory'],
      defaultPath: project.exportFolder || project.folder,
    });
    if (canceled || !filePaths.length) return {};
    await updateConfig(project, { exportFolder: filePaths[0] });
    return { folder: project.exportFolder };
  });

  projectAction('project-export', async ({ artifact, project, functions, chats }, format) => {
    if (format && typeof format === 'object') {
      const message = chats.find(chat => chat.id === format.chatId)?.messages[format.index];
      const saved = message?.unsavedJar;
      if (!saved || !/^[a-z][a-z0-9_-]{1,63}-modmind[.]jar$/.test(saved.filename)) throw new Error('Сборка не найдена.');
      artifact = { filename: saved.filename, bytes: Buffer.from(saved.data, 'base64') };
    }
    if (format === 'pack') {
      if (!Object.keys(functions).length) throw new Error('В проекте пока нет сохранённых функций. Попроси Opus применить функции к проекту.');
      artifact = await packZip(project, functions);
    }
    if (!artifact) throw new Error('Сначала собери и проверь мод.');
    const selection = project.exportFolder ? { folder: project.exportFolder } : await chooseFolder();
    if (!selection.folder) return selection;
    const destination = path.join(selection.folder, artifact.filename);
    try {
      await fs.writeFile(destination, artifact.bytes, { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Файл уже существует. Выбери другую папку.');
      throw error;
    }
    return { destination };
  });

  function openWindow() {
    window = new BrowserWindow({
      width: 1040, height: 700, minWidth: 400, minHeight: 560,
      title: 'ModMind', backgroundColor: '#10111a',
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.loadFile(path.join(__dirname, 'dist/index.html'));
  }

  openWindow();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) openWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
