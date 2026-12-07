import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('mockoraDesktop', {
  runtime: 'desktop' as const
});
