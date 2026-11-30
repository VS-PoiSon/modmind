import { useLayoutEffect, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Credentials = { email: string; password: string };
type Account = { email: string; role: 'client' | 'admin' | 'superadmin' };

type ProjectDetails = { name: string; modId: string; minecraft: string; loader: string; javaPackage: string; description: string };
type Project = { name: string; folder: string };
type OpenProject = Project & ProjectDetails & { exportFolder?: string };
type Message = { unsavedJar?: { filename: string }; options?: string[]; role: 'user' | 'assistant'; content: string };
type EditAction = 'rename' | 'pin' | 'delete';
const emptyChat = { id: '', messages: [] };
type Chat = { title?: string; pinned?: boolean; id: string; messages: Message[] };
type ActionResult = { messages?: Message[]; verified?: boolean; destination?: string; error?: string };
type ProjectResult = { project?: Project; error?: string };

declare global {
  interface Window {
    modmind: {
      register(account: Credentials): Promise<number>;
      login(account: Credentials): Promise<{ status: number; account?: Account }>;
      minecraftVersions(): Promise<string[]>;
      createProjectV2(details: ProjectDetails): Promise<ProjectResult>;
      openProject(): Promise<ProjectResult>;
      activateProject(folder: string): Promise<{ project?: OpenProject; chats?: Chat[]; error?: string }>;
      editChat(id: string, action: EditAction, title?: string): Promise<{ chats?: Chat[]; error?: string }>;
      projectChat(id: string, text: string): Promise<{ chat?: Chat; error?: string }>;
      recoverBuild(id: string, index: number): Promise<{ chat?: Chat; error?: string }>;
      projectBuild(): Promise<ActionResult>;
      editMod(details: { modId: string; name: string; description: string }): Promise<{ project?: OpenProject; error?: string }>;
      chooseModPath(): Promise<{ folder?: string; error?: string }>;
      projectExport(format?: 'pack' | { chatId: string; index: number }): Promise<ActionResult>;
      onBuildLog(callback: (line: string) => void): () => void;
      logout(): Promise<number>;
    };
  }
}

function chatTitle(chat: Chat) {
  if (chat.title) return chat.title;
  const text = chat.messages[0]?.content.trim().replace(/\s+/g, ' ');
  return text ? (text.length > 55 ? text.slice(0, 54) + '…' : text) : 'Новый чат';
}

function ProjectScreen({ project, initialChats, onBack, onEdit }: {
  project: OpenProject; initialChats: Chat[]; onEdit: (project: OpenProject) => void; onBack: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const motion = useRef<Animation | null>(null);
  const [closing, setClosing] = useState(false);
  useLayoutEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const animation = panel.current!.animate(
      [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }],
      { duration: reduced ? 0 : 300, easing: 'ease-out', fill: 'both' },
    );
    motion.current = animation;
    return () => animation.cancel();
  }, []);

  function closeProject() {
    if (closing) return;
    setClosing(true);
    const animation = motion.current!;
    animation.reverse();
    animation.onfinish = onBack;
  }

  const [chats, setChats] = useState(initialChats);
  const [id, setId] = useState(initialChats[0]?.id ?? '');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [renameId, setRenameId] = useState('');
  const [title, setTitle] = useState('');
  const chat = chats.find(item => item.id === id) ?? emptyChat;
  const ordered = [...chats.filter(item => item.pinned), ...chats.filter(item => !item.pinned)];
  const draft = drafts[id] || '';
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [chat]);
  useEffect(() => { input.current?.focus(); }, [id]);

  const detailsDialog = useRef<HTMLDialogElement>(null);
  const [detailsError, setDetailsError] = useState('');
  async function saveDetails(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setDetailsError('');
    try {
      const result = await window.modmind.editMod({
        name: String(fields.get('name')), modId: String(fields.get('modId')).trim(), description: String(fields.get('description')),
      });
      if (!result.project) throw new Error(result.error || 'Не удалось сохранить параметры.');
      onEdit(result.project);
      detailsDialog.current?.close();
    } catch (error) {
      setDetailsError(error instanceof Error ? error.message : 'Не удалось сохранить параметры.');
    } finally { setBusy(false); }
  }
  const recipeBuild = (project.loader === 'neoforge' && ['1.20.1', '1.21.1'].includes(project.minecraft))
    || (project.loader === 'forge' && project.minecraft === '1.20.1');
  const [modPath, setModPath] = useState(project.exportFolder);
  async function chooseModPath() {
    setBusy(true);
    setError('');
    const restartHint = 'Полностью закрой ModMind (⌘Q на Mac) и запусти снова, чтобы открыть выбор папки.';
    try {
      if (!window.modmind.chooseModPath) {
        setError(restartHint);
        return;
      }
      const result = await window.modmind.chooseModPath();
      if (result.folder) setModPath(result.folder);
      if (result.error) setError(result.error);
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : String(reason);
      setError(detail.includes('No handler registered') ? restartHint : `Ошибка выбора папки: ${detail}`);

    } finally {
      setBusy(false);
    }
  }

  function newChat() {
    setId('');
    setRenameId('');
    setError('');
    input.current?.focus();
  }

  async function edit(target: Chat, action: EditAction) {
    setBusy(true);
    setError('');
    try {
      const result = await window.modmind.editChat(target.id, action, title);
      if (!result.chats) throw new Error(result.error || 'Не удалось изменить чат.');
      setChats(result.chats);
      setRenameId('');
      if (action === 'delete' && target.id === id) setId('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Ошибка изменения чата.'); }
    finally { setBusy(false); }
  }

  const [status, setStatus] = useState('');
  const [pendingText, setPendingText] = useState('');
  useEffect(() => window.modmind.onBuildLog(line => setStatus(line.trim().slice(-220))), []);
  async function exportMod(format: 'pack' | 'jar' | number) {
    setBusy(true);
    setError('');
    setStatus('Подготовка сборки…');
    try {
      if (format === 'jar') {
        const result = await window.modmind.projectBuild();
        if (result.error) throw new Error(result.error);
        if (!result.verified) { setStatus(''); return; }
      }
      const exported = await window.modmind.projectExport(typeof format === 'number' ? { chatId: id, index: format } : format === 'pack' ? 'pack' : undefined);
      if (exported.error) throw new Error(exported.error);
      setStatus(exported.destination ? 'Сохранено: ' + exported.destination : '');
    } catch (reason) {
      setStatus('');
      setError(reason instanceof Error ? reason.message : 'Ошибка сборки.');
    } finally { setBusy(false); }
  }

  async function recoverBuild(index: number) {
    setBusy(true);
    setError('');
    setStatus('Подготовка сборки…');
    try {
      const result = await window.modmind.recoverBuild(id, index);
      if (!result.chat) throw new Error(result.error || 'Не удалось собрать ответ.');
      const updated = result.chat;
      setChats(previous => previous.map(item => item.id === id ? updated : item));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Ошибка сборки.');
    } finally { setStatus(''); setBusy(false); }
  }

  async function send(option?: string) {
    const text = option ?? draft;
    if (busy || !text.trim()) return;
    setBusy(true);
    if (option === undefined) setDrafts(previous => ({ ...previous, [id]: '' }));
    setPendingText(text);
    setStatus('');
    setError('');
    try {
      const result = await window.modmind.projectChat(id, text);
      if (!result.chat) throw new Error(result.error || 'Не удалось отправить сообщение.');
      const updated = result.chat;
      setChats(id ? chats.map(item => item.id === id ? updated : item) : [updated, ...chats]);
      setId(updated.id);
    } catch (reason) {
      if (option === undefined) setDrafts(previous => ({ ...previous, [id]: text }));
      setError(reason instanceof Error ? reason.message : 'Ошибка отправки.');
    }
    finally { setPendingText(''); setBusy(false); }
  }

  return <main className="project-screen" ref={panel} inert={closing}>
    <aside className="chat-sidebar">
      <div className="chat-navigation">
        <button className="back" title="К проектам" aria-label="К проектам" disabled={busy} onClick={closeProject}>←</button>
        <button disabled={busy} title={modPath || 'Выбрать папку для готового мода'} onClick={chooseModPath}>Путь мода</button>
      </div>
      <button className="new-chat" disabled={busy} onClick={newChat}><span aria-hidden="true">＋</span> Новый чат</button>
      <nav aria-label="Чаты проекта">{ordered.map(item =>
        <div className="chat-row" key={item.id}>
          {renameId === item.id ? <form onSubmit={event => { event.preventDefault(); void edit(item, 'rename'); }}>
            <input aria-label="Название чата" autoFocus maxLength={100} value={title} disabled={busy}
              onFocus={event => event.target.select()} onChange={event => setTitle(event.target.value)}
              onKeyDown={event => { if (event.key === 'Escape') setRenameId(''); }} />
            <button aria-label="Сохранить название" disabled={busy || !title.trim()}>✓</button>
          </form> : <>
            <button className="chat-select" title={chatTitle(item)} aria-current={item.id === id ? 'page' : undefined}
              disabled={busy} onClick={() => { setId(item.id); setError(''); }}>{chatTitle(item)}</button>
            <button className="chat-more" aria-label={`Действия с чатом «${chatTitle(item)}»`} disabled={busy}
              popoverTarget={`options-${item.id}`} onClick={event => {
                const box = event.currentTarget.getBoundingClientRect();
                const menu = document.getElementById(`options-${item.id}`)!;
                menu.style.top = Math.min(box.bottom, window.innerHeight - 132) + 'px';
                menu.style.left = Math.max(8, box.right - 168) + 'px';
              }}>•••</button>
            <div className="chat-options" popover="auto" id={`options-${item.id}`}
              onClick={event => event.currentTarget.hidePopover()}>
              <button onClick={() => { setTitle(chatTitle(item)); setRenameId(item.id); }}>Переименовать</button>
              <button onClick={() => void edit(item, 'pin')}>{item.pinned ? 'Открепить' : 'Прикрепить'}</button>
              <button className="delete-chat" onClick={() => void edit(item, 'delete')}>Удалить</button>
            </div>
          </>}
        </div>)}</nav>
    </aside>
    <section className="conversation">
      <header><button className="mod-title" disabled={busy} aria-haspopup="dialog" title="Параметры мода" onClick={() => {
        setDetailsError('');
        detailsDialog.current?.querySelector('form')?.reset();
        detailsDialog.current?.showModal();
      }}>{project.name}<span aria-hidden="true">✎</span></button><h1>{chatTitle(chat)}</h1></header>
      <div className="thread" ref={list} role="log" aria-label="Переписка">
        {recipeBuild && !chat.messages.length && !pendingText &&
          <p className="recipe-hint">{project.minecraft === '1.21.1' && project.loader === 'neoforge'
            ? 'Опиши мод. Opus напишет Java-код и ресурсы, а ModMind соберёт JAR и запустит его на тестовом сервере Minecraft.'
            : 'Опиши рецепт — готовый .jar появится в выбранной папке.'}</p>}
        {chat.messages.map((message, i) => <article key={i} className={message.role}>
          <strong>{message.role === 'user' ? 'Ты' : 'Opus'}</strong><div>{message.content}</div>
          {project.loader === 'neoforge' && project.minecraft === '1.21.1' && message.role === 'assistant' &&
            /```json\s*\{[\s\S]*?"files"\s*:/i.test(message.content) &&
            <button disabled={busy} onClick={() => void recoverBuild(i)}>Собрать из этого ответа</button>}
          {message.unsavedJar && <button disabled={busy} onClick={() => void exportMod(i)}>Сохранить готовый JAR</button>}
          {message.role === 'assistant' && i === chat.messages.length - 1 && message.options?.map((option, index) =>
            <button className="secondary" key={index} disabled={busy} onClick={() => void send(option)}>{option}</button>)}</article>)}
        {pendingText && <article className="user"><strong>Ты</strong><div>{pendingText}</div></article>}
      </div>
      {pendingText && !status && <small className="pending-reply" role="status">Opus отвечает…</small>}
      {status && <small role="status">{status}</small>}
      <div className="build-actions">
        <button className="secondary" disabled={busy} onClick={() => void exportMod('pack')}>Собрать датапак для 1.21.1 (.zip)</button>
        {project.minecraft === '1.21.1' && project.loader === 'fabric' && <button className="secondary" disabled={busy} onClick={() => void exportMod('jar')}>Собрать и экспортировать .jar</button>}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      <form onSubmit={event => { event.preventDefault(); void send(); }}>
        <textarea ref={input} aria-label="Сообщение" placeholder="Сообщение для Opus…" rows={2} maxLength={8000}
          value={draft} readOnly={busy} onChange={event => setDrafts({ ...drafts, [id]: event.target.value })}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault(); void send();
          } }} />
        <button title="Отправить" aria-label="Отправить" disabled={busy || !draft.trim()}>↑</button>
      </form>
    </section>
    <dialog ref={detailsDialog} className="mod-dialog" aria-labelledby="mod-details-title"
      onCancel={event => { if (busy) event.preventDefault(); }}>
      <form onSubmit={saveDetails}>
        <h2 id="mod-details-title">Параметры мода</h2>
        <label>Название<input autoFocus name="name" defaultValue={project.name} maxLength={80} required /></label>
        <label>ID мода<input name="modId" defaultValue={project.modId} required minLength={2} maxLength={64} pattern="[a-z][a-z0-9_\-]{1,63}" /></label>
        <label>Описание<textarea name="description" defaultValue={project.description} rows={3} maxLength={500} /></label>
        <dl>{[['Minecraft Java Edition', project.minecraft],
          ['Загрузчик', project.loader], ['Java-пакет', project.javaPackage]].map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}</dl>
        {detailsError && <div className="error" role="alert">{detailsError}</div>}
        <footer><button type="button" className="secondary" disabled={busy} onClick={() => detailsDialog.current?.close()}>Отмена</button>
          <button disabled={busy}>Сохранить</button></footer>
      </form>
    </dialog>
  </main>;
}

function App() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [registering, setRegistering] = useState(false);
  const [email, setEmail] = useState('');
  const [account, setAccount] = useState<Account>();
  const [leaving, setLeaving] = useState(false);

  const [creating, setCreating] = useState(false);
  const [closing, setClosing] = useState(false);
  const [versions, setVersions] = useState(['1.21.11', '1.21.1', '1.20.1', '1.19.2', '1.16.5', '1.12.2', '1.8.9', '1.7.10']);

  useEffect(() => {
    if (creating) {
      window.modmind.minecraftVersions()
        .then((available) => {
          if (available.length) setVersions(available);
        })
        .catch(() => {});
    }
  }, [creating]);
  const [projects, setProjects] = useState<Project[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('modmind.projects') ?? '[]');
    } catch {
      return [];
    }
  });

  const [opened, setOpened] = useState<{ project: OpenProject; chats: Chat[]; listFolder: string }>();

  async function openListedProject(folder: string) {
    setPending(true);
    setError('');
    try {
      const result = await window.modmind.activateProject(folder);
      if (result.project && result.chats) setOpened({ project: result.project, chats: result.chats, listFolder: folder });
      else setError(result.error ?? 'Не удалось открыть проект.');
    } catch {
      setError('Не удалось открыть проект.');
    } finally {
      setPending(false);
    }
  }

  function removeProject(folder: string) {
    const updated = projects.filter((project) => project.folder !== folder);
    localStorage.setItem('modmind.projects', JSON.stringify(updated));
    setProjects(updated);
  }

  async function selectProject(details?: ProjectDetails) {
    setError('');
    if (details && !window.modmind.createProjectV2) {
      setError('Запущена старая версия клиента. Закрой ModMind через ⌘Q на Mac и запусти npm start заново.');
      return;
    }
    setPending(true);
    try {
      const result = details
        ? await window.modmind.createProjectV2(details)
        : await window.modmind.openProject();
      if (result.project) {
        const project = result.project;
        const updated = [project, ...projects.filter((item) => item.folder !== project.folder)];
        localStorage.setItem('modmind.projects', JSON.stringify(updated));
        setProjects(updated);
        if (details) setClosing(true);
      }
      if (result.error) setError(result.error);
    } catch {
      setError('Не удалось выполнить операцию. Проверь сервер и доступ к папке.');
    } finally {
      setPending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credentials = { email: email.trim(), password: String(new FormData(event.currentTarget).get('password')) };
    setPending(true);
    setError('');
    setNotice('');
    try {
      if (registering) {
        const status = await window.modmind.register(credentials);
        if (status === 201) {
          setRegistering(false);
          setNotice('Аккаунт создан. Теперь можно войти.');
        } else if (status === 409) setError('Этот email уже зарегистрирован.');
        else if (status === 422) setError('Проверь email и длину пароля.');
        else setError('Не удалось создать аккаунт.');
      } else {
        const result = await window.modmind.login(credentials);
        if (result.account) setAccount(result.account);
        else if (result.status === 403) setError('Аккаунт заблокирован.');
        else if (result.status === 401) setError('Неверный email или пароль.');
        else setError('Не удалось войти. Проверь введённые данные.');
      }
    } catch {
      setError('Сервер недоступен. Проверь, что FastAPI запущен.');
    } finally {
      setPending(false);
    }
  }

  async function logout() {
    setPending(true);
    setError('');
    try {
      const status = await window.modmind.logout();
      if (status === 204 || status === 401) {
        setLeaving(true);
      }
      else setError('Не удалось завершить сеанс.');
    } catch {
      setError('Сервер недоступен. Попробуй выйти ещё раз.');
    } finally {
      setPending(false);
    }
  }

  function finishExit() {
    if (!leaving) return;
    setLeaving(false);
    setAccount(undefined);
    setCreating(false);
  }

  function toggleMode() {
    setRegistering(!registering);
    setNotice('');
    setError('');
  }

  return (<>
    <main inert={!!opened} className={account ? (leaving ? 'signed-in leaving' : 'signed-in') : undefined}>
      <aside key={`space-${leaving}`} className="space" aria-hidden="true" />
      <div key={`planet-track-${leaving}`} className="planet-track">
        <div className="planet">
          {account && <span className="planet-balance" aria-label="Баланс: 0 долларов">$0.00</span>}
        </div>
      </div>
      <div key={`divider-${leaving}`} className="divider" aria-hidden="true" onAnimationEnd={finishExit} />
      {account && (
        <div key={`account-card-${leaving}`} className="account-card" inert={leaving || creating}>
          <div className="account-details">
            <strong>{account.email}</strong>
            <small>{account.role}</small>
          </div>
          <button className="secondary" onClick={logout} disabled={pending}>Выйти</button>
        </div>
      )}
      {account && <section key={`projects-${leaving}`} className="registration projects" inert={leaving}>
        <div className="project-list">
          <h1>Проекты</h1>
          <button onClick={() => { setError(''); setCreating(true); }} disabled={pending || creating}>Создать новый проект</button>
          {!creating && error && <div className="error" role="alert">{error}</div>}
          {projects.length ? (
            <ul>
              {projects.map((project) => <li key={project.folder}>
                <button type="button" className="secondary project-details" disabled={pending || creating}
                  onClick={() => void openListedProject(project.folder)}>
                  <strong>{project.name}</strong>
                  <small>{project.folder}</small>
                </button>
                <button
                  type="button"
                  className="secondary remove-project"
                  aria-label={`Убрать «${project.name}» из списка`}
                  title="Убрать из списка"
                  disabled={pending}
                  onClick={() => removeProject(project.folder)}
                ><span className="remove-icon" aria-hidden="true" /></button>
              </li>)}
            </ul>
          ) : <p>Проектов пока нет.</p>}
        </div>
        <div className="project-footer">
          <button type="button" className="secondary settings-button" aria-label="Настройки" title="Настройки" disabled>
            <span className="gear-icon" aria-hidden="true"><i /><i /><i /></span>
          </button>
          <button className="secondary" onClick={() => void selectProject()} disabled={pending || creating}>Добавить существующий проект</button>
        </div>
      </section>}
      {account && creating && !leaving && (
        <section
          className={closing ? 'create-panel closing' : 'create-panel'}
          inert={closing}
          aria-labelledby="create-title"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && event.animationName === 'slide-out-create-panel') {
              setCreating(false);
              setClosing(false);
            }
          }}
        >
          <h2 id="create-title">Новый проект</h2>
          <form onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void selectProject({
              name: String(data.get('name')).trim(),
              modId: String(data.get('modId')).trim(),
              minecraft: String(data.get('minecraft')).trim(),
              loader: String(data.get('loader')),
              javaPackage: String(data.get('javaPackage')).trim(),
              description: String(data.get('description')).trim(),
            });
          }}>
            <label>Название<input name="name" required maxLength={80} placeholder="Example Mod" disabled={pending} /></label>
            <label>ID мода<input name="modId" required minLength={2} maxLength={64} pattern="[a-z][a-z0-9_\-]{1,63}" placeholder="example-mod" onInput={(event) => {
              const input = event.currentTarget;
              input.value = input.value.toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '');
            }} disabled={pending} /></label>
            <label>Версия Minecraft Java Edition
              <select name="minecraft" defaultValue="" required disabled={pending}>
                <option value="" disabled>Выбери версию</option>
                {versions.map((version) => <option key={version}>{version}</option>)}
              </select>
            </label>
            <label>Загрузчик
              <select name="loader" defaultValue="" required disabled={pending}>
                <option value="" disabled>Выбери загрузчик</option>
                <option value="fabric">Fabric</option>
                <option value="forge">Forge</option>
                <option value="neoforge">NeoForge</option>
                <option value="quilt">Quilt</option>
              </select>
            </label>
            <label>Java-пакет<input name="javaPackage" maxLength={120} pattern="[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+" placeholder="Автоматически" disabled={pending} /></label>
            <label>Описание (необязательно)<textarea name="description" maxLength={500} rows={2} disabled={pending} /></label>
            {error && <div className="error" role="alert">{error}</div>}
            <button disabled={pending}>Выбрать папку и создать</button>
            <button type="button" className="secondary" onClick={() => { setClosing(true); setError(''); }} disabled={pending}>Отмена</button>
          </form>
        </section>
      )}
      <section key={`auth-${leaving}`} className="registration auth" inert={!!account}>
        <div className="content">
          <div className="brand"><span aria-hidden="true">✦</span> ModMind</div>
              <h1>{registering ? 'Создать аккаунт' : 'Войти в ModMind'}</h1>
              {notice && <p role="status">{notice}</p>}
              <form key={account ? "signed-in" : String(registering)} onSubmit={submit}>
                <label>Email<input name="email" type="email" placeholder="you@example.com" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required disabled={pending} /></label>
                <label>Пароль<input name="password" type="password" autoComplete={registering ? 'new-password' : 'current-password'} minLength={8} maxLength={128} aria-describedby={registering ? 'password-hint' : undefined} required disabled={pending} /></label>
                {registering && <small id="password-hint">От 8 до 128 символов</small>}
                {!account && error && <div className="error" role="alert">{error}</div>}
                <button disabled={pending}>{pending ? 'Подожди…' : registering ? 'Зарегистрироваться' : 'Войти'}</button>
                <button className="secondary" type="button" onClick={toggleMode} disabled={pending}>
                  {registering ? 'Уже есть аккаунт? Войти' : 'Создать аккаунт'}
                </button>
              </form>
        </div>
      </section>
    </main>
    {account && opened && <ProjectScreen project={opened.project} initialChats={opened.chats} onEdit={project => {
      setOpened({ ...opened, project });
      const updated = projects.map(item => item.folder === opened.project.folder || item.folder === opened.listFolder
        ? { ...item, name: project.name } : item);
      setProjects(updated);
      localStorage.setItem('modmind.projects', JSON.stringify(updated));
    }} onBack={() => setOpened(undefined)} />}
  </>);
}

createRoot(document.getElementById('root')!).render(<App />);
