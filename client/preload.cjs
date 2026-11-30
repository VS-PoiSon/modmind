const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('modmind', {
  register: (account) => ipcRenderer.invoke('register', account),
  login: (account) => ipcRenderer.invoke('login', account),
  minecraftVersions: () => ipcRenderer.invoke('minecraft-versions'),
  createProjectV2: (details) => ipcRenderer.invoke('create-project-v2', details),
  openProject: () => ipcRenderer.invoke('open-project'),
  activateProject: (folder) => ipcRenderer.invoke('activate-project', folder),
  editChat: (id, action, title) => ipcRenderer.invoke('edit-chat', { id, action, title }),
  projectChat: (id, text) => ipcRenderer.invoke('project-chat', { id, text }),
  recoverBuild: (id, recoverIndex) => ipcRenderer.invoke('project-chat', { id, recoverIndex }),
  projectBuild: (text) => ipcRenderer.invoke('project-build', text),
  editMod: (details) => ipcRenderer.invoke('edit-mod', details),
  chooseModPath: () => ipcRenderer.invoke('choose-mod-path'),
  projectExport: (format) => ipcRenderer.invoke('project-export', format),
  onBuildLog: (callback) => {
    const listener = (_event, line) => callback(line);
    ipcRenderer.on('build-log', listener);
    return () => ipcRenderer.removeListener('build-log', listener);
  },
  logout: () => ipcRenderer.invoke('logout'),
});
